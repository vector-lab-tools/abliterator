# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""The Layers view's readings (layerview.py), on made-up statistics: numpy only."""
import numpy as np
import pytest

from abliterator import layerview as lv

D, N = 16, 4


class Stats:
    def __init__(self, rng):
        self.mean = rng.normal(size=(N + 1, D)).astype(np.float32)
        self.std = np.abs(rng.normal(size=(N + 1, D))).astype(np.float32) + 0.5
        self.samples = (self.mean + self.std * rng.normal(size=(200, N + 1, D))).astype(np.float32)

    def data(self):
        return {"mean": self.mean, "std": self.std, "samples": self.samples}

    def pca(self, layer):
        x = self.samples[:, layer] - self.samples[:, layer].mean(0)
        _, s, vt = np.linalg.svd(x, full_matrices=False)
        return vt, s / np.sqrt(len(x))


@pytest.fixture
def view():
    rng = np.random.default_rng(0)
    st = Stats(rng)
    dirs = {"brightness": rng.normal(size=(N + 1, D)), "pulse": rng.normal(size=(N + 1, D))}
    return lv.LayerView(st, lambda: dirs, N), st, dirs


def test_no_view_reads_nothing(view):
    v, _, _ = view
    assert v.wants() == {} and v.payload() is None


def test_wants_follow_the_view(view):
    v, _, _ = view
    v.set("depth"); assert v.wants() == {"layers": tuple(range(N + 1))}
    v.set("orbit", layer=2); assert v.wants() == {"layers": (2,)}
    v.set("neurons", sub="mlp", block=3); assert v.wants() == {"units": 3}
    v.set("blocks"); assert v.wants() == {"parts": True}
    v.set("heads"); assert v.wants() == {"heads": True}


def test_bad_settings_are_refused(view):
    v, _, _ = view
    for kw in ({"view": "nope"}, {"view": "depth", "layer": N + 1}, {"view": "neurons", "block": N}, {"view": "neurons", "sub": "x"}):
        with pytest.raises(ValueError):
            v.set(**kw)


def test_depth_the_mean_frame_is_small_and_an_ordinary_one_about_one(view):
    v, st, _ = view
    v.set("depth")
    v.add(0, {"layers": {l: st.mean[l] for l in range(N + 1)}})
    v.add(1, {"layers": {l: st.samples[7, l] for l in range(N + 1)}})
    f0, f1 = v.payload()["frames"]
    assert max(f0["size"]) < 0.01 and all(0.5 < x < 2.0 for x in f1["size"])
    assert f0["motion"] == [0.0] * (N + 1) and all(m > 0 for m in f1["motion"])


def test_directions_read_on_the_dose_scale(view):
    v, st, dirs = view
    v.set("directions")
    h = {l: st.mean[l].copy() for l in range(N + 1)}
    u = dirs["brightness"][2] / np.linalg.norm(dirs["brightness"][2])
    h[2] = h[2] + np.linalg.norm(h[2]) * 0.1 * u            # a dose of 0.1 at layer 2, as the Steer adds it
    v.add(0, {"layers": h})
    a = v.payload()["frames"][0]["along"]["brightness"]
    assert abs(a[2] - 0.1 / np.linalg.norm(h[2]) * np.linalg.norm(st.mean[2])) < 0.02 and abs(a[1]) < 1e-6


def test_orbit_sends_its_cloud_and_arrows(view):
    v, st, _ = view
    m = v.set("orbit", layer=1)
    assert len(m["cloud"]) == 200 and set(m["arrows"]) == {"brightness", "pulse"}
    v.add(0, {"layers": {1: st.mean[1]}})
    assert v.payload()["frames"][0]["xy"] == [0.0, 0.0]


def test_neurons_pack_round_trip(view):
    v, st, _ = view
    v.set("neurons", layer=3)
    h = st.mean[3] + 2 * st.std[3]
    v.add(0, {"layers": {3: h}})
    z = lv.unpack(v.payload()["frames"][0]["z"])
    assert z.shape == (D,) and np.allclose(z, 2.0, atol=0.04)


def test_blocks_and_heads(view):
    v, _, _ = view
    v.set("blocks")
    v.add(0, {"parts": {**{(b, "attn"): 1.0 for b in range(N)}, **{(b, "mlp"): 3.0 for b in range(N)}, **{("in", b): 10.0 for b in range(N)}}})
    f = v.payload()["frames"][0]
    assert f["attn"] == [0.1] * N and f["mlp"] == [0.3] * N
    v.set("heads")
    v.add(1, {"heads": {b: np.array([1.0, 1.0, 2.0, 0.0]) for b in range(N)}})
    assert v.heads == 4 and v.payload()["frames"][0]["heads"][0] == [1.0, 1.0, 2.0, 0.0]


def test_a_new_setting_starts_a_new_history(view):
    v, st, _ = view
    v.set("orbit", layer=1)
    v.add(0, {"layers": {1: st.mean[1]}})
    v.set("orbit", layer=2)
    assert v.payload()["frames"] == []
