# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Sub (type "sub" in the Sources row): a sub-bass under the model's sound, an octave or two below its bass.

Follow: a sine an octave (Octave -1) or two (Octave -2) under the model's bass, note for note. The model's bass is
taken out (a high-pass at 30 Hz and a four-pole low-pass at Band) and its pitch followed by YIN over the last
100 ms (see _track), so a pad's notes inside the band do not move it; a new note is followed after about 50 ms.
The sine's phase runs on, gliding over 8 ms to each new pitch, so a new note has no click. Its level is the bass's, followed over Swell through two one-poles so that it carries
little ripple. (Up to 0.7.2 Follow divided a square wave from the zero crossings, as the dbx 120 did; its edges crackled, and
other notes in the band threw the count.)

Root: a sine on the root note the model plays (Oscillators' note reading, in Root mode), from C1 (Octave -2) or C2
(Octave -1), gliding over Glide and changing over Hold; the model's loudness, followed over Swell, sets its level as
far as Follow says.

Lift: the other way, as Waves' MaxxBass does it: the harmonics of the model's bass are added above Band, so that the
bass is heard on speakers too small to play it (the ear supplies the missing fundamental). The harmonics 2 to 8 are
sines on the followed pitch, each Decay dB below the one before, at the bass's level; Ratio compresses that level
upwards (1:1 keeps the bass's own dynamics), and a high-pass at Band (Slope 12 or 24 dB an octave), or at 16 Hz
(Slope 6), takes anything under it back out. Smooth does not apply.

In every mode Original sets the level of the model's own bass below Band (a Linkwitz-Riley split at Band; at 0 dB the
model is untouched, see chunk), as MaxxBass's Original Bass fader does, and Listen plays everything (All), the Sub or Lift
alone, or the model's bass at its Original level alone.

Then Drive bends the sub (or Lift's harmonics) through a tanh at its own level, adding the upper harmonics that make a sub heard
(Smooth, after it, rounds them off from 160 Hz down to 53 Hz; at 0 Smooth is off, so they all pass)
on small speakers, and Mix sets the balance with the model as on Oscillators: at 0 the model alone, at 0.5 both at
full, at 1 the sub alone. The sub is mono. Every stage keeps its state from sample to sample, so the output is the same
at any block size.
"""
from __future__ import annotations

import copy
import math
import sys
from typing import Any, Dict, List

import numpy as np
from scipy.signal import butter, lfilter, sosfilt

from . import fx_synth
from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)

SR = fx.SR
MODES = ["Follow", "Root", "Lift"]
SLOPES = ["6", "12", "24"]
LISTENS = ["All", "Sub", "Original"]
XF_KEYS = ("mode", "octave", "slope", "listen")
XFADE = 3840                      # 80 ms: the crossing to a new Mode, Octave, Slope or Listen
HARM = range(2, 9)                # Lift's harmonics
LIFT_REF = 0.25                   # Ratio compresses the bass's level towards this (−12 dBFS)
PIC = 4096                        # samples kept for the card's picture: a few cycles of the lowest bass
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
    ("original", "Original", -36.0, 6.0, 0.0, "lin", "dB"),
    ("decay", "Decay", -24.0, -9.0, -15.0, "lin", "dB"),
    ("ratio", "Ratio", 1.0, 8.0, 1.0, "log", ":1"),
    ("slope", "Slope", 0.0, len(SLOPES) - 1.0, 1.0, "choice:" + ",".join(SLOPES), ""),
    ("listen", "Listen", 0.0, len(LISTENS) - 1.0, 0.0, "choice:" + ",".join(LISTENS), ""),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]

_sos: Dict[tuple, np.ndarray] = {}


def _design(kind: str, hz: float) -> np.ndarray:
    key = (kind, round(hz, 1))
    s = _sos.get(key)
    if s is None:
        if kind == "band":                                        # 30 Hz high-pass (2 poles) and a 4-pole low-pass at Band
            s = np.vstack([butter(2, 30.0, "highpass", fs=SR, output="sos"), butter(4, hz, "lowpass", fs=SR, output="sos")])
        elif kind in ("lr", "lrh"):                               # Linkwitz-Riley low- or high-pass at Band: two 2-pole Butterworths
            s = np.vstack([butter(2, hz, "lowpass" if kind == "lr" else "highpass", fs=SR, output="sos")] * 2)
        elif kind.startswith("hp"):                               # Lift's high-pass: hp1, hp2 or hp4 poles
            s = butter(int(kind[2:]), hz, "highpass", fs=SR, output="sos")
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
        self.last = 0.0                                           # the last bass sample
        self.t, self.tlast, self.f0 = 0, 0, 0.0                   # the pitch follower: samples, last reading, Hz
        self.acc, self.tb, self.hist = np.zeros(0), np.zeros(0), []   # its 3 kHz buffer, and the last readings
        self.since = 0                                            # samples since it last read the pitch
        self.zf = np.zeros(1)                                     # its glide
        self.ze2 = np.zeros(1)                                    # the level's second one-pole
        self.ph: Dict[str, float] = {}                            # the oscillators' phases
        self.za = np.zeros(1)                                     # the sub's own level, for Drive
        self.gm = self.gs = None                                  # the model's and the sub's gains, moving over GTAU
        self.rate = 0.0                                           # crossings a sample, for the readout
        self.env = 0.0
        self.root = fx_synth.Synth(ch)                            # Root mode's voice
        self.vb = np.zeros(PIC)                                   # the last samples of the bass (Follow) or the model (Root), for the picture
        self.vy = np.zeros(PIC)                                   # and of the sub
        self.zo = self.zq = None                                  # Original's low- and high-pass, per channel
        self.w = 0.0                                              # how far the model goes through the split (0: untouched)
        self.zh = {}                                              # Lift's high-pass, by slope
        self.go = None                                            # Original's gain, moving over GTAU
        self.pk = [0.0, 0.0]
        self.started, self.old, self.xf = False, None, 0   # the crossing to new settings (set)

    def _root(self, x: np.ndarray) -> np.ndarray:
        p = self.p
        self.root.set({"notes": 1, "voices": 1, "octave": int(p.get("octave", -1)), "wave": fx_synth.WAVES.index("Sine"),
                       "detune": 0.0, "glide": p.get("glide", 300.0), "hold": p.get("hold", 1000.0), "cutoff": 4000.0,
                       "reso": 0.0, "follow": p.get("follow", 1.0), "swell": p.get("swell", 60.0), "drive": 0.0,
                       "width": 0.0, "level": 0.0, "mix": 1.0, "hz": 55.0})
        return self.root.process(x)[:, 0] * 0.25                 # its level at full loudness, near the bass's own

    def _track(self, b: np.ndarray, env: np.ndarray) -> np.ndarray:
        """The bass's pitch, by YIN (de Cheveigné and Kawahara 2002) on the bass band brought down to 3 kHz: over the
        last 100 ms, the lag at which the band best matches itself, between 25 Hz and 1.2 times Band (at most 250 Hz).
        Other parts inside the band, such as a pad's notes, do not move it, where counting zero crossings did. A reading
        is kept only if its normalised difference is under 0.3, and the octave above is taken if it matches within 0.1;
        it reads every 10 ms; the median of the last three is used, so one octave
        slip is thrown out; it glides over 8 ms. With no reading for a quarter second it lets go (0 Hz)."""
        STEP = 480                                                  # it reads at every 480th sample (10 ms), counted
        fr = np.empty(len(b))                                       # from the start, so any block size gives the same
        at = 0
        while at < len(b):
            n = min(len(b) - at, STEP - self.t % STEP)
            self._feed(b[at:at + n])
            fr[at:at + n] = self.f0
            self.t += n
            at += n
            if self.t % STEP == 0:
                est = self._yin(float(env[at - 1]))
                if est > 0:
                    self.hist = (self.hist + [est])[-3:]
                    self.f0 = float(np.median(self.hist))
                    self.tlast = self.t
                if self.t - self.tlast > 0.25 * SR:                 # no bass for a quarter second: nothing to follow
                    self.f0, self.hist = 0.0, []
        self.last = float(b[-1]) if len(b) else self.last
        a = math.exp(-1.0 / (0.008 * SR))
        f, self.zf = lfilter([1 - a], [1, -a], fr, zi=self.zf)
        self.rate = (self.f0 / SR) if self.f0 > 0 else 0.0
        return f

    def _feed(self, b: np.ndarray) -> None:
        """The bass band brought down to 3 kHz (the mean of each 16 samples), the last 280 kept."""
        self.acc = np.concatenate([self.acc, b])
        n = len(self.acc) // 16
        if n:
            dec = self.acc[: n * 16].reshape(n, 16).mean(axis=1)
            self.acc = self.acc[n * 16:]
            self.tb = np.concatenate([self.tb, dec])[-280:]

    def _yin(self, level: float) -> float:
        """One YIN reading of the pitch over the last 100 ms, or 0 when there is none."""
        W, fs = 150, SR / 16
        hi = min(250.0, 1.2 * float(self.p.get("band", 120.0)))
        tmin, tmax = int(fs / hi), int(fs / 25.0)
        x = self.tb
        if len(x) < W + tmax or level <= FLOOR:
            return 0.0
        x = x[-(W + tmax):]
        a = x[:W]
        d = np.array([np.sum((a - x[t:t + W]) ** 2) for t in range(1, tmax + 1)])
        cm = d * np.arange(1, tmax + 1) / np.maximum(np.cumsum(d), 1e-12)           # cumulative-mean-normalised
        cm[: tmin - 1] = 9.0
        below = np.nonzero(cm < 0.15)[0]
        k = int(below[0]) if len(below) else int(np.argmin(cm))
        while k + 1 < len(cm) and cm[k + 1] < cm[k]:
            k += 1
        while True:                                                         # an octave up, if it matches nearly as well
            h2 = int(round((k + 1) / 2.0)) - 1
            if h2 < tmin - 1:
                break
            j0, j1 = max(tmin - 1, h2 - 2), min(len(cm), h2 + 3)
            j = j0 + int(np.argmin(cm[j0:j1]))
            if cm[j] < cm[k] + 0.1:
                k = j
            else:
                break
        if cm[k] >= 0.3:
            return 0.0
        tau = k + 1.0
        if 0 < k < len(cm) - 1:                                             # a parabola through the dip
            y0, y1, y2 = cm[k - 1], cm[k], cm[k + 1]
            den = y0 - 2 * y1 + y2
            if abs(den) > 1e-12:
                tau += 0.5 * (y0 - y2) / den
        return fs / tau

    def _osc(self, key: str, f: np.ndarray) -> np.ndarray:
        """A phase that advances at f, carried from chunk to chunk."""
        ph = self.ph.get(key, 0.0) + np.cumsum(2 * math.pi * f / SR)
        self.ph[key] = float(ph[-1] % (2 * math.pi)) if len(ph) else self.ph.get(key, 0.0)
        return ph

    def _lift(self, mono: np.ndarray) -> np.ndarray:
        p = self.p
        b = self._band(mono)
        env = self._level(b)
        f = self._track(b, env)
        ph = self._osc("b", f)
        dec = float(p.get("decay", -15.0))
        h = np.zeros_like(b)
        for n in HARM:                                            # the harmonics as sines on the followed pitch
            h += 10 ** (dec * (n - 2) / 20) * np.sin(n * ph) * (n * f < 0.45 * SR)
        r = max(1.0, float(p.get("ratio", 1.0)))
        lv = np.where(env > FLOOR, env ** (1 / r) * LIFT_REF ** (1 - 1 / r), 0.0)   # upward compression of the level
        y = h * lv * 0.5 * (f > 0)
        sl = SLOPES[min(2, max(0, int(p.get("slope", 1))))]
        kind, hz = ("hp1", 16.0) if sl == "6" else ("hp2" if sl == "12" else "hp4", float(p.get("band", 120.0)))
        sos = _design(kind, hz)
        z = self.zh.get((kind, round(hz, 1)))
        if z is None:
            z = np.zeros((sos.shape[0], 2))
        y, self.zh[(kind, round(hz, 1))] = sosfilt(sos, y, zi=z)
        if len(self.zh) > 8:
            self.zh = {(kind, round(hz, 1)): self.zh[(kind, round(hz, 1))]}
        return y

    def _band(self, mono: np.ndarray) -> np.ndarray:
        b, self.zb = sosfilt(_design("band", float(self.p.get("band", 120.0))), mono, zi=self.zb)
        self._b = b
        return b

    def _level(self, b: np.ndarray) -> np.ndarray:
        """The bass's amplitude, as a sine's: its square through two one-poles of half Swell each (at least 8 ms),
        so the level carries little ripple at twice the bass's frequency."""
        a = math.exp(-1.0 / (max(0.008, self.p.get("swell", 60.0) / 2000) * SR))
        e1, self.ze = lfilter([1 - a], [1, -a], b * b, zi=self.ze)
        e2, self.ze2 = lfilter([1 - a], [1, -a], e1, zi=self.ze2)
        env = np.sqrt(np.maximum(e2, 0.0)) * math.sqrt(2)
        self.env = float(env[-1]) if len(env) else self.env
        return env

    def _follow(self, mono: np.ndarray) -> np.ndarray:
        """A sine an octave (or two) under the followed bass, at the bass's level."""
        p = self.p
        b = self._band(mono)
        env = self._level(b)
        f = self._track(b, env)
        div = 4.0 if int(p.get("octave", -1)) == -2 else 2.0
        return np.sin(self._osc("s", f / div)) * env * (f > 0)

    def set(self, p):
        """A new Mode, Octave, Slope or Listen is crossed over to over XFADE (80 ms, longer than a cycle of the lowest
        sub), with a raised cosine, from a copy of this Sub as it was, which plays on under the old settings until the
        crossing ends. (The row's own way, fading the card out and in over 20 ms, cut a sub off mid-cycle: a click.)"""
        new = dict(p)
        if self.started and any(new.get(k) != self.p.get(k) for k in XF_KEYS):
            self.old, self.xf = copy.deepcopy(self), 0
        self.p = new

    def chunk(self, x):
        self.started = True
        y = self._chunk(x)
        if self.old is not None:
            yo = self.old.chunk(x)
            k = np.arange(self.xf, self.xf + len(x))
            w = 0.5 - 0.5 * np.cos(np.pi * np.minimum(k, XFADE) / XFADE)
            y = yo + (y - yo) * w[:, None]
            self.xf += len(x)
            if self.xf >= XFADE:
                self.old = None
        self.pk = [round(float(v), 4) for v in np.abs(y).max(axis=0)] if len(y) else [0.0, 0.0]   # the card's output meter
        return y

    def _chunk(self, x):
        p = self.p
        mono = x.mean(axis=1)
        mode = MODES[min(len(MODES) - 1, max(0, int(p.get("mode", 0))))]
        if mode == "Root":
            y = self._root(x)
            self.env = self.root.env
        elif mode == "Lift":
            y = self._lift(mono)
            self.vb = np.concatenate([self.vb, self._b])[-PIC:]
        else:
            y = self._follow(mono)
            self.vb = np.concatenate([self.vb, self._b])[-PIC:]
        k = 10 ** (p.get("drive", 3.0) / 20)
        aa = math.exp(-1.0 / (0.05 * SR))
        amp, self.za = lfilter([1 - aa], [1, -aa], np.abs(y), zi=self.za)      # the sub's level over 50 ms
        if k > 1.0001:                                            # bent at its own level: the shape changes, the size does not
            ref = np.maximum(amp * 1.6, 1e-6)                     # about a sine's peak, from its mean level
            y = np.tanh(k * y / ref) / math.tanh(k) * ref
        if mode != "Lift" and p.get("smooth", 0.5) > 0.001:     # Smooth after Drive: it rounds what Drive adds;
            y, self.zs = sosfilt(_design("smooth", smooth_hz(p.get("smooth", 0.5))), y, zi=self.zs)   # at 0 it is off
        self.vy = np.concatenate([self.vy, y])[-PIC:]
        m = min(1.0, max(0.0, float(p.get("mix", 0.5))))
        tm, ts = min(1.0, 2 * (1 - m)), min(1.0, 2 * m) * 10 ** (p.get("level", -6.0) / 20)
        if self.gm is None:
            self.gm, self.gs = tm, ts
        d = np.exp(-np.arange(1, len(x) + 1) / (GTAU * SR))
        gm = tm + (self.gm - tm) * d
        gs = ts + (self.gs - ts) * d
        self.gm, self.gs = float(gm[-1]), float(gs[-1])
        to = 10 ** (float(p.get("original", 0.0)) / 20) if p.get("original", 0.0) > -35.9 else 0.0
        if self.go is None:
            self.go = to
        go = to + (self.go - to) * d
        self.go = float(go[-1])
        listen = LISTENS[min(2, max(0, int(p.get("listen", 0))))]
        # The split is a Linkwitz-Riley pair at Band, whose two halves add up to the model with its phase turned (an
        # all-pass); so that the model at 0 dB is untouched, the output crosses over 20 ms to the split when Original
        # leaves 0 dB and back when it returns. The filters run all the time, so their state is ready.
        band = float(p.get("band", 120.0))
        lp, hp = _design("lr", band), _design("lrh", band)
        if self.zo is None or self.zo.shape[2] != x.shape[1]:
            self.zo = np.zeros((lp.shape[0], 2, x.shape[1]))
            self.zq = np.zeros((hp.shape[0], 2, x.shape[1]))
        lo, self.zo = sosfilt(lp, x, axis=0, zi=self.zo)
        hi, self.zq = sosfilt(hp, x, axis=0, zi=self.zq)
        if listen == "Original":
            return lo * go[:, None]
        if listen == "Sub":
            return np.repeat((y * gs)[:, None], x.shape[1], axis=1)
        tw = 1.0 if abs(to - 1.0) > 1e-4 else 0.0
        w = tw + (self.w - tw) * d
        self.w = float(w[-1]) if abs(float(w[-1]) - tw) > 1e-4 else tw
        model = x
        if w.max() > 0:
            model = x * (1 - w)[:, None] + (hi + lo * go[:, None]) * w[:, None]   # the model with its bass below Band at Original
        return model * gm[:, None] + (y * gs)[:, None]


def _wave(v: np.ndarray, hz: float) -> List[float]:
    """About four cycles of a wave at hz, as 96 points scaled to ±1."""
    n = int(min(len(v), max(256, 4 * SR / hz))) if hz and hz > 0 else len(v) // 2
    w = v[-n:][:: max(1, n // 96)][:96]
    m = float(np.max(np.abs(w))) if len(w) else 0.0
    return [round(float(q) / m, 3) for q in w] if m > 1e-6 else [0.0] * len(w)


def reading(f: Sub) -> Dict[str, Any]:
    """The readout, the card's output peaks, and for the card's graph the bass and the sub (frequencies, the last few cycles)."""
    r = _reading(f)
    r["out"] = list(f.pk)
    return r


def _reading(f: Sub) -> Dict[str, Any]:
    p = f.p
    octv = int(p.get("octave", -1))
    if MODES[min(len(MODES) - 1, max(0, int(p.get("mode", 0))))] == "Root":
        notes = [f"{fx_synth.NAMES[q]}" for q in f.root.pcs[:1]]
        hz = 2 ** f.root.lf[0] if f.root.pcs else None
        return {"notes": notes + ([f"{hz:.0f} Hz"] if hz else []),
                "pic": {"mode": "Root", "sub_hz": round(hz, 1) if hz else None, "note": notes[0] if notes else None, "sub": _wave(f.vy, hz or 0)}}
    mode = MODES[min(len(MODES) - 1, max(0, int(p.get("mode", 0))))]
    if f.env < FLOOR * 10 or (mode == "Follow" and f.rate <= 0):
        return {"notes": [], "pic": {"mode": mode, "octave": octv}}
    bass = f.rate * SR
    v = f.vb
    up = np.nonzero((v[:-1] < 0) & (v[1:] >= 0))[0]
    if len(up) >= 3:                                     # the picture's bass: from the crossings in the samples it draws
        bass = (len(up) - 1) * SR / float(up[-1] - up[0])
    if mode == "Lift":
        return {"notes": [f"{bass:.0f} Hz"] if bass > 0 else [], "pic": {"mode": "Lift", "bass_hz": round(float(bass), 1) if bass > 0 else None}}
    sub = bass / (4 if octv == -2 else 2)
    return {"notes": [f"{sub:.0f} Hz"],
            "pic": {"mode": "Follow", "octave": octv, "bass_hz": round(float(bass), 1), "sub_hz": round(float(sub), 1),
                    "bass": _wave(f.vb, bass), "sub": _wave(f.vy, bass)}}


INS_TYPES_NEW = {"sub": {"label": "Sub", "params": PARAMS}}
INS_CLASSES_NEW = {"sub": Sub}
INS_JUMPS_NEW: Dict[str, set] = {}    # Sub crosses over to a new Mode, Octave, Slope or Listen itself (Sub.set)

fx._register_ins(sys.modules[__name__])
