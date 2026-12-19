# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""Wind, Memory and Cloud (in the Sources row): what each adds, Mix 0 leaves the model untouched, and the output is the
same at any block size."""
import numpy as np
import pytest

from abliterator import postfx as fx
from abliterator import src_cloud, src_memory, src_partials, src_wind

SR = fx.SR


def src(kind, **over):
    e = fx.INS_CLASSES[kind](2)
    e.set(fx.clean_slot({"type": kind, "on": True, "params": over}, 0, fx.INS_TYPES)["params"])
    return e


def tone(f, s=2.0, a=0.1):
    t = np.arange(int(SR * s)) / SR
    x = a * np.sin(2 * np.pi * f * t)
    return np.stack([x, x], axis=1)


def peak(y):
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    return np.fft.rfftfreq(len(y), 1 / SR)[np.argmax(S)]


@pytest.mark.parametrize("kind", ["wind", "memory", "cloud", "partials"])
def test_registered_with_presets(kind):
    assert kind in fx.INS_TYPES and kind not in fx.TYPES and len(fx.INS_PRESETS[kind]) >= 5


@pytest.mark.parametrize("kind", ["wind", "memory", "cloud", "partials"])
def test_mix_0_leaves_the_model_untouched(kind):
    x = tone(330.0, s=1.0)
    assert np.array_equal(src(kind, mix=0.0).process(x), x)


@pytest.mark.parametrize("kind,over", [("wind", {}), ("wind", {"mode": 1, "reso": 0.9}), ("memory", {"time": 5.0, "feedback": 0.5}),
                                       ("cloud", {"density": 40.0, "scatter": 5.0}), ("partials", {"stretch": 1.2, "glide": 100.0})])
def test_same_output_whatever_the_block_size(kind, over):
    x = tone(220.0, s=7.0 if kind == "memory" else 2.0)
    a = src(kind, **over).process(x)
    for bs in (317, 512):
        e = src(kind, **over)
        b = np.concatenate([e.process(x[i:i + bs]) for i in range(0, len(x), bs)])
        assert np.allclose(a, b, atol=1e-7), (kind, bs)


def test_wind_whistles_at_the_root_and_at_freq():
    y = src("wind", mode=0, octave=2, reso=1.0, drift=0.0, mix=1.0).process(tone(220.0, s=4.0))[2 * SR:, 0]   # A in: A5 out
    assert abs(peak(y) - 880.0) < 15.0
    y = src("wind", mode=1, freq=1500.0, reso=1.0, drift=0.0, mix=1.0).process(tone(220.0, s=3.0))[SR:, 0]
    assert abs(peak(y) - 1500.0) < 25.0


def test_wind_starts_without_a_burst():
    y = src("wind", mix=1.0, level=0.0, follow=0.0).process(tone(220.0, s=1.0))
    early, later = np.abs(y[:SR // 10]).max(), np.abs(y[SR // 2:]).max()
    assert early < 2 * later


def test_memory_plays_back_what_came_time_ago():
    x = np.zeros((SR * 7, 2))
    x[SR // 2:SR // 2 + 100] = 0.5                                  # a click at 0.5 s
    y = src("memory", time=5.0, tone=12000.0, mix=1.0, level=0.0).process(x)[:, 0]
    assert abs(np.argmax(np.abs(y)) - int(5.5 * SR)) < 200
    assert np.abs(y[:5 * SR]).max() < 1e-6                         # nothing before


def test_cloud_reads_only_the_past_and_is_silent_on_silence():
    assert np.abs(src("cloud", mix=1.0, density=60.0).process(np.zeros((SR, 2)))).max() < 1e-9
    y = src("cloud", mix=1.0, pitch=12, density=40.0, size=200.0).process(tone(220.0, s=4.0))[2 * SR:, 0]
    assert abs(peak(y) - 440.0) < 10.0                              # an octave up


def test_partials_resynthesise_the_models_partials_shifted():
    t = np.arange(SR * 3) / SR
    x = 0.1 * (np.sin(2 * np.pi * 300 * t) + 0.5 * np.sin(2 * np.pi * 750 * t))
    x = np.stack([x, x], axis=1)
    y = src("partials", glide=50.0, hold=100.0, mix=1.0, follow=0.0).process(x)[2 * SR:, 0]
    assert abs(peak(y) - 300.0) < 3.0
    y = src("partials", glide=50.0, hold=100.0, shift=12, mix=1.0, follow=0.0).process(x)[2 * SR:, 0]
    assert abs(peak(y) - 600.0) < 6.0
    e = src("partials", count=4)
    e.process(x)
    assert src_partials.reading(e)["active"] == 2
