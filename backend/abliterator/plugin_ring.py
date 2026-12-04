# Abliterator: the engine's side of the plugin ring.
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
The plugin ring (protocol 1, plugin/RING.md): a memory-mapped file through which the engine's sound, after the whole
master chain, reaches the Abliterator AU/VST3 plugin in a host, and the host's transport reaches the engine.

  Ring        opens the file, or makes it when it is missing, of the wrong size, or has the wrong magic or version
              (magic written last); maps it shared; reads and writes the header's fields through aligned numpy views;
              writes frames into free space, then passes a barrier, then stores write_pos; judges the plugin alive
              when its counter has changed within LIVE_S of this side's clock; raises engine_alive every
              HEARTBEAT_S from a thread of its own while the process runs.
  RingWriter  a stand-in for the sound card's OutputStream: a thread that calls the same callback the card would,
              in blocks of the engine's block size, and writes each block into the ring, keeping the fill near
              target_lead and sleeping a millisecond or two when it is there. The plugin's reading paces it, as the
              card's requests pace the callback.
  HostTransport  the host's transport flag read for its edges: 0 to 1 starts a take, 1 to 0 stops it (the server
              runs it, since the server holds the preset and seed a take starts from).

The engine is the only writer of write_pos, engine_state, engine_alive and target_lead; the plugin of read_pos,
plugin_alive, host_playing, underruns and host_rate. Nothing here opens an audio device.
"""
from __future__ import annotations

import mmap
import os
import threading
import time
import traceback
from pathlib import Path
from types import SimpleNamespace
from typing import Callable, Optional

import numpy as np

PATH = Path.home() / "Library" / "Application Support" / "Abliterator" / "plugin.ring"
MAGIC, VERSION = 0x524C4241, 1                   # "ABLR" read as a little-endian u32
SAMPLE_RATE, CHANNELS, CAPACITY = 48000, 2, 65536
HEADER = 128
SIZE = HEADER + CAPACITY * CHANNELS * 4           # 524,416 bytes
TARGET_LEAD = 3840                                # frames the engine keeps in the ring: 80 ms
LIVE_S = 0.5                                      # a counter unchanged for longer than this: the other side is gone
HEARTBEAT_S = 0.05                                # how often the engine raises engine_alive (RING.md asks for 100 ms)

# The header (RING.md): name, byte offset, numpy type. Every field is aligned to its size.
FIELDS = {
    "magic": (0, "<u4"), "version": (4, "<u4"), "sample_rate": (8, "<u4"), "channels": (12, "<u4"),
    "capacity": (16, "<u4"), "engine_state": (20, "<u4"), "write_pos": (24, "<u8"), "read_pos": (32, "<u8"),
    "engine_alive": (40, "<u8"), "plugin_alive": (48, "<u8"), "host_playing": (56, "<u4"), "underruns": (60, "<u4"),
    "target_lead": (64, "<u4"), "host_rate": (68, "<u4"),
}
STOPPED, READY, PLAYING = 0, 1, 2                 # engine_state


class Ring:
    def __init__(self, path: Path = PATH):
        self.path = Path(path)
        self.made = False                         # this side made the file (it was missing or not protocol 1)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o644)
        self.mm = None
        if os.fstat(self.fd).st_size == SIZE:
            # A file of the right size may be mapped by the plugin in a host, so it is never truncated: a truncation
            # under a live mapping crashes the host at its next read. A bad header is given 500 ms, in case the other
            # side is part way through making it, then made again in place.
            self._map()
            for _ in range(2):
                if self._good():
                    self._ready()
                    return
                time.sleep(0.5)
            self._make(in_place=True)
            self._ready()
            return
        self._make()
        self._ready()

    # ------------------------------------------------------------------ the file
    def _map(self):
        self.mm = mmap.mmap(self.fd, SIZE, flags=mmap.MAP_SHARED, prot=mmap.PROT_READ | mmap.PROT_WRITE)
        self.f = {k: np.ndarray((1,), t, buffer=self.mm, offset=o) for k, (o, t) in FIELDS.items()}

    def _unmap(self):
        self.f = {}
        self.mm.close()
        self.mm = None

    def _good(self) -> bool:
        return int(self.f["magic"][0]) == MAGIC and int(self.f["version"][0]) == VERSION

    def _make(self, in_place: bool = False):
        """Every header field written, magic last, on a zeroed file: a new or wrong-sized file is truncated to the full
        size (the bytes it grows by read as zero); a file of the right size is zeroed through the mapping it already
        has, magic first, so a reader sees it as not ready while it is made."""
        if in_place:
            self.f["magic"][0] = 0
            self.mm[:] = bytes(SIZE)
        else:
            os.ftruncate(self.fd, 0)
            os.ftruncate(self.fd, SIZE)
            self._map()
        for k, v in (("version", VERSION), ("sample_rate", SAMPLE_RATE), ("channels", CHANNELS),
                     ("capacity", CAPACITY), ("target_lead", TARGET_LEAD)):
            self.f[k][0] = v
        with threading.Lock():                    # a full barrier: the fields are stored before magic
            pass
        self.f["magic"][0] = MAGIC
        self.made = True

    def _ready(self):
        self.capacity = int(self.f["capacity"][0])
        self.samples = np.ndarray((self.capacity, CHANNELS), "<f4", buffer=self.mm, offset=HEADER)
        self._barrier = threading.Lock()
        self._seen = {}                           # counter name: (last value read, perf_counter when it last changed)
        self._seen_lock = threading.Lock()
        self._beat: Optional[threading.Thread] = None
        self._beat_stop = threading.Event()

    def close(self):
        """engine_state 0, the heartbeat stopped, the file unmapped."""
        self.stop_heartbeat()
        if self.mm is not None:
            self.engine_state = STOPPED
            self.samples = None
            self._unmap()
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

    def __getitem__(self, name: str) -> int:
        return int(self.f[name][0])

    # ------------------------------------------------------------------ the fields the engine writes
    @property
    def engine_state(self) -> int:
        return self["engine_state"]

    @engine_state.setter
    def engine_state(self, v: int):
        self.f["engine_state"][0] = int(v)

    @property
    def target_lead(self) -> int:
        return self["target_lead"]

    @target_lead.setter
    def target_lead(self, v: int):
        self.f["target_lead"][0] = int(v)

    # ------------------------------------------------------------------ the fields the plugin writes
    @property
    def host_playing(self) -> bool:
        return self["host_playing"] == 1

    @property
    def underruns(self) -> int:
        return self["underruns"]

    @property
    def write_pos(self) -> int:
        return self["write_pos"]

    @property
    def read_pos(self) -> int:
        return self["read_pos"]

    # ------------------------------------------------------------------ writing
    def fill(self) -> int:
        """Frames written and not yet read. Above capacity when the plugin was away (it then skips ahead)."""
        return self["write_pos"] - self["read_pos"]

    def free(self) -> int:
        return max(0, self.capacity - self.fill())

    def write(self, frames: np.ndarray) -> int:
        """As many of these (n, 2) float32 frames as there is room for, then the barrier, then write_pos. Returns the
        number written."""
        w = self["write_pos"]
        n = min(len(frames), self.free())
        if n <= 0:
            return 0
        i = w % self.capacity
        k = min(n, self.capacity - i)
        self.samples[i:i + k] = frames[:k]
        self.samples[:n - k] = frames[k:n]
        with self._barrier:                       # the samples are stored before write_pos
            pass
        self.f["write_pos"][0] = w + n            # one aligned 8-byte store
        return n

    # ------------------------------------------------------------------ liveness
    def _changed_within(self, name: str, now: Optional[float] = None) -> bool:
        """Whether a counter has changed within LIVE_S of this side's clock. The first reading only sets the baseline,
        so a side is judged alive once it has been seen to change."""
        now = time.perf_counter() if now is None else now
        v = self[name]
        with self._seen_lock:
            last, at = self._seen.get(name, (None, float("-inf")))
            if last is not None and v != last:
                at = now
            self._seen[name] = (v, at)
        return now - at < LIVE_S

    def plugin_alive(self, now: Optional[float] = None) -> bool:
        return self._changed_within("plugin_alive", now)

    def engine_alive(self, now: Optional[float] = None) -> bool:
        return self._changed_within("engine_alive", now)

    def beat(self):
        """engine_alive raised by one."""
        self.f["engine_alive"][0] = self["engine_alive"] + 1

    def start_heartbeat(self, every: float = HEARTBEAT_S):
        """A thread that raises engine_alive every `every` seconds, and reads plugin_alive at the same rate, so a
        liveness question asked at ▶ is answered from a recent history."""
        if self._beat is not None:
            return

        def run():
            while not self._beat_stop.wait(every):
                self.beat()
                self.plugin_alive()
        self._beat_stop.clear()
        self.beat()
        self.plugin_alive()
        self._beat = threading.Thread(target=run, name="ring-heartbeat", daemon=True)
        self._beat.start()

    def stop_heartbeat(self):
        if self._beat is not None:
            self._beat_stop.set()
            self._beat.join()
            self._beat = None


class RingWriter:
    """The sound card's stream, as far as the engine uses it (start, stop, close, abort, time, latency), on the ring.
    The callback is called as a sounddevice callback is: (out, frames, time, status), with `out` an (frames, 2)
    float32 array to fill; time.currentTime is now and time.outputBufferDacTime is when the block will be read, both
    on time.perf_counter's clock; status.output_underflow is set when the plugin's underruns rose since the last
    block."""

    name = "Abliterator plugin"

    def __init__(self, ring: Ring, callback: Callable, block: int, target_lead: int = TARGET_LEAD,
                 prepare: Optional[Callable[[], None]] = None, idle_s: float = 0.0015):
        self.ring, self.callback, self.block = ring, callback, int(block)
        self.target = int(target_lead)
        self.prepare = prepare                    # run first on the writer's thread (the engine asks for user-interactive QoS)
        self.idle_s = idle_s
        self.last_fill = None                     # perf_counter of the last block written
        self.blocks = 0
        self.closed = False
        self.error: Optional[str] = None
        self._halt = threading.Event()
        self._t: Optional[threading.Thread] = None

    @property
    def time(self) -> float:
        return time.perf_counter()

    @property
    def latency(self) -> float:
        """The ring's lead, in seconds: the plugin's own buffering in the host is not known here."""
        return self.target / SAMPLE_RATE

    @property
    def active(self) -> bool:
        return self._t is not None and self._t.is_alive()

    def start(self):
        if self.active:
            return
        self.ring.target_lead = self.target
        self.ring.engine_state = PLAYING
        self._halt.clear()
        self._t = threading.Thread(target=self._run, name="ring-writer", daemon=True)
        self._t.start()

    def stop(self):
        """The thread ended after the block it is writing; engine_state back to ready."""
        self._halt.set()
        if self._t is not None and self._t is not threading.current_thread():
            self._t.join()
        self._t = None
        if self.ring.mm is not None and self.ring.engine_state == PLAYING:
            self.ring.engine_state = READY

    abort = stop

    def close(self):
        self.stop()
        self.closed = True

    def _run(self):
        if self.prepare is not None:
            self.prepare()
        under = self.ring.underruns
        while not self._halt.is_set():
            fill = self.ring.fill()
            if fill >= self.target or self.ring.free() < self.block:
                time.sleep(self.idle_s)
                continue
            now = time.perf_counter()
            u = self.ring.underruns
            status = SimpleNamespace(output_underflow=u != under, output_overflow=False, priming_output=False)
            under = u
            when = SimpleNamespace(currentTime=now, outputBufferDacTime=now + fill / SAMPLE_RATE, inputBufferAdcTime=0.0)
            out = np.zeros((self.block, CHANNELS), np.float32)
            try:
                self.callback(out, self.block, when, status)
            except Exception as e:                # as sounddevice does: the error printed and the stream ended
                traceback.print_exc()
                self.error = f"{type(e).__name__}: {e}"
                break
            self.ring.write(out)
            self.last_fill = now
            self.blocks += 1


class HostTransport:
    """The host's transport, read from the ring: on host_playing 0 to 1 `start` is called, on 1 to 0 `stop`. Only
    edges act, so a take started from the page is not stopped by a host that was never playing. While the plugin is
    not alive nothing changes (its flag may be stale). `ready` says whether a take can start now; while it cannot, a
    rising edge waits and is taken when it can. Call tick() about every 20 ms."""

    def __init__(self, ring: Ring, start: Callable[[], None], stop: Callable[[], None],
                 ready: Callable[[], bool] = lambda: True):
        self.ring, self.start, self.stop, self.ready = ring, start, stop, ready
        self.was = False                          # the host's transport as last acted on

    def tick(self, now: Optional[float] = None) -> Optional[str]:
        """Reads the flag once; returns "start" or "stop" when it acted."""
        if not self.ring.plugin_alive(now):
            return None
        playing = self.ring.host_playing
        if playing and not self.was:
            if not self.ready():
                return None
            self.was = True
            self.start()
            return "start"
        if not playing and self.was:
            self.was = False
            self.stop()
            return "stop"
        return None
