# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Sub (type "sub" in the Sources row): a sub-bass under the model's sound, an octave or two below its bass.

Follow: a subharmonic synthesiser, as the dbx 120 made one. The model's bass is taken out (a high-pass at 30 Hz and a
four-pole low-pass at Band) and each upward zero crossing of it counted; the count's parity is a square wave at half
the bass's frequency (Octave -1), or a quarter of it from every second crossing (Octave -2). The square is scaled by
the bass's own level, followed over Swell, so the sub comes and goes with the bass, and rounded towards a sine by a
four-pole low-pass that Smooth moves from 160 Hz down to 53 Hz. It tracks the bass line note for note, with no pitch
reading and so no delay.

Root: a sine on the root note the model plays (Oscillators' note reading, in Root mode), from C1 (Octave -2) or C2
(Octave -1), gliding over Glide and changing over Hold; the model's loudness, followed over Swell, sets its level as
far as Follow says.

Either way, Drive then bends the sub through a tanh at its own level, adding the upper harmonics that make a sub heard
on small speakers, and Mix sets the balance with the model as on Oscillators: at 0 the model alone, at 0.5 both at
full, at 1 the sub alone. The sub is mono. Every stage keeps its state from sample to sample, so the output is the same
at any block size.
"""
from __future__ import annotations

import math
import sys
from typing import Any, Dict, List

import numpy as np
from scipy.signal import butter, lfilter, sosfilt

from . import fx_synth
from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)

SR = fx.SR
MODES = ["Follow", "Root"]
FLOOR = 1e-4                      # below this bass level a crossing is not counted, so noise does not make a sub
GTAU = 0.02                       # Mix and Level move over 20 ms

PARAMS: List[tuple] = [
    ("mode", "Mode", 0.0, len(MODES) - 1.0, 0.0, "choice:" + ",".join(MODES), ""),
    ("octave", "Octave", -2.0, -1.0, -1.0, "int", ""),
    ("band", "Band", 60.0, 250.0, 120.0, "log", "Hz"),
    ("smooth", "Smooth", 0.0, 1.0, 0.5, "lin", ""),
    ("drive", "Drive", 0.0, 24.0, 3.0, "lin", "dB"),
    ("swell", "Swell", 5.0, 3000.0, 60.0, "log", "ms"),
    ("follow", "Follow", 0.0, 1.0, 1.0, "lin", ""),
    ("glide", "Glide", 10.0, 20000.0, 300.0, "log", "ms"),
    ("hold", "Hold", 40.0, 20000.0, 1000.0, "log", "ms"),
    ("level", "Level", -36.0, 6.0, -6.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]

_sos: Dict[tuple, np.ndarray] = {}


def _design(kind: str, hz: float) -> np.ndarray:
    key = (kind, round(hz, 1))
    s = _sos.get(key)
    if s is None:
        if kind == "band":                                        # 30 Hz high-pass (2 poles) and a 4-pole low-pass at Band
            s = np.vstack([butter(2, 30.0, "highpass", fs=SR, output="sos"), butter(4, hz, "lowpass", fs=SR, output="sos")])
        else:
            s = butter(4, hz, "lowpass", fs=SR, output="sos")
        if len(_sos) > 2000:
            _sos.clear()
        _sos[key] = s
    return s


def smooth_hz(smooth: float) -> float:
    return 160.0 * 2 ** (-1.6 * min(1.0, max(0.0, smooth)))


class Sub(fx.Effect):
    def __init__(self, ch):
        super().__init__(ch)
        self.zb = np.zeros((3, 2))                                # the bass band's filter state
        self.zs = np.zeros((2, 2))                                # the smoothing low-pass's
        self.ze = np.zeros(1)                                     # the bass level's (a one-pole on its square)
        self.last, self.count = 0.0, 0                            # the last bass sample, and crossings counted
        self.za = np.zeros(1)                                     # the sub's own level, for Drive
        self.gm = self.gs = None                                  # the model's and the sub's gains, moving over GTAU
        self.rate = 0.0                                           # crossings a sample, for the readout
        self.env = 0.0
        self.root = fx_synth.Synth(ch)                            # Root mode's voice

    def _root(self, x: np.ndarray) -> np.ndarray:
        p = self.p
        self.root.set({"notes": 1, "voices": 1, "octave": int(p.get("octave", -1)), "wave": fx_synth.WAVES.index("Sine"),
                       "detune": 0.0, "glide": p.get("glide", 300.0), "hold": p.get("hold", 1000.0), "cutoff": 4000.0,
                       "reso": 0.0, "follow": p.get("follow", 1.0), "swell": p.get("swell", 60.0), "drive": 0.0,
                       "width": 0.0, "level": 0.0, "mix": 1.0, "hz": 55.0})
        return self.root.process(x)[:, 0] * 0.25                 # its level at full loudness, near the bass's own

    def _follow(self, mono: np.ndarray) -> np.ndarray:
        p = self.p
        band = float(p.get("band", 120.0))
        b, self.zb = sosfilt(_design("band", band), mono, zi=self.zb)
        a = math.exp(-1.0 / (max(0.005, p.get("swell", 60.0) / 1000) * SR))
        e2, self.ze = lfilter([1 - a], [1, -a], b * b, zi=self.ze)
        env = np.sqrt(np.maximum(e2, 0.0)) * math.sqrt(2)        # the bass's amplitude, as a sine's
        s = np.concatenate([[self.last], b])
        cross = (s[:-1] < 0) & (s[1:] >= 0) & (env > FLOOR)
        cnt = self.count + np.cumsum(cross)
        self.last, self.count = float(b[-1]), int(cnt[-1]) if len(cnt) else self.count
        k = (cnt // 2) if int(p.get("octave", -1)) == -2 else cnt
        sq = 1.0 - 2.0 * (k % 2)
        self.rate = 0.98 * self.rate + 0.02 * (cross.sum() / max(1, len(b)))
        self.env = float(env[-1]) if len(env) else self.env
        return sq * env * (math.pi / 4)                           # the square's fundamental at the bass's amplitude

    def chunk(self, x):
        p = self.p
        mono = x.mean(axis=1)
        if MODES[int(p.get("mode", 0))] == "Root":
            y = self._root(x)
            self.env = self.root.env
        else:
            y = self._follow(mono)
        y, self.zs = sosfilt(_design("smooth", smooth_hz(p.get("smooth", 0.5))), y, zi=self.zs)
        k = 10 ** (p.get("drive", 3.0) / 20)
        aa = math.exp(-1.0 / (0.05 * SR))
        amp, self.za = lfilter([1 - aa], [1, -aa], np.abs(y), zi=self.za)      # the sub's level over 50 ms
        if k > 1.0001:                                            # bent at its own level: the shape changes, the size does not
            ref = np.maximum(amp * 1.6, 1e-6)                     # about a sine's peak, from its mean level
            y = np.tanh(k * y / ref) / math.tanh(k) * ref
        m = min(1.0, max(0.0, float(p.get("mix", 0.5))))
        tm, ts = min(1.0, 2 * (1 - m)), min(1.0, 2 * m) * 10 ** (p.get("level", -6.0) / 20)
        if self.gm is None:
            self.gm, self.gs = tm, ts
        d = np.exp(-np.arange(1, len(x) + 1) / (GTAU * SR))
        gm = tm + (self.gm - tm) * d
        gs = ts + (self.gs - ts) * d
        self.gm, self.gs = float(gm[-1]), float(gs[-1])
        return x * gm[:, None] + (y * gs)[:, None]


def reading(f: Sub) -> Dict[str, Any]:
    p = f.p
    if MODES[int(p.get("mode", 0))] == "Root":
        notes = [f"{fx_synth.NAMES[q]}" for q in f.root.pcs[:1]]
        hz = 2 ** f.root.lf[0] if f.root.pcs else None
        return {"notes": notes + ([f"{hz:.0f} Hz"] if hz else [])}
    if f.env < FLOOR * 10 or f.rate <= 0:
        return {"notes": []}
    bass = f.rate * SR
    return {"notes": [f"{bass / (4 if int(p.get('octave', -1)) == -2 else 2):.0f} Hz"]}


INS_TYPES_NEW = {"sub": {"label": "Sub", "params": PARAMS}}
INS_CLASSES_NEW = {"sub": Sub}
INS_JUMPS_NEW = {"sub": {"mode", "octave"}}

fx._register_ins(sys.modules[__name__])
