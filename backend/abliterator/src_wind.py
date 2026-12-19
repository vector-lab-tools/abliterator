# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Wind (type "wind" in the Sources row): air and breath under the model, a noise through a resonant band-pass.

The noise runs from brown (Colour 0) through pink (0.5) to white (1), drawn per 5 ms window from a generator seeded by
the window's number, so it is the same at any block size; Width blends a second, independent noise into the right
channel. The band-pass (an RBJ biquad, 0 dB at its peak) sits on the root note the model plays (Root: its pitch class,
read every 40 ms and smoothed over 2 s, in the octave from C3 that Octave moves) or at Freq (Free); Resonance takes its
Q from 0.7 to 30, from a breath to a whistle. Drift moves its centre up to an octave either way and its level by up to
half, along a smooth random line whose points come Rate times a second. Its level is held steady by a gain that follows
its own loudness over half a second, and the model's loudness sets it as far as Follow says. Mix and Level as on
Oscillators. Every stage keeps its state from sample to sample.
"""
from __future__ import annotations

import math
import sys
from typing import Any, Dict, List

import numpy as np
from scipy.signal import lfilter

from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)
from . import src_common as sc

SR = fx.SR
MODES = ["Root", "Free"]
BASE_MIDI = 48
TARGET = 0.1                      # the noise's RMS before Level

PARAMS: List[tuple] = [
    ("mode", "Mode", 0.0, len(MODES) - 1.0, 0.0, "choice:" + ",".join(MODES), ""),
    ("octave", "Octave", 0.0, 4.0, 2.0, "int", ""),
    ("freq", "Freq", 100.0, 8000.0, 800.0, "log", "Hz"),
    ("colour", "Colour", 0.0, 1.0, 0.5, "lin", ""),
    ("reso", "Resonance", 0.0, 1.0, 0.5, "lin", ""),
    ("drift", "Drift", 0.0, 1.0, 0.4, "lin", ""),
    ("rate", "Rate", 0.01, 1.0, 0.08, "log", "Hz"),
    ("width", "Width", 0.0, 1.0, 0.8, "lin", ""),
    ("follow", "Follow", 0.0, 1.0, 0.3, "lin", ""),
    ("level", "Level", -36.0, 6.0, -12.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]

# Paul Kellet's pink filter (economy), as poles and zeros of one IIR, and a leaky integrator for brown
PINK_B = [0.049922035, -0.095993537, 0.050612699, -0.004408786]
PINK_A = [1.0, -2.494956002, 2.017265875, -0.522189400]
BROWN_A = 0.995


def _norm() -> tuple:
    w = np.random.default_rng(0).standard_normal(SR * 4)
    p = lfilter(PINK_B, PINK_A, w)
    b = lfilter([1 - BROWN_A], [1, -BROWN_A], w)
    return 1.0 / np.std(p[SR:]), 1.0 / np.std(b[SR:])


PINK_G, BROWN_G = _norm()


def _bandpass(fc: float, q: float):
    w = 2 * math.pi * min(fc, SR * 0.45) / SR
    al = math.sin(w) / (2 * q)
    a0 = 1 + al
    return np.array([al, 0.0, -al]) / a0, np.array([1.0, -2 * math.cos(w) / a0, (1 - al) / a0])


def _drift(t: float, rate: float, stream: int) -> float:
    """A smooth random line, -1 to 1, with a point every 1/rate seconds, by absolute time t (seconds)."""
    x = t * rate
    j = math.floor(x)
    u = x - j
    v0 = float(np.random.default_rng((j, stream)).uniform(-1, 1))
    v1 = float(np.random.default_rng((j + 1, stream)).uniform(-1, 1))
    s = u * u * (3 - 2 * u)
    return v0 + (v1 - v0) * s


class Wind(fx.Effect):
    def __init__(self, ch):
        super().__init__(ch)
        self.notes = sc.Notes()
        self.loud = sc.Loudness(0.3)
        self.out = sc.MixOut()
        self.zp = np.zeros((2, 3))                        # pink filter state, per channel
        self.zb = np.zeros((2, 1))                        # brown
        self.zf = np.zeros((2, 2))                        # band-pass
        self.za = np.zeros(1)                             # its own loudness, for the steady gain
        self.centre = 0.0
        self.seeded = False

    def chunk(self, x):
        """The filter's centre and the drift are set at each 5 ms window counted from the first sample, so the output
        is the same at any block size."""
        out = np.empty_like(x)
        i, n0 = 0, self.n
        while i < len(x):
            t = n0 + i
            k = min(sc.WINDOW - t % sc.WINDOW, len(x) - i)
            out[i:i + k] = self._piece(x[i:i + k], t)
            i += k
        return out

    def _piece(self, x, n0):
        p = self.p
        n = len(x)
        mono = x.mean(axis=1)
        self.notes.feed(mono, n0, 2.0)
        loud = self.loud(mono)
        c = float(p.get("colour", 0.5))
        wd = float(p.get("width", 0.8))
        if MODES[int(p.get("mode", 0))] == "Root" and self.notes.root() is not None:
            midi = BASE_MIDI + 12 * int(p.get("octave", 2)) + self.notes.root()
            fc = 440.0 * 2 ** ((midi - 69) / 12)
        else:
            fc = float(p.get("freq", 800.0))
        t = (n0 - n0 % sc.WINDOW) / SR                    # the window's start
        dr = float(p.get("drift", 0.4))
        rate = float(p.get("rate", 0.08))
        fc *= 2 ** (dr * _drift(t, rate, 1))
        lv = 1.0 + 0.5 * dr * _drift(t, rate, 2)
        q = 0.7 * (30 / 0.7) ** float(p.get("reso", 0.5))
        self.centre = fc
        b, a = _bandpass(fc, q)
        ys = []
        for ch, stream in ((0, 11), (1, 12)):
            w = sc.noise(n0, n, stream)
            if ch == 1:
                w = math.cos(wd * math.pi / 2) * sc.noise(n0, n, 11) + math.sin(wd * math.pi / 2) * w
            pk, self.zp[ch] = lfilter(PINK_B, PINK_A, w, zi=self.zp[ch])
            br, self.zb[ch] = lfilter([1 - BROWN_A], [1, -BROWN_A], w, zi=self.zb[ch])
            pk, br = pk * PINK_G, br * BROWN_G
            col = br + (pk - br) * (c / 0.5) if c <= 0.5 else pk + (w - pk) * ((c - 0.5) / 0.5)
            y, self.zf[ch] = lfilter(b, a, col, zi=self.zf[ch])
            ys.append(y)
        y = np.stack(ys, axis=1)
        aa = math.exp(-1.0 / (0.5 * SR))
        if not self.seeded:                               # the steady gain starts from the first window's own level, not from nothing
            self.za[:] = max(float(np.mean(y * y)), 1e-12) * aa
            self.seeded = True
        e2, self.za = lfilter([1 - aa], [1, -aa], (y * y).mean(axis=1), zi=self.za)
        g = np.minimum(TARGET / np.sqrt(np.maximum(e2, 1e-12)), 1000.0)
        y = y * (g * lv * sc.follow_gain(loud, p.get("follow", 0.3)))[:, None]
        return self.out(x, y, p.get("mix", 0.5), p.get("level", -12.0))


def reading(f: Wind) -> Dict[str, Any]:
    q = f.notes.root()
    return {"notes": ([sc.NAMES[q]] if q is not None and MODES[int(f.p.get("mode", 0))] == "Root" else []) + [f"{f.centre:.0f} Hz"],
            "pic": {"centre": round(float(f.centre), 1), "q": round(0.7 * (30 / 0.7) ** float(f.p.get("reso", 0.5)), 2),
                    "colour": float(f.p.get("colour", 0.5)), "note": sc.NAMES[q] if q is not None else None}}


INS_TYPES_NEW = {"wind": {"label": "Wind", "params": PARAMS}}
INS_CLASSES_NEW = {"wind": Wind}
INS_JUMPS_NEW = {"wind": {"mode"}}

fx._register_ins(sys.modules[__name__])
