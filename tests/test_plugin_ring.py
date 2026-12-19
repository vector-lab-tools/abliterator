# Abliterator. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
"""The plugin ring (plugin_ring.py, plugin/RING.md): the file, its header, writing across the wrap and into free space
only, the reader's overrun rule, liveness, the host's transport, and a writer thread paced by a reader in real time.
Every ring here is in a temporary folder; no audio device and no model."""
import os
import struct
import time

import numpy as np
import pytest

from abliterator import plugin_ring as R

CAP = R.CAPACITY


@pytest.fixture
def path(tmp_path):
    return tmp_path / "Abliterator" / "plugin.ring"


@pytest.fixture
def ring(path):
    r = R.Ring(path)
    yield r
    r.close()


class Reader:
    """The plugin's side as RING.md gives it, on a mapping of its own: read write_pos, skip ahead when the plugin was
    away, copy at most what is there, store read_pos; plugin_alive raised on every block."""

    def __init__(self, path):
        self.ring = R.Ring(path)

    def read(self, n: int) -> np.ndarray:
        f = self.ring.f
        f["plugin_alive"][0] = int(f["plugin_alive"][0]) + 1
        w, r = int(f["write_pos"][0]), int(f["read_pos"][0])
        if w - r > CAP:
            r = w - int(f["target_lead"][0])
        k = min(n, w - r)
        out = self.ring.samples[(r + np.arange(k)) % CAP].copy()
        f["read_pos"][0] = r + k
        return out

    def close(self):
        """Unmapped without touching the engine's fields."""
        self.ring._unmap()
        os.close(self.ring.fd)


def ramp(a: int, n: int) -> np.ndarray:
    x = np.arange(a, a + n, dtype=np.float32)
    return np.stack([x, -x], axis=1)


# ---------------------------------------------------------------------------------------------- the file
def test_made_with_the_folder_and_the_full_size(path):
    assert not path.parent.exists()
    r = R.Ring(path)
    try:
        assert r.made
        assert path.stat().st_size == 524800 == R.SIZE
        assert (r["magic"], r["version"], r["sample_rate"], r["channels"], r["capacity"]) == (0x524C4241, 2, 48000, 2, 65536)
        assert r["target_lead"] == 3840
        assert r["write_pos"] == r["read_pos"] == r["engine_state"] == 0
        assert not r.samples.any()
    finally:
        r.close()
    assert path.read_bytes()[:4] == b"ABLR"


def test_reopened_without_truncating_or_zeroing(path):
    a = R.Ring(path)
    a.write(ramp(1, 1000))
    a.f["read_pos"][0] = 200
    a.close()
    b = R.Ring(path)
    try:
        assert not b.made
        assert b.write_pos == 1000 and b.read_pos == 200
        assert np.array_equal(b.samples[:1000], ramp(1, 1000))
    finally:
        b.close()


@pytest.mark.parametrize("spoil", ["magic", "version", "size"])
def test_remade_when_wrong(path, spoil):
    a = R.Ring(path)
    a.write(ramp(1, 100))
    a.close()
    if spoil == "size":
        with open(path, "r+b") as fh:
            fh.truncate(1000)
    else:
        with open(path, "r+b") as fh:
            fh.seek(0 if spoil == "magic" else 4)
            fh.write(struct.pack("<I", 7))
    b = R.Ring(path)
    try:
        assert b.made and path.stat().st_size == R.SIZE
        assert b["magic"] == R.MAGIC and b["version"] == 2
        assert b.write_pos == 0 and not b.samples.any()
    finally:
        b.close()


def test_a_right_sized_file_is_made_again_in_place_never_truncated(path):
    """A host may have the file mapped: a right-sized file with a bad header keeps its inode and size while it is made
    again, so another mapping of it stays readable."""
    import mmap
    a = R.Ring(path)
    a.write(ramp(1, 100))
    a.close()
    with open(path, "r+b") as fh:
        fh.write(struct.pack("<I", 7))                       # magic spoiled
    ino = path.stat().st_ino
    fd = os.open(path, os.O_RDWR)
    other = mmap.mmap(fd, R.SIZE, flags=mmap.MAP_SHARED, prot=mmap.PROT_READ | mmap.PROT_WRITE)
    try:
        b = R.Ring(path)
        try:
            assert b.made and path.stat().st_ino == ino and path.stat().st_size == R.SIZE
            assert struct.unpack_from("<I", other, 0)[0] == R.MAGIC    # the other mapping sees the new header
            assert other[R.SIZE - 1] == 0                              # and can still read its last byte
        finally:
            b.close()
    finally:
        other.close()
        os.close(fd)


def test_header_offsets_match_ring_md(ring, path):
    """Each field written through its view lands at RING.md's offset, little-endian, at its size."""
    table = [("magic", 0, "I"), ("version", 4, "I"), ("sample_rate", 8, "I"), ("channels", 12, "I"),
             ("capacity", 16, "I"), ("engine_state", 20, "I"), ("write_pos", 24, "Q"), ("read_pos", 32, "Q"),
             ("engine_alive", 40, "Q"), ("plugin_alive", 48, "Q"), ("host_playing", 56, "I"), ("underruns", 60, "I"),
             ("target_lead", 64, "I"), ("host_rate", 68, "I"), ("note_seq", 384, "I"), ("note_count", 388, "I"),
             ("program_seq", 456, "I"), ("program", 460, "I"), ("offline", 464, "I")]
    assert [(k, o) for k, o, _ in table] == [(k, R.FIELDS[k][0]) for k in R.FIELDS]
    vals = {k: (0x0102030405060708 + i if t == "Q" else 0x01020300 + i) for i, (k, _, t) in enumerate(table)}
    for k, v in vals.items():
        ring.f[k][0] = v
    ring.samples[0] = [0.25, -0.5]
    ring.samples[CAP - 1] = [1.5, -2.0]
    ring.mm.flush()
    raw = path.read_bytes()
    for k, o, t in table:
        assert o % struct.calcsize(t) == 0
        assert struct.unpack_from("<" + t, raw, o)[0] == vals[k], k
    assert raw[72:128] == bytes(56)                                     # reserved
    assert struct.unpack_from("<2f", raw, 512) == (0.25, -0.5)          # samples from byte 512, left then right
    assert struct.unpack_from("<2f", raw, 512 + (CAP - 1) * 8) == (1.5, -2.0)
    assert len(raw) == 512 + CAP * 8


def test_parameter_arrays_match_ring_md(ring, path):
    """host_value at 128, host_seq at 192, engine_value at 256, engine_seq at 320, sixteen each; nothing else written."""
    table = [("host_value", 128, "f"), ("host_seq", 192, "I"), ("engine_value", 256, "f"), ("engine_seq", 320, "I")]
    assert {k: o for k, o, _ in table} == {k: R.ARRAYS[k][0] for k in R.ARRAYS}
    for k, _, t in table:
        for i in range(R.SLOTS):
            ring.a[k][i] = (i + 0.5) if t == "f" else 1000 + i
    ring.mm.flush()
    raw = path.read_bytes()
    for k, o, t in table:
        assert o % 4 == 0
        got = struct.unpack_from(f"<16{t}", raw, o)
        assert got == tuple((i + 0.5) if t == "f" else 1000 + i for i in range(16)), k
    assert raw[384:512] == bytes(128)


def test_parameter_table_matches_ring_md():
    assert R.PARAMS == [("macro1", 0, 1, 0), ("macro2", 0, 1, 0), ("macro3", 0, 1, 0), ("macro4", 0, 1, 0),
                        ("steer_x", -0.4, 0.4, 0), ("steer_y", -0.4, 0.4, 0), ("strength", 0, 8, 3),
                        ("temperature", 0.5, 2, 1.3), ("volume", 0, 1, 0.5)]


def test_a_protocol_1_file_is_remade(path):
    """A file of protocol 1's size (128-byte header) is the wrong size: made again at protocol 2's."""
    path.parent.mkdir(parents=True)
    with open(path, "wb") as fh:
        fh.write(struct.pack("<II", R.MAGIC, 1) + bytes(128 + CAP * 8 - 8))
    assert path.stat().st_size == 524416
    r = R.Ring(path)
    try:
        assert r.made and path.stat().st_size == R.SIZE and r["version"] == 2
        assert not r.a["host_seq"].any() and not r.a["engine_seq"].any()
    finally:
        r.close()


def test_engine_value_then_seq_and_host_value_read_after_seq(ring, path):
    plugin = Reader(path).ring
    try:
        ring.put_engine_value(6, 4.5)
        ring.put_engine_value(6, 5.0)
        assert plugin.engine_seq(6) == 2 and plugin.engine_value(6) == 5.0
        plugin.a["host_value"][8] = 0.25
        plugin.a["host_seq"][8] = 1
        assert ring.host_seqs()[8] == 1 and ring.host_value(8) == 0.25
    finally:
        plugin._unmap()
        os.close(plugin.fd)


def host_write(ring, slot, v):
    """The plugin's write: the value, then its sequence number raised."""
    ring.a["host_value"][slot] = v
    ring.a["host_seq"][slot] = int(ring.a["host_seq"][slot]) + 1


def test_params_start_publishes_all_and_ignores_earlier_host_writes(ring):
    host_write(ring, 8, 0.9)                                            # written before the engine was ready
    p = R.Params(ring)
    vals = [0.1, 0, 0, 0, 0.2, -0.1, 3.0, 1.3, 0.5]
    applied = []
    done, pub = p.tick(lambda: vals, lambda c: applied.append(c) or c)
    assert pub == list(range(9)) and not applied
    assert [ring.engine_seq(i) for i in range(9)] == [1] * 9
    assert np.allclose([ring.engine_value(i) for i in range(9)], vals)
    assert ring.engine_seq(9) == 0                                      # unused slots stay zero
    assert p.tick(lambda: vals, lambda c: applied.append(c) or c) == ({}, [])


def test_params_apply_host_changes_without_echo_and_publish_engine_changes(ring):
    p = R.Params(ring)
    vals = [0.0, 0, 0, 0, 0, 0, 3.0, 1.3, 0.5]
    p.tick(lambda: vals, lambda c: c)

    def apply(c):
        for i, v in c.items():
            vals[i] = v
        return c
    host_write(ring, 0, 0.7)
    host_write(ring, 6, 9.0)                                            # out of range: clamped
    done, pub = p.tick(lambda: vals, apply)
    assert done == {0: pytest.approx(0.7), 6: 8.0} and pub == []        # applied, not written back
    assert ring.engine_seq(0) == 1 and ring.engine_seq(6) == 1
    vals[8] = 0.8                                                       # the page moves Volume
    vals[7] = 1.3 + 1e-5                                                # below EPS of the range: no change
    assert p.tick(lambda: vals, apply) == ({}, [8])
    assert ring.engine_seq(8) == 2 and ring.engine_value(8) == pytest.approx(0.8)
    vals[4] = 1.5                                                       # a dose past the musical range: published clamped
    assert p.tick(lambda: vals, apply)[1] == [4] and ring.engine_value(4) == pytest.approx(0.4)
    vals[4] = 1.6
    assert p.tick(lambda: vals, apply)[1] == []


def test_params_a_zero_seq_is_no_write(ring):
    """A file made again under the engine: every host_seq back to 0, which is not a write, then 1 at the next one."""
    p = R.Params(ring)
    host_write(ring, 2, 0.3)
    host_write(ring, 2, 0.4)
    vals = [0.0] * 4 + [0, 0, 3.0, 1.3, 0.5]
    p.tick(lambda: vals, lambda c: c)
    ring.a["host_value"][:] = 0
    ring.a["host_seq"][:] = 0
    assert p.tick(lambda: vals, lambda c: c) == ({}, [])
    host_write(ring, 2, 0.6)
    assert p.tick(lambda: vals, lambda c: c)[0] == {2: pytest.approx(0.6)}


# ---------------------------------------------------------------------------------------------- writing and reading
def test_write_and_read_across_the_wrap(path, ring):
    start = CAP - 100
    ring.f["write_pos"][0] = start
    ring.f["read_pos"][0] = start
    rd = Reader(path)
    try:
        assert ring.write(ramp(10, 300)) == 300
        assert ring.write_pos == start + 300
        assert np.array_equal(ring.samples[CAP - 100:], ramp(10, 100))
        assert np.array_equal(ring.samples[:200], ramp(110, 200))
        got = rd.read(1000)
        assert np.array_equal(got, ramp(10, 300))
        assert ring.read_pos == start + 300 and ring.fill() == 0
    finally:
        rd.close()


def test_writes_only_into_free_space(ring):
    assert ring.free() == CAP
    assert ring.write(ramp(0, CAP - 10)) == CAP - 10
    assert ring.free() == 10
    assert ring.write(ramp(CAP - 10, 100)) == 10
    assert ring.free() == 0 and ring.write(ramp(0, 5)) == 0
    assert ring.write_pos == CAP
    ring.f["read_pos"][0] = 64                                          # the reader took 64: room for 64, wrapping to the start
    assert ring.write(ramp(CAP, 100)) == 64
    assert np.array_equal(ring.samples[:64], ramp(CAP, 64))


def test_reader_skips_ahead_when_it_was_away(path, ring):
    """write_pos - read_pos above capacity: the reader starts at write_pos - target_lead, and the engine sees no free space."""
    w = 5 * CAP + 1234
    for p in range(w - CAP, w, 4096):                                   # the last capacity's frames, as written
        n = min(4096, w - p)
        i = p % CAP
        ring.samples[(i + np.arange(n)) % CAP] = ramp(p, n)
    ring.f["write_pos"][0] = w
    ring.f["read_pos"][0] = 100
    assert ring.fill() > CAP and ring.free() == 0 and ring.write(ramp(0, 10)) == 0
    rd = Reader(path)
    try:
        got = rd.read(10000)
        assert len(got) == R.TARGET_LEAD
        assert np.array_equal(got, ramp(w - R.TARGET_LEAD, R.TARGET_LEAD))
        assert ring.read_pos == w and ring.free() == CAP
    finally:
        rd.close()


# ---------------------------------------------------------------------------------------------- liveness
def test_plugin_alive_when_its_counter_changed_within_half_a_second(ring):
    assert not ring.plugin_alive(now=10.0)                              # the first reading is a baseline
    ring.f["plugin_alive"][0] = 1
    assert ring.plugin_alive(now=10.1)
    assert ring.plugin_alive(now=10.59)
    assert not ring.plugin_alive(now=10.61)                             # unchanged for over 500 ms of our clock
    ring.f["plugin_alive"][0] = 2
    assert ring.plugin_alive(now=11.0)
    assert not ring.plugin_alive(now=12.0)


def test_heartbeat_raises_engine_alive(path, ring):
    plugin = Reader(path).ring                                          # the other side, judging the engine
    try:
        assert not plugin.engine_alive()
        a = ring["engine_alive"]
        ring.start_heartbeat(every=0.01)
        time.sleep(0.2)
        b = ring["engine_alive"]
        assert b - a >= 5
        assert plugin.engine_alive()
        ring.stop_heartbeat()
        time.sleep(0.05)
        assert ring["engine_alive"] == b                                # stopped with the thread
        time.sleep(0.5)
        assert not plugin.engine_alive()
    finally:
        plugin._unmap()
        os.close(plugin.fd)


def test_close_sets_engine_state_0(path):
    r = R.Ring(path)
    r.engine_state = R.READY
    r.close()
    assert struct.unpack_from("<I", path.read_bytes(), 20)[0] == 0


def test_note_block_matches_ring_md(ring, path):
    """notes u8 x 32 at 392 and velocities u8 x 32 at 424, oldest first; 468 to 512 reserved."""
    assert R.NOTE_ARRAYS == {"notes": (392, "u1"), "velocities": (424, "u1")} and R.MAX_NOTES == 32
    ring.a["notes"][:] = np.arange(32) + 40
    ring.a["velocities"][:] = np.arange(32) + 90
    ring.mm.flush()
    raw = path.read_bytes()
    assert struct.unpack_from("<32B", raw, 392) == tuple(range(40, 72))
    assert struct.unpack_from("<32B", raw, 424) == tuple(range(90, 122))
    assert raw[468:512] == bytes(44)
    assert 464 + 4 == 468


def plugin_notes(r, notes, vels=None):
    """The plugin's write as RING.md gives it: the notes and velocities, then note_count, then note_seq raised."""
    vels = vels if vels is not None else [100] * len(notes)
    r.a["notes"][:len(notes)] = notes
    r.a["velocities"][:len(vels)] = vels
    r.f["note_count"][0] = len(notes)
    r.f["note_seq"][0] = r["note_seq"] + 1


def test_held_notes_read_after_their_sequence_number(ring):
    assert ring.held_notes() == (0, (), ())
    plugin_notes(ring, [60, 64, 67], [10, 80, 127])
    assert ring.held_notes() == (1, (60, 64, 67), (10, 80, 127))
    plugin_notes(ring, [64, 67])
    assert ring.held_notes() == (2, (64, 67), (100, 100)) and ring.note_count == 2
    ring.f["note_count"][0] = 99                                        # out of range: taken as the most there can be
    assert ring.note_count == 32 and len(ring.held_notes()[1]) == 32


def test_a_torn_note_read_is_made_again(ring):
    """The plugin writes while the engine reads: the sequence number moves between the two readings of it, and the
    read is made once more, giving the new notes with the new number."""
    plugin_notes(ring, [60])
    real = ring._acquire
    calls = [0]

    def acquire():
        calls[0] += 1
        if calls[0] == 1:                                               # after the first read of note_seq
            plugin_notes(ring, [62, 65])
        real()
    ring._acquire = acquire
    seq, notes, _ = ring.held_notes()
    assert (seq, notes) == (2, (62, 65)) and calls[0] == 4


def test_program_and_offline_read(ring):
    assert ring.program_change() == (0, 0) and not ring.offline
    ring.f["program"][0] = 7
    ring.f["program_seq"][0] = 1
    ring.f["offline"][0] = 1
    assert ring.program_change() == (1, 7) and ring.offline


# ---------------------------------------------------------------------------------------------- the note gate
class Gate:
    """A NoteGate on the ring with a stand-in engine: start makes a take numbered from 1, stop ends it, take() names
    the take playing. The plugin's counter is raised at every tick, so it is alive unless `away`."""

    def __init__(self, ring):
        self.ring, self.calls, self.playing, self.n, self.ok = ring, [], None, 0, True
        self.t = 100.0
        self.away = False
        self.gate = R.NoteGate(ring, self.start, self.stop, take=lambda: self.playing, ready=lambda: self.ok)

    def start(self):
        self.n += 1
        self.playing = self.n
        self.calls.append("start")

    def stop(self):
        self.playing = None
        self.calls.append("stop")

    def page(self):
        """▶ on the page: a take the gate did not start."""
        self.n += 1
        self.playing = self.n

    def tick(self, notes=None, dt=0.02):
        if notes is not None:
            plugin_notes(self.ring, notes)
        if not self.away:
            self.ring.f["plugin_alive"][0] = self.ring["plugin_alive"] + 1
        self.t += dt
        return self.gate.tick(now=self.t)


def test_the_first_note_starts_a_take_that_runs_on_between_notes(ring):
    g = Gate(ring)
    g.tick([])
    assert g.tick([60]) == "start" and g.playing == 1
    assert g.tick([60, 64]) is None
    g.tick([])                                                          # released: the take goes on
    for _ in range(50):                                                 # a second with no notes
        assert g.tick() is None
    assert g.tick([62]) is None                                         # the next note plays the same take
    g.tick([])
    assert g.calls == ["start"] and g.playing == 1


def test_a_take_ends_after_the_idle_time_with_no_notes(ring):
    g = Gate(ring)
    g.gate.idle_s = 1.0
    g.tick([])
    g.tick([60])
    g.tick([])                                                          # last note held at the tick before
    for _ in range(48):
        assert g.tick() is None
    assert g.tick() == "stop" and g.calls == ["start", "stop"]          # 1 s after the last tick with notes held
    assert g.tick([60]) == "start"                                      # the next note starts a new one


def test_the_host_transport_stopping_ends_the_take(ring):
    g = Gate(ring)
    ring.f["host_playing"][0] = 1
    g.tick([])
    assert g.tick([60]) == "start"
    g.tick([])
    assert g.tick() is None
    ring.f["host_playing"][0] = 0
    assert g.tick() == "stop" and g.calls == ["start", "stop"]


def test_a_transport_that_was_never_playing_ends_nothing(ring):
    g = Gate(ring)
    g.tick([])
    g.tick([60])                                                        # played from a keyboard, Live stopped
    g.tick([])
    for _ in range(20):
        assert g.tick() is None
    assert g.playing == 1


def test_a_page_take_is_not_stopped_by_notes_it_never_received(ring):
    g = Gate(ring)
    g.tick([])
    assert g.tick([60]) == "start"                                      # a note take
    g.page()                                                            # ▶ on the page while the note is held
    ring.f["host_playing"][0] = 1
    g.tick([])
    ring.f["host_playing"][0] = 0
    for _ in range(10):
        assert g.tick() is None
    assert g.playing == 2 and g.calls == ["start"]                      # the transport's stop was not its to end


def test_a_page_take_that_receives_notes_is_taken_on(ring):
    g = Gate(ring)
    g.page()
    ring.f["host_playing"][0] = 1
    g.tick([])
    assert g.tick([60]) == "adopt" and g.playing == 1                   # not restarted
    g.tick([])
    ring.f["host_playing"][0] = 0
    assert g.tick() == "stop" and g.calls == ["stop"]


def test_a_note_waits_while_the_engine_is_not_ready(ring):
    g = Gate(ring)
    g.ok = False
    g.tick([])
    assert g.tick([60]) is None and g.playing is None
    g.ok = True
    assert g.tick() == "start"


def test_a_take_stopped_elsewhere_is_not_stopped_again(ring):
    g = Gate(ring)
    g.tick([])
    g.tick([60])
    g.playing = None                                                    # ■ on the page
    g.tick([])
    for _ in range(10):
        assert g.tick() is None
    assert g.calls == ["start"]


def test_stale_notes_start_nothing_and_a_plugin_gone_ends_its_take(ring):
    g = Gate(ring)
    plugin_notes(ring, [60])
    g.away = True
    g.tick()
    assert g.tick() is None and g.playing is None                       # never seen alive: its notes are not read
    g.away = False
    assert g.tick() == "start"                                          # seen alive: its held note starts a take
    g.away = True                                                       # the host has gone with the note held
    g.tick(dt=0.6)
    for _ in range(5):
        g.tick()
    assert g.calls == ["start", "stop"]


def test_host_playing_starts_nothing(ring):
    g = Gate(ring)
    g.tick([])
    ring.f["host_playing"][0] = 1
    for _ in range(10):
        assert g.tick() is None
    assert g.calls == []


def test_program_changes_are_found_by_their_sequence_number(ring):
    pc = R.ProgramChange(ring)
    alive = lambda: ring.f["plugin_alive"].__setitem__(0, ring["plugin_alive"] + 1)   # noqa: E731
    ring.f["program"][0], ring.f["program_seq"][0] = 3, 5               # written before this side started
    alive()
    assert pc.tick(now=1.0) is None
    alive()
    assert pc.tick(now=1.02) is None
    ring.f["program"][0] = 9
    ring.f["program_seq"][0] = 6
    alive()
    assert pc.tick(now=1.04) == 9
    alive()
    assert pc.tick(now=1.06) is None                                    # once per change
    ring.f["program"][0] = 9
    ring.f["program_seq"][0] = 7                                        # the same program again is a change
    alive()
    assert pc.tick(now=1.08) == 9


# ---------------------------------------------------------------------------------------------- the writer thread
def test_writer_paced_by_a_real_time_reader_keeps_a_ramp_continuous(path, ring):
    """A fake callback writes a ramp in 512-frame blocks; a reader takes 256 frames every 256/48000 s, as a host's
    audio thread would. What it reads is the ramp without a gap or a repeat, and the fill stays near the target."""
    made = [0]
    seen = []

    def callback(out, frames, t, status):
        assert out.shape == (frames, 2) and out.dtype == np.float32
        seen.append((t.currentTime, t.outputBufferDacTime, status.output_underflow))
        out[:] = ramp(made[0], frames)
        made[0] += frames

    w = R.RingWriter(ring, callback, 512)
    rd = Reader(path)
    got, fills = [], []
    w.start()
    try:
        assert ring.engine_state == R.PLAYING and ring.target_lead == R.TARGET_LEAD
        time.sleep(0.05)                                                # the writer fills to its target first
        t0 = time.perf_counter()
        n = 0
        while n < 48000 * 0.6:
            n += 256
            while time.perf_counter() < t0 + n / 48000:
                time.sleep(0.0005)
            got.append(rd.read(256))
            fills.append(ring.fill())
    finally:
        w.stop()
        rd.close()
    assert not w.active and ring.engine_state == R.READY
    y = np.concatenate(got)
    assert len(y) == n                                                  # never short
    assert np.array_equal(y, ramp(0, n))                                # continuous
    assert max(fills) <= R.TARGET_LEAD + 512
    assert np.median(fills) > R.TARGET_LEAD - 2 * 512
    assert all(dac >= now for now, dac, _ in seen)
    assert not any(u for _, _, u in seen)
    assert w.last_fill is not None and time.perf_counter() - w.last_fill < 0.5


def test_writer_is_held_to_real_time_by_a_reader_faster_than_real_time(path, ring):
    """A host rendering offline empties the ring as fast as frames arrive. The writer still calls the callback no
    faster than real time (plus its starting credit of the target lead and a block), because the model makes its
    frames in real time and frames asked for sooner would be dropouts."""
    made = [0]

    def callback(out, frames, t, status):
        out[:] = ramp(made[0], frames)
        made[0] += frames

    w = R.RingWriter(ring, callback, 512)
    rd = Reader(path)
    w.start()
    try:
        t0 = time.perf_counter()
        while time.perf_counter() < t0 + 0.5:
            rd.read(4096)                                               # as fast as it can
            time.sleep(0.0002)
        elapsed = time.perf_counter() - t0
    finally:
        w.stop()
        rd.close()
    allowed = elapsed * 48000 + R.TARGET_LEAD + 2 * 512
    assert made[0] <= allowed, (made[0], allowed)
    assert made[0] >= 0.8 * elapsed * 48000                              # and it keeps up with real time


def test_writer_waits_when_full_and_reports_the_plugins_underruns(ring):
    calls = []

    def callback(out, frames, t, status):
        calls.append(status.output_underflow)
        out[:] = 0.5

    w = R.RingWriter(ring, callback, 512, target_lead=1024)
    w.start()
    time.sleep(0.05)
    assert ring.fill() == 1024 and len(calls) == 2                      # filled to the target, then waits
    ring.f["underruns"][0] = 3                                          # the plugin ran short once
    ring.f["read_pos"][0] = 1024
    time.sleep(0.05)
    w.close()
    assert w.closed and calls[2] and not any(calls[3:])
    assert ring.engine_state == R.READY


def test_writer_ends_on_a_callback_error(ring):
    def callback(out, frames, t, status):
        raise ValueError("boom")

    w = R.RingWriter(ring, callback, 512)
    w.start()
    time.sleep(0.05)
    assert not w.active and "boom" in w.error and ring.write_pos == 0
    w.stop()
