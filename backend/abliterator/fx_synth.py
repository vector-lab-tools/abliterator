# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Oscillators (type "synth" in the Sources row, before the effects): a subtractive synth voice that plays along with the
model's sound, after auto level and any instrument before it.

Every 40 ms (1,920 samples, one model frame) it reads the pitch classes in the last 160 ms of its input (a chroma
from 65 Hz to 2.1 kHz, smoothed over Hold) and takes its notes from them: the strongest `voices` classes
(Chord), the strongest alone (Root), the strongest and a fifth above (Fifth) or the strongest and an octave
above (Octave), in the octave from C3 that Octave moves; or it plays one note at the frequency set by Hz (Hz), which
it glides to as the knob or a modulator moves it. A note is replaced only when another class is 20% stronger,
so a held chord does not flicker; a longer Hold lets the notes change less often under a moving part. Each voice
glides to its new note over Glide, and a voice coming in or going out fades over Glide too. Glide, Hold and Swell run
to 20 s, for changes on the scale of an ambient piece.

Each voice is two oscillators (saw, square, saw with a square an octave below, or sine), detuned up and down by Detune
cents and spread across the stereo field by Width, through Drive (a tanh) into a ladder filter: four one-pole
low-passes with feedback, the linear Moog ladder, 24 dB an octave, Resonance 0 to just short of self-oscillation,
with the pass-band loss resonance brings made up in part. The input's loudness, followed over Swell, opens the filter
by up to three octaves and sets the voice's level as far as Follow says; with Follow at 0 the voice holds its level
whatever the input does. Mix sets the balance of the input (the model) and the voice: at 0 the input alone, at 0.5
both at full, at 1 the voice alone; between, one side fades while the other stays at full. Level is the voice's own
loudness.

Every control is updated at fixed sample positions (every 240 samples from the first), so the output is the same at
any block size.
"""
from __future__ import annotations

import math
import sys
from typing import Any, Dict, List

import numpy as np
from scipy.signal import bilinear_zpk, sosfilt, zpk2sos

from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)

SR = fx.SR
SEG = 240                         # control rate: 5 ms
HOP = 1920                        # a pitch reading every 40 ms
WIN = 7680                        # over the last 160 ms
NOTES = ["Chord", "Root", "Fifth", "Octave", "Hz"]
WAVES = ["Saw", "Square", "Saw + sub", "Sine"]
NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"]
BASE_MIDI = 48                    # C3
ENV_REF = 0.08                    # input RMS (about -22 dBFS) taken as full loudness

# The defaults are your settings of 2026-12-03 (a sine two octaves down, root and octave, a low resonant filter).
PARAMS: List[tuple] = [
    ("notes", "Notes", 0.0, len(NOTES) - 1.0, 3.0, "choice:" + ",".join(NOTES), ""),
    ("hz", "Hz", 20.0, 2000.0, 53.0, "log", "Hz"),
    ("voices", "Voices", 1.0, 4.0, 2.0, "int", ""),
    ("octave", "Octave", -2.0, 2.0, -2.0, "int", ""),
    ("wave", "Wave", 0.0, len(WAVES) - 1.0, 3.0, "choice:" + ",".join(WAVES), ""),
    ("detune", "Detune", 0.0, 50.0, 0.0, "lin", "ct"),
    ("glide", "Glide", 10.0, 20000.0, 29.0, "log", "ms"),
    ("hold", "Hold", 40.0, 20000.0, 87.0, "log", "ms"),
    ("cutoff", "Cutoff", 60.0, 12000.0, 250.0, "log", "Hz"),
    ("reso", "Resonance", 0.0, 1.0, 0.43, "lin", ""),
    ("follow", "Follow", 0.0, 1.0, 0.1, "lin", ""),
    ("swell", "Swell", 20.0, 20000.0, 44.0, "log", "ms"),
    ("drive", "Drive", 0.0, 24.0, 6.0, "lin", "dB"),
    ("width", "Width", 0.0, 1.0, 0.54, "lin", ""),
    ("level", "Level", -36.0, 6.0, -12.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.48, "lin", ""),
]

_designs: Dict[tuple, np.ndarray] = {}


def ladder(cut_hz: float, reso: float) -> np.ndarray:
    """The linear Moog ladder, H(s) = 1 / ((1 + s/w)^4 + k), k = 3.9 · reso, by the bilinear transform with the cutoff
    prewarped, as two sos rows. Designs are kept by cutoff in 1/24 octave and resonance in 1/50."""
    cq, rq = round(math.log2(max(20.0, cut_hz)) * 24), round(reso * 50)
    key = (cq, rq)
    s = _designs.get(key)
    if s is None:
        fc = min(2 ** (cq / 24), SR * 0.45)
        k = 3.9 * rq / 50
        w = 2 * SR * math.tan(math.pi * fc / SR)
        r = k ** 0.25
        poles = [w * (-1 + r * complex(math.cos(math.pi * (2 * m + 1) / 4), math.sin(math.pi * (2 * m + 1) / 4))) for m in range(4)]
        z, p, g = bilinear_zpk([], poles, w ** 4, SR)
        s = zpk2sos(z, p, g * (1 + 0.6 * k))           # part of the pass-band loss made up: DC gain (1 + 0.6k) / (1 + k)
        if len(_designs) > 4000:
            _designs.clear()
        _designs[key] = s
    return s


def _blep(t: np.ndarray, dt: np.ndarray) -> np.ndarray:
    """PolyBLEP: the correction that takes the alias out of a naive saw's or square's step."""
    out = np.zeros_like(t)
    a = t < dt
    x = t[a] / dt[a]
    out[a] = x + x - x * x - 1
    b = t > 1 - dt
    x = (t[b] - 1) / dt[b]
    out[b] = x * x + x + x + 1
    return out


class Synth(fx.Effect):
    def __init__(self, ch):
        super().__init__(ch)
        self.buf = np.zeros(WIN)
        self.chroma = np.zeros(12)
        self.pcs: List[int] = []                          # the pitch classes playing
        self.lf = np.full(4, math.log2(220.0))            # each voice's frequency, log2 Hz
        self.tf = self.lf.copy()                          # and where it is gliding to
        self.vg = np.zeros(4)                             # each voice's gain, 0..1
        self.vt = np.zeros(4)
        self.ph = np.zeros(12)                            # 4 voices x (2 oscillators + a sub)
        self.env = 0.0
        self.amp = self.amp0 = 0.0
        self.lf0, self.vg0 = self.lf.copy(), self.vg.copy()
        self.sq, self.seen = 0.0, 0
        self.sos = ladder(900.0, 0.4)
        self.zi = np.zeros((2, 2, 2))
        self.gm = self.gm0 = self.gs = self.gs0 = None    # the input's and the voice's gains, from Mix
        w = np.hanning(WIN)
        self.win = w
        f = np.fft.rfftfreq(WIN, 1 / SR)
        band = (f >= 65) & (f <= 2100)
        self.bins = np.nonzero(band)[0]
        self.pc_of = (np.round(12 * np.log2(f[band] / 440.0)).astype(int) + 69) % 12

    # ---------------------------------------------------------------- notes
    def _read(self):
        """A pitch reading from the last WIN samples; updates the notes and where the voices glide to."""
        m = np.abs(np.fft.rfft(self.buf * self.win))[self.bins]
        if m.sum() < 1e-3:
            return                                        # silence: keep the notes
        c = np.bincount(self.pc_of, weights=m, minlength=12)
        c /= c.max()
        a = math.exp(-HOP / (max(0.04, self.p.get("hold", 2000.0) / 1000) * SR))
        self.chroma = a * self.chroma + (1 - a) * c
        mode = NOTES[int(self.p.get("notes", 0))]
        if mode == "Hz":
            return                                        # the note comes from the Hz knob, set in _start
        n = int(self.p.get("voices", 3)) if mode == "Chord" else 1
        order = list(np.argsort(-self.chroma))
        keep = [q for q in self.pcs if q in order[:n + 2]][:n]
        for q in order:                                   # a held class goes only for one 20% stronger
            if len(keep) >= n:
                weakest = min(keep, key=lambda x: self.chroma[x])
                if q not in keep and self.chroma[q] > 1.2 * self.chroma[weakest]:
                    keep[keep.index(weakest)] = q
                continue
            if q not in keep:
                keep.append(q)
        self.pcs = keep
        base = BASE_MIDI + 12 * int(self.p.get("octave", 0))
        root = base + self.pcs[0]
        if mode == "Chord":
            midis = sorted(base + q for q in self.pcs)
        elif mode == "Root":
            midis = [root]
        elif mode == "Fifth":
            midis = [root, root + 7]
        else:
            midis = [root, root + 12]
        self.vt[:] = 0.0
        for i, m_ in enumerate(midis[:4]):
            self.tf[i] = math.log2(440.0) + (m_ - 69) / 12
            if self.vg[i] < 1e-3:
                self.lf[i] = self.tf[i]                   # a voice coming in starts on its note
            self.vt[i] = 1.0

    # ---------------------------------------------------------------- sound
    def _start(self):
        """At the start of each SEG window (an exact sample position): the controls for the window, from the input up
        to here. Each moves from its value at the window's start to the one set here across the window."""
        p = self.p
        rms = math.sqrt(self.sq / SEG) if self.seen else 0.0
        self.sq, self.seen = 0.0, 0
        if self.n % HOP == 0:
            self._read()
        if NOTES[int(p.get("notes", 0))] == "Hz":
            self.pcs = []
            self.tf[0] = math.log2(float(p.get("hz", 220.0))) + int(p.get("octave", 0))
            if self.vg[0] < 1e-3:
                self.lf[0] = self.tf[0]
            self.vt[:] = 0.0
            self.vt[0] = 1.0
        a = math.exp(-SEG / (max(0.02, p.get("swell", 3000.0) / 1000) * SR))
        self.env = a * self.env + (1 - a) * rms
        e = min(1.0, self.env / ENV_REF)
        follow = float(p.get("follow", 0.5))
        self.amp0, self.amp = self.amp, 10 ** (p.get("level", -9.0) / 20) * ((1 - follow) + follow * e)
        glide = max(0.01, p.get("glide", 2000.0) / 1000)
        g = 1 - math.exp(-SEG / (glide * SR))
        self.lf0 = self.lf.copy()
        self.lf = self.lf + (self.tf - self.lf) * g
        self.vg0 = self.vg.copy()
        self.vg = self.vg + (self.vt - self.vg) * (1 - math.exp(-SEG / (max(0.02, glide) * SR)))
        m = min(1.0, max(0.0, float(p.get("mix", 0.5))))
        gm, gs = min(1.0, 2 * (1 - m)), min(1.0, 2 * m)
        self.gm0, self.gs0 = (gm, gs) if self.gm is None else (self.gm, self.gs)
        self.gm, self.gs = gm, gs
        cut = min(18000.0, p.get("cutoff", 900.0) * 2 ** (3 * follow * e))
        self.sos = ladder(cut, float(p.get("reso", 0.4)))

    def _piece(self, x: np.ndarray, o: int) -> np.ndarray:
        """Samples o .. o + len(x) of the current window."""
        n = len(x)
        p = self.p
        mono = x.mean(axis=1)
        self.buf = np.concatenate([self.buf[n:], mono])
        self.sq += float(np.sum(mono ** 2))
        self.seen += n
        r = np.arange(o + 1, o + n + 1) / SEG
        det = 2 ** (p.get("detune", 12.0) / 1200)
        fv = 2 ** (self.lf0[:, None] + (self.lf - self.lf0)[:, None] * r[None])   # (4, n) Hz
        f = np.concatenate([fv * det, fv / det, fv / 2])                         # (12, n): up, down, sub
        dt = np.minimum(f / SR, 0.5)
        ph = self.ph[:, None] + np.cumsum(dt, axis=1)
        self.ph = ph[:, -1] % 1.0
        t = ph % 1.0
        wave = WAVES[int(p.get("wave", 0))]
        if wave == "Sine":
            osc = np.sin(2 * np.pi * t)
        elif wave == "Square":
            osc = np.where(t < 0.5, 1.0, -1.0) + _blep(t, dt) - _blep((t + 0.5) % 1.0, dt)
        else:
            osc = 2 * t - 1 - _blep(t, dt)
        if wave == "Saw + sub":
            ts = t[8:]
            osc[8:] = 0.5 * (np.where(ts < 0.5, 1.0, -1.0) + _blep(ts, dt[8:]) - _blep((ts + 0.5) % 1.0, dt[8:]))
        else:
            osc[8:] = 0.0
        vgain = self.vg0[:, None] + (self.vg - self.vg0)[:, None] * r[None]        # (4, n)
        live = max(1.0, float(self.vt.sum()))
        up, down, sub = osc[:4] * vgain, osc[4:8] * vgain, osc[8:] * vgain
        w = float(p.get("width", 0.6))
        L = (up * (1 + w) / 2 + down * (1 - w) / 2 + sub / 2).sum(0)
        R = (up * (1 - w) / 2 + down * (1 + w) / 2 + sub / 2).sum(0)
        s = np.stack([L, R], axis=1) / math.sqrt(2 * live)
        dg = 10 ** (p.get("drive", 6.0) / 20)
        s = np.tanh(dg * s) / math.tanh(dg)
        y, self.zi = sosfilt(self.sos, s, axis=0, zi=self.zi)
        y = y * (self.amp0 + (self.amp - self.amp0) * r)[:, None]
        if x.shape[1] == 1:
            y = y.mean(axis=1, keepdims=True)
        gm = (self.gm0 + (self.gm - self.gm0) * r)[:, None]
        gs = (self.gs0 + (self.gs - self.gs0) * r)[:, None]
        return x * gm + y * gs

    def chunk(self, x):
        out = np.empty_like(x)
        i, n0 = 0, self.n
        while i < len(x):                                 # windows start on multiples of SEG counted from the first sample
            self.n = n0 + i
            o = self.n % SEG
            if o == 0:
                self._start()
            k = min(SEG - o, len(x) - i)
            out[i:i + k] = self._piece(x[i:i + k], o)
            i += k
        self.n = n0
        return out


def reading(f: Synth) -> Dict[str, Any]:
    """The notes playing, the input's loudness, and how loud each voice is now (0 to 1: its gain, the loudness it
    follows and Mix's share), with how many voices the mode plays, for the card's lights."""
    mode = NOTES[int(f.p.get("notes", 0))]
    if mode == "Hz":
        notes = [f"{2 ** f.lf[0]:.0f} Hz"]
    else:
        notes = [NAMES[q] for q in f.pcs]
    e = min(1.0, f.env / ENV_REF)
    follow = float(f.p.get("follow", 0.5))
    loud = ((1 - follow) + follow * e) * (f.gs if f.gs is not None else 1.0)
    nv = int(f.p.get("voices", 3)) if mode == "Chord" else 2 if mode in ("Fifth", "Octave") else 1
    return {"notes": notes, "env": round(e, 2), "nv": nv, "voices": [round(float(g) * loud, 2) for g in f.vg[:nv]]}


# The first type in the Sources row (postfx.INS_TYPES), not an effect.
INS_TYPES_NEW = {"synth": {"label": "Oscillators", "params": PARAMS}}
INS_CLASSES_NEW = {"synth": Synth}
INS_JUMPS_NEW = {"synth": {"notes", "voices", "octave", "wave"}}

fx._register_ins(sys.modules[__name__])
