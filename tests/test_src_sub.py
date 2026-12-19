# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""Sub (type sub, in the Sources row): Follow divides the bass by two or four, Root plays a sine on the root note,
silence gives silence, Mix 0 leaves the model untouched, and the output is the same at any block size."""
import numpy as np

from abliterator import postfx as fx
from abliterator import src_sub as ss

SR = fx.SR


def sub(**over):
    e = fx.INS_CLASSES["sub"](2)
    e.set(fx.clean_slot({"type": "sub", "on": True, "params": over}, 0, fx.INS_TYPES)["params"])
    return e


def bass(f, s=3.0, a=0.2):
    t = np.arange(int(SR * s)) / SR
    x = a * (np.sin(2 * np.pi * f * t) + 0.3 * np.sin(2 * np.pi * 2 * f * t) + 0.2 * np.sin(2 * np.pi * 3 * f * t))
    return np.stack([x, x], axis=1)


def peak(y):
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    f = np.fft.rfftfreq(len(y), 1 / SR)
    return f[np.argmax(S)]


def test_a_source_not_an_effect():
    assert "sub" in fx.INS_TYPES and "sub" not in fx.TYPES
    assert len(fx.INS_PRESETS["sub"]) >= 5


def test_follow_divides_the_bass_by_two_or_four():
    x = bass(100.0)
    for octave, want in ((-1, 50.0), (-2, 25.0)):
        y = sub(octave=octave, mix=1.0, drive=0.0).process(x)[SR:, 0]
        assert abs(peak(y) - want) < 1.0, (octave, peak(y))


def test_follow_reads_out_the_sub():
    e = sub(octave=-1)
    e.process(bass(80.0))
    assert ss.reading(e)["notes"] == ["40 Hz"]


def test_root_plays_a_sine_on_the_root_note():
    t = np.arange(SR * 3) / SR
    x = 0.1 * sum(np.sin(2 * np.pi * 220.0 * k * t) / k for k in range(1, 6))          # A
    x = np.stack([x, x], axis=1)
    for octave, want in ((-2, 55.0), (-1, 110.0)):
        y = sub(mode=1, octave=octave, mix=1.0, drive=0.0, glide=20.0).process(x)[SR:, 0]
        assert abs(peak(y) - want) < 1.0, (octave, peak(y))


def test_silence_gives_silence():
    assert np.abs(sub(mix=1.0).process(np.zeros((SR, 2)))).max() < 1e-9


def test_mix_0_leaves_the_model_untouched():
    x = bass(90.0)
    assert np.array_equal(sub(mix=0.0).process(x), x)


def test_same_output_whatever_the_block_size():
    x = bass(70.0, s=2.0)
    for mode in (0, 1):
        a = sub(mode=mode, drive=9.0).process(x)
        for bs in (317, 512):
            e = sub(mode=mode, drive=9.0)
            b = np.concatenate([e.process(x[i:i + bs]) for i in range(0, len(x), bs)])
            assert np.allclose(a, b, atol=1e-8), (mode, bs)


# ---- Lift, Original and Listen
def _run_sub(p, x):
    from abliterator import src_sub as S
    f = S.Sub(2); f.p.update(p)
    return np.concatenate([f.chunk(x[i:i + 1920]) for i in range(0, len(x), 1920)])


def _db_at(y, hz):
    sr = 48000
    seg = y[sr:, 0] * np.hanning(len(y) - sr)
    Y = np.abs(np.fft.rfft(seg)); fr = np.fft.rfftfreq(len(seg), 1 / sr)
    return 20 * np.log10(Y[np.argmin(abs(fr - hz))] + 1e-9)


def _bass(sec=3):
    t = np.arange(48000 * sec) / 48000
    return np.stack([0.3 * np.sin(2 * np.pi * 55 * t) + 0.05 * np.sin(2 * np.pi * 1000 * t)] * 2, 1)


def test_lift_adds_the_harmonics_each_decay_below_the_last():
    y = _run_sub({"mode": 2, "band": 90, "listen": 1, "drive": 0, "level": 0, "mix": 1, "decay": -15}, _bass())
    h2, h3, h4 = (_db_at(y, 55 * n) for n in (2, 3, 4))
    assert abs((h2 - h3) - 15) < 3 and abs((h3 - h4) - 15) < 3
    assert h2 - _db_at(y, 55) > 40                      # the fundamental is taken back out


def test_original_turns_down_the_models_bass_and_leaves_the_rest():
    x = _bass()
    y = _run_sub({"original": -12, "mix": 0}, x)
    assert _db_at(x, 55) - _db_at(y, 55) > 9
    assert abs(_db_at(x, 1000) - _db_at(y, 1000)) < 0.5


def test_at_0_db_and_mix_0_the_model_passes_untouched():
    x = _bass()
    assert float(np.abs(_run_sub({"mix": 0}, x)[48000:] - x[48000:]).max()) < 1e-9


def test_listen_sub_leaves_the_model_out():
    y = _run_sub({"mode": 2, "listen": 1, "band": 90}, _bass())
    assert _db_at(y, 1000) < _db_at(y, 110) - 40


def test_follow_and_lift_are_clean_on_a_noisy_bass_line():
    sr = 48000
    rng = np.random.default_rng(1)
    t = np.arange(sr * 4) / sr
    f = np.where(t < 2, 55.0, 73.42)
    ph = np.cumsum(2 * np.pi * f / sr)
    bass = 0.3 * np.sin(ph) + 0.1 * np.sin(2 * ph) + 0.05 * np.sin(3 * ph) + 0.01 * rng.standard_normal(len(t))
    x = np.stack([bass] * 2, 1)

    def ratio(y, seg, keep):
        s = y[seg, 0] * np.hanning(seg.stop - seg.start)
        P = np.abs(np.fft.rfft(s)) ** 2; fr = np.fft.rfftfreq(len(s), 1 / sr)
        m = np.zeros_like(fr, bool)
        for k in keep:
            m |= abs(fr - k) < 3
        return 10 * np.log10(P[m].sum() / P[~m].sum())
    a, b = slice(int(0.5 * sr), int(1.9 * sr)), slice(int(2.5 * sr), int(3.9 * sr))
    y = _run_sub({"listen": 1, "drive": 0, "mix": 1, "level": 0}, x)
    assert ratio(y, a, [27.5]) > 35 and ratio(y, b, [36.71]) > 35       # the square wave this replaced: 11 dB
    y = _run_sub({"mode": 2, "listen": 1, "drive": 0, "mix": 1, "level": 0, "band": 90}, x)
    assert ratio(y, a, [55 * n for n in range(2, 9)]) > 35


def test_switching_mode_octave_and_listen_does_not_click():
    from scipy.signal import butter, sosfilt
    sr = 48000
    t = np.arange(sr * 4) / sr
    x = np.stack([0.3 * np.sin(2 * np.pi * 55 * t) + 0.1 * np.sin(2 * np.pi * 110 * t)] * 2, 1)
    base = {k: v for k, _, _, _, v, _, _ in ss.PARAMS}
    base["drive"] = 0.0
    f = ss.Sub(2); f.set(base); out = []
    sw = {24000: {"mode": 2}, 48000: {"mode": 1}, 72000: {"mode": 0}, 96000: {"octave": -2}, 120000: {"listen": 1}, 144000: {"listen": 0}}
    for i in range(0, len(x), 240):
        if i in sw:
            f.set({**f.p, **sw[i]})
        out.append(f.chunk(x[i:i + 240]))
    y = np.concatenate(out)[:, 0]
    h = sosfilt(butter(6, 1000, "highpass", fs=sr, output="sos"), y)
    e = (h[: len(h) // 240 * 240].reshape(-1, 240) ** 2).mean(1)
    assert 10 * np.log10(e[20:].max() / np.mean(y[sr // 2:] ** 2)) < -95       # the row's fade out and in: -66 dB
