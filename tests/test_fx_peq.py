# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""EQ 8 (type peq, the parametric EQ): flat by default, each band type doing what it says, Scale and Gain, the same output whatever
the block size, and a spectrum reading of what it puts out."""
import numpy as np
import pytest

from abliterator import postfx as fx

SR = fx.SR


def eq(**over):
    e = fx.CLASSES["peq"](2)
    p = fx.clean_slot({"type": "peq", "on": True, "params": {}}, 0)["params"]
    p.update(over)
    e.set(p)
    return e


def tone(f, s=1.0, a=0.5):
    t = np.arange(int(SR * s)) / SR
    return np.stack([np.sin(2 * np.pi * f * t) * a] * 2, axis=1)


def gain_db(e, f):
    y = e.process(tone(f, 1.0))
    return 20 * np.log10(np.abs(y[SR // 2:]).max() / 0.5 + 1e-15)


def test_registered_with_its_params():
    assert "peq" in fx.TYPES and len(fx.TYPES["peq"]["params"]) == 42


@pytest.mark.parametrize("f", [200, 1000, 5000])
def test_flat_by_default(f):
    assert abs(gain_db(eq(), f)) < 0.05


def test_bell_shelf_and_scale():
    assert abs(gain_db(eq(b3gain=6.0), 1000) - 6.0) < 0.1
    assert gain_db(eq(b4gain=6.0), 14000) > 5.0
    assert abs(gain_db(eq(b3gain=6.0, scale=50), 1000) - 3.0) < 0.1
    assert abs(gain_db(eq(gain=-6.0), 1000) + 6.0) < 0.05


def test_cuts_and_notch():
    assert gain_db(eq(b8on=1, b8type=7, b8freq=2000.0), 8000) < -40        # 48 dB an octave, two octaves up
    assert gain_db(eq(b1type=0, b1freq=500.0), 125) < -40
    assert gain_db(eq(b2type=4, b2freq=1000.0, b2q=2.0), 1000) < -60
    assert abs(gain_db(eq(b2type=4, b2freq=1000.0, b2q=2.0), 5000)) < 1.0


def test_off_band_does_nothing():
    assert abs(gain_db(eq(b3on=0, b3gain=12.0), 1000)) < 0.05


def test_same_output_whatever_the_block_size():
    x = np.random.default_rng(1).standard_normal((SR, 2)) * 0.1
    a = eq(b3gain=6.0, b4gain=-4.0).process(x)
    e = eq(b3gain=6.0, b4gain=-4.0)
    b = np.concatenate([e.process(x[i:i + 317]) for i in range(0, SR, 317)])
    assert np.array_equal(a, b)


def test_spectrum_reading_follows_the_output():
    e = eq(b4gain=12.0)
    x = np.random.default_rng(2).standard_normal((SR, 2)) * 0.1
    for i in range(0, SR, 512):
        e.process(x[i:i + 512])
    assert len(e.spec) == 96
    assert e.spec[85:90].mean() - e.spec[10:14].mean() > 6                 # the +12 dB shelf lifts the top
