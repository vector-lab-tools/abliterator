# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""A recording keeps the Volume knob's fades: the kept sound is divided by the highest volume in it, not block by
block."""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from abliterator import mrt2_proc as M  # noqa: E402


def proc_with(blocks):
    p = M.Proc.__new__(M.Proc)
    p.heard, p.heard_drop = [(np.full((4, M.CHANNELS), y, np.float32), v) for y, v in blocks], 0
    return p


def test_a_fade_made_with_the_volume_knob_is_kept():
    # played at volume 0.5, 0.25, 0 (a fade out): each block's sound already carries its volume
    p = proc_with([(0.5, 0.5), (0.25, 0.25), (0.0, 0.0)])
    out = p.heard_from(0)
    assert np.allclose(out[:4], 1.0) and np.allclose(out[4:8], 0.5) and np.allclose(out[8:], 0.0)
    assert np.allclose(p.heard_from(0, unity=False)[:4], 0.5)


def test_the_loudest_setting_in_the_recording_sets_full_level():
    p = proc_with([(0.1, 0.2), (0.2, 0.4)])
    assert np.allclose(p.heard_from(4), 0.5)            # from the second block on: its own volume is the highest
    assert np.allclose(p.heard_from(0)[:4], 0.25)
