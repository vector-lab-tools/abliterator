# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Memory (type "memory" in the Sources row): what the model played Time ago, quiet and dulled, under what it plays now,
so that it plays against its own past.

The model's sound goes into a line two minutes long; what comes out Time later (5 s to 2 min) passes a two-pole
low-pass at Tone and is added at Level. Feedback sends that back into the line, so a memory comes round again, each
time duller. Width narrows it towards mono. Time is a jump: changing it crossfades. The line is longer than any block,
so the output is the same at any block size. Mix and Level as on Oscillators.
"""
from __future__ import annotations

import math
import sys
from typing import Any, Dict, List

import numpy as np
from scipy.signal import butter, sosfilt

from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)
from . import src_common as sc

SR = fx.SR
LONGEST = 120.0
SIZE = int((LONGEST + 1) * SR)

PARAMS: List[tuple] = [
    ("time", "Time", 5.0, LONGEST, 20.0, "log", "s"),
    ("tone", "Tone", 300.0, 12000.0, 3000.0, "log", "Hz"),
    ("feedback", "Feedback", 0.0, 0.8, 0.0, "lin", ""),
    ("width", "Width", 0.0, 1.0, 1.0, "lin", ""),
    ("level", "Level", -36.0, 6.0, -8.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]

_sos: Dict[int, np.ndarray] = {}


def _lp(hz: float) -> np.ndarray:
    k = round(hz)
    if k not in _sos:
        _sos[k] = butter(2, min(hz, SR * 0.45), "lowpass", fs=SR, output="sos")
    return _sos[k]


class Memory(fx.Effect):
    def __init__(self, ch):
        super().__init__(ch)
        self.line = None                                  # (SIZE, 2) float32, made on first use
        self.zl = np.zeros((2, 1, 2))
        self.out = sc.MixOut()
        self.level = 0.0
        self.hist: List[float] = []                    # the model's level a second, the last two minutes, for the picture
        self.acc, self.accn = 0.0, 0

    def chunk(self, x):
        p = self.p
        n0, n = self.n, len(x)
        if self.line is None:
            self.line = np.zeros((SIZE, 2), np.float32)
        xs = x if x.shape[1] == 2 else np.repeat(x, 2, axis=1)
        self.acc += float((xs * xs).sum()) / 2
        self.accn += n
        if self.accn >= SR:                                # a second's level for the picture
            self.hist = (self.hist + [math.sqrt(self.acc / self.accn)])[-int(LONGEST):]
            self.acc, self.accn = 0.0, 0
        d = int(round(float(p.get("time", 20.0)) * SR))
        idx = np.arange(n0, n0 + n)
        y = self.line[(idx - d) % SIZE].astype(np.float64)   # what went in Time ago (zeros before the line has filled)
        for c in range(2):
            y[:, c], self.zl[c] = sosfilt(_lp(float(p.get("tone", 3000.0))), y[:, c], zi=self.zl[c])
        w = float(p.get("width", 1.0))
        mid = y.mean(axis=1, keepdims=True)
        y = mid + (y - mid) * w
        self.line[idx % SIZE] = (xs + float(p.get("feedback", 0.0)) * y).astype(np.float32)
        self.level = float(np.sqrt(np.mean(y * y))) if n else self.level
        return self.out(x, y, p.get("mix", 0.5), p.get("level", -8.0))


def reading(f: Memory) -> Dict[str, Any]:
    """The readout, and for the card's picture: the model's level a second over the line's length, newest last."""
    top = max(f.hist) if f.hist else 0.0
    return {"notes": [f"{float(f.p.get('time', 20.0)):.0f} s ago"],
            "pic": {"env": [round(v / top, 3) for v in f.hist] if top > 1e-9 else [], "span": LONGEST}}


INS_TYPES_NEW = {"memory": {"label": "Memory", "params": PARAMS}}
INS_CLASSES_NEW = {"memory": Memory}
INS_JUMPS_NEW = {"memory": {"time"}}

fx._register_ins(sys.modules[__name__])
