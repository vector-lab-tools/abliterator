# Abliterator. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
"""The plugin's nine parameters on the engine's side (plugin/RING.md, protocol 2): the host's changes applied as the
page's controls apply theirs, the engine's settings published without echo, the macros kept against an older spec
from the page, and Steer X and Y on the current preset's directions. A real Proc with stand-in directions and a ring
in a temporary folder; no model, sound card or real ring file."""
import sys
import types

import numpy as np
import pytest

_si = sys.getswitchinterval()
from abliterator import mrt2_proc as M  # noqa: E402
from abliterator import plugin_ring as R  # noqa: E402
sys.setswitchinterval(_si)

DIRS = ["brightness", "pulse", "space"]


@pytest.fixture
def proc(tmp_path, monkeypatch):
    monkeypatch.setattr(M, "SESSIONS", tmp_path / "sessions")
    monkeypatch.setattr(M, "SNAPSHOTS", tmp_path / "snapshots")
    p = M.Proc()
    for i, name in enumerate(DIRS):
        v = np.zeros(8, np.float32)
        v[i] = 1.0
        p.vectors[name] = v
        p.doses[name] = 0.0
    p.mod_spec = M.mod.clean({}, DIRS)
    p.axes = ("brightness", "pulse")
    p.status_text = "ready"
    p.pring = R.Ring(tmp_path / "Abliterator" / "plugin.ring")
    yield p
    p.pring.close()


def host_write(ring, slot, v):
    ring.a["host_value"][slot] = v
    ring.a["host_seq"][slot] = int(ring.a["host_seq"][slot]) + 1


def engine(ring):
    return [round(ring.engine_value(i), 5) for i in range(R.NPARAMS)], [ring.engine_seq(i) for i in range(R.NPARAMS)]


def test_nothing_before_the_model_is_ready(proc):
    proc.status_text = "loading Magenta RT 2"
    assert proc.params_tick() is None
    assert engine(proc.pring)[1] == [0] * 9


def test_ready_publishes_all_nine_once(proc):
    proc.master_base["volume"] = 0.55
    proc.doses["pulse"] = -0.2
    proc.params_tick()
    vals, seqs = engine(proc.pring)
    assert seqs == [1] * 9
    assert vals == [0, 0, 0, 0, 0, -0.2, 3.0, 1.3, 0.55]
    proc.params_tick()
    assert engine(proc.pring)[1] == [1] * 9


@pytest.mark.parametrize("slot,value,read", [
    (0, 0.6, lambda p: p.mod_spec["sources"]["m1"]["value"]),
    (1, 0.25, lambda p: p.mod_spec["sources"]["m2"]["value"]),
    (2, 1.0, lambda p: p.mod_spec["sources"]["m3"]["value"]),
    (3, 0.4, lambda p: p.mod_spec["sources"]["m4"]["value"]),
    (4, 0.3, lambda p: p.doses["brightness"]),
    (5, -0.35, lambda p: p.doses["pulse"]),
    (6, 5.5, lambda p: p.sampling["guidance"]),
    (7, 0.8, lambda p: p.sampling["temperature"]),
    (8, 0.2, lambda p: p.master_base["volume"]),
])
def test_each_host_change_is_applied_and_not_echoed(proc, slot, value, read):
    proc.params_tick()
    host_write(proc.pring, slot, value)
    done, pub = proc.params_tick()
    assert read(proc) == pytest.approx(value, abs=1e-6)
    assert list(done) == [slot] and pub == []
    assert engine(proc.pring)[1] == [1] * 9                             # nothing written back
    st = proc.status()["params"]
    assert st["n"] == 1 and st["host_at"] == {R.PARAM_IDS[slot]: 1}
    assert st["values"][R.PARAM_IDS[slot]] == pytest.approx(value, abs=1e-6)
    if slot == 8:
        assert proc.master.volume == pytest.approx(value)               # what is heard, not only the knob


def test_the_page_changes_are_published_once(proc):
    proc.params_tick()
    proc.control(sampling={"guidance": 4.2}, master={"volume": 0.7}, doses={"brightness": 0.1, "space": 0.3})
    m = M.mod.clean(proc.mod_spec, DIRS)
    m["sources"]["m2"]["value"] = 0.9
    proc.set_mod(m)
    done, pub = proc.params_tick()
    assert not done and pub == [1, 4, 6, 8]                             # space is not on the pad: not a parameter
    vals, seqs = engine(proc.pring)
    assert seqs == [1, 2, 1, 1, 2, 1, 2, 1, 2]
    assert vals[1] == 0.9 and vals[4] == 0.1 and vals[6] == pytest.approx(4.2) and vals[8] == pytest.approx(0.7)
    assert proc.params_tick() == ({}, [])


def test_published_values_are_the_settings_before_modulation(proc):
    proc.params_tick()
    proc.set_mod({"sources": {"lfo1": {"rate_hz": 2.0}, "m1": {"value": 1.0}},
                  "routes": [{"src": "m1", "tgt": "volume", "depth": 1.0}, {"src": "lfo1", "tgt": "guidance", "depth": 1.0}]})
    proc.params_tick()
    vals, _ = engine(proc.pring)
    assert vals[0] == 1.0 and vals[6] == 3.0 and vals[8] == 0.5


def test_a_preset_change_moves_steer_to_its_directions(proc):
    proc.doses.update({"brightness": 0.1, "pulse": 0.2, "space": -0.3})
    proc.params_tick()
    assert engine(proc.pring)[0][4:6] == [0.1, 0.2]
    proc.control(axes=["space", "brightness"])                          # the page chose a preset with other directions
    assert proc.params_tick()[1] == [4, 5]
    assert engine(proc.pring)[0][4:6] == [-0.3, 0.1]
    host_write(proc.pring, 4, 0.25)
    host_write(proc.pring, 5, 0.9)                                      # out of the musical range: clamped
    proc.params_tick()
    assert proc.doses == {"brightness": 0.4, "pulse": 0.2, "space": 0.25}


def test_play_takes_the_presets_directions(proc, monkeypatch):
    monkeypatch.setattr(proc, "_open_output", lambda: "card")
    monkeypatch.setattr(proc, "initial_state", lambda seed: None)
    monkeypatch.setattr(M, "settle_heap", lambda: None)
    proc.stream = types.SimpleNamespace(start=lambda: None, stop=lambda: None, close=lambda: None, time=0.0)
    proc.play({"id": "t", "name": "t", "prompt": "t", "x": "pulse", "y": "space"}, 1)
    assert proc.axes == ("pulse", "space")
    proc.playing = False


def test_steer_with_no_known_direction_is_not_applied(proc):
    proc.axes = (None, "pulse")
    proc.params_tick()
    assert engine(proc.pring)[1][4] == 0                                # nothing to publish for x
    host_write(proc.pring, 4, 0.3)
    done, _ = proc.params_tick()
    assert not done and proc.doses["brightness"] == 0.0 and proc.host_n == 0


def test_a_host_change_while_playing_is_recorded_as_a_move(proc):
    proc.params_tick()
    proc.playing = True
    proc.stream = types.SimpleNamespace(time=1.0)
    proc.pending = []
    host_write(proc.pring, 6, 6.0)
    host_write(proc.pring, 0, 0.5)
    proc.params_tick()
    moves = [p["move"] for p in proc.pending]
    assert {"sampling"} <= set().union(*moves) and any("mod" in m for m in moves)
    proc.playing = False


def test_a_host_macro_survives_the_pages_next_spec(proc):
    """The page takes the host's value at its next poll (status params), so the spec it sends next carries it."""
    proc.params_tick()
    host_write(proc.pring, 0, 0.8)
    proc.params_tick()
    st = proc.status()
    page = st["mod"]                                                    # what the page adopts at its poll
    assert page["sources"]["m1"]["value"] == pytest.approx(0.8)
    page = {**page, "host_n": st["params"]["n"]}
    page["sources"]["lfo1"]["rate_hz"] = 1.5                            # the page changes something else
    proc.set_mod(page)
    assert proc.mod_spec["sources"]["m1"]["value"] == pytest.approx(0.8)
    assert proc.mod_spec["sources"]["lfo1"]["rate_hz"] == 1.5
    assert proc.params_tick() == ({}, [])                               # nothing for the host: m1 is what it set


def test_a_stale_spec_from_the_page_keeps_the_hosts_macro(proc):
    """A spec sent before the page had taken the host's change (host_n older than it) keeps the host's macro value and
    takes the rest. A spec with no host_n (an older page) is taken whole, and its macro value is then published to
    the host as a page change."""
    proc.params_tick()
    before = proc.status()
    stale = {**before["mod"], "host_n": before["params"]["n"]}
    host_write(proc.pring, 0, 0.8)
    proc.params_tick()
    stale["sources"] = {**stale["sources"], "m2": {**stale["sources"]["m2"], "value": 0.3}}
    proc.set_mod(stale)
    assert proc.mod_spec["sources"]["m1"]["value"] == pytest.approx(0.8)
    assert proc.mod_spec["sources"]["m2"]["value"] == pytest.approx(0.3)
    assert proc.params_tick()[1] == [1]
    old = dict(before["mod"])                                           # no host_n
    proc.set_mod(old)
    assert proc.mod_spec["sources"]["m1"]["value"] == 0.0
    assert proc.params_tick()[1] == [0, 1]
    assert engine(proc.pring)[0][0] == 0.0
