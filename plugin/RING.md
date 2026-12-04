# The plugin ring (protocol 1)

The Abliterator plugin (AU and VST3, in `plugin/`) plays the engine's sound into a track in the host. The engine
(`backend/abliterator/mrt2_proc.py`, its own process) writes its output, after the whole master chain, into a ring in a
memory-mapped file, and the plugin reads it on the host's audio thread. Nothing else passes between them: the host's
transport reaches the engine through a flag in the same file.

## The file

`~/Library/Application Support/Abliterator/plugin.ring`, 524,416 bytes: a 128-byte header, then the samples.

Either side may be first. A side that finds the file missing or of the wrong size makes it: creates the folder,
truncates the file to the full size (the new bytes read as zero), writes every header field and writes `magic` last.
A file of the right size is never truncated, because the other side may have it mapped and a truncation under a live
mapping crashes the host at its next read. If its magic or version is wrong, the side waits 500 ms (the other side
may be part way through making it), then, if it is still wrong, makes it in place through its mapping: `magic` to
zero first, then the rest zeroed, the header written, and `magic` last. Both map the whole file shared, read and
write.

## Header (little-endian, every field aligned to its size)

| Offset | Type | Field | Written by | Meaning |
|---|---|---|---|---|
| 0 | u32 | magic | maker | 0x524C4241 ("ABLR") |
| 4 | u32 | version | maker | 1 |
| 8 | u32 | sample_rate | maker | 48000 |
| 12 | u32 | channels | maker | 2 |
| 16 | u32 | capacity | maker | 65536 frames |
| 20 | u32 | engine_state | engine | 0 not running or no model, 1 ready, 2 playing (writing) |
| 24 | u64 | write_pos | engine | frames written since the file was made, never wraps back |
| 32 | u64 | read_pos | plugin | frames read since the file was made |
| 40 | u64 | engine_alive | engine | a counter the engine raises at least every 100 ms while its process runs |
| 48 | u64 | plugin_alive | plugin | a counter the plugin raises on every audio block |
| 56 | u32 | host_playing | plugin | 1 while the host's transport plays, else 0 |
| 60 | u32 | underruns | plugin | blocks in which the plugin had fewer frames than it needed |
| 64 | u32 | target_lead | engine | the fill the engine keeps, in frames (informational, for the plugin's display) |
| 68 | u32 | host_rate | plugin | the host's sample rate |
| 72 | 56 bytes | reserved | | zero |

Samples start at byte 128: `capacity` frames of interleaved float32, left then right. Frame `p` (a position counted
like `write_pos`) is at index `p % capacity`.

## Writing and reading

- The engine writes only into free space: `free = capacity - (write_pos - read_pos)`. It writes the samples, then
  passes a full memory barrier (in Python, a `threading.Lock` acquire and release between the copy and the store is
  enough), then stores the new `write_pos` as one aligned 8-byte store.
- The engine keeps `write_pos - read_pos` near `target_lead` (default 3,840 frames, 80 ms): it fills in blocks of the
  engine's own block size while the fill is below the target and waits a millisecond or two when it is not. The
  plugin's reading therefore paces the engine, as the sound card's callback does today.
- The plugin reads `write_pos` with acquire ordering, copies at most `write_pos - read_pos` frames, then stores the new
  `read_pos` with release ordering. If `write_pos - read_pos > capacity` (the plugin was away), it first sets `read_pos
  = write_pos - target_lead`.
- When it has fewer frames than a block needs, the plugin plays what it has, fades the rest to silence over a few
  milliseconds, and raises `underruns`.
- The plugin converts from 48 kHz to the host's rate itself.

## Liveness and transport

- Each side judges the other alive when the other's `*_alive` counter has changed within the last 500 ms of its own
  clock. Hosts call an instrument's audio callback while their transport is stopped, so `plugin_alive` keeps rising.
- When a take starts (▶ on the page, or the host's transport) and the plugin is alive, the engine writes to the ring
  and does not open the sound card. Otherwise it plays on the sound card as before.
- The engine side watches `host_playing`. On 0 to 1 it starts a take with the desk as it is, as ▶ on the page does;
  on 1 to 0 it stops the take. A take started from the page is not stopped by a host that was never playing.
