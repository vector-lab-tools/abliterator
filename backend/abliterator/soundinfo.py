# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
A saved sound looked at closely, and written out in other formats: the sound window that opens on a double click
in the browser.

analyse(sid, src)   the file, its level and loudness (ITU-R BS.1770-4: K-weighted, gated), its stereo image, its
                    spectrum, the recipe it came from, and a waveform envelope and a spectrogram to draw
export(sid, ...)    the sound as WAV, AIFF, FLAC, Ogg Vorbis, Opus or, on macOS, AAC (afconvert), optionally
                    normalised to a peak or a loudness; 16-bit with TPDF dither

src is "heard" (after the output section, as it was played, at full level) or "model" (the model's output).
numpy, scipy and soundfile; AAC uses macOS's own afconvert, and MP3 the LAME encoder (lameenc) when it is installed.
"""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
from typing import Any, Callable, Dict, Optional, Tuple

import numpy as np
import soundfile as sf
from scipy import signal

from . import library, measure

FORMATS = {   # key: (label, extension, soundfile format, subtype or None, media type)
    "wav32": ("WAV, 32-bit float", "wav", "WAV", "FLOAT", "audio/wav"),
    "wav24": ("WAV, 24-bit", "wav", "WAV", "PCM_24", "audio/wav"),
    "wav16": ("WAV, 16-bit (dithered)", "wav", "WAV", "PCM_16", "audio/wav"),
    "aiff24": ("AIFF, 24-bit", "aiff", "AIFF", "PCM_24", "audio/aiff"),
    "flac24": ("FLAC, 24-bit", "flac", "FLAC", "PCM_24", "audio/flac"),
    "flac16": ("FLAC, 16-bit (dithered)", "flac", "FLAC", "PCM_16", "audio/flac"),
    "ogg": ("Ogg Vorbis", "ogg", "OGG", "VORBIS", "audio/ogg"),
    "opus": ("Opus", "opus", "OGG", "OPUS", "audio/ogg"),
    "m4a": ("AAC, 256 kbit/s (M4A)", "m4a", None, None, "audio/mp4"),
    "mp3": ("MP3, 320 kbit/s", "mp3", None, None, "audio/mpeg"),
    "mp3_192": ("MP3, 192 kbit/s", "mp3", None, None, "audio/mpeg"),
}
NORMS = {"none": "As it is", "peak1": "Peak at −1 dBFS", "lufs14": "−14 LUFS (streaming)", "lufs23": "−23 LUFS (broadcast)"}


def formats() -> Dict[str, Any]:
    have = {"m4a": shutil.which("afconvert") is not None, "mp3": importlib.util.find_spec("lameenc") is not None}
    ok = lambda k: have.get(k.split("_")[0], True)                         # noqa: E731
    return {"formats": [{"key": k, "label": v[0], "ext": v[1]} for k, v in FORMATS.items() if ok(k)],
            "norms": [{"key": k, "label": v} for k, v in NORMS.items()]}


def _path(sid: str, src: str):
    heard = library.SOUNDS / f"{sid}.heard.wav"
    return heard if src == "heard" and heard.exists() else library.SOUNDS / f"{sid}.wav"


def load(sid: str, src: str = "heard") -> Tuple[np.ndarray, int, str]:
    p = _path(sid, src)
    x, sr = sf.read(p, dtype="float64", always_2d=True)
    return x, sr, ("heard" if p.name.endswith(".heard.wav") else "model")


def _db(v: float) -> Optional[float]:
    return round(20 * np.log10(v), 2) if v > 0 else None


# ---------------------------------------------------------------- loudness, BS.1770-4
def _k_weight(x: np.ndarray, sr: int) -> np.ndarray:
    """The two-stage K filter, a high shelf (+4 dB above about 1.7 kHz) then a high-pass near 38 Hz, designed for
    any rate from the standard's 48 kHz filters (the formulation in libebur128)."""
    f0, G, Q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    K = np.tan(np.pi * f0 / sr)
    Vh = 10 ** (G / 20)
    Vb = Vh ** 0.4996667741545416
    a0 = 1 + K / Q + K * K
    b1 = [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0]
    a1 = [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0]
    f0, Q = 38.13547087602444, 0.5003270373238773
    K = np.tan(np.pi * f0 / sr)
    a0 = 1 + K / Q + K * K
    a2 = [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0]
    return signal.lfilter([1, -2, 1], a2, signal.lfilter(b1, a1, x, axis=0), axis=0)


def _blocks(z: np.ndarray, sr: int, win: float, step: float) -> np.ndarray:
    """Mean square of the K-weighted signal in each window, summed over the channels (weights 1 for stereo)."""
    n, h = int(win * sr), int(step * sr)
    if len(z) < n:
        return np.zeros(0)
    k = 1 + (len(z) - n) // h
    c = np.cumsum(np.vstack([np.zeros((1, z.shape[1])), z ** 2]), axis=0)
    idx = np.arange(k) * h
    return ((c[idx + n] - c[idx]) / n).sum(axis=1)


def _lufs(ms: np.ndarray) -> np.ndarray:
    return -0.691 + 10 * np.log10(np.maximum(ms, 1e-20))


def loudness(x: np.ndarray, sr: int) -> Dict[str, Any]:
    z = _k_weight(x, sr)
    m = _blocks(z, sr, 0.4, 0.1)                     # momentary blocks, 75% overlap
    out: Dict[str, Any] = {"integrated_lufs": None, "momentary_max_lufs": None, "short_term_max_lufs": None, "lra_lu": None}
    if m.size:
        lm = _lufs(m)
        out["momentary_max_lufs"] = round(float(lm.max()), 2)
        g = m[lm > -70]
        if g.size:
            rel = _lufs(np.array([g.mean()]))[0] - 10
            g2 = g[_lufs(g) > rel]
            if g2.size:
                out["integrated_lufs"] = round(float(_lufs(np.array([g2.mean()]))[0]), 2)
    s = _blocks(z, sr, 3.0, 0.1)                     # short-term
    if s.size:
        ls = _lufs(s)
        out["short_term_max_lufs"] = round(float(ls.max()), 2)
        g = ls[ls > -70]
        if g.size:
            g = g[g > _lufs(np.array([s[ls > -70].mean()]))[0] - 20]
            if g.size >= 2:
                out["lra_lu"] = round(float(np.percentile(g, 95) - np.percentile(g, 10)), 2)
    return out


def true_peak(x: np.ndarray) -> float:
    """The largest sample after 4× oversampling (BS.1770-4 annex 2), so peaks between samples count."""
    if not x.size:
        return 0.0
    best, step, pad = 0.0, 4 * 48000, 64                         # in chunks, so a long take does not take gigabytes
    for a in range(0, len(x), step):
        seg = x[max(0, a - pad):a + step + pad]
        up = signal.resample_poly(seg, 4, 1, axis=0)
        best = max(best, float(np.abs(up).max()))
    return best


# ---------------------------------------------------------------- the analysis
def _envelope(x: np.ndarray, cols: int = 1000) -> Dict[str, Any]:
    n = len(x)
    cols = max(1, min(cols, n))
    edges = np.linspace(0, n, cols + 1).astype(int)
    lo, hi = [], []
    for c in range(x.shape[1]):
        ch = x[:, c]
        lo.append([round(float(ch[a:b].min()), 4) if b > a else 0.0 for a, b in zip(edges[:-1], edges[1:])])
        hi.append([round(float(ch[a:b].max()), 4) if b > a else 0.0 for a, b in zip(edges[:-1], edges[1:])])
    return {"min": lo, "max": hi}


def _spectrogram(mono: np.ndarray, sr: int, cols: int = 480, rows: int = 160) -> Dict[str, Any]:
    """Log-frequency rows (30 Hz to 20 kHz) by time columns, 0 to 255 over the top 90 dB."""
    nfft = 4096
    if len(mono) < nfft:
        mono = np.pad(mono, (0, nfft - len(mono)))
    hop = max(256, (len(mono) - nfft) // cols + 1)
    k = 1 + (len(mono) - nfft) // hop
    idx = np.arange(nfft)[None, :] + hop * np.arange(k)[:, None]
    S = np.abs(np.fft.rfft(mono[idx] * np.hanning(nfft), axis=1)) ** 2
    f = np.fft.rfftfreq(nfft, 1 / sr)
    edges = np.geomspace(30, min(20000, sr / 2), rows + 1)
    bins = np.clip(np.searchsorted(f, edges), 1, len(f) - 1)
    M = np.stack([S[:, a:max(b, a + 1)].mean(axis=1) for a, b in zip(bins[:-1], bins[1:])], axis=1)
    L = 10 * np.log10(M + 1e-20)
    top = L.max() if L.size else 0
    img = np.clip((L - (top - 90)) / 90 * 255, 0, 255).astype(np.uint8)   # columns of rows, low to high
    return {"cols": int(img.shape[0]), "rows": rows, "lo_hz": 30, "hi_hz": float(edges[-1]),
            "seconds_per_col": hop / sr, "data": img.tolist()}


def analyse(sid: str, src: str = "heard") -> Dict[str, Any]:
    """The figures, kept beside the sound (<id>.<source>.analysis.json) until its audio changes, so a second look is
    instant; the name is read fresh, since it can be changed."""
    p = _path(sid, src)
    used = "heard" if p.name.endswith(".heard.wav") else "model"
    cache = library.SOUNDS / f"{sid}.{used}.analysis.json"
    if cache.exists() and cache.stat().st_mtime >= p.stat().st_mtime:
        try:
            a = json.loads(cache.read_text())
            if a.get("v") == ANALYSIS_V:
                a["name"] = library.name(sid)
                return a
        except ValueError:
            pass
    a = _analyse(sid, src)
    try:
        cache.write_text(json.dumps(a))
    except OSError:
        pass
    return a


ANALYSIS_V = 1


def _analyse(sid: str, src: str) -> Dict[str, Any]:
    x, sr, used = load(sid, src)
    r = library._recipe(sid)
    p = _path(sid, src)
    n, ch = x.shape
    mono = x.mean(axis=1)
    peak_ch = [float(np.abs(x[:, c]).max()) if n else 0.0 for c in range(ch)]
    rms_ch = [float(np.sqrt(np.mean(x[:, c] ** 2))) if n else 0.0 for c in range(ch)]
    peak, rms = max(peak_ch) if peak_ch else 0.0, float(np.sqrt(np.mean(x ** 2))) if n else 0.0
    m = measure.measure(x, sr)
    stereo: Dict[str, Any] = {}
    if ch == 2 and n:
        L, R = x[:, 0], x[:, 1]
        den = np.sqrt((L ** 2).sum() * (R ** 2).sum())
        mid, side = (L + R) / 2, (L - R) / 2
        stereo = {"correlation": round(float((L * R).sum() / den), 3) if den > 0 else None,
                  "side_mid_db": _db(float(np.sqrt(np.mean(side ** 2))) / max(float(np.sqrt(np.mean(mid ** 2))), 1e-12)),
                  "balance_db": _db(rms_ch[0] / rms_ch[1]) if rms_ch[1] > 0 else None,
                  "mono_sum_db": _db(float(np.sqrt(np.mean(mid ** 2))) / max(rms, 1e-12))}   # level change summed to mono
    f = np.fft.rfftfreq(measure.N_FFT, 1 / sr)
    k = max(0, (len(mono) - measure.N_FFT) // measure.HOP + 1)
    rolloff = None
    if k:
        idx = np.arange(measure.N_FFT)[None, :] + measure.HOP * np.arange(k)[:, None]
        P = (np.abs(np.fft.rfft(mono[idx] * np.hanning(measure.N_FFT), axis=1)) ** 2).mean(0)
        c = np.cumsum(P)
        rolloff = round(float(f[np.searchsorted(c, 0.85 * c[-1])]), 1) if c[-1] > 0 else None
    pre = r.get("preset") or {}
    start = r.get("start") or {}
    master = start.get("master") or {}
    return {
        "v": ANALYSIS_V, "id": sid, "name": library.name(sid), "source": used, "has_heard": (library.SOUNDS / f"{sid}.heard.wav").exists(),
        "file": {"file": p.name, "bytes": p.stat().st_size, "seconds": round(n / sr, 3), "sample_rate": sr, "channels": ch,
                 "samples": n, "format": sf.info(p).subtype_info},
        "level": {"peak_dbfs": _db(peak), "peak_dbfs_ch": [_db(v) for v in peak_ch], "true_peak_dbtp": _db(true_peak(x)),
                  "rms_dbfs": _db(rms), "rms_dbfs_ch": [_db(v) for v in rms_ch],
                  "crest_db": round(20 * np.log10(peak / rms), 2) if peak > 0 and rms > 0 else None,
                  "dc_offset": [round(float(x[:, c].mean()), 6) for c in range(ch)],
                  "clipped_samples": int((np.abs(x) >= 0.999).sum()), "silent_share": m["silence"], **loudness(x, sr)},
        "stereo": stereo,
        "spectrum": {"centroid_hz": m["centroid_hz"], "rolloff85_hz": rolloff, "flatness": m["flatness"], "flux": m["flux"],
                     "ltas": m["ltas"], "bands_hz": [round(float(b), 1) for b in measure.BANDS]},
        "recipe": {"engine": r.get("engine"), "model": (r.get("model") or {}).get("model_id") if isinstance(r.get("model"), dict) else r.get("model"),
                   "preset": pre.get("name") or pre.get("id"), "prompt": start.get("prompt") or pre.get("prompt"), "seed": r.get("seed"),
                   "strips": list((r.get("chain") or {}).get("strips") or start.get("chain") or []),
                   "moves": len(r.get("moves") or []), "frames": r.get("frames"), "model_seconds": r.get("seconds"),
                   "speed": master.get("speed"), "speed_mode": master.get("speed_mode"), "made_with": (r.get("tool") or {}).get("version"),
                   "frozen": bool(r.get("frozen"))},
        "envelope": _envelope(x),
        "spectrogram": _spectrogram(mono, sr),
    }


# ---------------------------------------------------------------- export
def _normalise(x: np.ndarray, sr: int, norm: str) -> np.ndarray:
    if norm == "peak1":
        tp = true_peak(x)
        return x * (10 ** (-1 / 20) / tp) if tp > 0 else x
    if norm in ("lufs14", "lufs23"):
        target = -14.0 if norm == "lufs14" else -23.0
        now = loudness(x, sr)["integrated_lufs"]
        if now is None:
            return x
        y = x * 10 ** ((target - now) / 20)
        tp = true_peak(y)
        return y * (10 ** (-1 / 20) / tp) if tp > 10 ** (-1 / 20) else y      # never past −1 dBTP
    return x


def _dither16(x: np.ndarray) -> np.ndarray:
    """TPDF dither of one 16-bit step, before the sound is cut to 16 bits."""
    rng = np.random.default_rng(0)
    return x + (rng.random(x.shape) - rng.random(x.shape)) / 32768


def export_file(sid: str, fmt: str, src: str, norm: str, dest: str,
                progress: Callable[[float], None] = lambda f: None) -> None:
    """The sound written to dest in another format, in five-second pieces so progress (0 to 1) can be reported."""
    if fmt not in FORMATS:
        raise ValueError(f"no format {fmt!r}")
    label, ext, sfmt, sub, media = FORMATS[fmt]
    progress(0.02)
    x, sr, _ = load(sid, src)
    progress(0.08)
    x = _normalise(x, sr, norm if norm in NORMS else "none")
    progress(0.15)
    if sub == "PCM_16" or fmt.startswith("mp3"):
        x = _dither16(x)
    if fmt == "opus" and sr not in (8000, 12000, 16000, 24000, 48000):
        x = signal.resample_poly(x, 48000, sr, axis=0)
        sr = 48000
    if (sub and sub.startswith("PCM")) or fmt.startswith("mp3") or fmt == "m4a":
        x = np.clip(x, -1.0, 1.0)
    n, step = len(x), 5 * sr
    part = lambda a: progress(0.15 + 0.85 * min(1.0, (a + step) / max(n, 1)))   # noqa: E731
    if fmt.startswith("mp3"):
        import lameenc
        enc = lameenc.Encoder()
        enc.set_bit_rate(192 if fmt == "mp3_192" else 320)
        enc.set_in_sample_rate(sr)
        enc.set_channels(x.shape[1])
        enc.set_quality(5)                                       # LAME's default: 5:43 encodes in about 8 s (2 took 19)
        with open(dest, "wb") as fh:
            for a in range(0, n, step):
                fh.write(enc.encode((np.minimum(x[a:a + step], 1 - 1 / 32768) * 32768).astype("<i2").tobytes()))
                part(a)
            fh.write(enc.flush())
    elif fmt == "m4a":
        with tempfile.TemporaryDirectory() as d:
            w = os.path.join(d, "in.wav")
            sf.write(w, x, sr, subtype="PCM_24")
            progress(0.35)
            subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", "-b", "256000", "-q", "127", w, dest],
                           check=True, capture_output=True, timeout=600)
    else:
        with sf.SoundFile(dest, "w", sr, x.shape[1], subtype=sub, format=sfmt) as fh:
            for a in range(0, n, step):
                fh.write(x[a:a + step].astype(np.float32 if sub == "FLOAT" else np.float64))
                part(a)
    progress(1.0)


def export(sid: str, fmt: str, src: str = "heard", norm: str = "none") -> Tuple[bytes, str, str]:
    """The sound as bytes, with its file extension and media type."""
    if fmt not in FORMATS:
        raise ValueError(f"no format {fmt!r}")
    ext, media = FORMATS[fmt][1], FORMATS[fmt][4]
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, f"out.{ext}")
        export_file(sid, fmt, src, norm, out)
        with open(out, "rb") as fh:
            return fh.read(), ext, media
