# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Strings (type "strings" in the Sources row): an orchestral string section backing the model.

It reads the model's chord as Oscillators does (fx_synth.Synth, in Chord mode with three notes) and voices it as an
orchestra would: the violins play the chord an octave above C3, the violas the chord from C3, the cellos the root an
octave below and the basses the root two octaves below, the root being the strongest pitch class the model plays.
Violins, Violas, Cellos and Basses set each section's level. Every note is played by Players players, each a
band-limited saw (PolyBLEP) a little out of tune with the others (up to Ensemble cents either way) and with its own
vibrato, at its own rate between 4.8 and 6.2 Hz and as deep as Vibrato says, so that a section is heard rather than an
oscillator. Notes swell in and fade over Attack, as bows do, and move from note to note over Legato. Brightness
low-passes the section, as bow pressure does, and a body resonance lifts it near 300 Hz and 2.8 kHz. The sections sit
as on a concert stage, violins left to basses right, as far apart as Width says. The model's loudness sets their level
as far as Follow says. Every control is set at fixed 5 ms windows from the first sample, and each player's tuning and
vibrato are fixed, so the output is the same at any block size. Mix and Level as on Oscillators.
"""
from __future__ import annotations

import math
import sys
from typing import Any, Dict, List

import numpy as np
from scipy.signal import butter, sosfilt

from . import fx_synth
from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)

SR = fx.SR
SEG = fx_synth.SEG
MAXP = 6
SECTIONS = ["violins", "violas", "cellos", "basses"]
SEAT = {"violins": -0.7, "violas": -0.25, "cellos": 0.25, "basses": 0.7}

PARAMS: List[tuple] = [
    ("violins", "Violins", 0.0, 1.0, 0.8, "lin", ""),
    ("violas", "Violas", 0.0, 1.0, 0.6, "lin", ""),
    ("cellos", "Cellos", 0.0, 1.0, 0.7, "lin", ""),
    ("basses", "Basses", 0.0, 1.0, 0.5, "lin", ""),
    ("players", "Players", 1.0, float(MAXP), 4.0, "int", ""),
    ("ensemble", "Ensemble", 0.0, 30.0, 10.0, "lin", "ct"),
    ("vibrato", "Vibrato", 0.0, 40.0, 12.0, "lin", "ct"),
    ("attack", "Attack", 20.0, 6000.0, 800.0, "log", "ms"),
    ("legato", "Legato", 10.0, 3000.0, 250.0, "log", "ms"),
    ("hold", "Hold", 40.0, 20000.0, 2000.0, "log", "ms"),
    ("bright", "Brightness", 800.0, 10000.0, 4000.0, "log", "Hz"),
    ("width", "Width", 0.0, 1.0, 0.8, "lin", ""),
    ("follow", "Follow", 0.0, 1.0, 0.6, "lin", ""),
    ("level", "Level", -36.0, 6.0, -10.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]

# each player's place in the section, fixed: a tuning offset (−1 to 1, times Ensemble) and a vibrato rate and phase
_rng = np.random.default_rng(1704)
_DET = np.linspace(-1.0, 1.0, MAXP) * np.where(np.arange(MAXP) % 2, 1.0, 0.8)
_VR = _rng.uniform(4.8, 6.2, (4, 3, MAXP))               # section, note, player
_VP = _rng.uniform(0.0, 2 * math.pi, (4, 3, MAXP))
_SEC = [0, 0, 0, 1, 1, 1, 2, 3]                            # the eight parts' sections: violins x3, violas x3, cellos, basses
_NOTE = [0, 1, 2, 0, 1, 2, 0, 0]
_VR8 = np.array([_VR[_SEC[k], _NOTE[k]] for k in range(8)])      # each part's players' vibrato rates and phases
_VP8 = np.array([_VP[_SEC[k], _NOTE[k]] for k in range(8)])


def _peak(f0: float, q: float, db: float) -> np.ndarray:
    A = 10 ** (db / 40)
    w = 2 * math.pi * f0 / SR
    al = math.sin(w) / (2 * q)
    b = np.array([1 + al * A, -2 * math.cos(w), 1 - al * A])
    a = np.array([1 + al / A, -2 * math.cos(w), 1 - al / A])
    return np.concatenate([b / a[0], a / a[0]])[None, :]


BODY = np.vstack([_peak(300.0, 1.0, 3.0), _peak(2800.0, 1.4, 2.0)])
_lp: Dict[int, np.ndarray] = {}


def _bright(hz: float) -> np.ndarray:
    k = int(round(hz / 25)) * 25
    if k not in _lp:
        _lp[k] = butter(2, min(k, SR * 0.45), "lowpass", fs=SR, output="sos")
    return _lp[k]


class Strings(fx_synth.Synth):
    def __init__(self, ch):
        super().__init__(ch)
        self.sph = np.zeros((8, MAXP))                    # each player's phase, cycles, by part
        self.rf = self.rf0 = None                         # the root (log2 Hz, from C3) and where it was last window
        self.zt = np.zeros((BODY.shape[0] + 1, 2, 2))     # the tone filters' state: Brightness, then the body

    def set(self, p: Dict[str, float]):
        q = {"notes": 0.0, "voices": 3.0, "octave": 0.0, "swell": 600.0, "cutoff": 18000.0, "reso": 0.0, **p}
        q["glide"] = float(p.get("legato", 250.0))      # Oscillators' glide is the section's legato
        super().set(q)

    def _start(self):
        super()._start()
        p = self.p
        # notes swell in and fade over Attack (Oscillators fades them over its glide)
        att = max(0.02, float(p.get("attack", 800.0)) / 1000)
        self.vg = self.vg0 + (self.vt - self.vg0) * (1 - math.exp(-SEG / (att * SR)))
        if self.chroma.max() > 0:
            rpc = int(np.argmax(self.chroma))
            rt = math.log2(440.0) + (fx_synth.BASE_MIDI + rpc - 69) / 12
            if self.rf is None:
                self.rf = rt
            g = 1 - math.exp(-SEG / (max(0.01, float(p.get("legato", 250.0)) / 1000) * SR))
            self.rf0, self.rf = self.rf, self.rf + (rt - self.rf) * g
        else:
            self.rf0 = self.rf

    def _piece(self, x: np.ndarray, o: int) -> np.ndarray:
        n = len(x)
        p = self.p
        mono = x.mean(axis=1)
        self.buf = np.concatenate([self.buf[n:], mono])
        self.sq += float(np.sum(mono ** 2))
        self.seen += n
        r = np.arange(o + 1, o + n + 1) / SEG
        ws = self.n - o                                   # this window's first sample: the vibrato is set at its two ends
        tw0, tw1 = ws / SR, (ws + SEG) / SR
        P = int(min(MAXP, max(1, round(float(p.get("players", 4))))))
        lf = self.lf0[:3, None] + (self.lf - self.lf0)[:3, None] * r[None]                 # (3, n) the chord from C3
        vg = self.vg0[:3, None] + (self.vg - self.vg0)[:3, None] * r[None]                 # (3, n)
        if self.rf is None:
            root, rg = np.zeros(n), np.zeros(n)
        else:
            root = self.rf0 + (self.rf - self.rf0) * r
            rg = vg.max(axis=0)                           # the low strings play while the chord does
        ens = float(p.get("ensemble", 10.0)) / 1200
        vib = float(p.get("vibrato", 12.0)) / 1200
        w = float(p.get("width", 0.8))
        # eight parts: violins on the three chord notes an octave up, violas on them, cellos and basses on the root
        B = np.vstack([lf + 1.0, lf, (root - 1.0)[None, :], (root - 2.0)[None, :]])        # (8, n) log2 Hz
        G = np.vstack([vg, vg, rg[None, :], rg[None, :]])                                  # (8, n) each part's gain
        lv = np.array([float(p.get(SECTIONS[_SEC[k]], 0.0)) for k in range(8)])
        norm = lv / np.sqrt(P * np.array([3, 3, 3, 3, 3, 3, 1, 1], dtype=float))
        on = np.repeat(norm > 0, P) & np.tile(np.ones(P, bool), 8)
        kk, pp = np.repeat(np.arange(8), P)[on], np.tile(np.arange(P), 8)[on]
        if not len(kk):
            L = R = np.zeros(n)
        else:
            vr, vp = _VR8[kk, pp], _VP8[kk, pp]
            v0, v1 = np.sin(2 * np.pi * vr * tw0 + vp), np.sin(2 * np.pi * vr * tw1 + vp)
            vv = v0[:, None] + (v1 - v0)[:, None] * r[None]
            f = np.exp2(B[kk] + (_DET[pp] * ens)[:, None] + vib * vv)                     # (players, n) Hz
            dt = np.minimum(f / SR, 0.5)
            ph = self.sph[kk, pp][:, None] + np.cumsum(dt, axis=1)
            self.sph[kk, pp] = ph[:, -1] % 1.0
            tt = ph % 1.0
            saw = (2 * tt - 1 - fx_synth._blep(tt, dt)) * (G[kk] * norm[kk][:, None])
            pan = np.array([SEAT[SECTIONS[_SEC[k]]] for k in range(8)])[kk] * w
            wl, wr = np.cos((pan + 1) * math.pi / 4) * math.sqrt(2), np.sin((pan + 1) * math.pi / 4) * math.sqrt(2)
            L, R = wl @ saw, wr @ saw
        y = np.stack([L, R], axis=1) * 0.35
        sos = np.vstack([_bright(float(p.get("bright", 4000.0))), BODY])
        y, self.zt = sosfilt(sos, y, axis=0, zi=self.zt)
        y = y * (self.amp0 + (self.amp - self.amp0) * r)[:, None]
        if x.shape[1] == 1:
            y = y.mean(axis=1, keepdims=True)
        gm = (self.gm0 + (self.gm - self.gm0) * r)[:, None]
        gs = (self.gs0 + (self.gs - self.gs0) * r)[:, None]
        return x * gm + y * gs


reading = fx_synth.reading

INS_TYPES_NEW = {"strings": {"label": "Strings", "params": PARAMS}}
INS_CLASSES_NEW = {"strings": Strings}
INS_JUMPS_NEW: Dict[str, set] = {}

fx._register_ins(sys.modules[__name__])
