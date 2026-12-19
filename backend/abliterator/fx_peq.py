# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
EQ 8 (type "peq", a parametric EQ): eight bands, each switched on or off, with a type (low cut 48 or 12 dB an octave, low shelf, bell,
notch, high shelf, high cut 12 or 48 dB), a frequency, a gain and a Q; Scale multiplies every band's gain (100% as
set, 0% flat, 200% doubled); Gain sets the output. The bands are RBJ biquads (postfx._biquad); a 48 dB cut is four
Butterworth sections (eighth order), and a 12 dB cut one section whose Q is the band's. Every band keeps four
sections, pass-throughs where it needs fewer or is off, so the filter's state carries across a change.

It also measures what it puts out, for the page to draw behind its curve: the spectrum of the output in 96 log-spaced
bands from 20 Hz to 20 kHz, in dB, smoothed over about a third of a second (readings, as "spec").
"""
from __future__ import annotations

import sys
from typing import Any, Dict, List

import numpy as np

from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)

KINDS = ["Low cut 48", "Low cut 12", "Low shelf", "Bell", "Notch", "High shelf", "High cut 12", "High cut 48"]
BW8 = (0.5098, 0.6013, 0.9000, 2.5629)          # the Qs of an eighth-order Butterworth, as four sections
FLAT = np.array([1.0, 0, 0, 1.0, 0, 0])
# the bands as they start: a gentle low cut on, three bells and a high shelf at 0 dB on, the rest off
START = [(1, 0, 30.0, 0.71), (1, 3, 120.0, 0.71), (1, 3, 1000.0, 0.71), (1, 5, 6000.0, 0.71),
         (0, 3, 300.0, 0.71), (0, 3, 2500.0, 0.71), (0, 3, 9000.0, 0.71), (0, 6, 18000.0, 0.71)]

PARAMS: List[tuple] = []
for i, (on, kind, f, q) in enumerate(START, 1):
    PARAMS += [(f"b{i}on", f"Band {i}", 0.0, 1.0, float(on), "toggle", ""),
               (f"b{i}type", f"Band {i} type", 0.0, 7.0, float(kind), "choice:" + ",".join(KINDS), ""),
               (f"b{i}freq", f"Band {i} freq", 20.0, 20000.0, f, "log", "Hz"),
               (f"b{i}gain", f"Band {i} gain", -15.0, 15.0, 0.0, "lin", "dB"),
               (f"b{i}q", f"Band {i} Q", 0.1, 18.0, q, "log", "")]
PARAMS += [("scale", "Scale", 0.0, 200.0, 100.0, "int", "%"), ("gain", "Gain", -24.0, 12.0, 0.0, "lin", "dB")]

SPEC_BANDS = 96
SPEC_N = 4096


class ParamEQ(fx.Biquads):
    def __init__(self, ch):
        super().__init__(ch)
        self.buf = np.zeros(0)
        edges = 20.0 * 1000.0 ** (np.arange(SPEC_BANDS + 1) / SPEC_BANDS)
        bins = np.fft.rfftfreq(SPEC_N, 1 / fx.SR)
        self.lo = np.clip(np.searchsorted(bins, edges[:-1]), 1, len(bins) - 1)
        self.hi = np.maximum(self.lo + 1, np.clip(np.searchsorted(bins, edges[1:]), 1, len(bins)))
        self.win = np.hanning(SPEC_N)
        self.spec = np.full(SPEC_BANDS, -120.0)

    def band(self, i: int) -> List[np.ndarray]:
        p = self.p
        if not int(p.get(f"b{i}on", 0)):
            return [FLAT] * 4
        kind = KINDS[int(p.get(f"b{i}type", 3))]
        f, q = float(p.get(f"b{i}freq", 1000.0)), float(p.get(f"b{i}q", 0.71))
        g = float(p.get(f"b{i}gain", 0.0)) * float(p.get("scale", 100.0)) / 100.0
        if kind in ("Low cut 48", "High cut 48"):
            return [fx._biquad("hp" if kind.startswith("Low") else "lp", f, bq) for bq in BW8]
        if kind == "Low cut 12":
            one = fx._biquad("hp", f, q)
        elif kind == "High cut 12":
            one = fx._biquad("lp", f, q)
        elif kind == "Low shelf":
            one = fx._biquad("lowshelf", f, q, g)
        elif kind == "High shelf":
            one = fx._biquad("highshelf", f, q, g)
        elif kind == "Notch":
            one = notch(f, q)
        else:
            one = fx._biquad("peak", f, q, g)
        return [one, FLAT, FLAT, FLAT]

    def design(self) -> np.ndarray:
        return np.stack([s for i in range(1, 9) for s in self.band(i)])

    def chunk(self, x):
        y = super().chunk(x) * (10 ** (float(self.p.get("gain", 0.0)) / 20))
        self.buf = np.concatenate([self.buf, y.mean(axis=1)])[-SPEC_N * 2:]
        while len(self.buf) >= SPEC_N:                                # a reading every SPEC_N samples heard (85 ms)
            seg, self.buf = self.buf[:SPEC_N], self.buf[SPEC_N:]
            P = np.abs(np.fft.rfft(seg * self.win)) ** 2 * 4 / self.win.sum() ** 2
            c = np.concatenate([[0.0], np.cumsum(P)])
            db = 10 * np.log10((c[self.hi] - c[self.lo]) / (self.hi - self.lo) + 1e-14)
            self.spec = np.maximum(db, self.spec * 0.75 + db * 0.25)    # quick to rise, a third of a second to fall
        return y


def notch(f: float, q: float) -> np.ndarray:
    """An RBJ notch: zero gain at f, as wide as q allows."""
    import math
    w = 2 * math.pi * min(f, fx.SR / 2 * 0.98) / fx.SR
    cw, al = math.cos(w), math.sin(w) / (2 * q)
    b = [1.0, -2 * cw, 1.0]
    a = [1 + al, -2 * cw, 1 - al]
    return np.array([b[0] / a[0], b[1] / a[0], b[2] / a[0], 1.0, a[1] / a[0], a[2] / a[0]])


def reading(f: ParamEQ) -> Dict[str, Any]:
    return {"spec": [round(float(v), 1) for v in f.spec]}


TYPES_NEW = {"peq": {"label": "EQ 8", "params": PARAMS}}
CLASSES_NEW = {"peq": ParamEQ}
JUMPS_NEW = {"peq": {f"b{i}type" for i in range(1, 9)} | {f"b{i}on" for i in range(1, 9)}}

fx._register(sys.modules[__name__])
