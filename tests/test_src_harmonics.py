# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""Harmonics (type harmonics, in the Sources row): sine harmonics on the model's note, Even 0 leaves out the even ones,
Stretch moves them, Mix 0 leaves the model untouched, and the output is the same at any block size."""
import numpy as np

from abliterator import postfx as fx
from abliterator import src_harmonics as sh

SR = fx.SR


def harm(**over):
    e = fx.INS_CLASSES["harmonics"](2)
    base = {"notes": 1, "octave": 0, "glide": 20.0, "hold": 100.0, "shimmer": 0.0, "follow": 0.0, "mix": 1.0, "level": 0.0, "width": 0.0}
    e.set(fx.clean_slot({"type": "harmonics", "on": True, "params": {**base, **over}}, 0, fx.INS_TYPES)["params"])
    return e


def tone(f=220.0, s=3.0):
    t = np.arange(int(SR * s)) / SR
    x = 0.1 * np.sin(2 * np.pi * f * t)
    return np.stack([x, x], axis=1)


def spectrum(y):
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    return np.fft.rfftfreq(len(y), 1 / SR), S


def level_at(y, hz):
    f, S = spectrum(y)
    return S[np.abs(f - hz) < 4].max()


def test_a_source_with_presets():
    assert "harmonics" in fx.INS_TYPES and "harmonics" not in fx.TYPES and len(fx.INS_PRESETS["harmonics"]) >= 5


def test_harmonics_on_the_models_note():
    y = harm(count=4, tilt=0.0).process(tone(220.0))[SR:, 0]              # A in: A3 and its harmonics out
    for h in (220.0, 440.0, 660.0, 880.0):
        assert level_at(y, h) > 0.2 * level_at(y, 220.0), h
    assert level_at(y, 1100.0) < 0.01 * level_at(y, 220.0)               # only Count harmonics


def test_even_0_leaves_out_the_even_harmonics():
    y = harm(count=6, tilt=0.0, even=0.0).process(tone(220.0))[SR:, 0]
    assert level_at(y, 440.0) < 0.01 * level_at(y, 660.0)


def test_stretch_moves_the_harmonics():
    y = harm(count=2, tilt=0.0, stretch=1.2).process(tone(220.0))[SR:, 0]
    assert level_at(y, 220.0 * 2 ** 1.2) > 10 * level_at(y, 440.0)


def test_mix_0_leaves_the_model_untouched():
    x = tone(330.0, s=1.0)
    assert np.array_equal(harm(mix=0.0).process(x), x)


def test_same_output_whatever_the_block_size():
    x = tone(196.0, s=2.0)
    over = {"notes": 0, "voices": 3, "shimmer": 0.7, "count": 16, "stretch": 1.05, "width": 0.8}
    a = harm(**over).process(x)
    for bs in (317, 512):
        e = harm(**over)
        b = np.concatenate([e.process(x[i:i + bs]) for i in range(0, len(x), bs)])
        assert np.allclose(a, b, atol=1e-8), bs


def test_the_reading_names_the_note_and_its_voices():
    e = harm(notes=1)
    e.process(tone(220.0, s=2.0))
    r = sh.reading(e)
    assert r["notes"] == ["A"] and r["nv"] == 1 and len(r["voices"]) == 1
