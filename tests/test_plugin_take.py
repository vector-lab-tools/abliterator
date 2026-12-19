# Abliterator. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
"""Takes played on the plugin's ring: nothing saved at stop, a bounded window of the take kept, and sound-card takes
as before. The engine runs with the model's step replaced by a fixed source and its outputs replaced by stand-ins,
so no model, sound card or ring file is used; everything written goes to temporary folders."""
import sys
import threading
import time
import types

import numpy as np
import pytest

_si = sys.getswitchinterval()
from abliterator import mrt2_proc as M  # noqa: E402
sys.setswitchinterval(_si)               # the engine sets 1 ms for its own process; the other tests keep the default

HOP, SR = M.HOP, M.SR


def source(f: int) -> np.ndarray:
    """Frame f of the stand-in model: a ramp over the take's samples, the same in both channels."""
    i = np.arange(f * HOP, (f + 1) * HOP)
    x = ((i % 9973) / 9973.0 - 0.5) * 0.2
    return np.repeat(x[:, None], 2, axis=1).astype(np.float32)


class FakeStream:
    latency = M.DEVICE_S

    def __init__(self):
        self.started = self.stopped = self.closed = False

    @property
    def time(self):
        return time.perf_counter()

    def start(self):
        self.started = True

    def stop(self):
        self.stopped = True

    def close(self):
        self.closed = True

    def abort(self):
        pass


class FakeRing:
    def __init__(self, alive: bool):
        self.alive = alive

    def plugin_alive(self) -> bool:
        return self.alive


@pytest.fixture
def proc(tmp_path, monkeypatch):
    monkeypatch.setattr(M, "SESSIONS", tmp_path / "sessions")
    monkeypatch.setattr(M, "SNAPSHOTS", tmp_path / "snapshots")
    monkeypatch.setattr(M, "settle_heap", lambda: None)
    mlx = types.ModuleType("mlx")                           # the session save reads mlx's version only
    mlx.core = types.SimpleNamespace(__version__="test")
    monkeypatch.setitem(sys.modules, "mlx", mlx)
    monkeypatch.setitem(sys.modules, "mlx.core", mlx.core)
    p = M.Proc()
    p.opened = []

    def open_ring():
        p.stream, p.out_device, p.out_changed = FakeStream(), "Abliterator plugin", False
        p.opened.append("ring")

    def open_stream():
        p.stream, p.out_device, p.out_changed = FakeStream(), "card", False
        p.opened.append("card")
    p._open_ring, p._open_stream = open_ring, open_stream
    p.initial_state = lambda seed: None
    p._apply = lambda *a, **k: None
    p._step_snapping = lambda state, cond, anchors, anc, snp, f: (source(f), None)
    p._mod_units = lambda *a, **k: None
    p._read_scopes = lambda frame: None
    p._read_activity = lambda: None
    p.hooks = types.SimpleNamespace(frame=0, meas=None, probes=None, measuring=False)
    yield p
    for t in threading.enumerate():                         # a sound-card take's save finishes inside tmp_path
        if t.name == "save-session":
            t.join(30)


def start(p, plugin: bool):
    p.pring = FakeRing(plugin)
    p.play({"id": "test", "name": "test", "prompt": "test"}, 1)


def drive(p, frames: int, watch=None):
    """`frames` model frames generated, and the callback run on whole blocks while there is sound for them. Returns
    the blocks the callback wrote, in order."""
    outs = []
    st = types.SimpleNamespace(output_underflow=False)
    for _ in range(frames):
        p._generate_one()
        while len(p.buf) + sum(len(r) for r in p.ring) >= p.block:
            out = np.zeros((p.block, 2), np.float32)
            now = time.perf_counter()
            p._callback(out, p.block, types.SimpleNamespace(currentTime=now, outputBufferDacTime=now + 0.04), st)
            outs.append(out)
        if watch:
            watch(p)
    return outs


def held(p):
    return len(p.recorded), sum(len(y) for y, _ in p.heard)


def test_the_take_kind_is_decided_at_play_and_kept_through_a_reconnect(proc):
    start(proc, plugin=True)
    assert proc.plugin_take and proc.opened == ["ring"]
    proc.pring.alive = False
    proc.reconnect()
    assert proc.opened == ["ring", "card"] and proc.plugin_take
    proc.stop()
    start(proc, plugin=False)
    assert not proc.plugin_take
    proc.pring.alive = True
    proc.reconnect()
    assert proc.opened[-2:] == ["card", "ring"] and not proc.plugin_take
    proc.stop()


def test_a_plugin_take_stops_without_saving(proc, tmp_path):
    start(proc, plugin=True)
    drive(proc, 100)
    before = {t.name for t in threading.enumerate()}
    assert proc.stop() is None
    assert proc.stream.stopped and proc.stream.closed
    assert "save-session" not in {t.name for t in threading.enumerate()} - before
    assert not (tmp_path / "sessions").exists()
    assert not list(tmp_path.rglob("*.wav")) and not list(tmp_path.rglob("*.json"))


def test_a_long_plugin_take_holds_a_bounded_window(proc):
    start(proc, plugin=True)
    peak = [0, 0]

    def watch(p):
        f, s = held(p)
        peak[0], peak[1] = max(peak[0], f), max(peak[1], s)
    n = 3 * 2 * M.PLUGIN_KEEP_FRAMES + 37                  # three cuts and more
    outs = drive(proc, n, watch)
    assert peak[0] < 2 * M.PLUGIN_KEEP_FRAMES
    assert peak[1] < 2 * M.PLUGIN_KEEP_SAMPLES + proc.block
    assert held(proc)[0] >= M.PLUGIN_KEEP_FRAMES and held(proc)[1] >= M.PLUGIN_KEEP_SAMPLES - proc.block
    st = proc.status()
    assert st["frames_recorded"] == n == proc.rec_n          # the counts are the whole take's
    assert st["samples_heard"] == len(outs) * proc.block
    assert proc.heard_drop == proc.heard_n - held(proc)[1]
    # the frames kept are the take's last ones
    k = len(proc.recorded)
    assert all(np.array_equal(a, source(f)) for a, f in zip(proc.recorded, range(n - k, n)))
    # heard_from takes absolute offsets from the take's start and returns what was played there
    played = np.concatenate(outs)
    s0 = proc.heard_n - 3 * SR
    assert np.array_equal(proc.heard_from(s0, unity=False), played[s0:])
    # the scope's fallback (before the first block is played) still finds its 3 s
    assert len(proc.recorded[-int(3.0 * 1000 / M.FRAME_MS):]) == 75
    assert proc.scope() is not None
    assert proc.stop() is None


def test_snap_refuses_in_a_plugin_take_and_after_it(proc, tmp_path):
    start(proc, plugin=True)
    drive(proc, 50)
    with pytest.raises(RuntimeError, match="plugin"):
        proc.snapshot(4.0)
    proc.stop()
    with pytest.raises(RuntimeError, match="plugin"):
        proc.snapshot(4.0)
    assert not (tmp_path / "snapshots").exists()


def test_a_sound_card_take_keeps_everything_and_saves_as_before(proc, tmp_path):
    import soundfile as sf
    start(proc, plugin=False)
    n = 2 * M.PLUGIN_KEEP_FRAMES + 25                        # past the point a plugin take would cut
    outs = drive(proc, n)
    assert held(proc) == (n, len(outs) * proc.block) and proc.heard_drop == 0
    proc.kept = True                                         # a clip was made from it (since 0.7.6 a take is saved only then)
    name = proc.stop()
    assert name
    for t in threading.enumerate():
        if t.name == "save-session":
            t.join(30)
    d = tmp_path / "sessions"
    pre, sr = sf.read(d / f"{name}.wav", dtype="float32")
    post, _ = sf.read(d / f"{name}.post.wav", dtype="float32")
    assert sr == SR and len(pre) == n * HOP
    assert np.array_equal(pre, np.concatenate([source(f) for f in range(n)]))
    assert np.array_equal(post, np.concatenate(outs))
    assert (d / f"{name}.json").exists()


def test_a_sound_card_take_still_snaps(proc, tmp_path):
    start(proc, plugin=False)
    drive(proc, 150)
    r = proc.snapshot(2.0)
    assert (tmp_path / "snapshots" / f"{r['snapshot']}.wav").exists()
    proc.stop()


def test_a_take_with_no_clip_made_from_it_is_not_saved(proc, tmp_path):
    start(proc, plugin=False)
    drive(proc, 30)
    assert proc.stop() is None
    assert not (tmp_path / "sessions").exists() or not any((tmp_path / "sessions").glob("*.json"))
