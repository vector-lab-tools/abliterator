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
        assert path.stat().st_size == 524416 == R.SIZE
        assert (r["magic"], r["version"], r["sample_rate"], r["channels"], r["capacity"]) == (0x524C4241, 1, 48000, 2, 65536)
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
        assert b["magic"] == R.MAGIC and b["version"] == 1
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
             ("target_lead", 64, "I"), ("host_rate", 68, "I")]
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
    assert struct.unpack_from("<2f", raw, 128) == (0.25, -0.5)          # samples from byte 128, left then right
    assert struct.unpack_from("<2f", raw, 128 + (CAP - 1) * 8) == (1.5, -2.0)
    assert len(raw) == 128 + CAP * 8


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


# ---------------------------------------------------------------------------------------------- the host's transport
def test_host_transport_acts_on_edges_only(ring):
    calls = []
    ok = [False]
    h = R.HostTransport(ring, lambda: calls.append("start"), lambda: calls.append("stop"), ready=lambda: ok[0])
    t = [100.0]

    def tick(playing):
        ring.f["plugin_alive"][0] = ring["plugin_alive"] + 1
        ring.f["host_playing"][0] = playing
        t[0] += 0.02
        return h.tick(now=t[0])

    tick(0)
    for _ in range(5):                                                  # a take from the page: a stopped host stops nothing
        assert tick(0) is None
    assert tick(1) is None                                              # not ready: the edge waits
    ok[0] = True
    assert tick(1) == "start"
    assert tick(1) is None
    ring.f["host_playing"][0] = 0                                       # the plugin gone: its flag is not read
    t[0] += 1.0
    assert h.tick(now=t[0]) is None
    assert tick(0) == "stop"
    assert tick(0) is None
    assert calls == ["start", "stop"]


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
