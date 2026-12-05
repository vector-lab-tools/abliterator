# Abliterator plugin

An AU and VST3 instrument that plays Abliterator's sound into a track in Ableton Live (or another host). It does not
generate sound itself. The Magenta RealTime 2 engine runs in its own process, started by the Abliterator app, and
writes its output (48 kHz stereo, after the master chain) into a ring in a memory-mapped file. The plugin reads that
ring on the host's audio thread and converts it to the host's sample rate. The plugin sits on a MIDI track: held MIDI
notes gate its sound, the first note starts a take that runs on between notes, and a program change selects the
preset. The host's transport starts nothing; stopping it ends the take. The protocol is in [RING.md](RING.md).

The plugin needs the Abliterator app's engine running. Without it the plugin plays silence and its panel shows
"Engine not running". The panel's "Open Abliterator" button opens the app's page at http://127.0.0.1:8775/.

## Getting it

From 0.6.0 each release's disk image has the AU and VST3 in a folder, Abliterator Plugin (experimental), with a
README.txt (`app/plugin-README.txt`) on installing them. `app/build.sh` builds them for the image without installing them.

## Building

Requires CMake 3.22 or later, the Xcode Command Line Tools, and JUCE 8 (by default at `~/Projects/tools/JUCE`; pass
`-DJUCE_DIR=/path/to/JUCE` to use another checkout). From the repo root:

```
cmake -S plugin -B plugin/build -DCMAKE_BUILD_TYPE=Release
cmake --build plugin/build -j
```

The plugin's version is read from the repo's `VERSION` file, so it matches the app.

The build copies the plugins to:

- AU: `~/Library/Audio/Plug-Ins/Components/Abliterator.component`
- VST3: `~/Library/Audio/Plug-Ins/VST3/Abliterator.vst3`

## Limits

- The engine must be running. The plugin carries no sound of its own.
- Offline renders (freeze, bounce, export) run at the engine's real-time speed: the plugin waits in each block for the
  engine's frames, up to 2 s a block, so an export takes as long as the music. The sound is not locked to the host's
  bars; it arrives after the engine's lead.
- In the VST3 version MIDI program changes do not reach the plugin: VST3 delivers no program-change events to a
  plugin that has no program list. The AU version receives them.
- One instance at a time. Every instance reads the same ring, so two instances would split the stream between them.
- Apple silicon (arm64) and macOS 14 or later only.
- No latency is reported to the host: the engine is a live source, and its lead of about 80 ms is heard as with any
  external instrument.
