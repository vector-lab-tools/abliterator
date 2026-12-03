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
