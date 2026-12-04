# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""Strings (type strings, in the Sources row): the sections play the model's chord where an orchestra would, each
section's knob sets its level, the attack swells in, Mix 0 leaves the model untouched, and the output is the same at
any block size."""
import numpy as np

from abliterator import postfx as fx

SR = fx.SR


def strings(**over):
    e = fx.INS_CLASSES["strings"](2)
    base = {"hold": 100.0, "legato": 20.0, "attack": 50.0, "follow": 0.0, "mix": 1.0, "level": 0.0, "vibrato": 0.0, "ensemble": 0.0,
            "bright": 10000.0, "violins": 0.0, "violas": 0.0, "cellos": 0.0, "basses": 0.0}
    e.set(fx.clean_slot({"type": "strings", "on": True, "params": {**base, **over}}, 0, fx.INS_TYPES)["params"])
    return e


def chord(freqs=(220.0, 261.63, 329.63), s=3.0):
    t = np.arange(int(SR * s)) / SR
    x = 0.05 * sum(np.sin(2 * np.pi * f * t) for f in freqs)
    return np.stack([x, x], axis=1)


def level_at(y, hz):
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    f = np.fft.rfftfreq(len(y), 1 / SR)
    return S[np.abs(f - hz) < 2].max()


def test_a_source_with_presets():
    assert "strings" in fx.INS_TYPES and "strings" not in fx.TYPES and len(fx.INS_PRESETS["strings"]) >= 5


def lowest_peak(y, lo=30.0, hi=1000.0):
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    f = np.fft.rfftfreq(len(y), 1 / SR)
    m = (f >= lo) & (f <= hi)
    return f[m][np.argmax(S[m])]


def test_each_section_plays_where_an_orchestra_would():
    t = np.arange(SR * 3) / SR
    x = 0.08 * np.sin(2 * np.pi * 220.0 * t) + 0.04 * (np.sin(2 * np.pi * 261.63 * t) + np.sin(2 * np.pi * 329.63 * t))
    x = np.stack([x, x], axis=1)                                      # A minor, A the strongest
    y = strings(violins=1.0).process(x)[SR:, 0]
    assert level_at(y, 440.0) > 20 * level_at(y, 220.0)              # violins: the chord an octave up (A4)
    y = strings(violas=1.0).process(x)[SR:, 0]
    assert level_at(y, 220.0) > 20 * level_at(y, 110.0)              # violas: the chord from C3 (A3)
    assert abs(lowest_peak(strings(cellos=1.0).process(x)[SR:, 0]) - 110.0) < 2.0     # cellos: the root, A2
    assert abs(lowest_peak(strings(basses=1.0).process(x)[SR:, 0]) - 55.0) < 2.0      # basses: two octaves down, A1


def test_the_attack_swells_in():
    x = chord(s=2.0)
    y = strings(violas=1.0, attack=1500.0).process(x)[:, 0]
    early, later = np.abs(y[SR // 20:SR // 10]).max(), np.abs(y[int(SR * 1.5):]).max()
    assert early < 0.5 * later


def test_mix_0_leaves_the_model_untouched():
    x = chord(s=1.0)
    assert np.array_equal(strings(mix=0.0, violins=1.0).process(x), x)


def test_same_output_whatever_the_block_size():
    x = chord(s=2.0)
    over = {"violins": 0.8, "violas": 0.6, "cellos": 0.7, "basses": 0.5, "players": 4, "ensemble": 10.0, "vibrato": 12.0, "attack": 300.0}
    a = strings(**over).process(x)
    for bs in (317, 512):
        e = strings(**over)
        b = np.concatenate([e.process(x[i:i + bs]) for i in range(0, len(x), bs)])
        assert np.allclose(a, b, atol=1e-8), bs
