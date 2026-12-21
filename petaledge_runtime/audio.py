"""Keyword model: 1 s of 16 kHz audio -> PetalEdge MFE features -> TFLite. Port of DSPProcessor._mfe and the Studio's
audio classification (samples on the -1..1 scale, 1000 ms window when the package declares none)."""
from __future__ import annotations

import time

import numpy as np

from .tflite_model import TFLiteModel, probabilities

MFE_DEFAULTS = {"frame_length": 0.025, "frame_stride": 0.01, "num_filters": 40, "fft_length": 512, "low_frequency": 80.0,
                "high_frequency": 0, "noise_floor_db": -52}


def mel_filterbank(n: int, fft_len: int, sr: float, lo: float, hi: float) -> np.ndarray:
    mel = lambda f: 2595.0 * np.log10(1.0 + f / 700.0)
    pts = 700.0 * (10.0 ** (np.linspace(mel(lo), mel(hi), n + 2) / 2595.0) - 1.0)
    b, fb = np.floor((fft_len + 1) * pts / sr).astype(int), np.zeros((n, fft_len // 2 + 1))
    for m in range(n):
        a, c, e = b[m], b[m + 1], b[m + 2]
        if c > a:
            fb[m, a:c] = (np.arange(a, c) - a) / (c - a)
        if e > c:
            fb[m, c:e] = (e - np.arange(c, e)) / (e - c)
    return fb


class AudioModel:
    def __init__(self, pkg, threads: int = 1):
        blocks = [b for b in pkg.dsp.get("dsp_blocks") or [] if b.get("type") == "mfe"]
        if len(blocks) != 1:
            raise ValueError("the audio package needs exactly one MFE block")
        q = {**MFE_DEFAULTS, **{k: v for k, v in (blocks[0].get("params") or {}).items() if v not in (None, "")}}
        self.sr = float(pkg.dsp.get("frequency_hz") or pkg.manifest.get("frequency_hz") or 16000)
        self.window_ms = int(pkg.manifest.get("window_size_ms") or 1000)
        self.window_declared = bool(pkg.manifest.get("window_size_ms"))
        size = lambda v, low: max(low, int(round(float(v) * self.sr)) if float(v) < 1 else int(v))
        self.flen, self.hop, self.nfft = size(q["frame_length"], 16), size(q["frame_stride"], 8), int(q["fft_length"])
        lo, hi = max(0.0, float(q["low_frequency"])), float(q["high_frequency"])
        hi = self.sr / 2 if hi <= lo else min(hi, self.sr / 2)           # 0 = up to Nyquist
        self.floor = float(q["noise_floor_db"]) or -52.0
        self.fb, self.win = mel_filterbank(int(q["num_filters"]), self.nfft, self.sr, lo, hi), np.hanning(self.flen)
        self.labels, self.m = pkg.labels, TFLiteModel(pkg.models.pop("tflite"), threads)
        if self.m.n_out != len(self.labels):
            raise ValueError(f"model has {self.m.n_out} outputs but {len(self.labels)} labels")
        self.n = int(self.sr * self.window_ms / 1000)

    def info(self) -> dict:
        return {"sample_rate": self.sr, "window_ms": self.window_ms, "window_declared_in_package": self.window_declared,
                "frame_length": self.flen, "frame_stride": self.hop, "fft_length": self.nfft, "filters": len(self.fb)}

    def features(self, samples) -> np.ndarray:
        """samples: float32 on the -1..1 scale."""
        x = np.asarray(samples, np.float32).reshape(-1)
        x = np.pad(x, (0, max(0, self.flen - len(x))))
        idx = np.arange(self.flen)[None] + self.hop * np.arange(1 + (len(x) - self.flen) // self.hop)[:, None]
        power = np.abs(np.fft.rfft(x[idx] * self.win, n=self.nfft)) ** 2
        return np.maximum(np.log(power @ self.fb.T + 1e-10), self.floor).astype(np.float32)

    def run(self, samples) -> dict:
        t0 = time.perf_counter()
        x = np.asarray(samples, np.float32).reshape(-1)[-self.n:]
        p = probabilities(self.m.run(self.features(np.pad(x, (0, self.n - len(x))))))
        i = int(np.argmax(p))
        return {"label": self.labels[i], "confidence": round(float(p[i]), 4), "scores": {n: float(v) for n, v in zip(self.labels, p)},
                "ms": round((time.perf_counter() - t0) * 1000, 2)}

    def check(self) -> dict:
        shape = self.features(np.zeros(self.n)).shape
        ok = shape == self.m.shape[1:3]
        return {"ok": ok, "checks": [f"{self.window_ms} ms at {self.sr:.0f} Hz gives {shape} features; model takes {self.m.shape[1:]}"]}
