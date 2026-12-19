# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Partials (type "partials" in the Sources row): additive resynthesis of the model, its strongest partials played back
as sines that glide.

Every 40 ms (counted from the first sample) the spectrum of the model's last 160 ms is taken (a Hann window, 40 Hz to
8 kHz) and smoothed over Hold; its Count strongest peaks, each placed between bins by fitting a parabola, become the
partials, each with a level against the strongest. A peak within a semitone of a partial already sounding continues
it, gliding there over Glide; a partial with no peak fades out over Glide and a new peak fades in on a free sine.
Shift transposes them all by semitones and Stretch spreads them about the lowest (a partial f above the lowest f0 goes
to f0 · (f / f0)^Stretch), so the model's harmonics can be pulled apart or pressed together. They are spread across
the stereo field in turn as far as Spread allows, and the model's loudness sets their level as far as Follow says.
Every control is set at fixed 5 ms windows from the first sample, so the output is the same at any block size. Mix
and Level as on Oscillators.
"""
from __future__ import annotations

import math
import sys
from typing import Any, Dict, List

import numpy as np

from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)
from . import src_common as sc

SR = fx.SR
SEG = sc.WINDOW
HOP, WIN = sc.HOP, sc.WIN
SLOTS = 32
LO, HI = 40.0, 8000.0

PARAMS: List[tuple] = [
    ("count", "Count", 4.0, 32.0, 12.0, "int", ""),
    ("hold", "Hold", 40.0, 20000.0, 2000.0, "log", "ms"),
    ("glide", "Glide", 10.0, 20000.0, 1500.0, "log", "ms"),
    ("shift", "Shift", -24.0, 24.0, 0.0, "int", "st"),
    ("stretch", "Stretch", 0.5, 2.0, 1.0, "lin", ""),
    ("spread", "Spread", 0.0, 1.0, 0.6, "lin", ""),
    ("follow", "Follow", 0.0, 1.0, 0.5, "lin", ""),
    ("level", "Level", -36.0, 6.0, -10.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]


class Partials(fx.Effect):
    def __init__(self, ch):
        super().__init__(ch)
        self.buf = np.zeros(WIN)
        self.win = np.hanning(WIN)
        f = np.fft.rfftfreq(WIN, 1 / SR)
        self.band = np.nonzero((f >= LO) & (f <= HI))[0]
        self.spec = np.zeros(len(self.band))
        self.lf = np.full(SLOTS, math.log2(220.0))       # each sine's frequency (log2 Hz, before Shift and Stretch)
        self.tf = self.lf.copy()
        self.ag = np.zeros(SLOTS)                        # each sine's level now and its target
        self.at = np.zeros(SLOTS)
        self.lf0, self.ag0 = self.lf.copy(), self.ag.copy()
        self.ph = np.zeros(SLOTS)
        self.loud = sc.Loudness(0.3)
        self.e = self.e0 = 0.0
        self.out = sc.MixOut()
        pan = np.linspace(-1, 1, SLOTS) * np.where(np.arange(SLOTS) % 2, 1, -1)   # in turn, left and right
        self.pan = pan

    def _read(self):
        m = np.abs(np.fft.rfft(self.buf * self.win))[self.band]
        a = math.exp(-HOP / (max(0.04, self.p.get("hold", 2000.0) / 1000) * SR))
        self.spec = a * self.spec + (1 - a) * m
        S = self.spec
        if S.max() < 1e-4:
            self.at[:] = 0.0
            return
        k = np.nonzero((S[1:-1] > S[:-2]) & (S[1:-1] >= S[2:]))[0] + 1
        if not len(k):
            self.at[:] = 0.0
            return
        n = int(self.p.get("count", 12))
        top = k[np.argsort(-S[k])][:n]
        top = top[S[top] > 0.01 * S[top[0]]]
        al, be, ga = np.log(S[top - 1] + 1e-12), np.log(S[top] + 1e-12), np.log(S[top + 1] + 1e-12)
        off = 0.5 * (al - ga) / np.where(np.abs(al - 2 * be + ga) > 1e-12, al - 2 * be + ga, 1e-12)
        freqs = (self.band[top] + np.clip(off, -0.5, 0.5)) * SR / WIN
        amps = S[top] / S[top].max()
        free = list(np.argsort(self.ag))                 # quietest first
        taken = set()
        new_at = np.zeros(SLOTS)
        for f, amp in zip(np.log2(freqs), amps):         # strongest first: continue the nearest sounding sine within a semitone
            live = [j for j in range(SLOTS) if j not in taken and (self.at[j] > 0 or self.ag[j] > 1e-3)]
            j = min(live, key=lambda j: abs(self.tf[j] - f), default=None)
            if j is None or abs(self.tf[j] - f) > 1 / 12:
                j = next((q for q in free if q not in taken and self.at[q] == 0 and self.ag[q] < 1e-3), None)
                if j is None:
                    continue
                self.lf[j] = f                           # a new sine starts on its note
            self.tf[j] = f
            new_at[j] = amp
            taken.add(j)
        self.at = new_at

    def _start(self, mono_rms: float):
        p = self.p
        if self.n % HOP == 0:
            self._read()
        glide = max(0.01, p.get("glide", 1500.0) / 1000)
        g = 1 - math.exp(-SEG / (glide * SR))
        self.lf0, self.ag0 = self.lf.copy(), self.ag.copy()
        self.lf = self.lf + (self.tf - self.lf) * g
        self.ag = self.ag + (self.at - self.ag) * g
        self.e0 = self.e
        self.e = float(sc.follow_gain(np.array([mono_rms]), p.get("follow", 0.5))[0])

    def _freqs(self, lf: np.ndarray) -> np.ndarray:
        p = self.p
        st = float(p.get("stretch", 1.0))
        live = self.ag > 1e-3
        base = lf[live].min() if live.any() else lf.min()
        return 2 ** (base + (lf - base) * st + float(p.get("shift", 0.0)) / 12)

    def _piece(self, x, o):
        n = len(x)
        r = np.arange(o + 1, o + n + 1) / SEG
        f0, f1 = self._freqs(self.lf0), self._freqs(self.lf)
        f = f0[:, None] + (f1 - f0)[:, None] * r[None]
        f = np.minimum(f, SR * 0.45)
        ph = self.ph[:, None] + np.cumsum(2 * np.pi * f / SR, axis=1)
        self.ph = ph[:, -1] % (2 * np.pi)
        amp = self.ag0[:, None] + (self.ag - self.ag0)[:, None] * r[None]
        v = np.sin(ph) * amp
        norm = 0.25 / math.sqrt(max(1.0, float((self.at ** 2).sum()), float((self.ag ** 2).sum())))
        sp = float(self.p.get("spread", 0.6)) * self.pan
        left, right = np.sqrt((1 - sp) / 2) * math.sqrt(2), np.sqrt((1 + sp) / 2) * math.sqrt(2)
        e = self.e0 + (self.e - self.e0) * r
        y = np.stack([(v * left[:, None]).sum(0), (v * right[:, None]).sum(0)], axis=1) * (norm * e)[:, None]
        return y

    def chunk(self, x):
        out = np.empty((len(x), 2))
        mono = x.mean(axis=1)
        loud = self.loud(mono)
        i, n0 = 0, self.n
        while i < len(x):                                # windows start on multiples of SEG counted from the first sample
            self.n = n0 + i
            o = self.n % SEG
            k = min(SEG - o, len(x) - i)
            if o == 0:
                self._start(float(loud[i]))
            self.buf = np.concatenate([self.buf, mono[i:i + k]])[-WIN:]
            out[i:i + k] = self._piece(x[i:i + k], o)
            i += k
        self.n = n0
        return self.out(x, out, self.p.get("mix", 0.5), self.p.get("level", -10.0))


PIC_BANDS = np.geomspace(40.0, 8000.0, 49)        # the picture's spectrum: 48 bands, 40 Hz to 8 kHz


def reading(f: Partials) -> Dict[str, Any]:
    """The readout, and for the card's picture: the model's spectrum as Partials reads it (48 bands, dB under its
    peak), and each sounding partial's frequency (after Shift and Stretch) and level."""
    on = int((f.at > 0).sum())
    out: Dict[str, Any] = {"active": on, "count": int(f.p.get("count", 12))}
    S = f.spec
    if S.max() > 1e-6:
        fb = np.fft.rfftfreq(WIN, 1 / SR)[f.band]
        bands = [float(S[(fb >= a) & (fb < b)].max()) if ((fb >= a) & (fb < b)).any() else 0.0 for a, b in zip(PIC_BANDS[:-1], PIC_BANDS[1:])]
        top = max(bands) or 1.0
        live = f.ag > 1e-3
        hz, lv = f._freqs(f.lf)[live], f.ag[live]
        out["pic"] = {"spec": [round(max(-60.0, 20 * np.log10(max(b, 1e-9) / top)), 1) for b in bands],
                      "parts": [[round(float(h), 1), round(float(l / (lv.max() or 1)), 3)] for h, l in zip(hz, lv)]}
    return out


INS_TYPES_NEW = {"partials": {"label": "Partials", "params": PARAMS}}
INS_CLASSES_NEW = {"partials": Partials}
INS_JUMPS_NEW: Dict[str, set] = {}

fx._register_ins(sys.modules[__name__])
