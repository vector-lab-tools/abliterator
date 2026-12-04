# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
What the sources in the Sources row share: Mix and Level, which move without a step; a follower of the model's
loudness; a reader of the notes the model plays; noise and chance drawn by absolute position, so that a source gives
the same output at any block size.
"""
from __future__ import annotations

import math
from typing import List

import numpy as np
from scipy.signal import lfilter

SR = 48000
WINDOW = 240                      # 5 ms: chance and noise are drawn per window counted from the first sample
HOP, WIN = 1920, 7680             # a note reading every 40 ms over the last 160 ms
ENV_REF = 0.08                    # model loudness (RMS) taken as full
NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"]
GTAU = 0.02                       # Mix and Level move over 20 ms


def mix_gains(mix: float, level_db: float):
    """Mix's law, as on Oscillators: at 0 the model alone, at 0.5 both at full, at 1 the source alone."""
    m = min(1.0, max(0.0, float(mix)))
    return min(1.0, 2 * (1 - m)), min(1.0, 2 * m) * 10 ** (float(level_db) / 20)


class MixOut:
    """The model's and the source's gains, each moving towards Mix's over GTAU, sample by sample."""

    def __init__(self):
        self.gm = self.gs = None

    def __call__(self, x: np.ndarray, y: np.ndarray, mix: float, level_db: float) -> np.ndarray:
        tm, ts = mix_gains(mix, level_db)
        if self.gm is None:
            self.gm, self.gs = tm, ts
        d = np.exp(-np.arange(1, len(x) + 1) / (GTAU * SR))
        gm = tm + (self.gm - tm) * d
        gs = ts + (self.gs - ts) * d
        self.gm, self.gs = float(gm[-1]), float(gs[-1])
        if y.ndim == 1:
            y = y[:, None]
        if x.shape[1] == 1 and y.shape[1] == 2:
            y = y.mean(axis=1, keepdims=True)
        return x * gm[:, None] + y * gs[:, None]


class Loudness:
    """The model's loudness, RMS over tau seconds, sample by sample."""

    def __init__(self, tau: float = 0.3):
        self.a = math.exp(-1.0 / (tau * SR))
        self.z = np.zeros(1)

    def __call__(self, mono: np.ndarray) -> np.ndarray:
        e2, self.z = lfilter([1 - self.a], [1, -self.a], mono * mono, zi=self.z)
        return np.sqrt(np.maximum(e2, 0.0))


def follow_gain(loud: np.ndarray, follow: float) -> np.ndarray:
    f = min(1.0, max(0.0, float(follow)))
    return (1 - f) + f * np.minimum(1.0, loud / ENV_REF)


class Notes:
    """The pitch classes in the model's sound: a chroma (65 Hz to 2.1 kHz) of the last 160 ms at every 40 ms counted
    from the first sample, smoothed over `hold` seconds. feed() takes each block and its first sample's number."""

    def __init__(self):
        self.buf = np.zeros(WIN)
        self.chroma = np.zeros(12)
        self.win = np.hanning(WIN)
        f = np.fft.rfftfreq(WIN, 1 / SR)
        band = (f >= 65) & (f <= 2100)
        self.bins = np.nonzero(band)[0]
        self.pc_of = (np.round(12 * np.log2(f[band] / 440.0)).astype(int) + 69) % 12

    def feed(self, mono: np.ndarray, n0: int, hold: float = 2.0):
        i = 0
        for t in range(n0 + (-n0) % HOP, n0 + len(mono), HOP):
            k = t - n0
            self.buf = np.concatenate([self.buf, mono[i:k]])[-WIN:]
            i = k
            self._read(hold)
        self.buf = np.concatenate([self.buf, mono[i:]])[-WIN:]

    def _read(self, hold: float):
        m = np.abs(np.fft.rfft(self.buf * self.win))[self.bins]
        if m.sum() < 1e-3:
            return
        c = np.bincount(self.pc_of, weights=m, minlength=12)
        a = math.exp(-HOP / (max(0.04, hold) * SR))
        self.chroma = a * self.chroma + (1 - a) * c / c.max()

    def root(self):
        return int(np.argmax(self.chroma)) if self.chroma.max() > 0 else None

    def strongest(self, share: float = 0.5, most: int = 4) -> List[int]:
        top = self.chroma.max()
        return [int(q) for q in np.argsort(-self.chroma) if self.chroma[q] >= share * top][:most] if top > 0 else []


def noise(n0: int, n: int, stream: int = 0) -> np.ndarray:
    """White noise for samples n0 .. n0 + n, drawn per WINDOW from a generator seeded by the window's number and the
    stream, so the same samples get the same noise however the blocks fall."""
    w0, w1 = n0 // WINDOW, (n0 + n - 1) // WINDOW
    parts = [np.random.default_rng((w, stream)).standard_normal(WINDOW) for w in range(w0, w1 + 1)]
    s = np.concatenate(parts)
    o = n0 - w0 * WINDOW
    return s[o:o + n]


def chance(w: int, stream: int) -> np.random.Generator:
    """A generator for window w's draws (a grain, a glint): the same for the same window however the blocks fall."""
    return np.random.default_rng((w, stream))
