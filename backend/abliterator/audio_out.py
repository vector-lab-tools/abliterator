# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Opening the sound card on whatever output the system has now.

PortAudio reads the list of devices once, when it starts. After the system's output changes (headphones plugged in or
out, AirPods, an audio interface, the Sound settings), a stream opened afterwards goes to the device that was the
default at start, or fails to open (PortAudio error -9986) if that device has gone. open_output re-reads the devices
before it opens a stream, so the stream opens on the current default, and if opening fails anyway it re-reads them
once more and tries again. Re-reading closes every stream PortAudio has open in this process, so it is skipped while
another stream opened here is still open (Session's desk and the MusicGen engine share the server's process); the
model's engine has a process of its own. A re-read takes about 5 ms.
"""
from __future__ import annotations

import weakref

_streams: "weakref.WeakSet" = weakref.WeakSet()       # the streams opened here, to know whether any is still open


def _open_now() -> int:
    return sum(1 for s in list(_streams) if not getattr(s, "closed", True))


def _reread(sd) -> None:
    sd._terminate()
    sd._initialize()


HELP = ("check the output in System Settings, Sound, or plug the device back in or choose another, "
        "then press ▶ again")


def device_name(stream) -> str:
    """The name of the output a stream plays on."""
    import sounddevice as sd
    try:
        dev = stream.device[1] if isinstance(stream.device, (list, tuple)) else stream.device
        return str(sd.query_devices(dev)["name"])
    except Exception:
        return "the sound card"


def open_output(**kw):
    """An sd.OutputStream with these arguments, on the system's current default output. Not started."""
    import sounddevice as sd
    alone = _open_now() == 0
    if alone:
        _reread(sd)
    try:
        s = sd.OutputStream(**kw)
    except sd.PortAudioError:
        if not alone:
            raise
        _reread(sd)
        try:
            s = sd.OutputStream(**kw)
        except sd.PortAudioError as e:
            raise RuntimeError(f"The sound card could not be opened ({e}): {HELP}.") from None
    _streams.add(s)
    return s
