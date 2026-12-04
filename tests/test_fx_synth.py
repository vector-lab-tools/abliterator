# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""Synth (type synth): it finds the notes in its input and plays them, adds itself to the input (or replaces it with
the voice alone at Mix 1), follows the input's loudness, the ladder filter does what it says, and the output is the same at any block
size."""
import numpy as np

from abliterator import postfx as fx
from abliterator import fx_synth as fs

SR = fx.SR


# The tests start from these settings (the defaults before 2026-12-03), not the card's defaults, which follow taste.
BASE = {"notes": 0, "hz": 220.0, "voices": 3, "octave": 0, "wave": 0, "detune": 12.0, "glide": 2000.0, "hold": 2000.0, "cutoff": 900.0,
        "reso": 0.4, "follow": 0.5, "swell": 3000.0, "drive": 6.0, "width": 0.6, "level": -9.0, "mix": 0.5}


def synth(**over):
    e = fx.INS_CLASSES["synth"](2)
    p = fx.clean_slot({"type": "synth", "on": True, "params": {**BASE, **over}}, 0, fx.INS_TYPES)["params"]
    e.set(p)
    return e


def chord(freqs, s=3.0, a=0.1):
    t = np.arange(int(SR * s)) / SR
    x = sum(a * sum(np.sin(2 * np.pi * f * k * t) / k for k in range(1, 6)) for f in freqs)
    return np.stack([x, x], axis=1)


def peaks(y, n):
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    f = np.fft.rfftfreq(len(y), 1 / SR)
    return f[np.argsort(-S)[:n]]


def test_an_instrument_not_an_effect():
    assert "synth" in fx.INS_TYPES and fx.INS_TYPES["synth"]["label"] == "Oscillators" and "synth" not in fx.TYPES
    assert len(fx.INS_PRESETS["synth"]) >= 5


def test_the_master_adds_the_instruments_row_before_the_effects():
    from abliterator.dsp import Master
    x = chord((220.0,))
    a, b = Master(SR, 2), Master(SR, 2)
    b.update({"ins": [{"type": "synth", "on": True, "params": {**BASE, "mix": 1.0}}], "level": False, "limit": False})
    a.update({"level": False, "limit": False})
    ya, yb = a.process(x.astype(np.float32)), b.process(x.astype(np.float32))
    assert not np.allclose(ya, yb)
    assert b.settings()["ins"][0]["type"] == "synth"
    assert "A" in b.readings()["ins"][0]["notes"]


def test_an_effect_type_is_not_taken_into_the_instruments_row():
    assert fx.clean_ins([{"type": "reverb", "on": True}, {"type": "synth", "on": True}])[0]["type"] == "synth"


def test_modulation_moves_an_instrument_knob():
    from abliterator import mod
    spec = mod.clean({"routes": [{"src": "m1", "tgt": "ins:0:cutoff", "depth": 1.0}], "sources": {"m1": {"value": 1.0}}})
    m = mod.apply_master(spec, {"ins": [{"type": "synth", "on": True, "params": {**BASE, "cutoff": 900.0}}]}, 0.0)
    assert m["ins"][0]["params"]["cutoff"] > 900.0


def test_finds_the_chord_and_plays_it_from_c3():
    e = synth()
    x = chord((220.0, 261.63, 329.63))                       # A minor
    e.process(x)
    assert sorted(fs.NAMES[q] for q in e.pcs) == ["A", "C", "E"]
    e2 = synth(mix=1.0, detune=0.0)
    y = e2.process(x)[SR:, 0]
    top = peaks(y, 3)
    for f in (130.81, 164.81, 220.0):                       # C3, E3, A3
        assert np.min(np.abs(top - f)) < 2.0, (f, top)


def test_root_modes():
    x = chord((220.0,))
    for notes, want in ((1, [220.0]), (2, [220.0, 329.63]), (3, [220.0, 440.0])):
        e = synth(notes=notes, mix=1.0, detune=0.0, cutoff=4000.0, reso=0.0)
        y = e.process(x)[SR:, 0]
        top = peaks(y, 6)
        for f in want:
            assert np.min(np.abs(top - f)) < 2.0, (notes, f, top)


def test_mix_balances_the_input_and_the_voice():
    x = chord((220.0,))
    added = synth().process(x)                                       # Mix 0.5: both at full
    alone = synth(mix=1.0).process(x)
    assert np.allclose(added - x, alone, atol=1e-9)
    assert np.sqrt(np.mean(alone[SR:] ** 2)) > 0.01
    assert np.array_equal(synth(mix=0.0).process(x), x)              # the input alone, untouched
    quarter = synth(mix=0.25).process(x)                             # the input at full, the voice at half
    assert np.allclose(quarter - x, alone / 2, atol=1e-9)


def test_mix_moves_without_a_step():
    x = chord((220.0,), s=1.0)
    e = synth(mix=0.5)
    a = e.process(x[:SR // 2])
    e.set({**e.p, "mix": 1.0})
    b = e.process(x[SR // 2:])
    y = np.concatenate([a, b])[:, 0]
    assert np.abs(np.diff(y)).max() < 0.2


def test_silent_input_with_follow_gives_silence():
    x = np.zeros((SR, 2))
    assert np.abs(synth(follow=1.0).process(x)).max() < 1e-9


def test_ladder_cuts_24_db_an_octave():
    from scipy.signal import sosfreqz
    w, h = sosfreqz(fs.ladder(1000.0, 0.0), worN=[4000.0, 8000.0], fs=SR)
    d = 20 * np.log10(np.abs(h))
    assert -27 < d[1] - d[0] < -21


def test_resonance_peaks_at_the_cutoff():
    from scipy.signal import sosfreqz
    w, h = sosfreqz(fs.ladder(1000.0, 0.9), worN=[100.0, 1000.0], fs=SR)
    assert abs(h[1]) > 2 * abs(h[0])


def test_same_output_whatever_the_block_size():
    x = chord((196.0, 246.94, 293.66), s=2.0)
    a = synth().process(x)
    for bs in (317, 512):
        e = synth()
        b = np.concatenate([e.process(x[i:i + bs]) for i in range(0, len(x), bs)])
        assert np.allclose(a, b, atol=1e-8), bs


def test_reading_names_the_notes():
    e = synth()
    e.process(chord((220.0, 261.63, 329.63)))
    r = fs.reading(e)
    assert sorted(r["notes"]) == ["A", "C", "E"] and 0 < r["env"] <= 1


def test_a_longer_hold_changes_notes_less_often():
    t = np.arange(int(SR * 6)) / SR
    f = np.where((t * 4).astype(int) % 2 == 0, 220.0, 261.63)        # A and C, four times a second
    x = 0.1 * np.sin(2 * np.pi * np.cumsum(f) / SR)
    x = np.stack([x, x], 1)

    def changes(hold):
        e, held = synth(notes=1, hold=hold), []
        for i in range(0, len(x), 1920):
            e.process(x[i:i + 1920])
            held.append(tuple(e.pcs))
        return sum(a != b for a, b in zip(held, held[1:]))
    assert changes(2000.0) < changes(180.0) / 3


def test_hz_mode_plays_the_set_frequency_as_a_sine():
    x = chord((220.0, 261.63, 329.63))
    e = synth(notes=fs.NOTES.index("Hz"), hz=300.0, wave=fs.WAVES.index("Sine"), mix=1.0, detune=0.0, drive=0.0,
              cutoff=8000.0, reso=0.0, follow=0.0)
    y = e.process(x)[SR:, 0]
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    f = np.fft.rfftfreq(len(y), 1 / SR)
    assert abs(f[np.argmax(S)] - 300.0) < 2.0
    assert S[np.abs(f - 600.0) < 5].max() < 0.01 * S.max()          # a sine: no second harmonic
    assert fs.reading(e)["notes"] == ["300 Hz"]


def test_hz_glides_to_a_new_setting():
    x = chord((220.0,), s=1.0)
    e = synth(notes=fs.NOTES.index("Hz"), hz=200.0, glide=2000.0)
    e.process(x)
    e.set({**e.p, "hz": 400.0})
    e.process(x)                                                    # a second later: part way, not there
    assert 210.0 < 2 ** e.lf[0] < 390.0


def test_the_defaults_are_the_settings_chosen():
    d = {k: v for k, _l, _lo, _hi, v, _s, _u in fs.PARAMS}
    assert fs.NOTES[int(d["notes"])] == "Octave" and fs.WAVES[int(d["wave"])] == "Sine" and d["octave"] == -2 and d["mix"] == 0.48


def test_the_master_reports_what_the_sources_row_adds():
    from abliterator.dsp import Master
    x = chord((220.0,)).astype(np.float32)
    m = Master(SR, 2)
    m.update({"level": False, "limit": False})
    m.process(x)
    assert m.readings()["ins_level"] == -120.0                     # no sources: nothing added
    m.update({"ins": [{"type": "synth", "on": True, "params": {**BASE, "mix": 0.5}}]})
    m.process(x)
    lv = m.readings()["ins_level"]
    assert -60 < lv < 0
    assert m.readings()["ins_level"] == -120.0                     # reading resets it


def test_each_source_reports_what_it_adds():
    r = fx.Rack(2, instruments=True)
    r.update([{"id": 1, "type": "synth", "on": True, "params": {**BASE, "mix": 0.5}}, {"id": 2, "type": "sub", "on": True, "params": {"mix": 0.0}}])
    r.process(chord((220.0,), s=1.0))
    got = {x["id"]: x["level"] for x in r.readings()}
    assert -60 < got[1] < 0 and got[2] == -120.0                  # the synth adds; the sub at Mix 0 adds nothing
    assert all(x["level"] == -120.0 for x in r.readings())        # reading resets it


def test_the_reading_has_a_level_for_each_voice():
    e = synth(notes=0, voices=3)
    e.process(chord((220.0, 261.63, 329.63)))
    r = fs.reading(e)
    assert r["nv"] == 3 and len(r["voices"]) == 3 and all(0 < v <= 1 for v in r["voices"])
    assert fs.reading(synth(notes=fs.NOTES.index("Fifth")))["nv"] == 2
