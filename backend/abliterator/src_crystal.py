# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Crystal (type "crystal" in the Sources row): texture in the top of the model's sound.

Glints: short bell-like tones scattered in time and across the stereo field, on the notes the model plays, high up.
Every 40 ms the pitch classes in the model's sound are read (a chroma from 65 Hz to 2.1 kHz, smoothed over Hold); the
classes within half of the strongest make the pool. Each 5 ms window (counted from the first sample) has a chance of a
glint, Density a second on average; each takes a class from the pool, in the octave from C5 (Octave 2) to C8 (5), a
sine with a quieter partial at 2.76 times its frequency (Bell), rising over 2 ms and dying away over Decay, placed in
the stereo field as far as Spread allows. The model's loudness, followed over 300 ms, sets their level as far as
Follow says. Which windows have a glint, and its pitch, level and place, are drawn from a generator seeded by the
window's number, so the same input gives the same glints at any block size.

Exciter: the model's own top end, high-passed at Freq, bent through a tanh at its own level (Amount) so that it makes
upper harmonics, and high-passed again at 1.5 times Freq so that mostly the new harmonics are added: sheen with no new
notes.

Mix sets the balance with the model as on Oscillators: at 0 the model alone, at 0.5 both at full, at 1 the crystal
alone. Every stage keeps its state from sample to sample.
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
MODES = ["Glints", "Exciter"]
WINDOW = 240                      # a glint can start in each 5 ms window
HOP, WIN = fx_synth.HOP, fx_synth.WIN
MAX_GLINTS = 48
ATTACK = 96                       # 2 ms
BELL = 2.76                       # the second partial's ratio, as a struck bar's
ENV_REF = fx_synth.ENV_REF
GTAU = 0.02

PARAMS: List[tuple] = [
    ("mode", "Mode", 0.0, len(MODES) - 1.0, 0.0, "choice:" + ",".join(MODES), ""),
    ("octave", "Octave", 2.0, 5.0, 4.0, "int", ""),
    ("density", "Density", 0.2, 20.0, 3.0, "log", "/s"),
    ("decay", "Decay", 20.0, 3000.0, 400.0, "log", "ms"),
    ("bell", "Bell", 0.0, 1.0, 0.3, "lin", ""),
    ("spread", "Spread", 0.0, 1.0, 0.7, "lin", ""),
    ("hold", "Hold", 40.0, 20000.0, 1000.0, "log", "ms"),
    ("follow", "Follow", 0.0, 1.0, 0.5, "lin", ""),
    ("freq", "Freq", 2000.0, 10000.0, 4000.0, "log", "Hz"),
    ("amount", "Amount", 0.0, 24.0, 12.0, "lin", "dB"),
    ("level", "Level", -36.0, 6.0, -12.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]

_sos: Dict[tuple, np.ndarray] = {}


def _hp(hz: float) -> np.ndarray:
    key = round(hz)
    s = _sos.get(key)
    if s is None:
        s = butter(2, min(hz, SR * 0.45), "highpass", fs=SR, output="sos")
        if len(_sos) > 2000:
            _sos.clear()
        _sos[key] = s
    return s


class Crystal(fx.Effect):
    def __init__(self, ch):
        super().__init__(ch)
        self.buf = np.zeros(WIN)
        self.chroma = np.zeros(12)
        self.pool: List[int] = []
        self.glints: List[tuple] = []                     # (start sample, Hz, amplitude, left, right, decay samples)
        self.ze = np.zeros(1)                             # the model's loudness (a one-pole on its square)
        self.z1 = np.zeros((1, 2, 2))                     # Exciter: the first high-pass, per channel
        self.z2 = np.zeros((1, 2, 2))                     # and the second
        self.za = np.zeros((1, 2))                        # the top's own level, per channel
        self.gm = self.gs = None
        self.flashes: List[tuple] = []                    # (pan, amplitude) of the glints started since the page last read
        w = np.hanning(WIN)
        self.win = w
        f = np.fft.rfftfreq(WIN, 1 / SR)
        band = (f >= 65) & (f <= 2100)
        self.bins = np.nonzero(band)[0]
        self.pc_of = (np.round(12 * np.log2(f[band] / 440.0)).astype(int) + 69) % 12

    # ---------------------------------------------------------------- Glints
    def _read(self):
        m = np.abs(np.fft.rfft(self.buf * self.win))[self.bins]
        if m.sum() < 1e-3:
            self.pool = []
            return
        c = np.bincount(self.pc_of, weights=m, minlength=12)
        c /= c.max()
        a = math.exp(-HOP / (max(0.04, self.p.get("hold", 1000.0) / 1000) * SR))
        self.chroma = a * self.chroma + (1 - a) * c
        top = self.chroma.max()
        self.pool = [int(q) for q in np.argsort(-self.chroma) if self.chroma[q] >= 0.5 * top][:4] if top > 0 else []

    def _spawn(self, w: int, loud: float):
        """Window w's glint, if it has one, from a generator seeded by w."""
        p = self.p
        rng = np.random.default_rng(w)
        if not self.pool or rng.random() >= float(p.get("density", 3.0)) * WINDOW / SR:
            return
        q = self.pool[int(rng.integers(len(self.pool)))]
        midi = fx_synth.BASE_MIDI + 12 * int(p.get("octave", 4)) + q
        hz = 440.0 * 2 ** ((midi - 69) / 12)
        if hz * BELL > SR * 0.45:
            hz = hz / 2                                   # keep the bell partial under Nyquist
        follow = float(p.get("follow", 0.5))
        amp = 0.3 * (0.4 + 0.6 * rng.random()) * ((1 - follow) + follow * min(1.0, loud / ENV_REF))
        pan = (rng.random() * 2 - 1) * float(p.get("spread", 0.7))
        left, right = math.cos((pan + 1) * math.pi / 4) * math.sqrt(2), math.sin((pan + 1) * math.pi / 4) * math.sqrt(2)
        t0 = w * WINDOW + int(rng.integers(WINDOW))
        self.glints.append((t0, hz, amp, left, right, max(1.0, p.get("decay", 400.0) / 1000 * SR)))
        if len(self.flashes) < 64:
            self.flashes.append((round(pan, 2), round(amp / 0.3, 2)))
        if len(self.glints) > MAX_GLINTS:
            self.glints.pop(0)

    def _glints(self, x: np.ndarray) -> np.ndarray:
        n0, n = self.n, len(x)
        mono = x.mean(axis=1)
        a = math.exp(-1.0 / (0.3 * SR))
        e2, self.ze = lfilter([1 - a], [1, -a], mono * mono, zi=self.ze)
        loud = np.sqrt(np.maximum(e2, 0.0))
        # the readings at each 40 ms and the windows' glints, in sample order
        i = 0
        for t in range(n0 + (-n0) % WINDOW, n0 + n, WINDOW):
            k = t - n0
            if t % HOP == 0:
                self.buf = np.concatenate([self.buf, mono[i:k]])[-WIN:]
                i = k
                self._read()
            self._spawn(t // WINDOW, float(loud[k]))
        self.buf = np.concatenate([self.buf, mono[i:]])[-WIN:]
        y = np.zeros((n, 2))
        t = np.arange(n0, n0 + n)
        b = float(self.p.get("bell", 0.3))
        keep = []
        for g in self.glints:
            t0, hz, amp, left, right, dec = g
            if t0 >= n0 + n:
                keep.append(g)
                continue
            s = t - t0
            on = s >= 0
            if not on.any():
                keep.append(g)
                continue
            ss = s[on].astype(np.float64)
            env = amp * np.exp(-ss / dec) * np.minimum(1.0, ss / ATTACK)
            ph = 2 * np.pi * hz * ss / SR
            v = env * (np.sin(ph) + b * 0.5 * np.exp(-ss / (dec * 0.4)) * np.sin(BELL * ph))
            y[on, 0] += v * left
            y[on, 1] += v * right
            if ss[-1] < dec * 9.3:                        # until it has died away by 80 dB
                keep.append(g)
        self.glints = keep
        return y

    # ---------------------------------------------------------------- Exciter
    def _exciter(self, x: np.ndarray) -> np.ndarray:
        p = self.p
        f = float(p.get("freq", 4000.0))
        st = np.zeros((len(x), 2))
        xs = x if x.shape[1] == 2 else np.repeat(x, 2, axis=1)
        for c in range(2):
            h, self.z1[:, c] = sosfilt(_hp(f), xs[:, c], zi=self.z1[:, c])
            aa = math.exp(-1.0 / (0.05 * SR))
            amp, self.za[:, c] = lfilter([1 - aa], [1, -aa], np.abs(h), zi=self.za[:, c])
            k = 10 ** (p.get("amount", 12.0) / 20)
            ref = np.maximum(amp * 1.6, 1e-6)
            s = np.tanh(k * h / ref) / math.tanh(k) * ref if k > 1.0001 else h
            st[:, c], self.z2[:, c] = sosfilt(_hp(f * 1.5), s, zi=self.z2[:, c])
        return st

    def chunk(self, x):
        p = self.p
        y = self._exciter(x) if MODES[int(p.get("mode", 0))] == "Exciter" else self._glints(x)
        if x.shape[1] == 1:
            y = y.mean(axis=1, keepdims=True)
        m = min(1.0, max(0.0, float(p.get("mix", 0.5))))
        tm, ts = min(1.0, 2 * (1 - m)), min(1.0, 2 * m) * 10 ** (p.get("level", -12.0) / 20)
        if self.gm is None:
            self.gm, self.gs = tm, ts
        d = np.exp(-np.arange(1, len(x) + 1) / (GTAU * SR))
        gm = tm + (self.gm - tm) * d
        gs = ts + (self.gs - ts) * d
        self.gm, self.gs = float(gm[-1]), float(gs[-1])
        return x * gm[:, None] + y * gs[:, None]


def reading(f: Crystal) -> Dict[str, Any]:
    """The notes the glints are drawn from, and the glints started since last read (where each sits, -1 left to 1
    right, and how loud, 0 to 1), for the card's three lights; reading clears them."""
    flashes, f.flashes = f.flashes, []
    if MODES[int(f.p.get("mode", 0))] == "Exciter":
        return {"notes": [], "glints": [], "mode": "Exciter"}
    return {"notes": [fx_synth.NAMES[q] for q in f.pool], "glints": flashes, "mode": "Glints"}


INS_TYPES_NEW = {"crystal": {"label": "Crystal", "params": PARAMS}}
INS_CLASSES_NEW = {"crystal": Crystal}
INS_JUMPS_NEW = {"crystal": {"mode", "octave"}}

fx._register_ins(sys.modules[__name__])
