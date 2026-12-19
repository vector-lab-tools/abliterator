# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Cloud (type "cloud" in the Sources row): a granular cloud made from the model's own last seconds, under what it
plays now.

The model's sound (mixed to mono) is kept for the last ten seconds. Each 5 ms window, counted from the first sample,
has a chance of a grain, Density a second on average, drawn from a generator seeded by the window's number. A grain
is Size long under a Hann window and reads the sound from up to Reach ago, transposed by Pitch, plus or minus up to
Scatter semitones at random, by reading faster or slower; it is placed in the stereo field as far as Spread allows.
Grains read only what was already played, and their level is scaled by how many overlap, so the cloud's level stays
near the model's whatever the Density and Size. The same input gives the same cloud at any block size. Mix and Level
as on Oscillators.
"""
from __future__ import annotations

import math
import sys
from typing import Any, Dict, List

import numpy as np

from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)
from . import src_common as sc

SR = fx.SR
KEEP = 10 * SR                    # the model's last ten seconds
MAX_GRAINS = 96

PARAMS: List[tuple] = [
    ("size", "Size", 20.0, 500.0, 150.0, "log", "ms"),
    ("density", "Density", 1.0, 60.0, 12.0, "log", "/s"),
    ("reach", "Reach", 0.2, 8.0, 3.0, "log", "s"),
    ("pitch", "Pitch", -24.0, 24.0, 0.0, "int", "st"),
    ("scatter", "Scatter", 0.0, 12.0, 0.0, "lin", "st"),
    ("spread", "Spread", 0.0, 1.0, 0.8, "lin", ""),
    ("level", "Level", -36.0, 6.0, -10.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]


class Cloud(fx.Effect):
    def __init__(self, ch):
        super().__init__(ch)
        self.ring = np.zeros(KEEP)
        self.grains: List[tuple] = []                     # (start sample, source start, ratio, length, left, right)
        self.out = sc.MixOut()
        self.dots: List[tuple] = []                       # the last 40 grains: seconds back, semitones, for the picture
        self.flashes: List[float] = []                    # where each grain started since the page last read, -1 to 1

    def _spawn(self, w: int):
        p = self.p
        r = sc.chance(w, 31)
        if r.random() >= float(p.get("density", 12.0)) * sc.WINDOW / SR:
            return
        L = max(32, int(float(p.get("size", 150.0)) / 1000 * SR))
        semis = float(p.get("pitch", 0.0)) + float(p.get("scatter", 0.0)) * (r.random() * 2 - 1)
        ratio = 2 ** (semis / 12)
        t0 = w * sc.WINDOW + int(r.integers(sc.WINDOW))
        back = float(p.get("reach", 3.0)) * SR * r.random()
        s0 = t0 - back - L * ratio - 2                    # wholly in what has been played by t0
        if t0 - s0 > KEEP - sc.WINDOW - L:               # still kept when the grain ends
            s0 = t0 - (KEEP - sc.WINDOW - L)
        pan = (r.random() * 2 - 1) * float(p.get("spread", 0.8))
        self.grains.append((t0, s0, ratio, L, math.cos((pan + 1) * math.pi / 4) * math.sqrt(2), math.sin((pan + 1) * math.pi / 4) * math.sqrt(2)))
        if len(self.flashes) < 64:
            self.flashes.append(round(pan, 2))
        self.dots = (self.dots + [(round(back / SR, 2), round(semis, 2))])[-40:]     # how far back each grain reads, and its pitch
        if len(self.grains) > MAX_GRAINS:
            self.grains.pop(0)

    def chunk(self, x):
        p = self.p
        n0, n = self.n, len(x)
        mono = x.mean(axis=1)
        idx = np.arange(n0, n0 + n)
        self.ring[idx % KEEP] = mono                      # written first: a grain may read up to its own start
        for t in range(n0 + (-n0) % sc.WINDOW, n0 + n, sc.WINDOW):
            self._spawn(t // sc.WINDOW)
        y = np.zeros((n, 2))
        keep = []
        for g in self.grains:
            t0, s0, ratio, L, left, right = g
            a, b = max(t0, n0), min(t0 + L, n0 + n)
            if a < b:
                k = np.arange(a, b) - t0                  # sample within the grain
                pos = s0 + k * ratio
                i0 = np.floor(pos).astype(np.int64)
                fr = pos - i0
                v = self.ring[i0 % KEEP] * (1 - fr) + self.ring[(i0 + 1) % KEEP] * fr
                v *= 0.5 - 0.5 * np.cos(2 * np.pi * k / L)
                y[a - n0:b - n0, 0] += v * left
                y[a - n0:b - n0, 1] += v * right
            if t0 + L > n0 + n:
                keep.append(g)
        self.grains = keep
        overlap = float(p.get("density", 12.0)) * float(p.get("size", 150.0)) / 1000
        y *= 1.6 / math.sqrt(max(1.0, overlap))           # about the model's level, however many grains overlap
        return self.out(x, y, p.get("mix", 0.5), p.get("level", -10.0))


def reading(f: Cloud) -> Dict[str, Any]:
    flashes, f.flashes = f.flashes, []
    return {"grains": flashes, "pic": {"dots": list(f.dots), "reach": float(f.p.get("reach", 3.0))}}


INS_TYPES_NEW = {"cloud": {"label": "Cloud", "params": PARAMS}}
INS_CLASSES_NEW = {"cloud": Cloud}
INS_JUMPS_NEW: Dict[str, set] = {}

fx._register_ins(sys.modules[__name__])
