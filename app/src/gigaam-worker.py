"""Local GigaAM v4/v3 NVIDIA CUDA ASR worker with Silero VAD v6.3; 16 kHz PCM enters over stdin."""

from __future__ import annotations

import base64
import contextlib
import json
import os
import sys
import time

import gigaam
from gigaam.streaming import GigaAMStreaming
import numpy as np
import torch

from smart_turn import SmartTurnAnalyzer
from streaming_vad import HybridAudio, MAX_SAMPLES, RATE

VALID_MODELS = ("v4_rnnt", "v4_ctc", "v3_e2e_rnnt")
PREWARM_BUCKETS_B1_SEC = (2, 4, 6, 8, 12, 16, 20, 24)
PREWARM_BUCKETS_B2_SEC = (4, 8, 12, 24)


def send(kind: str, **values):
    print(json.dumps({"type": kind, **values}, ensure_ascii=False), flush=True)


class _StreamRunner:
    """Thin stateful wrapper over GigaAMStreaming for optional fast flush or live preview."""

    def __init__(self, model, future_context_ms: int = 320):
        self.model = model
        self.stream = GigaAMStreaming(
            model, future_context_ms=future_context_ms, word_timestamps=False
        )

    def feed(self, wav: torch.Tensor) -> dict:
        with torch.inference_mode():
            self.model.encoder.chunk_size = self.stream._chunk_size
            _ = self.stream.transcribe_partial(wav.detach().cpu().float().reshape(-1), final=False)
            return {
                "fullE2e": self.stream.decoder_states["e2e"].published,
                "fullRaw": self.stream.decoder_states["raw"].published,
            }

    def flush(self) -> dict:
        with torch.inference_mode():
            self.model.encoder.chunk_size = self.stream._chunk_size
            _ = self.stream.flush()
            return {
                "fullE2e": self.stream.decoder_states["e2e"].published,
                "fullRaw": self.stream.decoder_states["raw"].published,
            }

    def reset(self):
        self.stream.reset_state()


def main():
    torch.set_num_threads(4)
    if not torch.cuda.is_available():
        raise RuntimeError(
            "CUDA недоступна. Для Cue Windows нужен драйвер NVIDIA + PyTorch с поддержкой CUDA."
        )

    try:
        cfg = json.loads(os.environ.get("CUE_GIGAAM_CONFIG") or "{}")
    except json.JSONDecodeError:
        cfg = {}

    model_name = cfg.get("model") or "v4_rnnt"
    if model_name not in VALID_MODELS:
        model_name = "v4_rnnt"
    finish_mode = cfg.get("ctrlEnterFinish") or "offline"
    if finish_mode not in ("offline", "fast"):
        finish_mode = "offline"
    live_preview = bool(cfg.get("livePreview", False))
    polish_pause_ms = int(cfg.get("polishPauseMs", 700))
    commit_silence_ms = int(cfg.get("commitSilenceMs", 3000))
    soft_max_s = float(cfg.get("softMaxUtteranceSec", 16.0))
    max_s = float(cfg.get("maxUtteranceSec", 23.5))
    auto_mode = str(cfg.get("autoMode") or "off")
    if auto_mode not in ("off", "them", "both"):
        auto_mode = "off"
    enable_stream = model_name.startswith("v4_") and (finish_mode == "fast" or live_preview)

    with contextlib.redirect_stdout(sys.stderr):
        model = gigaam.load_model(model_name, fp16_encoder=True, use_flash=False, device="cuda")
        has_e2e_head = (
            hasattr(model, "heads")
            and hasattr(model, "decodings")
            and hasattr(model, "_decode_head")
            and "e2e" in model.heads
            and "e2e" in model.decodings
        )

        def run_decode_only(encoded, encoded_lengths, wav_lengths):
            if has_e2e_head:
                e2e_decoded = model._decode_head(
                    model.heads["e2e"],
                    model.decodings["e2e"],
                    encoded,
                    encoded_lengths,
                    wav_lengths,
                    False,
                )
                return {"e2e": e2e_decoded}
            return model._decode(encoded, encoded_lengths, wav_lengths, False)

        if hasattr(model.encoder, "dual_mode") and model.encoder.dual_mode:
            model.encoder.chunk_size = -1

        with torch.inference_mode():
            # Prewarm common duration buckets for batch=1 and batch=2 so live utterances never hit cold CUDA/cuDNN kernel spikes.
            for bs in PREWARM_BUCKETS_B1_SEC:
                n = int(bs * RATE)
                pw = torch.zeros(1, n, device="cuda", dtype=torch.float32)
                pl = torch.tensor([n], device="cuda", dtype=torch.long)
                enc, enc_len = model(pw, pl)
                _ = run_decode_only(enc, enc_len, pl)
            for bs in PREWARM_BUCKETS_B2_SEC:
                n = int(bs * RATE)
                pw2 = torch.zeros(2, n, device="cuda", dtype=torch.float32)
                pl2 = torch.tensor([n, n], device="cuda", dtype=torch.long)
                enc2, enc_len2 = model(pw2, pl2)
                _ = run_decode_only(enc2, enc_len2, pl2)
            if enable_stream:
                warm_stream = _StreamRunner(model, future_context_ms=320)
                _ = warm_stream.feed(torch.zeros(int(RATE * 0.32)))
                _ = warm_stream.flush()
            torch.cuda.synchronize()

    timings: dict = {}

    @torch.inference_mode()
    def decode_batch(samples_list: list[torch.Tensor]) -> list[dict]:
        if not samples_list:
            return []

        norm_list = []
        valid_indices = []
        max_real_len = 0
        for idx, samples in enumerate(samples_list):
            s = samples.reshape(-1)
            if s.numel() > MAX_SAMPLES:
                s = s[-MAX_SAMPLES:]
            norm_list.append(s)
            if s.numel() >= 640:
                valid_indices.append(idx)
                if s.numel() > max_real_len:
                    max_real_len = s.numel()

        if not valid_indices:
            return [{"e2e": "", "raw": "", "ms": 0.0} for _ in samples_list]

        if hasattr(model.encoder, "dual_mode") and model.encoder.dual_mode:
            model.encoder.chunk_size = -1

        started = time.perf_counter()
        b_list = [norm_list[i] for i in valid_indices]
        b_size = len(b_list)
        buckets = PREWARM_BUCKETS_B2_SEC if b_size == 2 else PREWARM_BUCKETS_B1_SEC
        target_sec = next((bs for bs in buckets if int(bs * RATE) >= max_real_len), buckets[-1])
        bucket_samples = max(max_real_len, int(target_sec * RATE))

        wav = torch.zeros(b_size, bucket_samples, device=model._device, dtype=torch.float32)
        real_lens = []
        for row_idx, s in enumerate(b_list):
            n = s.numel()
            wav[row_idx, :n] = s.to(device=model._device, dtype=torch.float32)
            real_lens.append(n)
        lengths = torch.tensor(real_lens, dtype=torch.long, device=model._device)

        t_enc = time.perf_counter()
        encoded, encoded_lengths = model(wav, lengths)
        decoded = run_decode_only(encoded, encoded_lengths, lengths)
        torch.cuda.synchronize()
        total_ms = (time.perf_counter() - t_enc) * 1000.0

        timings["transferMs"] = round(timings.get("transferMs", 0.0) + max(0.0, (t_enc - started) * 1000.0), 2)
        timings["encoderMs"] = round(timings.get("encoderMs", 0.0) + total_ms, 2)
        timings["decoderMs"] = round(timings.get("decoderMs", 0.0), 2)

        results = [{"e2e": "", "raw": "", "ms": 0.0} for _ in samples_list]
        per_item_ms = round(total_ms / max(1, b_size), 2)
        for row_idx, orig_idx in enumerate(valid_indices):
            if isinstance(decoded, dict):
                e2e_text, _ = decoded["e2e"][row_idx]
                raw_entry = decoded.get("raw")
                raw_text = raw_entry[row_idx][0] if raw_entry else ""
            else:
                e2e_text, _ = decoded[row_idx]
                raw_text = ""
            results[orig_idx] = {
                "e2e": e2e_text.strip(),
                "raw": raw_text.strip(),
                "ms": per_item_ms,
            }
        return results

    @torch.inference_mode()
    def decode_segment(samples: torch.Tensor) -> dict:
        return decode_batch([samples])[0]

    with contextlib.redirect_stdout(sys.stderr):
        smart_turn = SmartTurnAnalyzer(intra_threads=4)
        audio = HybridAudio(
            decode_fn=decode_segment,
            decode_batch_fn=decode_batch,
            stream_factory=(lambda: _StreamRunner(model, 320)) if enable_stream else None,
            polish_pause_ms=polish_pause_ms,
            commit_silence_ms=commit_silence_ms,
            soft_max_utterance_s=soft_max_s,
            max_utterance_s=max_s,
            live_preview=live_preview,
            turn_analyzer=smart_turn,
            auto_mode=auto_mode,
        )

    vad_providers = audio.channels["you"].vad.proxy.session.get_providers()
    torch.set_num_threads(4)
    send(
        "ready",
        model=model_name,
        mode="hybrid",
        finishMode=finish_mode,
        livePreview=live_preview,
        vad="Silero v6.3 ONNX",
        vadProviders=vad_providers,
        device=str(model._device),
        gpu=torch.cuda.get_device_name(0),
    )

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        message = json.loads(line)
        action = message["type"]
        if action == "stop":
            break
        try:
            if action == "pcm":
                pcm = base64.b64decode(message["pcm"], validate=True)
                if (
                    message["channel"] not in ("you", "them")
                    or len(pcm) > RATE * 2
                    or len(pcm) % 2
                    or not np.isfinite(message["endMs"])
                ):
                    raise ValueError("Invalid streaming PCM frame")
                events = audio.push(message["channel"], pcm, float(message["endMs"]))
                for ev in events:
                    ev_type = ev.pop("type")
                    send(ev_type, **ev)
                continue
            if action == "clear":
                audio.clear()
                continue
            if action == "config":
                next_mode = audio.set_auto_mode(str(message.get("autoMode") or "off"))
                send("config", autoMode=next_mode)
                continue
            if action != "recognize":
                raise ValueError("Unknown GigaAM request")

            started = time.perf_counter()
            timings.clear()
            timings["queueMs"] = max(
                0.0,
                round(time.time() * 1000.0 - message.get("requestedAtMs", time.time() * 1000.0), 2),
            )
            timings["prepareMs"] = 0.0
            timings["vadAtRequestMs"] = 0
            result = audio.recognize(finish_mode=finish_mode)
            timings["totalRequestMs"] = round((time.perf_counter() - started) * 1000.0, 2)
            timings.update(audio.metrics())
            send(
                "result",
                id=message["id"],
                **result,
                timings=dict(timings),
                inferenceSeconds=round(time.perf_counter() - started, 3),
            )
        except Exception as error:
            details = {"id": message["id"]} if "id" in message else {}
            send("error", **details, message=str(error))
        finally:
            if action == "recognize":
                send("status", status="ready")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        send("error", message=str(error))
        raise
