# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""Pan's Bands mode: the bands add back with a flat level, each band goes where its knob puts it, Simple is as before,
a slot saved before Bands plays as it did, and the output is the same at any block size."""
import numpy as np

from abliterator import postfx as fx

SR = fx.SR


def pan(**over):
    e = fx.CLASSES["pan"](2)
    e.set(fx.clean_slot({"type": "pan", "on": True, "params": over}, 0)["params"])
    return e


def noise(s=2.0, seed=3):
    x = np.random.default_rng(seed).standard_normal((int(SR * s), 2)) * 0.1
    return x


def band_level(y, lo, hi):
    S = np.abs(np.fft.rfft(y, axis=0)) ** 2
    f = np.fft.rfftfreq(len(y), 1 / SR)
    return S[(f >= lo) & (f < hi)].sum(axis=0)


def test_centred_bands_add_back_flat():
    x = noise()
    y = pan(mode=1).process(x)
    for lo, hi in ((50, 150), (300, 1000), (1500, 2200), (3000, 9000)):
        ratio = band_level(y[SR // 2:], lo, hi) / band_level(x[SR // 2:], lo, hi)
        assert np.all(np.abs(10 * np.log10(ratio)) < 0.5), (lo, hi, ratio)


def test_each_band_goes_where_its_knob_puts_it():
    x = noise()
    y = pan(mode=1, lo=-1.0, mid=0.0, hi=1.0).process(x)[SR // 2:]
    low, high = band_level(y, 40, 120), band_level(y, 6000, 12000)
    assert low[0] > 100 * low[1]                                      # the lows left
    assert high[1] > 100 * high[0]                                    # the highs right


def test_simple_and_a_slot_saved_before_bands_play_as_before():
    x = noise(1.0)
    old = fx.CLASSES["pan"](2)
    old.set(fx.clean_slot({"type": "pan", "on": True, "params": {"pos": 0.4, "rate": 0.5, "depth": 0.3}}, 0)["params"])
    a = old.process(x)
    b = pan(mode=0, pos=0.4, rate=0.5, depth=0.3).process(x)
    assert np.array_equal(a, b)
    assert not np.allclose(a, x)


def test_same_output_whatever_the_block_size():
    x = noise(1.5)
    over = {"mode": 1, "lo": -0.5, "hi": 0.7, "depth": 0.4, "rate": 1.0, "spread": 1.0, "x1": 180.0, "x2": 3000.0}
    a = pan(**over).process(x)
    for bs in (317, 512):
        e = pan(**over)
        b = np.concatenate([e.process(x[i:i + bs]) for i in range(0, len(x), bs)])
        assert np.allclose(a, b, atol=1e-9), bs
