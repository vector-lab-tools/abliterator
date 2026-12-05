# The plugin ring (protocol 2)

The Abliterator plugin (AU and VST3, in `plugin/`) plays the engine's sound into a track in the host. The engine
(`backend/abliterator/mrt2_proc.py`, its own process) writes its output, after the whole master chain, into a ring in a
memory-mapped file, and the plugin reads it on the host's audio thread. The same file carries the other way the MIDI
notes and program changes the plugin receives, its nine parameters, and whether the host renders offline.

## The file

`~/Library/Application Support/Abliterator/plugin.ring`, 524,800 bytes: a 512-byte header, then the samples.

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
| 4 | u32 | version | maker | 2 (protocol 1 had a 128-byte header and no parameters) |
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
| 128 | f32 × 16 | host_value | plugin | each parameter's value as the host set it, in the units below |
| 192 | u32 × 16 | host_seq | plugin | raised by one each time the plugin writes that host_value |
| 256 | f32 × 16 | engine_value | engine | each parameter's value as the page or the engine set it |
| 320 | u32 × 16 | engine_seq | engine | raised by one each time the engine writes that engine_value |
| 384 | u32 | note_seq | plugin | raised by one each time the held notes change |
| 388 | u32 | note_count | plugin | how many notes are held, 0 to 32 |
| 392 | u8 × 32 | notes | plugin | the held MIDI note numbers, oldest first |
| 424 | u8 × 32 | velocities | plugin | each held note's velocity, 1 to 127 |
| 456 | u32 | program_seq | plugin | raised by one at each program change |
| 460 | u32 | program | plugin | the last program change, 0 to 127 |
| 464 | u32 | offline | plugin | 1 while the host renders offline (export, bounce, freeze), else 0 |
| 468 | 44 bytes | reserved | | zero |

Samples start at byte 512: `capacity` frames of interleaved float32, left then right. Frame `p` (a position counted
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

## Liveness and takes

- Each side judges the other alive when the other's `*_alive` counter has changed within the last 500 ms of its own
  clock. Hosts call an instrument's audio callback while their transport is stopped, so `plugin_alive` keeps rising.
- When a take starts and the plugin is alive, the engine writes to the ring and does not open the sound card.
  Otherwise it plays on the sound card as before.
- **MIDI notes start a take, and gate its sound in the plugin.** The engine side watches note_count. When it goes
  from 0 to more than 0 and no take plays, it starts a take with the desk as it is (the preset selected, or the last
  one played), as ▶ on the page does; when a take started from the page is playing, it takes that one on. The take
  then runs between notes, so the model, the Sources and the Effects go on underneath and their tails carry over.
  The engine side stops the take it started or took on when `host_playing` falls from 1 to 0 (the host's transport
  stops), when no note has been held for 30 s, or when the plugin stops being alive. A take started from the page
  that never received notes is not stopped.
- `host_playing` starts nothing. Only its fall from 1 to 0 is used, so notes played with the host's transport stopped
  keep their take until the 30 s pass.

## Parameters

Nine of the sixteen slots are used; the rest stay zero. Values are in the engine's own units, the ranges those of
the page's knobs. The plugin offers them to the host as automatable parameters with these names, ranges and defaults.

| Slot | Id | Name | Range | Default | What it sets in the engine |
|---|---|---|---|---|---|
| 0 | macro1 | Macro 1 | 0 to 1 | 0 | the value of modulation source m1 (mod.py), so the host reaches every knob the macro is linked to |
| 1 | macro2 | Macro 2 | 0 to 1 | 0 | m2 |
| 2 | macro3 | Macro 3 | 0 to 1 | 0 | m3 |
| 3 | macro4 | Macro 4 | 0 to 1 | 0 | m4 |
| 4 | steer_x | Steer X | -0.4 to 0.4 | 0 | the dose on the Steer pad's x direction (the preset's x), in the musical range |
| 5 | steer_y | Steer Y | -0.4 to 0.4 | 0 | the dose on the pad's y direction |
| 6 | strength | Strength | 0 to 8 | 3 | sampling guidance |
| 7 | temperature | Temperature | 0.5 to 2 | 1.3 | sampling temperature |
| 8 | volume | Volume | 0 to 1 | 0.5 | the output section's volume (master volume) |

The values are the settings before modulation: a macro linked to Volume moves what is heard, not the Volume
parameter.

Each side writes the value first, then its sequence number with release ordering; the reader reads the sequence
number with acquire ordering, then the value.

- **Host to engine.** When the host changes a parameter (automation, a modulator, a knob in the host), the plugin
  writes host_value and raises host_seq. The engine reads the sequence numbers at every frame (40 ms), whether or not
  a take is playing, and applies each changed value as the page's own control would, so the page shows it at its next
  status poll and anything the page sends afterwards carries it.
- **Engine to host.** When the page (or a preset, or anything on the engine's side) changes one of these settings, the
  engine writes engine_value and raises engine_seq. The plugin reads them on its message thread (about 30 times a
  second) and sets its parameter, notifying the host, so Live shows the value and records automation while it is
  armed. A run of changes from one source (a preset) is sent as one update per parameter, not a gesture per value.
- **No echo.** A value one side has just applied from the other is not written back. The engine compares what it
  publishes with the last value it applied or published; the plugin does not write a host_value while it is setting a
  parameter from engine_value.
- On a newly made file every sequence number is zero, so neither side applies anything until the other writes.

## MIDI

The plugin sits on a MIDI track. What it does with the MIDI it receives:

- **Notes play the instrument.** The plugin's output is gated by the held notes: it opens over 8 ms at the sample
  where the first note is pressed and closes over 120 ms from the sample where the last is released, both on an
  S-shaped curve; the sustain pedal holds it open. The first note also starts the take (see Liveness and takes), so
  its sound arrives after the engine's lead. Which notes are held, and how hard they were played, change nothing
  else: the model plays from its prompt, and the Sources
  keep reading the model's pitches. The plugin writes the held notes (in the order they were pressed, at most 32) and
  their velocities, then note_count, then raises note_seq with release ordering; the engine uses note_count only, and
  the notes and velocities are kept in the file for later use.
- **Program change selects the preset.** Program n selects the preset at index n in the page's preset list (0 is the
  first; numbers past the end are ignored), as choosing it on the page does, mid-take included. The plugin writes
  program, then raises program_seq.
- **Controllers.** Clip envelopes and automation reach the nine parameters above; MIDI controllers are not used.

## Offline render

Hosts render exports, bounces and freezes faster or slower than real time, and the model makes sound only in real
time. While the host renders offline the plugin sets offline to 1 and, in each block, waits for the engine's frames
instead of fading over a shortfall, up to 2 s a block, so an export takes as long as the music. If the engine is not running, or no frames arrive
within 2 s, the plugin renders silence for that block and counts an underrun. Notes start the take and gate its sound in
a render as they do in real time, and the engine side makes the sound no faster than real time however fast the
host reads. The sound is not locked to the host's bars: it arrives after the engine's lead.
