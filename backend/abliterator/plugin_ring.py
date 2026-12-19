# Abliterator: the engine's side of the plugin ring.
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
The plugin ring (protocol 2, plugin/RING.md): a memory-mapped file through which the engine's sound, after the whole
master chain, reaches the Abliterator AU/VST3 plugin in a host, the MIDI notes and program changes the plugin
receives reach the server, and nine automatable parameters pass both ways.

  Ring        opens the file, or makes it when it is missing, of the wrong size, or has the wrong magic or version
              (magic written last); maps it shared; reads and writes the header's fields through aligned numpy views;
              writes frames into free space, then passes a barrier, then stores write_pos; judges the plugin alive
              when its counter has changed within LIVE_S of this side's clock; raises engine_alive every
              HEARTBEAT_S from a thread of its own while the process runs.
  RingWriter  a stand-in for the sound card's OutputStream: a thread that calls the same callback the card would,
              in blocks of the engine's block size, and writes each block into the ring, keeping the fill near
              target_lead and sleeping a millisecond or two when it is there. The plugin's reading paces it, as the
              card's requests pace the callback.
  NoteGate    takes from the held notes: note_count 0 to more than 0 starts a take (or takes on the one playing),
              which runs on between notes and ends when the host's transport stops, after IDLE_S with no notes, or
              when the plugin goes; the plugin gates the sound itself (the server runs it, since the server holds the
              preset and seed a take starts from).
  ProgramChange  the plugin's program changes, found by program_seq.
  Params      the parameters (PARAMS, RING.md's table): the host's changes found by their sequence numbers, and the
              engine's settings published when they differ from the last value applied from the host or published,
              so nothing the host sets is written back to it.

The engine is the only writer of write_pos, engine_state, engine_alive, target_lead, engine_value and engine_seq; the
plugin of read_pos, plugin_alive, host_playing, underruns, host_rate, host_value, host_seq, the note block (note_seq,
note_count, notes, velocities), program_seq, program and offline. host_playing starts nothing; its
fall from 1 to 0 ends a take the notes started. Nothing here opens an audio device.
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
MAGIC, VERSION = 0x524C4241, 2                   # "ABLR" read as a little-endian u32
SAMPLE_RATE, CHANNELS, CAPACITY = 48000, 2, 65536
HEADER = 512
SIZE = HEADER + CAPACITY * CHANNELS * 4           # 524,800 bytes
TARGET_LEAD = 3840                                # frames the engine keeps in the ring: 80 ms
LIVE_S = 0.5                                      # a counter unchanged for longer than this: the other side is gone
HEARTBEAT_S = 0.05                                # how often the engine raises engine_alive (RING.md asks for 100 ms)

# The header (RING.md): name, byte offset, numpy type. Every field is aligned to its size.
FIELDS = {
    "magic": (0, "<u4"), "version": (4, "<u4"), "sample_rate": (8, "<u4"), "channels": (12, "<u4"),
    "capacity": (16, "<u4"), "engine_state": (20, "<u4"), "write_pos": (24, "<u8"), "read_pos": (32, "<u8"),
    "engine_alive": (40, "<u8"), "plugin_alive": (48, "<u8"), "host_playing": (56, "<u4"), "underruns": (60, "<u4"),
    "target_lead": (64, "<u4"), "host_rate": (68, "<u4"),
    "note_seq": (384, "<u4"), "note_count": (388, "<u4"), "program_seq": (456, "<u4"), "program": (460, "<u4"),
    "offline": (464, "<u4"),
}
# The parameter arrays: name, byte offset, numpy type; SLOTS entries each.
SLOTS = 16
ARRAYS = {"host_value": (128, "<f4"), "host_seq": (192, "<u4"), "engine_value": (256, "<f4"), "engine_seq": (320, "<u4")}
# The held notes (RING.md, MIDI): name, byte offset, numpy type; MAX_NOTES entries each, oldest first.
MAX_NOTES = 32
NOTE_ARRAYS = {"notes": (392, "u1"), "velocities": (424, "u1")}
STOPPED, READY, PLAYING = 0, 1, 2                 # engine_state
IDLE_S = 30.0                                     # no notes held this long ends a take the notes started

# The parameters (RING.md): slot order, id, low, high, default. Values are the engine's settings before modulation.
PARAMS = [("macro1", 0.0, 1.0, 0.0), ("macro2", 0.0, 1.0, 0.0), ("macro3", 0.0, 1.0, 0.0), ("macro4", 0.0, 1.0, 0.0),
          ("steer_x", -0.4, 0.4, 0.0), ("steer_y", -0.4, 0.4, 0.0), ("strength", 0.0, 8.0, 3.0),
          ("temperature", 0.5, 2.0, 1.3), ("volume", 0.0, 1.0, 0.5)]
NPARAMS = len(PARAMS)
PARAM_IDS = [p[0] for p in PARAMS]
EPS = 1e-4                                        # a change smaller than this share of a parameter's range is not one


class Ring:
    def __init__(self, path: Path = PATH):
        self.path = Path(path)
        self.made = False                         # this side made the file (it was missing or not protocol 2)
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
        self.a = {k: np.ndarray((SLOTS,), t, buffer=self.mm, offset=o) for k, (o, t) in ARRAYS.items()}
        self.a.update({k: np.ndarray((MAX_NOTES,), t, buffer=self.mm, offset=o) for k, (o, t) in NOTE_ARRAYS.items()})

    def _unmap(self):
        self.f = {}
        self.a = {}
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
    def note_count(self) -> int:
        """How many notes the plugin holds, 0 to MAX_NOTES, read once (no sequence number needed for a single u32)."""
        return min(MAX_NOTES, self["note_count"])

    @property
    def offline(self) -> bool:
        return self["offline"] == 1

    def _acquire(self):
        """A barrier after a sequence number is read, so the data read next is not read before it."""
        with self._barrier:
            pass

    def held_notes(self) -> tuple:
        """(note_seq, notes, velocities): the sequence number, then the held notes and their velocities, oldest first.
        The sequence number is read again after the data; if it moved (the plugin wrote while this read), the read is
        made once more. The sequence number returned is the one read before the data, so a read torn twice is made
        again at the next call that finds the number moved."""
        for _ in range(2):
            seq = self["note_seq"]
            self._acquire()
            n = min(MAX_NOTES, self["note_count"])
            notes = tuple(min(127, int(v)) for v in self.a["notes"][:n])
            vels = tuple(min(127, max(1, int(v))) for v in self.a["velocities"][:n])
            self._acquire()
            if self["note_seq"] == seq:
                break
        return seq, notes, vels

    def program_change(self) -> tuple:
        """(program_seq, program), read as held_notes reads the notes."""
        for _ in range(2):
            seq = self["program_seq"]
            self._acquire()
            prog = self["program"]
            self._acquire()
            if self["program_seq"] == seq:
                break
        return seq, prog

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

    # ------------------------------------------------------------------ parameters
    def host_seqs(self, n: int = NPARAMS) -> np.ndarray:
        """The first n host_seq entries, read once. A changed one is followed by host_value() after the barrier."""
        return self.a["host_seq"][:n].copy()

    def host_value(self, i: int) -> float:
        """host_value[i], read after a barrier, so a value stored before its sequence number is the one read."""
        with self._barrier:
            pass
        return float(self.a["host_value"][i])

    def engine_seq(self, i: int) -> int:
        return int(self.a["engine_seq"][i])

    def engine_value(self, i: int) -> float:
        return float(self.a["engine_value"][i])

    def put_engine_value(self, i: int, v: float):
        """engine_value[i], then the barrier, then engine_seq[i] raised by one."""
        self.a["engine_value"][i] = float(v)
        with self._barrier:                       # the value is stored before its sequence number
            pass
        self.a["engine_seq"][i] = (int(self.a["engine_seq"][i]) + 1) & 0xFFFFFFFF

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
        """Fills the ring up to the target lead, and never faster than real time. The model makes its frames in real
        time, so a reader that empties the ring faster (a host rendering offline: export, bounce, freeze) would have
        the callback ask for frames not yet made, and every one would play as a dropout's cover. Credit for frames
        builds at the sample rate, up to the target lead and a block, and each block written spends a block of it: a
        reader in real time never meets the limit, and a faster one is held to real time."""
        if self.prepare is not None:
            self.prepare()
        under = self.ring.underruns
        cap = float(self.target + self.block)
        credit, at = cap, time.perf_counter()
        while not self._halt.is_set():
            t = time.perf_counter()
            credit, at = min(cap, credit + (t - at) * SAMPLE_RATE), t
            fill = self.ring.fill()
            if fill >= self.target or self.ring.free() < self.block or credit < self.block:
                time.sleep(self.idle_s)
                continue
            credit -= self.block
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


class NoteGate:
    """Takes from the held notes (RING.md, Liveness and takes). The notes gate the sound in the plugin; here they only
    start the take that sound comes from, and it runs on between notes so the model, the Sources and the Effects are
    not started afresh at each one. note_count 0 to more than 0 calls `start` when no take plays, and takes on the
    take playing when one does (a take started from the page that then receives notes); while `ready` says a take
    cannot start, the rising edge waits and is taken when it can. The take the gate started or took on is stopped when
    the host's transport stops (host_playing 1 to 0), when no note has been held for IDLE_S, or when the plugin is no
    longer alive; a take started from the page that never received notes is not stopped. While the plugin is not
    alive its notes are taken as none held, so stale notes start nothing.

    `take` returns an identifier of the take playing now, or None when none plays. Call tick() about every 20 ms."""

    def __init__(self, ring: Ring, start: Callable[[], None], stop: Callable[[], None],
                 take: Callable[[], Optional[object]] = lambda: None, ready: Callable[[], bool] = lambda: True,
                 idle_s: float = IDLE_S):
        self.ring, self.start, self.stop, self.take, self.ready = ring, start, stop, take, ready
        self.idle_s = idle_s
        self.held = False                         # notes held at the last tick
        self.last_note: Optional[float] = None    # when notes were last read as held
        self.mine: Optional[object] = None        # the take the gate started or took on
        self.transport = False                    # host_playing at the last tick, while the plugin was alive

    def _end(self) -> Optional[str]:
        mine, self.mine = self.mine, None
        if mine is not None and self.take() == mine:
            self.stop()
            return "stop"
        return None

    def tick(self, now: Optional[float] = None) -> Optional[str]:
        """Reads note_count and host_playing once; returns "start", "adopt" or "stop" when it acted."""
        now = time.perf_counter() if now is None else now
        alive = self.ring.plugin_alive(now)
        count = self.ring.note_count if alive else 0
        playing = self.ring.host_playing if alive else False
        stopped = self.transport and not playing
        self.transport = playing

        if self.mine is not None and self.take() != self.mine:
            self.mine = None                      # stopped or replaced elsewhere (■ or ▶ on the page)

        rising = count > 0 and not self.held
        self.held = count > 0
        if count > 0:
            self.last_note = now

        if self.mine is not None:
            if not alive or stopped:
                return self._end()
            if count == 0 and self.last_note is not None and now - self.last_note >= self.idle_s - 1e-6:
                return self._end()
            return None

        if count == 0 or not self.ready():
            if count > 0:
                self.held = False                 # not ready: the rising edge is taken when it can be
            return None
        if not rising:
            return None
        cur = self.take()
        if cur is not None:
            self.mine = cur
            return "adopt"
        self.start()
        self.mine = self.take()
        return "start"


class ProgramChange:
    """The plugin's program changes: tick() returns the program when program_seq has changed since the last call, else
    None. The first call takes the sequence number as it stands, so a change written before this side started is not
    applied; a sequence number of 0 is a newly made file, never a write. Changes from a plugin that is not alive are
    not applied."""

    def __init__(self, ring: Ring):
        self.ring = ring
        self.seen: Optional[int] = None

    def tick(self, now: Optional[float] = None) -> Optional[int]:
        alive = self.ring.plugin_alive(now)          # read at every tick, so the plugin's counter is followed
        seq, prog = self.ring.program_change()
        if self.seen is None or seq == self.seen:
            self.seen = seq
            return None
        self.seen = seq
        if seq == 0 or not alive:
            return None
        return prog


def clamp_param(i: int, v: float) -> float:
    _, lo, hi, _ = PARAMS[i]
    return min(hi, max(lo, float(v)))


class Params:
    """The nine parameters on the engine's side. start() takes the host's sequence numbers as they are, so values the
    host wrote before the engine was ready are not applied, and publishes every parameter once. tick() then finds the
    slots whose host_seq changed (a sequence number of 0 is a newly made file, never a write), hands their values to
    `apply`, and publishes each setting `values` gives that differs, by more than EPS of its range, from the last value
    applied or published. `values` returns NPARAMS floats, None for a setting the engine cannot give now; `apply`
    takes {slot: value} and returns the slots it applied, with the values the engine took."""

    def __init__(self, ring: Ring):
        self.ring = ring
        self.seen: Optional[np.ndarray] = None
        self.last: list = [None] * NPARAMS

    def start(self, values: list):
        self.seen = self.ring.host_seqs()
        self.publish(values, force=True)

    def host_changes(self) -> dict:
        """{slot: value} for each slot the host wrote since the last call, clamped to its range."""
        seqs = self.ring.host_seqs()
        out = {}
        for i in np.flatnonzero(seqs != self.seen):
            i = int(i)
            if seqs[i] != 0:
                out[i] = clamp_param(i, self.ring.host_value(i))
        self.seen = seqs
        return out

    def applied(self, slot: int, value: float):
        self.last[slot] = clamp_param(slot, value)

    def publish(self, values: list, force: bool = False) -> list:
        """The slots written: each value, clamped to its range, that differs from the last applied or published."""
        out = []
        for i, v in enumerate(values[:NPARAMS]):
            if v is None:
                continue
            v = clamp_param(i, v)
            _, lo, hi, _ = PARAMS[i]
            if force or self.last[i] is None or abs(v - self.last[i]) > EPS * (hi - lo):
                self.ring.put_engine_value(i, v)
                self.last[i] = v
                out.append(i)
        return out

    def tick(self, values: Callable[[], list], apply: Callable[[dict], dict]) -> tuple:
        """The host's changes applied, then the engine's published. Returns (applied {slot: value}, published slots)."""
        if self.seen is None:
            self.start(values())
            return {}, list(range(NPARAMS))
        got = self.host_changes()
        done = apply(got) if got else {}
        for i, v in done.items():
            self.applied(i, v)
        return done, self.publish(values())
