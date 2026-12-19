Abliterator Plugin (AU and VST3), version @VERSION@
====================================================

This is a very experimental version of Abliterator as an instrument plugin for
Ableton Live and other hosts. It is new, it has had little testing, and it has
bugs. Expect it to misbehave, and save your Live set often.

The plugin does not make sound by itself. It plays the sound of the Abliterator
app's engine into a track, so the app must be running, with the model ready,
whenever the plugin is used.


Installing
----------

1. Install and open Abliterator.app first (drag it to Applications), and let its
   first run finish setting up.

2. Copy the plugins into your user's plug-in folders:

     Abliterator.component  ->  ~/Library/Audio/Plug-Ins/Components
     Abliterator.vst3       ->  ~/Library/Audio/Plug-Ins/VST3

   In the Finder, choose Go > Go to Folder... and paste the folder's path.

3. The plugins are not signed with a Developer ID. If macOS or Live refuses to
   load them, open Terminal and run:

     xattr -dr com.apple.quarantine ~/Library/Audio/Plug-Ins/Components/Abliterator.component
     xattr -dr com.apple.quarantine ~/Library/Audio/Plug-Ins/VST3/Abliterator.vst3

4. In Live, open Settings, Plug-Ins, turn on Audio Units and the VST3 system
   folders, and rescan. The plugin is Abliterator, under Vector Lab.


Playing
-------

- Put the plugin on a MIDI track. Its sound comes through while a MIDI note is
  held. The first note starts the model, which keeps playing between notes. Which
  note, and how hard, changes nothing.
- The model needs a moment to start, so the first note is heard a little late.
- Stopping Live's transport ends the take, as do 30 seconds without notes.
- A program change selects a preset (AU only).
- Nine parameters can be automated: four macros, Steer X and Y, Strength,
  Temperature and Volume.
- The plugin's window shows the app's page. Zoom with - and + in its top bar.


Known limits
------------

- One instance at a time: every instance reads the same engine.
- Its output is not locked to Live's BPM setting.
- An export or bounce takes as long as the music, since the model only plays in
  real time.
- Apple silicon and macOS 14 or later only.

More: https://vector-lab-tools.github.io/abliterator/plugin.html
Problems and suggestions: https://github.com/vector-lab-tools/abliterator/issues

Abliterator, GPL-3.0-or-later. The plugin is built with JUCE 8 (AGPLv3) and the
VST3 SDK (MIT).
