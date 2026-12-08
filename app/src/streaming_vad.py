"""Incremental Silero VAD v6.3 + Hybrid growing-utterance audio pipeline for Cue."""

from __future__ import annotations

from collections import deque
import re
import time
from typing import Callable, Dict, List, Optional

try:
    from gigaam.utils import normalize_raw_text
except Exception:
    def normalize_raw_text(text: str) -> str:
        return re.sub(r"[^\w\s]", " ", (text or "").lower())
import numpy as np
from silero_vad import VADIterator, load_silero_vad
import torch

RATE = 16000
FRAME = 512  # 32 ms at 16 kHz (matches Cue AudioWorklet + Silero 16k frame)
MAX_SAMPLES = int(24.5 * RATE)
MIN_SEGMENT_SAMPLES = int(0.18 * RATE)
MIN_SPEECH_SAMPLES = int(0.20 * RATE)
MIN_REPOLISH_NEW_SAMPLES = int(0.35 * RATE)
MAX_FROZEN_AGE_S = 90.0
MAX_FROZEN_SPEECH_S = 150.0
RAW_HINT_STOPWORDS = frozenset({"mm", "hm", "hmm", "uh", "ah", "eh", "ok", "okay", "control"})


def extract_raw_diff_hints(e2e_text: str, raw_text: str, limit: int = 6) -> List[str]:
    """Find Latin/ASCII technical tokens present in RAW that differ from E2E."""
    if not raw_text:
        return []
    e2e_tokens = set(normalize_raw_text(e2e_text).split())
    hints: List[str] = []
    seen = set()
    for tok in normalize_raw_text(raw_text).split():
        if len(tok) < 2 or tok in RAW_HINT_STOPWORDS or tok in e2e_tokens or tok in seen:
            continue
        if re.search(r"[a-z]", tok):
            seen.add(tok)
            hints.append(tok)
            if len(hints) >= limit:
                break
    return hints


class _ProbCaptureModel:
    """Single-pass Silero wrapper so VADIterator updates RNN state exactly once per frame."""

    def __init__(self, inner):
        self.inner = inner
        self.session = inner.session
        self.last_prob: float = 0.0

    def reset_states(self, batch_size: int = 1):
        self.inner.reset_states(batch_size)
        self.last_prob = 0.0

    def __call__(self, x: torch.Tensor, sr: int) -> torch.Tensor:
        out = self.inner(x, sr)
        self.last_prob = float(out.item())
        return out


class SileroVADChannel:
    """Per-channel Silero VAD v6.3 ONNX streaming state."""

    def __init__(self, min_silence_duration_ms: int = 200, speech_pad_ms: int = 100):
        raw_model = load_silero_vad(onnx=True)
        self.proxy = _ProbCaptureModel(raw_model)
        self.min_silence_duration_ms = min_silence_duration_ms
        self.iterator = VADIterator(
            self.proxy,
            threshold=0.5,
            sampling_rate=RATE,
            min_silence_duration_ms=min_silence_duration_ms,
            speech_pad_ms=speech_pad_ms,
        )
        self.frames = 0
        self.vad_ms = 0.0

    def process_frame(self, frame_t: torch.Tensor):
        t0 = time.perf_counter()
        event = self.iterator(frame_t)
        self.vad_ms += (time.perf_counter() - t0) * 1000.0
        self.frames += 1
        return self.proxy.last_prob, event, bool(self.iterator.triggered)

    def reset(self):
        self.iterator.reset_states()
        self.frames = 0
        self.vad_ms = 0.0


class HybridChannel:
    """Growing-utterance channel: pause Offline polish + soft/silence commit + optional streaming tail."""

    def __init__(
        self,
        channel: str,
        vad: SileroVADChannel,
        decode_fn: Callable[[torch.Tensor], dict],
        stream_factory: Optional[Callable[[], object]] = None,
        polish_pause_ms: int = 400,
        commit_silence_ms: int = 3000,
        soft_max_utterance_s: float = 16.0,
        max_utterance_s: float = 23.5,
        packet_ms: int = 320,
        live_preview: bool = False,
        turn_analyzer: Optional[object] = None,
        auto_enabled: bool = False,
        min_auto_speech_ms: int = 450,
        auto_fallback_silence_ms: int = 2200,
    ):
        self.channel = channel
        self.vad = vad
        self.decode_fn = decode_fn
        self.stream_factory = stream_factory
        self.stream = stream_factory() if stream_factory is not None else None
        self.polish_pause_ms = max(250, int(polish_pause_ms))
        self.commit_silence_ms = max(800, int(commit_silence_ms))
        self.soft_max_utterance_s = float(soft_max_utterance_s)
        self.max_utterance_s = min(24.0, float(max_utterance_s))
        self.packet_ms = max(160, int(packet_ms))
        self.live_preview = bool(live_preview)
        self.turn_analyzer = turn_analyzer
        self.auto_enabled = bool(auto_enabled)
        self.min_auto_speech_samples = int(max(200, min_auto_speech_ms) * RATE / 1000)
        self.auto_fallback_silence_ms = float(max(800, auto_fallback_silence_ms))

        self.pending = bytearray()
        self.pre_roll: deque[torch.Tensor] = deque(maxlen=10)  # 320 ms
        self.active_frames: List[torch.Tensor] = []
        self.active_samples: int = 0
        self.speech_samples: int = 0
        self.packet_buf: List[torch.Tensor] = []
        self.packet_samples: int = 0
        self.silence_ms: float = 0.0
        self.needs_polish: bool = False
        self.new_speech_since_polish: int = 0
        self.new_speech_since_smart_turn: int = 0
        self.smart_turn_last_silence_ms: float = -1000.0
        self.pending_auto_prefix: str = ""
        self.pending_auto_prefix_ts: float = 0.0
        self.polished_e2e: str = ""
        self.polished_raw: str = ""
        self.tail_e2e: str = ""
        self.tail_raw: str = ""
        self.last_polish_ms: float = 0.0
        self.polish_ms_total: float = 0.0
        self.frozen_turns: List[dict] = []
        self.last_speaking: bool = False
        self.last_interim_text: str = ""

    def _frame_ms(self) -> float:
        return FRAME * 1000.0 / RATE

    def _packet_target(self) -> int:
        return max(FRAME, int(RATE * self.packet_ms / 1000))

    def _prune_frozen(self):
        now = time.monotonic()
        self.frozen_turns = [t for t in self.frozen_turns if now - t["ts"] <= MAX_FROZEN_AGE_S]
        while len(self.frozen_turns) > 1:
            total_speech = sum(t["audioSeconds"] for t in self.frozen_turns)
            if total_speech <= MAX_FROZEN_SPEECH_S:
                break
            self.frozen_turns.pop(0)

    def has_unpolished_speech(self) -> bool:
        return (
            self.needs_polish
            and self.active_samples >= MIN_SEGMENT_SAMPLES
            and self.speech_samples >= MIN_SPEECH_SAMPLES
        )

    def get_active_wav(self) -> Optional[torch.Tensor]:
        if not self.active_frames or self.active_samples < MIN_SEGMENT_SAMPLES or self.speech_samples < MIN_SPEECH_SAMPLES:
            return None
        wav = torch.cat(self.active_frames)
        if wav.numel() < MIN_SEGMENT_SAMPLES:
            return None
        if wav.numel() > MAX_SAMPLES:
            wav = wav[-MAX_SAMPLES:]
        return wav

    def apply_polish_result(self, res: dict) -> float:
        ms = round(float(res.get("ms", 0.0)), 2)
        self.polished_e2e = res["e2e"]
        self.polished_raw = res["raw"]
        self.tail_e2e = ""
        self.tail_raw = ""
        self.needs_polish = False
        self.new_speech_since_polish = 0
        self.last_polish_ms = ms
        self.polish_ms_total += ms
        self.packet_buf.clear()
        self.packet_samples = 0
        if self.stream is not None:
            self.stream.reset()
        return ms

    def _polish_active(self) -> float:
        wav = self.get_active_wav()
        if wav is None:
            return 0.0
        res = self.decode_fn(wav)
        return self.apply_polish_result(res)

    def _commit_active(self) -> Optional[dict]:
        if self.has_unpolished_speech():
            self._polish_active()
        e2e = self.polished_e2e.strip()
        raw = self.polished_raw.strip()
        audio_sec = round(self.active_samples / RATE, 3)
        polish_ms = self.last_polish_ms

        self.active_frames.clear()
        self.active_samples = 0
        self.speech_samples = 0
        self.packet_buf.clear()
        self.packet_samples = 0
        self.silence_ms = 0.0
        self.needs_polish = False
        self.new_speech_since_polish = 0
        self.new_speech_since_smart_turn = 0
        self.smart_turn_last_silence_ms = -1000.0
        self.polished_e2e = ""
        self.polished_raw = ""
        self.tail_e2e = ""
        self.tail_raw = ""
        self.last_polish_ms = 0.0
        self.last_interim_text = ""
        if self.stream is not None:
            self.stream.reset()

        if not e2e and not raw:
            return None
        turn = {
            "e2e": e2e,
            "raw": raw,
            "audioSeconds": audio_sec,
            "polishMs": polish_ms,
            "ts": time.monotonic(),
        }
        self.frozen_turns.append(turn)
        self._prune_frozen()
        return turn

    def push(self, pcm_bytes: bytes, end_ms: float) -> List[dict]:
        events_out: List[dict] = []
        self.pending.extend(pcm_bytes)
        frame_bytes = FRAME * 2
        frame_ms = self._frame_ms()

        while len(self.pending) >= frame_bytes:
            raw = bytes(self.pending[:frame_bytes])
            del self.pending[:frame_bytes]
            frame_np = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
            frame_t = torch.from_numpy(frame_np)

            _, event, speaking = self.vad.process_frame(frame_t)
            if speaking != self.last_speaking:
                self.last_speaking = speaking
                events_out.append({"type": "vad", "channel": self.channel, "speaking": speaking})

            if self.active_samples == 0:
                if not speaking and not (event and "start" in event):
                    self.pre_roll.append(frame_t)
                    continue
                pre = list(self.pre_roll)
                self.pre_roll.clear()
                self.active_frames = pre + [frame_t]
                self.active_samples = sum(x.numel() for x in self.active_frames)
                self.speech_samples = frame_t.numel()
                self.silence_ms = 0.0
                self.needs_polish = True
                self.new_speech_since_polish = frame_t.numel()
                self.new_speech_since_smart_turn = frame_t.numel()
                self.smart_turn_last_silence_ms = -1000.0
                if self.stream is not None:
                    self.packet_buf = list(self.active_frames)
                    self.packet_samples = self.active_samples
            else:
                self.active_frames.append(frame_t)
                self.active_samples += frame_t.numel()
                if speaking or (event and "start" in event):
                    self.speech_samples += frame_t.numel()
                    self.silence_ms = 0.0
                    self.needs_polish = True
                    self.new_speech_since_polish += frame_t.numel()
                    self.new_speech_since_smart_turn += frame_t.numel()
                    self.smart_turn_last_silence_ms = -1000.0
                    if self.stream is not None:
                        self.packet_buf.append(frame_t)
                        self.packet_samples += frame_t.numel()
                else:
                    self.silence_ms += frame_ms
                    if event and "end" in event:
                        # Silero already waited min_silence_duration_ms before emitting 'end'.
                        self.silence_ms = max(
                            self.silence_ms, float(self.vad.min_silence_duration_ms)
                        )

            # Auto-mode semantic turn evaluation: Silero 200ms pause -> Smart Turn v3 ONNX
            if (
                self.auto_enabled
                and self.turn_analyzer is not None
                and self.active_samples >= MIN_SEGMENT_SAMPLES
                and self.speech_samples >= self.min_auto_speech_samples
                and not speaking
                and self.silence_ms >= float(self.vad.min_silence_duration_ms)
            ):
                should_check_turn = (
                    self.new_speech_since_smart_turn >= MIN_SEGMENT_SAMPLES
                    or (self.silence_ms - self.smart_turn_last_silence_ms) >= 400.0
                )
                if should_check_turn:
                    self.smart_turn_last_silence_ms = self.silence_ms
                    self.new_speech_since_smart_turn = 0
                    wav_np = torch.cat(self.active_frames).detach().cpu().numpy()
                    st_res = self.turn_analyzer.predict(wav_np)
                    if st_res["complete"] or self.silence_ms >= self.auto_fallback_silence_ms:
                        events_out.append(
                            {
                                "type": "_auto_turn_ready",
                                "channel": self.channel,
                                "smartTurnProb": st_res["probability"],
                                "smartTurnMs": st_res["ms"],
                            }
                        )
                        continue

            if self.stream is not None and self.packet_samples >= self._packet_target():
                pkt = torch.cat(self.packet_buf)
                self.packet_buf.clear()
                self.packet_samples = 0
                out = self.stream.feed(pkt)
                self.tail_e2e = out["fullE2e"]
                self.tail_raw = out["fullRaw"]
                if self.live_preview:
                    combined = " ".join(
                        x for x in (self.polished_e2e.strip(), self.tail_e2e.strip()) if x
                    ).strip()
                    if combined and combined != self.last_interim_text:
                        self.last_interim_text = combined
                        events_out.append(
                            {"type": "interim", "channel": self.channel, "text": combined}
                        )

            # Background Offline polish during natural pauses >= polish_pause_ms
            if (
                self.has_unpolished_speech()
                and self.silence_ms >= self.polish_pause_ms
                and self.new_speech_since_polish >= MIN_REPOLISH_NEW_SAMPLES
            ):
                self._polish_active()
                txt = self.polished_e2e.strip()
                if txt and txt != self.last_interim_text:
                    self.last_interim_text = txt
                    events_out.append({"type": "interim", "channel": self.channel, "text": txt})

            # Soft-commit (after 16s at a pause), long-silence commit, or hard ceiling before 25s
            soft_cut = self.active_samples >= int(self.soft_max_utterance_s * RATE) and (
                self.silence_ms >= 350.0 or (event is not None and "end" in event)
            )
            silence_cut = self.silence_ms >= self.commit_silence_ms
            hard_cut = self.active_samples >= int(self.max_utterance_s * RATE)

            if self.active_samples > 0 and (soft_cut or silence_cut or hard_cut):
                carry_tail = list(self.active_frames[-12:]) if (hard_cut and speaking) else []
                turn = self._commit_active()
                if turn and turn["e2e"]:
                    events_out.append(
                        {"type": "committed", "channel": self.channel, "text": turn["e2e"]}
                    )
                    if self.auto_enabled and (hard_cut or soft_cut):
                        self.pending_auto_prefix = " ".join(
                            x for x in (self.pending_auto_prefix, turn["e2e"]) if x
                        ).strip()
                        self.pending_auto_prefix_ts = time.monotonic()
                if carry_tail:
                    self.active_frames = carry_tail
                    self.active_samples = sum(x.numel() for x in self.active_frames)
                    self.speech_samples = self.active_samples
                    self.needs_polish = True
                    self.new_speech_since_polish = self.active_samples
                    self.new_speech_since_smart_turn = self.active_samples
                    self.smart_turn_last_silence_ms = -1000.0
                    if self.stream is not None:
                        self.packet_buf = list(self.active_frames)
                        self.packet_samples = self.active_samples

        return events_out

    def finalize_for_ctrl_enter(self, finish_mode: str = "offline") -> dict:
        t0 = time.perf_counter()
        active_polished_now = False
        newly_committed = ""
        if self.active_samples >= MIN_SEGMENT_SAMPLES and self.speech_samples >= MIN_SPEECH_SAMPLES:
            if self.needs_polish:
                active_polished_now = True
                if finish_mode == "fast" and self.stream is not None:
                    if self.packet_samples > 0:
                        pkt = torch.cat(self.packet_buf)
                        self.packet_buf.clear()
                        self.packet_samples = 0
                        _ = self.stream.feed(pkt)
                    fin = self.stream.flush()
                    tail_e2e = fin["fullE2e"].strip()
                    tail_raw = fin["fullRaw"].strip()
                    self.polished_e2e = " ".join(
                        x for x in (self.polished_e2e.strip(), tail_e2e) if x
                    ).strip()
                    self.polished_raw = " ".join(
                        x for x in (self.polished_raw.strip(), tail_raw) if x
                    ).strip()
                    self.needs_polish = False
                    self.new_speech_since_polish = 0
                    self.tail_e2e = ""
                    self.tail_raw = ""
                else:
                    self._polish_active()
            turn = self._commit_active()
            if turn and turn["e2e"]:
                newly_committed = turn["e2e"]
        elif self.active_samples > 0:
            # Too short to decode (<0.18s) — clear active tail without dropping frozen_turns
            self.active_frames.clear()
            self.active_samples = 0
            self.speech_samples = 0
            self.packet_buf.clear()
            self.packet_samples = 0
            self.silence_ms = 0.0
            self.needs_polish = False
            self.new_speech_since_polish = 0
            if self.stream is not None:
                self.stream.reset()

        self._prune_frozen()
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        e2e_all = " ".join(t["e2e"] for t in self.frozen_turns if t["e2e"]).strip()
        raw_all = " ".join(t["raw"] for t in self.frozen_turns if t["raw"]).strip()
        audio_sec = round(sum(t["audioSeconds"] for t in self.frozen_turns), 3)
        return {
            "e2e": e2e_all,
            "raw": raw_all,
            "newlyCommitted": newly_committed,
            "rawHints": extract_raw_diff_hints(e2e_all, raw_all),
            "audioSeconds": audio_sec,
            "ctrlEnterMs": latency_ms,
            "activePolishedNow": active_polished_now,
            "frozenCount": len(self.frozen_turns),
        }

    def retained_seconds(self) -> float:
        frozen_s = sum(t["audioSeconds"] for t in self.frozen_turns)
        return frozen_s + (self.active_samples / RATE)

    def consume_frozen(self):
        self.frozen_turns.clear()

    def clear(self):
        self.vad.reset()
        self.pending.clear()
        self.pre_roll.clear()
        self.active_frames.clear()
        self.active_samples = 0
        self.speech_samples = 0
        self.packet_buf.clear()
        self.packet_samples = 0
        self.silence_ms = 0.0
        self.needs_polish = False
        self.new_speech_since_polish = 0
        self.new_speech_since_smart_turn = 0
        self.smart_turn_last_silence_ms = -1000.0
        self.pending_auto_prefix = ""
        self.pending_auto_prefix_ts = 0.0
        self.polished_e2e = ""
        self.polished_raw = ""
        self.tail_e2e = ""
        self.tail_raw = ""
        self.last_polish_ms = 0.0
        self.polish_ms_total = 0.0
        self.frozen_turns.clear()
        self.last_speaking = False
        self.last_interim_text = ""
        if self.stream is not None:
            self.stream.reset()


class HybridAudio:
    """Two-channel Hybrid audio manager ('you' mic + 'them' system loopback)."""

    def __init__(
        self,
        decode_fn: Callable[[torch.Tensor], dict],
        decode_batch_fn: Optional[Callable[[List[torch.Tensor]], List[dict]]] = None,
        stream_factory: Optional[Callable[[], object]] = None,
        polish_pause_ms: int = 400,
        commit_silence_ms: int = 3000,
        soft_max_utterance_s: float = 16.0,
        max_utterance_s: float = 23.5,
        live_preview: bool = False,
        turn_analyzer: Optional[object] = None,
        auto_mode: str = "off",
    ):
        self.decode_batch_fn = decode_batch_fn
        self.turn_analyzer = turn_analyzer
        self.auto_mode = auto_mode if auto_mode in ("off", "them", "both") else "off"
        if self.auto_mode != "off" and self.turn_analyzer is not None:
            self.turn_analyzer.ensure_loaded()
        self.last_auto_other_ts: Dict[str, float] = {"you": 0.0, "them": 0.0}
        self.channels: Dict[str, HybridChannel] = {
            ch: HybridChannel(
                channel=ch,
                vad=SileroVADChannel(min_silence_duration_ms=200, speech_pad_ms=100),
                decode_fn=decode_fn,
                stream_factory=stream_factory,
                polish_pause_ms=polish_pause_ms,
                commit_silence_ms=commit_silence_ms,
                soft_max_utterance_s=soft_max_utterance_s,
                max_utterance_s=max_utterance_s,
                live_preview=live_preview,
                turn_analyzer=turn_analyzer,
                auto_enabled=(self.auto_mode == "both" or (self.auto_mode == "them" and ch == "them")),
            )
            for ch in ("you", "them")
        }

    def set_auto_mode(self, auto_mode: str) -> str:
        mode = auto_mode if auto_mode in ("off", "them", "both") else "off"
        if mode != "off" and self.turn_analyzer is not None:
            self.turn_analyzer.ensure_loaded()
        self.auto_mode = mode
        self.channels["them"].auto_enabled = mode in ("them", "both")
        self.channels["you"].auto_enabled = mode == "both"
        return mode

    def _batch_polish(self, channels: List[HybridChannel]) -> set[str]:
        pending: List[tuple[HybridChannel, torch.Tensor]] = []
        for ch in channels:
            if ch.has_unpolished_speech():
                wav = ch.get_active_wav()
                if wav is not None:
                    pending.append((ch, wav))
        if not pending:
            return set()
        if len(pending) >= 2 and self.decode_batch_fn is not None:
            results = self.decode_batch_fn([wav for _, wav in pending])
            for (ch, _), res in zip(pending, results):
                ch.apply_polish_result(res)
            return {ch.channel for ch, _ in pending}
        polished = set()
        for ch, _ in pending:
            if ch._polish_active() > 0:
                polished.add(ch.channel)
        return polished

    def push(self, channel: str, pcm_bytes: bytes, end_ms: float) -> List[dict]:
        events = self.channels[channel].push(pcm_bytes, end_ms)
        if not events:
            return events
        out: List[dict] = []
        ch = self.channels[channel]
        for ev in events:
            if ev.get("type") == "_auto_turn_ready":
                other_name = "you" if channel == "them" else "them"
                other_ch = self.channels[other_name]

                # Batch-decode both channels in a single GPU pass if both have unpolished speech
                self._batch_polish([ch, other_ch])

                cur_e2e = ch.polished_e2e.strip()
                cur_raw = ch.polished_raw.strip()
                prefix = (
                    ch.pending_auto_prefix
                    if (ch.pending_auto_prefix and (time.monotonic() - ch.pending_auto_prefix_ts) <= 35.0)
                    else ""
                )
                full_e2e = " ".join(x for x in (prefix, cur_e2e) if x).strip()
                ch.pending_auto_prefix = ""
                ch.pending_auto_prefix_ts = 0.0
                hints = extract_raw_diff_hints(full_e2e, cur_raw)
                asr_ms = round(float(ch.last_polish_ms), 2)
                audio_s = round(ch.active_samples / RATE, 3)

                turn = ch._commit_active()
                if turn and turn["e2e"]:
                    out.append({"type": "committed", "channel": channel, "text": turn["e2e"]})

                # Commit real unfinished speech on paired channel (or drop keyboard/noise blip)
                if other_ch.active_samples >= MIN_SEGMENT_SAMPLES and other_ch.speech_samples >= MIN_SPEECH_SAMPLES:
                    tail_turn = other_ch._commit_active()
                    if tail_turn and tail_turn["e2e"]:
                        out.append({"type": "committed", "channel": other_name, "text": tail_turn["e2e"]})
                elif other_ch.active_samples > 0:
                    other_ch.active_frames.clear()
                    other_ch.active_samples = 0
                    other_ch.speech_samples = 0
                    other_ch.needs_polish = False
                    other_ch.new_speech_since_polish = 0

                if full_e2e:
                    since_ts = self.last_auto_other_ts[channel]
                    fresh_turns = [t for t in other_ch.frozen_turns if t["ts"] > since_ts and t["e2e"]]
                    other_text = " ".join(t["e2e"] for t in fresh_turns).strip()
                    self.last_auto_other_ts[channel] = time.monotonic()
                    other_hints: List[str] = []
                    for t in fresh_turns:
                        other_hints.extend(extract_raw_diff_hints(t["e2e"], t["raw"]))
                    merged_hints = list(dict.fromkeys([*hints, *other_hints]))[:6]
                    out.append(
                        {
                            "type": "auto_turn",
                            "channel": channel,
                            "text": full_e2e,
                            "rawHints": merged_hints,
                            "otherChannel": other_name,
                            "otherText": other_text,
                            "smartTurnProb": ev["smartTurnProb"],
                            "smartTurnMs": ev["smartTurnMs"],
                            "asrMs": asr_ms,
                            "audioSeconds": audio_s,
                        }
                    )
                continue
            out.append(ev)
        return out

    def recognize(self, finish_mode: str = "offline") -> dict:
        batched = set()
        if finish_mode != "fast":
            batched = self._batch_polish([self.channels["you"], self.channels["them"]])
        you_res = self.channels["you"].finalize_for_ctrl_enter(finish_mode)
        them_res = self.channels["them"].finalize_for_ctrl_enter(finish_mode)

        # Clear consumed turns after every sent request (supports both interviewer and mic-only turns).
        if them_res["e2e"] or you_res["e2e"]:
            self.channels["you"].consume_frozen()
            self.channels["them"].consume_frozen()

        merged_hints: List[str] = []
        seen = set()
        for tok in [*you_res["rawHints"], *them_res["rawHints"]]:
            if tok not in seen:
                seen.add(tok)
                merged_hints.append(tok)

        you_s = you_res["audioSeconds"]
        them_s = them_res["audioSeconds"]
        active_now = bool(batched or you_res["activePolishedNow"] or them_res["activePolishedNow"])
        polish_total = round(
            self.channels["you"].polish_ms_total + self.channels["them"].polish_ms_total, 2
        )

        return {
            "text": them_res["e2e"],
            "yourText": you_res["e2e"],
            "newlyYou": you_res.get("newlyCommitted", ""),
            "newlyThem": them_res.get("newlyCommitted", ""),
            "rawHints": merged_hints[:6],
            "audioSeconds": round(you_s + them_s, 3),
            "yourAudioSeconds": you_s,
            "teacherAudioSeconds": them_s,
            "asrPasses": int(active_now),
            "youCtrlMs": you_res["ctrlEnterMs"],
            "themCtrlMs": them_res["ctrlEnterMs"],
            "activePolishedNow": active_now,
            "polishTotalMs": polish_total,
        }

    def clear(self):
        self.last_auto_other_ts = {"you": 0.0, "them": 0.0}
        for ch in self.channels.values():
            ch.clear()

    def metrics(self) -> dict:
        frames = sum(ch.vad.frames for ch in self.channels.values())
        vad_ms = sum(ch.vad.vad_ms for ch in self.channels.values())
        retained_s = sum(ch.retained_seconds() for ch in self.channels.values())
        return {
            "streamVadFrames": frames,
            "streamVadCpuMs": round(vad_ms, 2),
            "streamVadMeanFrameMs": round(vad_ms / frames, 4) if frames else 0.0,
            "retainedSpeechSeconds": round(retained_s, 3),
        }
