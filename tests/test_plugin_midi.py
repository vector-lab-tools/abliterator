# Abliterator. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
"""The plugin's MIDI on the server's side (plugin/RING.md, MIDI): held notes start and stop takes through start_take
and the engine's stop, as ▶ and ■ do, and a program change selects the preset at its index in the page's menu, as
choosing it there does. A stand-in engine and a ring in a temporary folder; no model, sound card or real ring file."""
import pytest

pytest.importorskip("fastapi")
import server  # noqa: E402
from abliterator import plugin_ring as R  # noqa: E402

PRESETS = [
    {"id": "a0", "group": "One", "name": "A0", "prompt": "a zero", "seeds": [4, 5], "x": "brightness", "y": "pulse"},
    {"id": "b0", "group": "Two", "name": "B0", "prompt": "b zero", "seeds": [7], "x": "space", "y": "pulse",
     "mrt2": {"guidance": 5.0}},
    {"id": "a1", "group": "One", "name": "A1", "prompt": "a one", "seeds": [9, 1]},
]


class FakeMRT2:
    """The server's view of Magenta RT 2: ready, playing or not, and each call kept."""
    label = "Magenta RT 2 small"

    def __init__(self):
        self.status_text = "ready"
        self.playing = False
        self.calls = []

    def ready(self):
        return self.status_text == "ready"

    def status(self):
        return {"state": self.status_text, "playing": self.playing, "sampling": {"guidance": 3.0, "temperature": 1.3, "top_k": 40}}

    def play(self, p, seed, sampling=None):
        self.playing = True
        self.calls.append(("play", p["id"], seed))

    def stop(self):
        self.playing = False
        self.calls.append(("stop",))

    def control(self, **kw):
        self.calls.append(("control", {k: v for k, v in kw.items() if v or v is False}))
        return {}


@pytest.fixture
def srv(monkeypatch, tmp_path):
    fake = FakeMRT2()
    monkeypatch.setattr(server, "mrt2", fake)
    monkeypatch.setattr(server, "ENGINES", {"mrt2": fake, "musicgen": server.musicgen})
    monkeypatch.setattr(server, "state", {"directions": {}, "active": "mrt2"})
    monkeypatch.setattr(server, "presets", lambda: [dict(p) for p in PRESETS])
    ring = R.Ring(tmp_path / "Abliterator" / "plugin.ring")
    gate, prog = server.midi_watchers(ring)
    w = type("W", (), {})()
    w.fake, w.ring, w.gate, w.prog, w.t = fake, ring, gate, prog, [100.0]

    def tick(notes=None, program=None):
        if notes is not None:
            ring.a["notes"][:len(notes)] = notes
            ring.a["velocities"][:len(notes)] = 100
            ring.f["note_count"][0] = len(notes)
            ring.f["note_seq"][0] = ring["note_seq"] + 1
        if program is not None:
            ring.f["program"][0] = program
            ring.f["program_seq"][0] = ring["program_seq"] + 1
        ring.f["plugin_alive"][0] = ring["plugin_alive"] + 1
        w.t[0] += 0.02
        n = prog.tick(now=w.t[0])
        if n is not None:
            server.program_change(n)
        return gate.tick(now=w.t[0])
    w.tick = tick
    yield w
    ring.close()


def test_the_page_order_groups_as_the_menu_does():
    assert [p["id"] for p in server.page_order(PRESETS)] == ["a0", "a1", "b0"]


def test_notes_start_a_take_from_the_desk_that_runs_on_between_notes(srv):
    srv.tick([])
    assert srv.tick([60]) == "start"
    assert srv.fake.calls == [("play", "a0", 4)]                         # no take yet: the menu's first preset
    srv.tick([])                                                         # released: the take goes on
    for _ in range(20):
        srv.tick()
    assert srv.fake.playing and srv.fake.calls == [("play", "a0", 4)]
    srv.tick([64])
    assert srv.fake.calls == [("play", "a0", 4)]                         # the next note does not restart it


def test_a_page_take_is_not_stopped_by_notes_it_never_received(srv):
    srv.tick([60])
    srv.tick()
    assert srv.fake.calls == [("play", "a0", 4)]
    assert server.start_take({"preset": "b0", "seed": 7}) is None          # ▶ on the page while the note is held
    srv.tick([])
    for _ in range(10):
        srv.tick()
    assert srv.fake.playing and srv.fake.calls[-1] == ("play", "b0", 7)


def test_a_program_change_selects_the_preset_at_its_index_in_the_menu(srv):
    srv.tick()
    srv.tick(program=2)                                                  # the menu's third: b0 (after a0 and a1)
    c = srv.fake.calls[-1]
    assert c[0] == "control"
    assert c[1] == {"sampling": {"guidance": 5.0, "temperature": 1.3, "top_k": 40}, "prompt": "b zero",
                    "axes": ["space", "pulse"]}
    assert server.state["take"] == {"preset": "b0", "seed": 7}
    assert server.state["program"] == {"n": 1, "preset": "b0", "program": 2}
    assert srv.tick([60]) == "start" and srv.fake.calls[-1] == ("play", "b0", 7)   # the next take starts from it
    srv.tick(program=1)                                                  # mid-take: the prompt changes, nothing restarts
    assert srv.fake.calls[-1] == ("control", {"sampling": {"guidance": 3.0, "temperature": 1.3, "top_k": 40},
                                              "prompt": "a one"})
    assert srv.fake.playing and server.state["take"]["preset"] == "a1"
    st = server.status()
    assert st["program"]["preset"] == "a1" and st["program"]["n"] == 2


def test_a_program_past_the_end_is_ignored(srv):
    srv.tick()
    before = list(srv.fake.calls)
    srv.tick(program=3)
    srv.tick(program=127)
    assert srv.fake.calls == before and "program" not in server.state and "take" not in server.state


def test_notes_start_nothing_while_musicgen_is_active(srv):
    server.state["active"] = "musicgen"
    srv.tick([])
    assert srv.tick([60]) is None and srv.fake.calls == []
