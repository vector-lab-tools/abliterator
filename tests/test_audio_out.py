# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""open_output: the devices are read again before a stream opens, so it opens on the system's current output, and once
more if opening fails; never while another stream opened here is open, since re-reading would close it."""
import sys
import types

import pytest

from abliterator import audio_out


class FakeStream:
    def __init__(self, **kw):
        self.kw, self.closed = kw, False

    def close(self):
        self.closed = True


@pytest.fixture
def sd(monkeypatch):
    m = types.SimpleNamespace(rereads=0, fail=0)

    class PortAudioError(Exception):
        pass

    def opens(**kw):
        if m.fail:
            m.fail -= 1
            raise PortAudioError("Error opening OutputStream: Internal PortAudio error [PaErrorCode -9986]")
        return FakeStream(**kw)

    m.PortAudioError, m.OutputStream = PortAudioError, opens
    m._terminate = lambda: None
    m._initialize = lambda: setattr(m, "rereads", m.rereads + 1)
    monkeypatch.setitem(sys.modules, "sounddevice", m)
    monkeypatch.setattr(audio_out, "_streams", __import__("weakref").WeakSet())
    return m


def test_the_devices_are_read_again_before_opening(sd):
    s = audio_out.open_output(samplerate=48000, channels=2)
    assert sd.rereads == 1 and s.kw == {"samplerate": 48000, "channels": 2}


def test_a_failed_open_reads_them_again_and_retries(sd):
    sd.fail = 1
    audio_out.open_output(samplerate=48000)
    assert sd.rereads == 2


def test_not_while_another_stream_from_here_is_open(sd):
    a = audio_out.open_output(samplerate=48000)
    audio_out.open_output(samplerate=48000)
    assert sd.rereads == 1                                   # the second left the first alone
    sd.fail = 1
    with pytest.raises(sd.PortAudioError):
        audio_out.open_output(samplerate=48000)
    a.close()
    for s in list(audio_out._streams):
        s.close()
    audio_out.open_output(samplerate=48000)
    assert sd.rereads == 2
