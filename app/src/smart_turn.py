# Copyright (c) 2024-2026, Daily (Pipecat Smart Turn v3 / Whisper log-mel extractor)
# SPDX-License-Identifier: BSD-2-Clause
"""Local Smart Turn v3.2 ONNX semantic end-of-turn analyzer (supports Russian & 22 languages)."""

from __future__ import annotations

import os
import threading
import time
import urllib.request
from typing import Optional

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
import onnxruntime as ort

_SAMPLING_RATE = 16000
_MAX_SECONDS = 8
_MAX_SAMPLES = _SAMPLING_RATE * _MAX_SECONDS  # 128000
_N_FFT = 400
_HOP_LENGTH = 160
_N_MELS = 80
_MEL_FLOOR = 1e-10
_NORM_VARIANCE_EPS = 1e-7

SMART_TURN_URL = (
    "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx"
)
DEFAULT_THRESHOLD = 0.5


def _hertz_to_mel_slaney(freq: np.ndarray) -> np.ndarray:
    min_log_hertz = 1000.0
    min_log_mel = 15.0
    logstep = 27.0 / np.log(6.4)
    freq = np.atleast_1d(np.asarray(freq, dtype=np.float64))
    mels = 3.0 * freq / 200.0
    log_region = freq >= min_log_hertz
    mels[log_region] = min_log_mel + np.log(freq[log_region] / min_log_hertz) * logstep
    return mels


def _mel_to_hertz_slaney(mels: np.ndarray) -> np.ndarray:
    min_log_hertz = 1000.0
    min_log_mel = 15.0
    logstep = np.log(6.4) / 27.0
    mels = np.atleast_1d(np.asarray(mels, dtype=np.float64))
    freq = 200.0 * mels / 3.0
    log_region = mels >= min_log_mel
    freq[log_region] = min_log_hertz * np.exp(logstep * (mels[log_region] - min_log_mel))
    return freq


def _build_mel_filterbank(
    num_frequency_bins: int,
    num_mel_filters: int,
    min_frequency: float,
    max_frequency: float,
    sampling_rate: int,
) -> np.ndarray:
    mel_min = float(_hertz_to_mel_slaney(np.array([min_frequency], dtype=np.float64))[0])
    mel_max = float(_hertz_to_mel_slaney(np.array([max_frequency], dtype=np.float64))[0])
    mel_freqs = np.linspace(mel_min, mel_max, num_mel_filters + 2)
    filter_freqs = _mel_to_hertz_slaney(mel_freqs)
    fft_freqs = np.linspace(0, sampling_rate // 2, num_frequency_bins)

    filter_diff = np.diff(filter_freqs)
    slopes = np.expand_dims(filter_freqs, 0) - np.expand_dims(fft_freqs, 1)
    down_slopes = -slopes[:, :-2] / filter_diff[:-1]
    up_slopes = slopes[:, 2:] / filter_diff[1:]
    mel_filters = np.maximum(np.zeros(1), np.minimum(down_slopes, up_slopes))
    enorm = 2.0 / (filter_freqs[2 : num_mel_filters + 2] - filter_freqs[:num_mel_filters])
    mel_filters *= np.expand_dims(enorm, 0)
    return mel_filters


_HANN_WINDOW = np.hanning(_N_FFT + 1)[:-1]
_MEL_FILTERS = _build_mel_filterbank(
    num_frequency_bins=_N_FFT // 2 + 1,
    num_mel_filters=_N_MELS,
    min_frequency=0.0,
    max_frequency=_SAMPLING_RATE / 2.0,
    sampling_rate=_SAMPLING_RATE,
)


def compute_whisper_log_mel_features(audio: np.ndarray, *, do_normalize: bool = True) -> np.ndarray:
    """Compute Whisper-compatible 80x800 log-mel spectrogram for an 8s 16 kHz waveform."""
    if audio.ndim != 1:
        raise ValueError(f"Expected 1-D audio, got shape {audio.shape}")

    x = np.asarray(audio, dtype=np.float32)
    if x.size < _MAX_SAMPLES:
        x = np.pad(x, (0, _MAX_SAMPLES - x.size), mode="constant")
    elif x.size > _MAX_SAMPLES:
        x = x[:_MAX_SAMPLES]

    if do_normalize:
        x = (x - x.mean()) / np.sqrt(x.var() + _NORM_VARIANCE_EPS)

    pad = _N_FFT // 2
    padded = np.pad(x.astype(np.float64), (pad, pad), mode="reflect")
    windows = sliding_window_view(padded, _N_FFT)[::_HOP_LENGTH]
    spec = np.fft.rfft(windows * _HANN_WINDOW.astype(np.float64), axis=-1)
    magnitudes = (np.abs(spec) ** 2).T

    mel_spec = np.maximum(_MEL_FLOOR, _MEL_FILTERS.T @ magnitudes)
    log_spec = np.log10(mel_spec)[:, :-1]
    log_spec = np.maximum(log_spec, log_spec.max() - 8.0)
    log_spec = (log_spec + 4.0) / 4.0
    return log_spec.astype(np.float32)


def default_model_path() -> str:
    env_path = (os.environ.get("CUE_SMART_TURN_MODEL") or "").strip()
    if env_path:
        return env_path
    root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
    return os.path.join(root_dir, "models", "smart-turn-v3.2-cpu.onnx")


def ensure_model_downloaded(model_path: Optional[str] = None) -> str:
    path = model_path or default_model_path()
    if os.path.isfile(path) and os.path.getsize(path) > 1_000_000:
        return path
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = f"{path}.part.{os.getpid()}"
    try:
        urllib.request.urlretrieve(SMART_TURN_URL, tmp_path)
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
    return path


class SmartTurnAnalyzer:
    """Thread-safe lazy ONNX Runtime wrapper for Smart Turn v3.2 end-of-turn prediction."""

    def __init__(
        self,
        model_path: Optional[str] = None,
        threshold: float = DEFAULT_THRESHOLD,
        intra_threads: int = 2,
    ):
        self.model_path = model_path or default_model_path()
        self.threshold = float(threshold)
        self.intra_threads = max(1, int(intra_threads))
        self._session: Optional[ort.InferenceSession] = None
        self._lock = threading.Lock()

    def ensure_loaded(self) -> ort.InferenceSession:
        if self._session is not None:
            return self._session
        with self._lock:
            if self._session is not None:
                return self._session
            path = ensure_model_downloaded(self.model_path)
            so = ort.SessionOptions()
            so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
            so.inter_op_num_threads = 1
            so.intra_op_num_threads = self.intra_threads
            so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            self._session = ort.InferenceSession(
                path, sess_options=so, providers=["CPUExecutionProvider"]
            )
            # Warmup once on silent 8s vector so first live prediction has no cold JIT spike.
            zero_feats = np.zeros((1, _N_MELS, 800), dtype=np.float32)
            _ = self._session.run(None, {"input_features": zero_feats})
            return self._session

    def predict(self, audio_16k: np.ndarray) -> dict:
        """Predict whether the last <= 8s of speech represents a completed conversational turn."""
        t0 = time.perf_counter()
        session = self.ensure_loaded()

        arr = np.asarray(audio_16k, dtype=np.float32).reshape(-1)
        if arr.size == 0:
            return {"complete": False, "probability": 0.0, "ms": 0.0}

        peak = float(np.max(np.abs(arr)))
        if peak > 1.0:
            arr = arr / peak

        # Keep the trailing 8 seconds or left-pad with zeros so active speech stays right-aligned.
        if arr.size > _MAX_SAMPLES:
            arr = arr[-_MAX_SAMPLES:]
        elif arr.size < _MAX_SAMPLES:
            arr = np.pad(arr, (_MAX_SAMPLES - arr.size, 0), mode="constant", constant_values=0.0)

        log_mel = compute_whisper_log_mel_features(arr, do_normalize=True)
        input_features = np.expand_dims(log_mel, axis=0)
        outputs = session.run(None, {"input_features": input_features})
        prob = float(np.asarray(outputs[0]).reshape(-1)[0])
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return {
            "complete": prob > self.threshold,
            "probability": round(prob, 4),
            "ms": elapsed_ms,
        }
