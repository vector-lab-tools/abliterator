# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""Loop (type loop, in the Sources row): loops its clip with the join crossfaded, Pitch reads it faster, an unknown
clip is silent, the output is the same at any block size, and a sample loaded from disk is kept as 48 kHz stereo,
up to a minute."""
import io

import numpy as np
import pytest
import soundfile as sf

from abliterator import postfx as fx
from abliterator import src_loop as sl

SR = fx.SR


@pytest.fixture(autouse=True)
def tone_clip():
    t = np.arange(int(SR * 0.5)) / SR
    a = 0.3 * np.sin(2 * np.pi * 437.3 * t)                     # not a whole number of cycles: the join would click
    sl._audio["s-test-tone"] = np.stack([a, a], axis=1).astype(np.float32)
    yield
    sl._audio.pop("s-test-tone", None)


def loop(**over):
    e = fx.INS_CLASSES["loop"](2)
    e.set(fx.clean_slot({"type": "loop", "on": True, "params": {"clip": "s-test-tone", "mix": 1.0, "level": 0.0, **over}}, 0, fx.INS_TYPES)["params"])
    return e


def peak(y):
    S = np.abs(np.fft.rfft(y * np.hanning(len(y))))
    return np.fft.rfftfreq(len(y), 1 / SR)[np.argmax(S)]


def test_a_source_with_presets():
    assert "loop" in fx.INS_TYPES and "loop" not in fx.TYPES and len(fx.INS_PRESETS["loop"]) >= 5


def test_loops_with_the_join_crossfaded():
    y = loop(xfade=50.0).process(np.zeros((SR * 2, 2)))[:, 0]
    assert abs(peak(y) - 437.3) < 2.0
    assert np.abs(np.diff(y)).max() < 0.1                       # no click at the joins
    y0 = loop(xfade=0.0).process(np.zeros((SR * 2, 2)))[:, 0]
    assert np.abs(np.diff(y0)).max() > np.abs(np.diff(y)).max()


def test_pitch_reads_it_faster():
    y = loop(pitch=12).process(np.zeros((SR * 2, 2)))[:, 0]
    assert abs(peak(y) - 874.6) < 4.0


def test_an_unknown_clip_is_silent_and_mix_0_leaves_the_model():
    x = np.random.default_rng(1).standard_normal((SR // 2, 2)) * 0.1
    assert np.abs(loop(clip="s-not-there").process(np.zeros((SR // 2, 2)))).max() == 0.0
    assert np.array_equal(loop(mix=0.0).process(x), x)


def test_same_output_whatever_the_block_size():
    x = np.zeros((SR * 2, 2))
    a = loop(pitch=-5, length=0.6, start=0.2, xfade=80.0).process(x)
    for bs in (317, 512):
        e = loop(pitch=-5, length=0.6, start=0.2, xfade=80.0)
        b = np.concatenate([e.process(x[i:i + bs]) for i in range(0, len(x), bs)])
        assert np.allclose(a, b, atol=1e-6), bs


def test_a_sample_from_disk_is_kept_as_48k_stereo(tmp_path, monkeypatch):
    monkeypatch.setattr(sl, "SAMPLES", tmp_path)
    t = np.arange(44100) / 44100
    buf = io.BytesIO()
    sf.write(buf, 0.2 * np.sin(2 * np.pi * 220 * t), 44100, format="WAV")
    r = sl.load(buf.getvalue(), "my sample.wav")
    assert r["name"] == "my sample" and abs(r["seconds"] - 1.0) < 0.01
    a, sr = sf.read(str(tmp_path / f"{r['id']}.wav"), always_2d=True)
    assert sr == SR and a.shape[1] == 2
    assert [s["id"] for s in sl.samples()] == [r["id"]]
    sl._audio.pop(r["id"], None)


def test_a_long_sample_or_not_sound_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(sl, "SAMPLES", tmp_path)
    buf = io.BytesIO()
    sf.write(buf, np.zeros(8000 * 61), 8000, format="WAV")
    with pytest.raises(ValueError, match="up to"):
        sl.load(buf.getvalue(), "long.wav")
    with pytest.raises(ValueError, match="could not read"):
        sl.load(b"not a sound file", "x.wav")
