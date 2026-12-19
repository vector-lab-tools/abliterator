# Abliterator. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
"""Patches: the whole instrument's settings under a name. The user's are kept in data/patches.json; those supplied are
in data/presets/patches.json. A patch holds the preset (its id, and its prompt, so one that is missing can be made again), the seed, the
sampling with the key, the Steer doses, the units, the modulation, and the output section with the Sources, the Effects
and Speed. Volume is left out, and so are the buffer and the scopes: opening a patch does not change them.

What was set before a patch was opened is kept as `unsaved`, if it had been changed, so an open can be undone."""
import json
import time
from typing import Any, Dict, List, Optional

from . import DATA, ROOT, keys

FILE = DATA / "patches.json"
WITH_IT = ROOT / "data" / "presets" / "patches.json"
MAX_NAME, MAX_PATCHES, MAX_UNITS, MAX_BYTES = 40, 500, 16, 200_000
LEFT_OUT = ("volume",)
CLEAN_MASTER = {"on": True, "level": True, "lowpass_hz": 16000.0, "limit": True, "width": 1.0, "spread": 0.0, "dyn_on": False, "dyn_fast": False,
                "dyn_peak": False, "declick": True, "fx_fade": True, "fx_on": True, "ins_on": True, "speed": 1.0, "speed_mode": "tape", "dyn_ratio": 4.0,
                "dyn_thresh": -18.0, "dyn_release": 0.3, "gate_thresh": -80.0, "fx": [], "ins": []}
SAMPLING = {"guidance": 3.0, "temperature": 1.3, "top_k": 40, "key": ""}
START = {"name": "Default", "preset": "warm-drone", "prompt": "slow ambient drone, warm analogue pads, no drums", "seed": 1, "sampling": SAMPLING,
         "doses": {}, "steer_on": True, "steer_layer": 6, "units": [], "layers_on": True, "mod": {"sources": {}, "routes": []}, "master": CLEAN_MASTER}


def supplied() -> List[Dict[str, Any]]:
    """Default, with nothing added, then those in data/presets/patches.json, which comes with Abliterator."""
    try:
        return [START, *(clean(p) for p in json.loads(WITH_IT.read_text()))]
    except (OSError, ValueError):
        return [START]


def clean_name(name: Any) -> str:
    n = " ".join(str(name or "").split())[:MAX_NAME]
    if not n:
        raise ValueError("give the patch a name.")
    return n


def clean(p: Any) -> Dict[str, Any]:
    """A patch with the parts it should have and nothing else. The values inside the parts are checked where they are
    used: the engine bounds the output section and the modulation, and leaves out a unit it cannot run."""
    if not isinstance(p, dict) or len(json.dumps(p)) > MAX_BYTES:
        raise ValueError("that is not a patch.")
    prompt = " ".join(str(p.get("prompt") or "").split())
    if not prompt or not isinstance(p.get("master"), dict) or not isinstance(p.get("units"), list):
        raise ValueError("that is not a patch.")
    try:
        s = {**SAMPLING, **(p.get("sampling") or {})}
        sampling = {"guidance": min(10.0, max(0.0, float(s["guidance"]))), "temperature": min(3.0, max(0.1, float(s["temperature"]))),
                    "top_k": min(250, max(1, int(s["top_k"]))), "key": keys.clean(s["key"]) or ""}
        units = [{"line": str(u["line"])[:2000], "on": bool(u.get("on", True))} for u in p["units"][:MAX_UNITS]]
        master = {k: v for k, v in {**CLEAN_MASTER, **p["master"]}.items() if k in CLEAN_MASTER}
        if not all(isinstance(x, dict) for x in [*master["fx"], *master["ins"]]):
            raise TypeError
        mod = p.get("mod") or {}
        return {"name": clean_name(p.get("name")), "preset": str(p.get("preset") or "")[:60], "prompt": prompt[:240], "seed": max(0, int(p.get("seed") or 0)),
                "sampling": sampling, "doses": {str(k)[:40]: float(v) for k, v in (p.get("doses") or {}).items()},
                "steer_on": p.get("steer_on") is not False, "steer_layer": min(12, max(1, int(p.get("steer_layer") or 6))),
                "units": units, "layers_on": p.get("layers_on") is not False,
                "mod": {"sources": dict(mod.get("sources") or {}), "routes": list(mod.get("routes") or [])}, "master": master,
                **({"made": str(p["made"])[:20]} if p.get("made") else {})}
    except (TypeError, KeyError, ValueError, AttributeError) as e:
        raise ValueError("that is not a patch.") from e


def capture(status: Dict[str, Any], name: str, preset: Dict[str, Any], seed: int, units: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    """A patch from the engine's status. `units` are the page's, which knows those switched off; else the engine's, all on."""
    return clean({"name": name, "preset": preset.get("id"), "prompt": preset.get("prompt"), "seed": seed, "sampling": status.get("sampling"),
                  "doses": status.get("doses"), "steer_on": status.get("steer_on"), "steer_layer": (status.get("model") or {}).get("steer_layer") or 6,
                  "layers_on": status.get("layers_on"), "mod": status.get("mod"),
                  "units": units if units is not None else [{"line": x, "on": True} for x in status.get("chain") or []],
                  "master": {k: v for k, v in (status.get("master") or {}).items() if k not in LEFT_OUT}, "made": time.strftime("%Y-%m-%d %H:%M")})


def load() -> Dict[str, Any]:
    try:
        d = json.loads(FILE.read_text())
    except (OSError, ValueError):
        d = {}
    us = d.get("patches") if isinstance(d, dict) else None
    return {"patches": [p for p in us if isinstance(p, dict) and p.get("name")] if isinstance(us, list) else [],
            "unsaved": d.get("unsaved") if isinstance(d, dict) else None}


def _save(d: Dict[str, Any]) -> None:
    FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(d, indent=1, ensure_ascii=False))
    tmp.replace(FILE)


def find(name: str, group: str) -> Optional[Dict[str, Any]]:
    """A patch by name in a group: user, supplied or unsaved."""
    d = load()
    if group == "unsaved":
        return d["unsaved"]
    return next((p for p in (d["patches"] if group == "user" else supplied()) if p["name"] == name), None)


def save(p: Dict[str, Any]) -> Dict[str, Any]:
    """Kept among the user's; one of the same name is replaced, in its place."""
    p, d = clean(p), load()
    at = next((i for i, x in enumerate(d["patches"]) if x["name"] == p["name"]), None)
    if at is None:
        if len(d["patches"]) >= MAX_PATCHES:
            raise ValueError(f"there are already {MAX_PATCHES} patches.")
        d["patches"].append(p)
    else:
        d["patches"][at] = p
    _save(d)
    return p


def bring_in(p: Any) -> Dict[str, Any]:
    """An imported patch, under a name not yet taken."""
    p = clean(p)
    taken, base, n = {x["name"] for x in load()["patches"]}, p["name"], 2
    while p["name"] in taken:
        tail = f" {n}"
        p["name"], n = base[:MAX_NAME - len(tail)] + tail, n + 1
    return save(p)


def remove(name: str) -> bool:
    d = load()
    keep = [p for p in d["patches"] if p["name"] != name]
    if len(keep) == len(d["patches"]):
        return False
    _save({**d, "patches": keep})
    return True


def set_unsaved(p: Optional[Dict[str, Any]]) -> None:
    _save({**load(), "unsaved": p})


def listing() -> Dict[str, Any]:
    d = load()
    return {"user": d["patches"], "supplied": supplied(), "unsaved": d["unsaved"]}
