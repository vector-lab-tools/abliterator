# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
The Vector meter, the Signal path panel's second face (its Meter switch): what the model is doing, read once a frame while it plays,
for one of six pictures. numpy only, like scope.py; the engine hands it what the hooks kept.

  depth       every layer (0, the input, to 12): the stream's size against its usual, and how far it
              turned since the last frame
  orbit       one layer: the stream on its first two principal directions, each over its spread
  directions  every layer: (h − mean) · v / ‖h‖ for each direction, on the scale of a Steer dose
  blocks      each block's attention and MLP output (what its post-norm writes), over the size of
              the stream going into the block
  neurons     one layer's 1,024 numbers, each against its own mean and spread; or a block's MLP
              hidden units, each against its own recent level (an average over about 2 s)
  heads       each block's attention heads: the size of each head's output over the block's mean

Only the view the page shows is read; with no view the hooks keep nothing.
"""
from __future__ import annotations

import base64
import collections
import threading
from typing import Any, Dict, List, Optional

import numpy as np

VIEWS = ("depth", "orbit", "directions", "blocks", "neurons", "heads")
HISTORY = 125            # frames kept: 5 s at 40 ms
SEND = 12                # frames sent per reading of the status (the page polls every 120 ms while playing, and a reply can be late)
CLOUD = 600              # reference frames drawn behind the orbit
UNIT_FALL = 0.02         # the MLP units' running level: about 2 s at 25 frames a second


def pack(z: np.ndarray, lim: float = 4.0) -> str:
    """Values clipped to ±lim as bytes 0 to 255 (128 is 0), base64: 1,024 numbers in 1.4 kB."""
    q = np.clip(np.round(np.asarray(z, np.float32) / lim * 127.0) + 128, 1, 255).astype(np.uint8)
    return base64.b64encode(q.tobytes()).decode("ascii")


def unpack(s: str, lim: float = 4.0) -> np.ndarray:
    return (np.frombuffer(base64.b64decode(s), np.uint8).astype(np.float32) - 128) / 127.0 * lim


class LayerView:
    """What the view reads against (the stream's statistics and the directions), its settings, and
    the last HISTORY frames of readings."""

    def __init__(self, stats=None, dirs=None, n_layers: int = 12):
        self.stats = stats                  # units.StreamStats, or None (tests pass arrays to set_reference)
        self.dirs_of = dirs                 # () -> {name: array (n_layers + 1, d)}
        self.n = n_layers
        self.view: Optional[str] = None
        self.layer = 6
        self.sub = "stream"                 # neurons: "stream" or "mlp"
        self.block = 5                      # neurons, mlp: the block, counted from 0 as the units count them
        self.mode = "size"                  # depth: "size" or "motion" (both are read; the page draws one)
        self._ref = None
        self._dirs: Dict[str, np.ndarray] = {}
        self._prev: Optional[Dict[int, np.ndarray]] = None
        self._unit = None                   # the MLP units' running mean and mean square
        self._hist: "collections.deque" = collections.deque(maxlen=HISTORY)
        self._last: Dict[str, Any] = {}
        self.heads: Optional[int] = None
        self._lock = threading.Lock()

    # -------------------------------------------------------------- reference
    def set_reference(self, mean, std, samples=None):
        mean, std = np.asarray(mean, np.float32), np.asarray(std, np.float32)
        ref = {"mean": mean, "std": std + 1e-6}
        if samples is not None:            # each layer's median size, so 1 is an ordinary frame there
            med = np.empty(len(mean), np.float32)
            for l in range(len(mean)):
                z = (samples[:, l].astype(np.float32) - mean[l]) / ref["std"][l]
                med[l] = np.median(np.sqrt((z ** 2).mean(-1)))
            ref["median"] = med
        else:
            ref["median"] = np.ones(len(mean), np.float32)
        ref["pca"] = {}
        self._ref = ref

    def _reference(self):
        if self._ref is None and self.stats is not None:
            d = self.stats.data()
            self.set_reference(d["mean"], d["std"], d.get("samples"))
        return self._ref

    def _pca(self, layer: int):
        ref = self._reference()
        if layer not in ref["pca"]:
            vt, sc = self.stats.pca(layer)
            ref["pca"][layer] = (np.asarray(vt[:2], np.float32), np.maximum(np.asarray(sc[:2], np.float32), 1e-6))
        return ref["pca"][layer]

    # -------------------------------------------------------------- settings
    def set(self, view: Optional[str], layer: Optional[int] = None, sub: Optional[str] = None,
            block: Optional[int] = None, mode: Optional[str] = None) -> Dict[str, Any]:
        if view is not None and view not in VIEWS:
            raise ValueError(f"the Layers view is one of {', '.join(VIEWS)}")
        if layer is not None and not 0 <= int(layer) <= self.n:
            raise ValueError(f"a layer from 0 to {self.n}")
        if block is not None and not 0 <= int(block) < self.n:
            raise ValueError(f"a block from 0 to {self.n - 1}")
        if sub is not None and sub not in ("stream", "mlp"):
            raise ValueError("neurons read the stream or the MLP units")
        if mode is not None and mode not in ("size", "motion"):
            raise ValueError("depth draws size or motion")
        if view is not None:
            self._reference()
            if self.dirs_of is not None:
                self._dirs = {k: np.asarray(v, np.float32) for k, v in self.dirs_of().items()}
        with self._lock:
            changed = (view, self.layer if layer is None else int(layer), sub or self.sub, self.block if block is None else int(block)) != (self.view, self.layer, self.sub, self.block)
            self.view = view
            if layer is not None:
                self.layer = int(layer)
            if sub is not None:
                self.sub = sub
            if block is not None:
                self.block = int(block)
            if mode is not None:
                self.mode = mode
            if changed:
                self._hist.clear()
                self._last = {}
                self._prev = None
                self._unit = None
        return self.meta(cloud=True)

    def meta(self, cloud: bool = False) -> Dict[str, Any]:
        m = {"view": self.view, "layer": self.layer, "sub": self.sub, "block": self.block, "mode": self.mode,
             "n_layers": self.n, "heads": self.heads, "directions": sorted(self._dirs)}
        if cloud and self.view == "orbit" and self.stats is not None:
            vt, sc = self._pca(self.layer)
            xs = self.stats.data()["samples"][:, self.layer].astype(np.float32) - self._ref["mean"][self.layer]
            pick = np.random.default_rng(3).choice(len(xs), min(CLOUD, len(xs)), replace=False)
            m["cloud"] = np.round(((xs[pick] @ vt.T) / sc).astype(np.float64), 2).tolist()
            m["arrows"] = {k: np.round((vt @ (v[self.layer] / (np.linalg.norm(v[self.layer]) + 1e-12))).astype(np.float64), 4).tolist()
                           for k, v in self._dirs.items()}
        return m

    def wants(self) -> Dict[str, Any]:
        """What the hooks should keep this frame: stream layers, block parts, heads, MLP units."""
        v = self.view
        if v is None:
            return {}
        if v in ("depth", "directions"):
            return {"layers": tuple(range(self.n + 1))}
        if v == "orbit" or (v == "neurons" and self.sub == "stream"):
            return {"layers": (self.layer,)}
        if v == "neurons":
            return {"units": self.block}
        if v == "blocks":
            return {"parts": True}
        return {"heads": True}

    # -------------------------------------------------------------- readings
    def add(self, frame: int, got: Dict[str, Any]):
        """One frame of what the hooks kept: {"layers": {l: h}, "parts": {(b, part): ‖out‖, ("in", b): ‖h‖},
        "heads": {b: per-head sizes}, "units": array}."""
        v = self.view
        ref = self._reference()
        if v is None or ref is None:
            return
        r: Dict[str, Any] = {"frame": int(frame)}
        hs = {int(k): np.asarray(h, np.float32).reshape(-1) for k, h in (got.get("layers") or {}).items()}
        if v in ("depth", "directions") and len(hs) == self.n + 1:
            L = range(self.n + 1)
            if v == "depth":
                r["size"] = [round(float(np.sqrt((((hs[l] - ref["mean"][l]) / ref["std"][l]) ** 2).mean()) / ref["median"][l]), 3) for l in L]
                p = self._prev
                r["motion"] = [0.0 if p is None else round(float(1 - hs[l] @ p[l] / (np.linalg.norm(hs[l]) * np.linalg.norm(p[l]) + 1e-12)), 4) for l in L]
                self._prev = hs
            else:
                r["along"] = {k: [round(float((hs[l] - ref["mean"][l]) @ (d[l] / (np.linalg.norm(d[l]) + 1e-12)) / (np.linalg.norm(hs[l]) + 1e-12)), 4) for l in L]
                              for k, d in self._dirs.items()}
        elif v == "orbit" and self.layer in hs:
            vt, sc = self._pca(self.layer)
            r["xy"] = np.round(((vt @ (hs[self.layer] - ref["mean"][self.layer])) / sc).astype(np.float64), 3).tolist()
        elif v == "neurons" and self.sub == "stream" and self.layer in hs:
            l = self.layer
            r["z"] = pack((hs[l] - ref["mean"][l]) / ref["std"][l])
        elif v == "neurons" and got.get("units") is not None:
            u = np.asarray(got["units"], np.float32).reshape(-1)
            if self._unit is None or self._unit[0].shape != u.shape:
                self._unit = [u.copy(), u * u + 1e-4]
            m, sq = self._unit
            m += UNIT_FALL * (u - m)
            sq += UNIT_FALL * (u * u - sq)
            sd = np.sqrt(np.maximum(sq - m * m, 1e-6))
            r["z"] = pack((u - m) / sd)
            r["n"] = int(u.size)
        elif v == "blocks" and got.get("parts"):
            pt = got["parts"]
            r["attn"] = [round(float(pt.get((b, "attn"), 0.0) / (pt.get(("in", b), 0.0) + 1e-9)), 4) for b in range(self.n)]
            r["mlp"] = [round(float(pt.get((b, "mlp"), 0.0) / (pt.get(("in", b), 0.0) + 1e-9)), 4) for b in range(self.n)]
        elif v == "heads" and got.get("heads"):
            rows = []
            for b in range(self.n):
                h = np.asarray(got["heads"].get(b, []), np.float32).reshape(-1)
                if h.size:
                    self.heads = int(h.size)
                    rows.append(np.round((h / (h.mean() + 1e-9)).astype(np.float64), 3).tolist())
                else:
                    rows.append([])
            r["heads"] = rows
        else:
            return
        with self._lock:
            self._hist.append(r)

    def reset(self):
        with self._lock:
            self._hist.clear()
            self._prev = None
            self._unit = None

    def payload(self) -> Optional[Dict[str, Any]]:
        """For the page: the settings and the last SEND frames (the page keeps its own history)."""
        if self.view is None:
            return None
        with self._lock:
            rs = list(self._hist)[-SEND:]
        return {**self.meta(), "frames": rs}
