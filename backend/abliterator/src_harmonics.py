# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Harmonics (type "harmonics" in the Sources row): an additive voice on the notes the model plays.

It takes its notes as Oscillators does (fx_synth.Synth, whose note reading, voices, Glide, Hold, Follow and Mix it
keeps): a chord of up to four voices, the root, the root and a fifth, the root and an octave, or one note at Hz. Each
voice is built from Count sine harmonics. Tilt sets their levels in dB an octave (−6 is the 1/n of a saw); Even takes
the even harmonics from silent (Even 0: odd harmonics only, hollow, as a clarinet's) to full (Even 1); Stretch moves
harmonic k to k^Stretch times the fundamental, so above 1 they spread like a bell's and below 1 they crowd together.
Shimmer sets each harmonic's level drifting on its own smooth random line, a point every three seconds, by up to that
share. Odd and even harmonics are placed left and right as far as Width says. Harmonics above 0.45 of the sample rate
are left out, and the voice is kept at the same loudness whatever Count, Tilt and Even are. Every control is set at
fixed 5 ms windows from the first sample, so the output is the same at any block size. Mix and Level as on Oscillators.
"""
from __future__ import annotations

import math
import sys
from typing import Any, Dict, List

import numpy as np

from . import fx_synth
from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)

SR = fx.SR
SEG = fx_synth.SEG
MAXH = 16
POINT_S = 3.0                    # Shimmer's lines: a point every three seconds
TABLE = 4096                     # points kept per harmonic, drawn once; a line repeats after about three hours

PARAMS: List[tuple] = [
    ("notes", "Notes", 0.0, len(fx_synth.NOTES) - 1.0, 0.0, "choice:" + ",".join(fx_synth.NOTES), ""),
    ("hz", "Hz", 20.0, 2000.0, 110.0, "log", "Hz"),
    ("voices", "Voices", 1.0, 4.0, 3.0, "int", ""),
    ("octave", "Octave", -2.0, 2.0, 0.0, "int", ""),
    ("glide", "Glide", 10.0, 20000.0, 1500.0, "log", "ms"),
    ("hold", "Hold", 40.0, 20000.0, 2000.0, "log", "ms"),
    ("width", "Width", 0.0, 1.0, 0.6, "lin", ""),
    ("level", "Level", -36.0, 6.0, -12.0, "lin", "dB"),
    ("count", "Count", 1.0, float(MAXH), 12.0, "int", ""),
    ("tilt", "Tilt", -18.0, 6.0, -6.0, "lin", "dB"),
    ("even", "Even", 0.0, 1.0, 1.0, "lin", ""),
    ("stretch", "Stretch", 0.8, 1.3, 1.0, "lin", ""),
    ("shimmer", "Shimmer", 0.0, 1.0, 0.3, "lin", ""),
    ("follow", "Follow", 0.0, 1.0, 0.5, "lin", ""),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]

_table = np.random.default_rng(20261204).uniform(-1.0, 1.0, (MAXH, TABLE))


class Harmonics(fx_synth.Synth):
    def __init__(self, ch):
        super().__init__(ch)
        self.hph = np.zeros((4, MAXH))                    # each voice's harmonics' phases, radians
        self.sh = self.sh0 = None                         # Shimmer's gain for each harmonic, at this window and the last

    def set(self, p: Dict[str, float]):
        super().set({"swell": 300.0, "cutoff": 18000.0, "reso": 0.0, **p})   # the parts of Oscillators' controls it does not show

    def _shimmer(self, t: float) -> np.ndarray:
        x = t / POINT_S
        j = int(math.floor(x))
        u = x - j
        s = u * u * (3 - 2 * u)
        v = _table[:, j % TABLE] + (_table[:, (j + 1) % TABLE] - _table[:, j % TABLE]) * s
        return 1.0 + float(self.p.get("shimmer", 0.3)) * v

    def _start(self):
        super()._start()
        sh = self._shimmer(self.n / SR)
        self.sh0, self.sh = (sh if self.sh is None else self.sh), sh

    def _piece(self, x: np.ndarray, o: int) -> np.ndarray:
        n = len(x)
        p = self.p
        mono = x.mean(axis=1)
        self.buf = np.concatenate([self.buf[n:], mono])
        self.sq += float(np.sum(mono ** 2))
        self.seen += n
        r = np.arange(o + 1, o + n + 1) / SEG
        K = int(min(MAXH, max(1, round(float(p.get("count", 12))))))
        k = np.arange(1, K + 1, dtype=np.float64)
        fv = 2 ** (self.lf0[:, None] + (self.lf - self.lf0)[:, None] * r[None])          # (4, n) fundamentals, Hz
        fk = fv[:, None, :] * (k ** float(p.get("stretch", 1.0)))[None, :, None]         # (4, K, n)
        ph = self.hph[:, :K, None] + np.cumsum(2 * np.pi * fk / SR, axis=2)
        self.hph[:, :K] = ph[:, :, -1] % (2 * np.pi)
        amp = 10 ** (float(p.get("tilt", -6.0)) * np.log2(k) / 20)
        amp = amp * np.where(k % 2 == 0, float(p.get("even", 1.0)), 1.0)
        amp = amp / math.sqrt(max(1e-9, float((amp ** 2).sum())))                        # the same loudness whatever the shape
        sh = self.sh0[:K, None] + (self.sh[:K] - self.sh0[:K])[:, None] * r[None]       # (K, n)
        vgain = self.vg0[:, None] + (self.vg - self.vg0)[:, None] * r[None]              # (4, n)
        s = np.sin(ph) * (amp[None, :, None] * sh[None]) * (fk < SR * 0.45) * vgain[:, None, :]
        w = float(p.get("width", 0.6))
        side = np.where(k % 2 == 1, -1.0, 1.0) * w                                       # odd harmonics left, even right
        wl, wr = np.sqrt((1 - side) / 2) * math.sqrt(2), np.sqrt((1 + side) / 2) * math.sqrt(2)
        live = max(1.0, float(self.vt.sum()))
        L = np.einsum("vkn,k->n", s, wl) / math.sqrt(live)
        R = np.einsum("vkn,k->n", s, wr) / math.sqrt(live)
        y = np.stack([L, R], axis=1) * 0.5 * (self.amp0 + (self.amp - self.amp0) * r)[:, None]
        if x.shape[1] == 1:
            y = y.mean(axis=1, keepdims=True)
        gm = (self.gm0 + (self.gm - self.gm0) * r)[:, None]
        gs = (self.gs0 + (self.gs - self.gs0) * r)[:, None]
        return x * gm + y * gs


reading = fx_synth.reading

INS_TYPES_NEW = {"harmonics": {"label": "Harmonics", "params": PARAMS}}
INS_CLASSES_NEW = {"harmonics": Harmonics}
INS_JUMPS_NEW = {"harmonics": {"notes", "voices", "octave"}}

fx._register_ins(sys.modules[__name__])
