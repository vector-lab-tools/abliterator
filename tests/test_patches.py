# Abliterator. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
"""Patches: what one holds, saving, replacing, importing and deleting, and that opening one sets the instrument in a safe order."""
import json

import pytest

import server
from abliterator import patches as pt

STATUS = {"sampling": {"guidance": 3, "temperature": 1.3, "top_k": 40, "key": "C min 3"}, "doses": {"brightness": 0.1, "pulse": 0.0}, "steer_on": True,
          "layers_on": True, "chain": ["gate layer=3 sink=0 keep=0.01"], "mod": {"sources": {"lfo1": {"rate_hz": 0.2}}, "routes": [{"src": "lfo1", "tgt": "unit:0:keep", "depth": 0.3}]},
          "master": {**pt.CLEAN_MASTER, "volume": 0.9, "speed": 0.445, "fx": [{"type": "hall", "on": True, "params": {"mix": 0.3}, "id": 3}]}}
PRESET = {"id": "warm-drone", "prompt": "slow ambient drone"}


@pytest.fixture(autouse=True)
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(pt, "FILE", tmp_path / "patches.json")


def test_a_patch_holds_the_instrument_and_not_the_volume():
    p = pt.capture(STATUS, "  Slow   strings ", PRESET, 4, [{"line": "gate layer=3", "on": True}, {"line": "erosion layer=3", "on": False}])
    assert p["name"] == "Slow strings" and (p["preset"], p["prompt"], p["seed"]) == ("warm-drone", "slow ambient drone", 4)
    assert p["sampling"]["key"] == "C min 3" and p["doses"]["brightness"] == 0.1 and [u["on"] for u in p["units"]] == [True, False]
    assert p["master"]["speed"] == 0.445 and p["master"]["fx"][0]["type"] == "hall" and "volume" not in p["master"]
    assert p["mod"] == STATUS["mod"] and pt.clean(json.loads(json.dumps(p))) == p


def test_save_replaces_the_same_name_in_place_and_delete():
    for n, seed in (("A", 1), ("B", 2), ("A", 3)):
        pt.save(pt.capture(STATUS, n, PRESET, seed))
    assert [(p["name"], p["seed"]) for p in pt.load()["patches"]] == [("A", 3), ("B", 2)]
    assert pt.remove("A") and not pt.remove("A") and [p["name"] for p in pt.load()["patches"]] == ["B"]


def test_import_takes_a_free_name_and_refuses_what_is_not_a_patch():
    p = pt.capture(STATUS, "A", PRESET, 1)
    assert [pt.bring_in(dict(p))["name"] for _ in range(3)] == ["A", "A 2", "A 3"]
    for bad in (None, [], {}, {"name": "x"}, {**p, "name": " "}, {**p, "units": "gate"}, {**p, "units": [1]}, {**p, "master": {"fx": ["hall"]}}, {**p, "doses": {"a": "loud"}},
                {**p, "sampling": {"top_k": "many"}}, {**p, "prompt": ""}, {**p, "mod": {"routes": ["x" * pt.MAX_BYTES]}}):
        with pytest.raises(ValueError):
            pt.bring_in(bad)
    assert "extra" not in pt.bring_in({**p, "name": "Z", "extra": 1, "master": {**p["master"], "volume": 9}}) and "volume" not in pt.find("Z", "user")["master"]


def test_a_broken_file_is_an_empty_list():
    pt.FILE.write_text("{not json")
    assert pt.listing()["user"] == [] and pt.listing()["supplied"][0]["name"] == "Default"


def test_supplied_patches_are_whole():
    ps = pt.supplied()
    assert len(ps) > 1 and len({p["name"] for p in ps}) == len(ps)           # the file that comes with Abliterator is read
    for p in ps:
        assert pt.clean(p) == p and "volume" not in p["master"]
        on = [u for u in p["units"] if u["on"]]
        for x in p["mod"]["routes"]:
            assert x["src"] in p["mod"]["sources"] and not (x["tgt"].startswith("unit:") and int(x["tgt"].split(":")[1]) >= len(on))


class Engine:
    def __init__(self):
        self.calls = []

    def __getattr__(self, k):
        def f(*a, **kw):
            self.calls.append((k, a, kw))
            return {"report": [], **STATUS} if k in ("set_chain", "status") else {}
        return f


def test_opening_sets_everything_and_routes_nothing_while_the_units_change(monkeypatch):
    e = Engine()
    monkeypatch.setattr(server, "mrt2", e)
    monkeypatch.setattr(server, "state", {"active": "mrt2"})
    monkeypatch.setattr(server, "presets", lambda: [{**PRESET, "seeds": [1], "x": "brightness", "y": "pulse"}])
    p = pt.clean({**pt.START, "prompt": PRESET["prompt"], "seed": 7, "units": [{"line": "gate layer=3", "on": True}, {"line": "erosion layer=3", "on": False}], "mod": STATUS["mod"]})
    assert server.open_patch(p) == {"preset": "warm-drone", "report": []}
    done = [c for c in e.calls if c[0] != "status"]
    assert [c[0] for c in done] == ["embed", "set_mod", "set_chain", "control", "set_mod"]
    assert done[1][1][0]["routes"] == [] and done[-1][1][0] == STATUS["mod"] and done[2][1][0] == ["gate layer=3"]
    c = done[3][2]
    assert c["doses"] == {"brightness": 0.0, "pulse": 0.0} and c["sampling"]["key"] == "" and "volume" not in c["master"] and c["prompt"] == PRESET["prompt"]
    assert server.state["take"] == {"preset": "warm-drone", "seed": 7}
