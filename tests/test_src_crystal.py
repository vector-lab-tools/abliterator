# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""Crystal (type crystal, in the Sources row): Glints sound on the model's notes, high up, and only when it plays;
Exciter adds harmonics above Freq; Mix 0 leaves the model untouched; the output is the same at any block size."""
import numpy as np

from abliterator import postfx as fx
from abliterator import src_crystal as sc

SR = fx.SR


def crystal(**over):
    e = fx.INS_CLASSES["crystal"](2)
    e.set(fx.clean_slot({"type": "crystal", "on": True, "params": over}, 0, fx.INS_TYPES)["params"])
    return e


def tone(f, s=4.0, a=0.1):
    t = np.arange(int(SR * s)) / SR
    x = a * np.sin(2 * np.pi * f * t)
    return np.stack([x, x], axis=1)


def band_energy(y, lo, hi):
    S = np.abs(np.fft.rfft(y * np.hanning(len(y)))) ** 2
    f = np.fft.rfftfreq(len(y), 1 / SR)
    return S[(f >= lo) & (f < hi)].sum()


def test_a_source_not_an_effect():
    assert "crystal" in fx.INS_TYPES and "crystal" not in fx.TYPES
    assert len(fx.INS_PRESETS["crystal"]) >= 5


def test_glints_are_on_the_models_note_high_up():
    y = crystal(octave=4, density=20.0, decay=300.0, bell=0.0, mix=1.0).process(tone(220.0))[SR:, 0]   # A3 in
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    f = np.fft.rfftfreq(len(y), 1 / SR)
    assert abs(f[np.argmax(S)] - 3520.0) < 5.0                                                        # A7 out


def test_no_glints_without_the_model():
    assert np.abs(crystal(mix=1.0, density=20.0).process(np.zeros((SR * 2, 2)))).max() < 1e-9


def test_the_pool_names_the_notes():
    e = crystal()
    e.process(tone(220.0, s=2.0))
    assert sc.reading(e)["notes"] == ["A"]


def test_exciter_adds_harmonics_above_freq():
    x = tone(3000.0, s=2.0)
    y = crystal(mode=1, freq=2000.0, amount=18.0, mix=1.0).process(x)[SR // 2:, 0]
    assert band_energy(y, 8500, 9500) > 100 * band_energy(x[SR // 2:, 0], 8500, 9500)                 # the third harmonic


def test_mix_0_leaves_the_model_untouched():
    x = tone(440.0, s=1.0)
    for mode in (0, 1):
        assert np.array_equal(crystal(mode=mode, mix=0.0).process(x), x)


def test_same_output_whatever_the_block_size():
    x = tone(330.0, s=2.0) + tone(5000.0, s=2.0, a=0.03)
    for mode in (0, 1):
        a = crystal(mode=mode, density=12.0).process(x)
        for bs in (317, 512):
            e = crystal(mode=mode, density=12.0)
            b = np.concatenate([e.process(x[i:i + bs]) for i in range(0, len(x), bs)])
            assert np.allclose(a, b, atol=1e-8), (mode, bs)


def test_glints_are_reported_once_where_they_land():
    e = crystal(density=20.0, spread=1.0)
    e.process(tone(220.0, s=2.0))
    g = sc.reading(e)["glints"]
    assert g and all(-1 <= pan <= 1 and 0 < amp <= 1 for pan, amp in g)
    assert sc.reading(e)["glints"] == []                          # reading clears them
