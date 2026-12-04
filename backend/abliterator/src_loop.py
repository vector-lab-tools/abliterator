# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Loop (type "loop" in the Sources row): a saved clip, or a sample loaded from disk, looped under the model.

Clip names a clip in data/snapshots/ or a sample in data/samples/ (ids starting "s-"), read as 48 kHz stereo on a
thread of its own the first time it is asked for, so that opening a file never holds up the sound; until it is read
the loop is silent. Start and Length choose the part that loops, as shares of the whole; the last Xfade of it is
crossfaded into its beginning, so the join does not click. Pitch reads it faster or slower, by semitones, as a tape
would. The model's loudness sets its level as far as Follow says. Mix and Level as on Oscillators.

Samples are added by load(), which takes a file's bytes: WAV, AIFF, FLAC, OGG or MP3, up to MAX_S seconds, made 48 kHz
stereo and kept as a WAV with its name.
"""
from __future__ import annotations

import io
import json
import re
import sys
import threading
import time
from typing import Any, Dict, List, Optional

import numpy as np

from . import DATA
from . import postfx as fx  # noqa: E402  (imported from the end of postfx.py, once its base classes exist)
from . import src_common as sc

SR = fx.SR
SAMPLES = DATA / "samples"
CLIPS = DATA / "snapshots"
MAX_S = 60.0
ID = re.compile(r"[0-9A-Za-z-]{1,40}")

PARAMS: List[tuple] = [
    ("clip", "Clip", 0.0, 0.0, "", "text", ""),
    ("start", "Start", 0.0, 1.0, 0.0, "lin", ""),
    ("length", "Length", 0.02, 1.0, 1.0, "lin", ""),
    ("xfade", "Xfade", 0.0, 1000.0, 50.0, "lin", "ms"),
    ("pitch", "Pitch", -24.0, 12.0, 0.0, "int", "st"),
    ("follow", "Follow", 0.0, 1.0, 0.0, "lin", ""),
    ("level", "Level", -36.0, 6.0, -6.0, "lin", "dB"),
    ("mix", "Mix", 0.0, 1.0, 0.5, "lin", ""),
]

_audio: Dict[str, Optional[np.ndarray]] = {}       # id -> (n, 2) float32 at 48 kHz; None while it is being read
_lock = threading.Lock()


def path_of(cid: str):
    if not ID.fullmatch(cid or ""):
        return None
    p = (SAMPLES if cid.startswith("s-") else CLIPS) / f"{cid}.wav"
    return p if p.exists() else None


def _as_stereo_48k(x: np.ndarray, sr: int) -> np.ndarray:
    x = np.asarray(x, dtype=np.float64)
    if x.ndim == 1:
        x = x[:, None]
    x = x[:, :2] if x.shape[1] >= 2 else np.repeat(x, 2, axis=1)
    if sr != SR:
        from math import gcd
        from scipy.signal import resample_poly
        g = gcd(int(sr), SR)
        x = resample_poly(x, SR // g, int(sr) // g, axis=0)
    return x.astype(np.float32)


def _read(cid: str):
    import soundfile as sf
    try:
        p = path_of(cid)
        x, sr = sf.read(str(p), always_2d=True) if p else (None, SR)
        a = _as_stereo_48k(x, sr) if x is not None and len(x) else np.zeros((0, 2), np.float32)
    except Exception:
        a = np.zeros((0, 2), np.float32)
    with _lock:
        _audio[cid] = a


def audio(cid: str) -> Optional[np.ndarray]:
    """The clip's audio if it has been read; asks for it to be read if not."""
    with _lock:
        if cid in _audio:
            return _audio[cid]
        _audio[cid] = None
    threading.Thread(target=_read, args=(cid,), daemon=True).start()
    return None


def load(data: bytes, name: str) -> Dict[str, Any]:
    """A sample from a file's bytes, kept in data/samples/ as 48 kHz stereo; its entry."""
    import soundfile as sf
    try:
        x, sr = sf.read(io.BytesIO(data), always_2d=True)
    except Exception as e:
        raise ValueError(f"could not read it as sound ({type(e).__name__}); WAV, AIFF, FLAC, OGG and MP3 are read")
    if not len(x):
        raise ValueError("it has no sound in it")
    secs = len(x) / sr
    if secs > MAX_S:
        raise ValueError(f"it is {secs:.0f} s long; a loop sample can be up to {MAX_S:.0f} s")
    a = _as_stereo_48k(x, sr)
    SAMPLES.mkdir(parents=True, exist_ok=True)
    sid = "s-" + time.strftime("%Y%m%d-%H%M%S") + "-" + f"{abs(hash((name, len(data)))) % 65536:04x}"
    sf.write(str(SAMPLES / f"{sid}.wav"), a, SR, subtype="FLOAT")
    nm = re.sub(r"\.[A-Za-z0-9]{1,5}$", "", (name or "sample").strip())[:80] or "sample"
    (SAMPLES / f"{sid}.json").write_text(json.dumps({"name": nm, "seconds": round(len(a) / SR, 2), "from": name[:200]}))
    with _lock:
        _audio[sid] = a
    return {"id": sid, "name": nm, "seconds": round(len(a) / SR, 2)}


def samples() -> List[Dict[str, Any]]:
    if not SAMPLES.exists():
        return []
    out = []
    for p in sorted(SAMPLES.glob("s-*.json"), reverse=True):
        if (SAMPLES / f"{p.stem}.wav").exists():
            try:
                r = json.loads(p.read_text())
            except ValueError:
                r = {}
            out.append({"id": p.stem, "name": r.get("name") or p.stem, "seconds": r.get("seconds")})
    return out


class Loop(fx.Effect):
    def __init__(self, ch):
        super().__init__(ch)
        self.phase = 0.0                              # where it is in the loop, samples of the clip from Start
        self.loud = sc.Loudness(0.3)
        self.out = sc.MixOut()
        self.pos = 0.0
        self.ready = False

    def chunk(self, x):
        p = self.p
        n = len(x)
        a = audio(str(p.get("clip", "") or "")) if p.get("clip") else None
        if a is None or len(a) < 64:
            self.ready = False
            self.loud(x.mean(axis=1))
            return self.out(x, np.zeros((n, 2)), p.get("mix", 0.5), p.get("level", -6.0))
        self.ready = True
        N = len(a)
        s = int(min(1.0, max(0.0, float(p.get("start", 0.0)))) * (N - 32))
        L = max(32, min(int(float(p.get("length", 1.0)) * N), N - s))
        xf = min(int(float(p.get("xfade", 50.0)) / 1000 * SR), L // 2)
        P = L - xf                                    # the loop's period: its last xf samples are crossfaded into its first
        ratio = 2 ** (float(p.get("pitch", 0.0)) / 12)
        q = (self.phase + np.arange(n) * ratio) % P
        self.phase = (self.phase + n * ratio) % P

        def at(pos):
            i0 = np.floor(pos).astype(np.int64)
            fr = (pos - i0)[:, None]
            i0 = np.clip(i0, 0, N - 2)
            return a[i0] * (1 - fr) + a[i0 + 1] * fr

        y = at(s + q).astype(np.float64)
        if xf > 0:
            m = q < xf
            if m.any():
                w = (q[m] / xf)[:, None]
                y[m] = y[m] * w + at(s + P + q[m]) * (1 - w)
        self.pos = float(q[-1] / P) if n else self.pos
        y = y * sc.follow_gain(self.loud(x.mean(axis=1)), p.get("follow", 0.0))[:, None]
        return self.out(x, y, p.get("mix", 0.5), p.get("level", -6.0))


def reading(f: Loop) -> Dict[str, Any]:
    return {"pos": round(f.pos, 3), "ready": f.ready}


INS_TYPES_NEW = {"loop": {"label": "Loop", "params": PARAMS}}
INS_CLASSES_NEW = {"loop": Loop}
INS_JUMPS_NEW = {"loop": {"clip"}}

fx._register_ins(sys.modules[__name__])
