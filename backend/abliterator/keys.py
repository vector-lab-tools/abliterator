# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
The key: RT 2's note input used to hold the music to a scale.

The model takes the state of each of the 128 MIDI notes at every frame: -1 not specified, 0 off, 1 sounding, 2 struck,
3 on, played as the model likes. With a key set, the notes outside its scale are off, those inside are left
unspecified, and one low root is 3, which gives the key its home note. The guidance for the notes is GUIDANCE. With no key
the notes are not sent at all, and the model's input is what it was before there was a key.

These come from listening tests and measurements on 2026-12-17 (docs/engine.html, Key): at guidance 3 the music kept to
the scale on some takes only; with a root struck and held, the root took over the drone. A lower guidance did not hold the
key more loosely in any steady way, so Loose lets go instead: the key is sent for the first second of every eight
(LOOSE_ON of every LOOSE_OF frames, counted from the frame the key was set, so a replay repeats it) and not at all in between.

A key is a string, "A min" or "Eb maj"; after it may come "loose", and the octave of the root,
1 to 3 ("F# min loose 1"). Without one it is octave 2, C 2 (MIDI note 36, 65 Hz) to B 2: on the Warm drone the model kept
to the key there and in octave 3, and less well in octave 1, where the lowest roots hardly sound.
"""
from __future__ import annotations

from typing import Any, List, Optional, Tuple

NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
SCALES = {"maj": (0, 2, 4, 5, 7, 9, 11), "min": (0, 2, 3, 5, 7, 8, 10)}
KEYS = [f"{n} {m}" for m in SCALES for n in NAMES]
GUIDANCE = 6.0                          # the model's guidance for the notes
LOOSE_ON, LOOSE_OF = 25, 200            # Loose: frames with the key, in each cycle of frames (40 ms each)
OCTAVES, OCTAVE = ("1", "2", "3"), 2
MAX_NOTE = 128


def clean(key: Any) -> Optional[str]:
    """The key as it is stored, or None for no key (Off, empty, or anything that is not a key)."""
    parts = str(key or "").split()
    if " ".join(parts[:2]) not in KEYS:
        return None
    rest = parts[2:]
    if rest[:1] == ["loose"]:
        rest = rest[1:]
    return " ".join(parts) if not rest or (len(rest) == 1 and rest[0] in OCTAVES) else None


def parse(key: str) -> Tuple[int, str, str, Optional[int]]:
    """Root (0 is C), scale, how firmly it is held, and the root's octave if one was chosen."""
    parts = key.split()
    return NAMES.index(parts[0]), parts[1], "loose" if "loose" in parts else "", int(parts[-1]) if parts[-1] in OCTAVES else None


def root_note(root: int, octave: Optional[int] = None) -> int:
    """The low root as a MIDI note, in the octave chosen or octave 2."""
    return 12 * ((octave or OCTAVE) + 1) + root


def notes(key: str) -> List[int]:
    """The state of each MIDI note for a key."""
    root, scale, _, octave = parse(key)
    inside = {(root + i) % 12 for i in SCALES[scale]}
    out = [-1 if n % 12 in inside else 0 for n in range(MAX_NOTE)]
    out[root_note(root, octave)] = 3
    return out


def at_frame(key: Any, frame: int) -> Optional[str]:
    """The key as it is sent, frame counted from where it was set: on Loose, none for most of each cycle."""
    k = clean(key)
    return None if k and parse(k)[2] == "loose" and frame % LOOSE_OF >= LOOSE_ON else k
