# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
The local server: serves the page on http://127.0.0.1:8775/ and controls the engine.

It listens on 127.0.0.1 only, refuses a request whose Host header is not this machine, and
refuses a write (POST, PUT, DELETE) without the header `X-Abliterator: 1`. It runs no jobs: the
engines play on their own threads and processes, and the server only reads their state and passes
control moves to them, so nothing the page does can hold up the sound.

Two engines, one playing at a time: Magenta RT 2 small (mrt2.py, in its own process and
environment) and MusicGen small (engine.py). Both are loaded at start.
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path
from typing import Any, Dict
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent))

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles

from abliterator import ROOT, DATA, LOGS, TOOL, VERSION, seed

seed()
from abliterator import directions as dr
import atexit

from abliterator import library
from abliterator import soundinfo
from abliterator.desk import Desk
from abliterator.engine import Engine
from abliterator.mrt2 import MRT2Engine

PORT = int(os.environ.get("ABLITERATOR_AUDIO_PORT", "8775"))
HOST = "127.0.0.1"
WEB = ROOT / "web"
RANGES = {"musical": [-0.4, 0.4], "full": [-3.0, 3.0]}     # Steer doses, as shares of the stream's size

app = FastAPI(title=TOOL, version=VERSION, docs_url=None, redoc_url=None)
musicgen = Engine()
mrt2 = MRT2Engine()
ENGINES = {"mrt2": mrt2, "musicgen": musicgen}
state: Dict[str, Any] = {"directions": {}, "active": "mrt2" if MRT2Engine.available() else "musicgen"}
atexit.register(mrt2.quit)
desk = Desk()


def active():
    return ENGINES[state["active"]]


def engines_list():
    return [{"id": k, "label": e.label, "state": e.status_text} for k, e in ENGINES.items()]


@app.middleware("http")
async def guard(request: Request, call_next):
    host = request.headers.get("host", "")
    if host not in (f"127.0.0.1:{PORT}", f"localhost:{PORT}"):
        return PlainTextResponse("Refused: this server only answers this machine.", status_code=403)
    if request.method in ("POST", "DELETE", "PUT") and request.headers.get("x-abliterator") != "1":
        return PlainTextResponse("Refused: a write needs the X-Abliterator header.", status_code=403)
    return await call_next(request)


def err(msg: str, code: int = 400):
    return JSONResponse({"error": msg}, status_code=code)


from abliterator.presets import presets  # noqa: E402


def _load():
    try:
        musicgen.status_text = "loading"
        # directions need the model: the engine loads it, then any missing direction is made
        have = dr.load_all()
        musicgen.load(have)
        missing = [c for c in dr.contrasts() if c["name"] not in have]
        for c in missing:
            musicgen.status_text = f"making the direction '{c['name']}' (about a minute)"
            d = dr.Direction(dr.make(musicgen.mg, c, emit=lambda s: None))
            dr.save(d.data)
            musicgen.steer.set_direction(d.name, d.unit(musicgen.steer.layer))
        state["directions"] = dr.load_all()
        musicgen.status_text = "ready"
    except Exception as e:
        traceback.print_exc()
        musicgen.error = f"{type(e).__name__}: {e}"
        musicgen.status_text = "failed to load"


def mg_directions():
    return [d.summary() for d in state["directions"].values()]


SOFTWARE = {
    "name": TOOL, "author": "David M. Berry", "institution": "University of Sussex", "orcid": "0000-0002-7737-5586",
    "licence": "GPL-3.0-or-later", "repository": "https://github.com/vector-lab-tools/abliterator",
    "site": "https://vector-lab-tools.github.io/abliterator/", "lab": "https://vector-lab-tools.github.io",
    "year": 2026, "doi": "10.5281/zenodo.24517766",      # Zenodo concept DOI: every version, resolving to the latest
}


_EXPLAIN: Dict[str, str] = {}


@app.get("/vau/explain/{name}")
def vau_explain(name: str):
    """A unit's explainer, the runtime that draws it, or its styles: only the files the engine's vau
    names (vau.explain.files), so nothing else on disk can be asked for."""
    if not _EXPLAIN:
        try:
            _EXPLAIN.update(mrt2.explain_files())
        except Exception as e:
            return err(f"{type(e).__name__}: {e}", 503)
    path = _EXPLAIN.get(name)
    if not path:
        return PlainTextResponse("No such explainer file.", status_code=404)
    kind = "text/css" if name.endswith(".css") else "application/json" if name.endswith(".json") else "text/javascript"
    return FileResponse(path, media_type=kind)


@app.get("/api/about")
def about():
    """The settings panel: the software, how to cite it, and what the engine reports about its model."""
    import platform
    out = {"software": {**SOFTWARE, "version": VERSION}, "server_python": platform.python_version(), "engine": state["active"],
           "presets": len(presets())}
    if state["active"] == "mrt2":
        try:
            out["model"] = mrt2.about()
        except Exception as e:
            out["model_error"] = f"{type(e).__name__}: {e}"
    else:
        out["model"] = {"model": {"model_id": "MusicGen small", "licence": "CC-BY-NC 4.0 (weights)"}}
    return out


@app.get("/api/diag/cbtrace")
def diag_cbtrace():
    """The engine's callback trace (each sound-card callback's lateness, length and what the other threads were doing),
    for diagnosing dropouts."""
    return mrt2.call("cbtrace", timeout=10)


@app.get("/api/status")
def status():
    s = active().status()
    if state["active"] == "musicgen":
        s["directions"] = mg_directions()
    if state["active"] != "mrt2" and mrt2.status_text != "ready":
        mrt2.status()                                      # refreshes its loading state for the picker
    s.update(engine=state["active"], engines=engines_list(), cpu_pct=cpu_load(s.get("cpu_s")), program=state.get("program"), take=state.get("take"))
    return s


CPU_SAMPLES: list = []


def cpu_load(engine_cpu_s):
    """Abliterator's share of the machine's CPU, as a percentage of all its cores: the CPU seconds the
    server and the engine process used over about the last second, over the wall time and the core count."""
    now, used = time.monotonic(), time.process_time() + (engine_cpu_s or 0.0)
    CPU_SAMPLES.append((now, used))
    while len(CPU_SAMPLES) > 2 and now - CPU_SAMPLES[1][0] >= 1.0:
        CPU_SAMPLES.pop(0)
    (t0, u0) = CPU_SAMPLES[0]
    if now - t0 < 0.2 or used < u0:                      # too soon, or the engine restarted
        if used < u0:
            CPU_SAMPLES[:] = [(now, used)]
        return None
    return round(100 * (used - u0) / (now - t0) / (os.cpu_count() or 1), 1)


@app.post("/api/engine")
async def set_engine(request: Request):
    b = await request.json()
    name = b.get("engine")
    if name not in ENGINES:
        return err("No such engine.")
    saved = None
    if name != state["active"]:
        try:
            if active().status().get("playing"):
                saved = active().stop()
        except Exception as e:
            traceback.print_exc()
            return err(f"{type(e).__name__}: {e}", 500)
        state["active"] = name
    return {"engine": name, "saved": saved}


@app.get("/api/presets")
def get_presets():
    dirs = mg_directions() if state["active"] == "musicgen" else (mrt2.status().get("directions") or [])
    return {"presets": presets(), "ranges": RANGES, "directions": dirs, "engine": state["active"]}


@app.post("/api/prompts")
async def add_prompt(request: Request):
    """A typed style prompt: kept under Your prompts, and embedded now so it can be switched to live."""
    from abliterator import presets as pr
    b = await request.json()
    try:
        p = pr.add(b.get("prompt", ""))
    except ValueError as e:
        return err(str(e))
    embedded = None
    if state["active"] == "mrt2" and mrt2.ready():
        try:
            embedded = mrt2.embed(p["prompt"])
        except Exception as e:
            return err(f"{type(e).__name__}: {e}", 500)
    return {"preset": p, "embedded": embedded}


@app.get("/api/mypresets")
def get_mypresets():
    from abliterator import mypresets as mp
    return mp.load()


@app.post("/api/mypresets")
async def add_mypreset(request: Request):
    """A unit's or an effect's settings kept under a name of yours (data/my_presets.json)."""
    from abliterator import mypresets as mp
    b = await request.json()
    try:
        q = mp.add(b.get("kind", ""), b.get("id", ""), b.get("name", ""), b.get("params") or {}, b.get("block"))
    except ValueError as e:
        return err(str(e))
    return {"preset": q, "all": mp.load()}


@app.post("/api/mypresets/delete")
async def delete_mypreset(request: Request):
    from abliterator import mypresets as mp
    b = await request.json()
    try:
        ok = mp.remove(b.get("kind", ""), b.get("id", ""), b.get("name", ""))
    except ValueError as e:
        return err(str(e))
    if not ok:
        return err("No such preset of yours.", 404)
    return {"all": mp.load()}


@app.get("/api/patches")
def get_patches():
    """The whole instrument's settings under names (patches.py): the user's, those supplied, and what was set before the last one was opened."""
    from abliterator import patches as pt
    return pt.listing()


def patch_now(b: Dict[str, Any], name: str) -> Dict[str, Any]:
    """The settings as they are, as a patch. The page sends what only it knows: its preset, seed and units, with those switched off."""
    from abliterator import patches as pt
    p = next((x for x in presets() if x["id"] == b.get("preset")), None)
    if p is None:
        raise ValueError("no such preset.")
    return pt.capture(mrt2.status(), name, p, int(b.get("seed") or 0), b.get("units") if isinstance(b.get("units"), list) else None)


@app.post("/api/patches")
async def patches_post(request: Request):
    """{"do": "save" | "now" | "import" | "delete" | "open", ...}: keep the settings under a name; give them back without keeping them;
    keep a patch from a file; delete one of the user's; or set the instrument to one."""
    from abliterator import patches as pt
    b = await request.json()
    if state["active"] != "mrt2":
        return err("Patches are for Magenta RT 2.", 409)
    if (r := ready_or_409()) is not None:
        return r
    do = b.get("do")
    try:
        if do == "save":
            return {"patch": pt.save(patch_now(b, b.get("name", ""))), "all": pt.listing()}
        if do == "now":
            return {"patch": patch_now(b, b.get("name") or "Patch")}
        if do == "import":
            return {"patch": pt.bring_in(b.get("patch")), "all": pt.listing()}
        if do == "delete":
            return {"all": pt.listing()} if pt.remove(str(b.get("name"))) else err("No such patch of yours.", 404)
        if do == "open":
            p = pt.find(str(b.get("name")), str(b.get("group")))
            if p is None:
                return err("No such patch.", 404)
            p = pt.clean(p)
            if b.get("keep"):                                   # the page's settings have changes not saved: kept, to go back to
                pt.set_unsaved({**patch_now(b, "Unsaved"), "name": "Unsaved"})
            return {"patch": p, **open_patch(p), "all": pt.listing()}
    except ValueError as e:
        return err(str(e))
    except Exception as e:
        traceback.print_exc()
        return err(f"{type(e).__name__}: {e}", 500)
    return err("Say what to do: save, now, import, delete or open.")


def open_patch(p: Dict[str, Any]) -> Dict[str, Any]:
    """Set the instrument to a patch, playing or not. Its preset is found by id, else by its prompt, else made from it."""
    from abliterator import presets as pr
    at = next((x for x in presets() if x["id"] == p["preset"] and x["prompt"] == p["prompt"]), None) or pr.add(p["prompt"])
    mrt2.embed(at["prompt"])
    prompt, axes = choose_preset(at)
    state["take"]["seed"] = p["seed"]
    mrt2.set_mod({"sources": p["mod"]["sources"], "routes": []})            # no route reaches a unit that is about to change
    r = mrt2.set_chain([u["line"] for u in p["units"] if u["on"]], on=p["layers_on"])
    doses = {**{k: 0.0 for k in (mrt2.status().get("doses") or {})}, **p["doses"]}
    mrt2.control(doses=doses, master=p["master"], sampling=p["sampling"], prompt=prompt, steer_on=p["steer_on"], axes=axes,
                 steer_layer=p.get("steer_layer", 6))
    mrt2.set_mod(p["mod"])
    return {"preset": at["id"], "report": r.get("report") or []}


@app.post("/api/prompts/{pid}/delete")
def delete_prompt(pid: str):
    from abliterator import presets as pr
    if not pr.remove(pid):
        return err("No such prompt of yours.", 404)
    return {"deleted": pid}


def ready_or_409():
    e = active()
    if e.status_text != "ready":
        return err(f"{e.label} is not ready: {e.status_text}.", 409)
    return None


def start_take(b: Dict[str, Any]):
    """A take on the active engine from a ▶ request's body (preset, seed, and sampling or cfg): None when it started,
    else the error response. ▶ on the page and the plugin's MIDI notes (watch_host) both start takes here; the preset
    and seed are kept, so a take the notes start begins from the last preset the page or a program change chose. Each
    take started raises state["take_n"], which names it for the note gate."""
    if (r := ready_or_409()) is not None:
        return r
    p = next((x for x in presets() if x["id"] == b.get("preset")), None)
    if p is None:
        return err("No such preset.")
    seed = int(b.get("seed", p["seeds"][0]))
    try:
        if state["active"] == "mrt2":
            mrt2.play(p, seed, b.get("sampling"))
        else:
            musicgen.play(p, seed, b.get("cfg"))
    except Exception as e:
        traceback.print_exc()
        return err(f"{type(e).__name__}: {e}", 500)
    state["take"] = {"preset": p["id"], "seed": seed}
    state["take_n"] = state.get("take_n", 0) + 1
    return None


@app.post("/api/play")
async def play(request: Request):
    b = await request.json()
    if (r := start_take(b)) is not None:
        return r
    return status()


def page_order(ps):
    """The presets in the order the page's menu lists them: grouped, each group where its first preset is."""
    groups: Dict[str, list] = {}
    for p in ps:
        groups.setdefault(p.get("group") or "Presets", []).append(p)
    return [p for g in groups.values() for p in g]


def choose_preset(p: Dict[str, Any]):
    """What the server does when a preset is chosen (the page's menu, or a program change): the next take starts from
    it, and it gives the prompt a playing take changes to and the Steer pad's directions the host's Steer X and Y set.
    Returns (prompt, axes)."""
    state["take"] = {**(state.get("take") or {}), "preset": p["id"]}
    axes = [p.get("x"), p.get("y")] if (p.get("x") or p.get("y")) else None
    return p["prompt"], axes


def program_change(n: int) -> bool:
    """Program n from the plugin selects the preset at index n of the page's menu, as choosing it there does: the
    preset's sampling (its own Strength, Temperature and Top-k where it gives them, the model's otherwise), its prompt
    (heard at once in a playing take), its Steer directions, and its first seed for the next take. Numbers past the end
    are ignored. Returns whether a preset was chosen; the page follows it through status's `program`."""
    ps = page_order(presets())
    if not 0 <= n < len(ps):
        return False
    p = ps[n]
    prompt, axes = choose_preset(p)
    state["take"]["seed"] = p["seeds"][0]
    state["program"] = {"n": state.get("program", {}).get("n", 0) + 1, "preset": p["id"], "program": n}
    if state["active"] == "mrt2" and mrt2.ready():
        sampling = {"guidance": 3.0, "temperature": 1.3, "top_k": 40, **(p.get("mrt2") or {})}
        mrt2.control(sampling=sampling, prompt=prompt, axes=axes)
    return True


def watch_host(every: float = 0.02):
    """The plugin's MIDI (plugin/RING.md, MIDI), read every 20 ms. The held notes start takes (plugin_ring.NoteGate):
    the first note starts a Magenta RT 2 take with the desk as it is (start_take, with the preset and seed of the last
    take or program change and the engine's current sampling; the doses, master, strips and modulation are the
    engine's own), which runs on between notes (the plugin gates its sound) until the host's transport stops, 30 s
    pass with no notes or the plugin goes; a take started from the page is not stopped unless it receives notes. A program change selects a preset (program_change). Runs here because the server holds
    the preset and seed a take starts from and which engine is active; the engine is told only to play or stop, as by
    ▶ and ■. Only Magenta RT 2 writes to the ring, so the notes start nothing while MusicGen is the active engine.
    The host's transport (host_playing) starts nothing."""
    from abliterator.plugin_ring import Ring
    try:
        ring = Ring()
    except Exception:
        traceback.print_exc()
        return
    gate, prog = midi_watchers(ring)
    while True:
        try:
            n = prog.tick()
            if n is not None:
                program_change(n)
        except Exception:
            traceback.print_exc()
        try:
            gate.tick()
        except Exception:
            traceback.print_exc()
        time.sleep(every)


def midi_watchers(ring):
    """The note gate and the program-change reader on a ring, with the server's take, start, stop and readiness."""
    from abliterator.plugin_ring import NoteGate, ProgramChange

    def start():
        take = dict(state.get("take") or {"preset": page_order(presets())[0]["id"]})
        try:
            take["sampling"] = mrt2.status().get("sampling")
        except Exception:
            pass
        r = start_take(take)
        if r is not None:
            print(f"the plugin's notes could not start a take: {r.body.decode(errors='replace')}", file=sys.stderr)

    def stop():
        try:
            mrt2.stop()
        except Exception:
            traceback.print_exc()

    def take():
        """The take Magenta RT 2 plays now, by its number, or None."""
        if state["active"] != "mrt2":
            return None
        try:
            return state.get("take_n", 0) if mrt2.status().get("playing") else None
        except Exception:
            return None

    asked = [0.0]

    def ready():
        """Magenta RT 2 active and ready. Its state is refreshed by a status call at most twice a second, since with no
        page open nothing else asks."""
        if state["active"] != "mrt2":
            return False
        if not mrt2.ready() and time.monotonic() - asked[0] > 0.5:
            asked[0] = time.monotonic()
            mrt2.status()
        return mrt2.ready()

    return NoteGate(ring, start, stop, take=take, ready=ready), ProgramChange(ring)


@app.post("/api/audio/reconnect")
def audio_reconnect():
    """Opens the sound card again on the output the system has now, without stopping the model."""
    eng = active()
    if not hasattr(eng, "reconnect"):
        return err("This engine reconnects when ▶ is pressed again.")
    try:
        return eng.reconnect()
    except Exception as e:
        return err(f"{e}", 500)


@app.post("/api/stop")
def stop():
    try:
        return {"saved": active().stop()}
    except Exception as e:
        return err(f"{type(e).__name__}: {e}", 500)


@app.post("/api/control")
async def control(request: Request):
    b = await request.json()
    if (r := ready_or_409()) is not None:
        return r
    lo, hi = RANGES["full" if b.get("full") else "musical"]
    doses = {k: min(hi, max(lo, float(v))) for k, v in (b.get("doses") or {}).items()}
    if state["active"] == "mrt2":
        prompt, axes = None, None
        if b.get("preset"):
            # The page sends its preset when it changes, playing or not: a playing take changes its prompt, the host's
            # MIDI notes start their next take from it, and the host's Steer X and Y set the doses on its directions.
            p = next((x for x in presets() if x["id"] == b["preset"]), None)
            if p:
                prompt, axes = choose_preset(p)
        sampling = {k: float(v) for k, v in (b.get("sampling") or {}).items() if k in ("guidance", "temperature", "top_k")}
        if "key" in (b.get("sampling") or {}):
            sampling["key"] = b["sampling"]["key"]           # a key, or none for Off; the engine checks it (keys.clean)
        if "top_k" in sampling:
            sampling["top_k"] = int(min(250, max(1, round(sampling["top_k"]))))
        if "guidance" in sampling:
            sampling["guidance"] = min(10.0, max(0.0, sampling["guidance"]))
        if "temperature" in sampling:
            sampling["temperature"] = min(3.0, max(0.1, sampling["temperature"]))
        try:
            return mrt2.control(doses=doses, master=b.get("master"), sampling=sampling, prompt=prompt,
                                steer_on=(bool(b["steer_on"]) if "steer_on" in b else None), axes=axes,
                                steer_layer=(int(b["steer_layer"]) if isinstance(b.get("steer_layer"), (int, float)) and not isinstance(b.get("steer_layer"), bool) else None))
        except Exception as e:
            return err(f"{type(e).__name__}: {e}", 500)
    musicgen.control(doses=doses or None, master=b.get("master"))
    return {"doses": musicgen.steer.doses, "master": musicgen.master.settings()}


@app.post("/api/lead")
async def lead(request: Request):
    b = await request.json()
    if state["active"] == "mrt2":
        try:
            return {"lead": mrt2.set_lead(int(b.get("lead", 2)))}
        except Exception as e:
            return err(f"{type(e).__name__}: {e}", 500)
    musicgen.lead = max(4, min(25, int(b.get("lead", musicgen.lead))))
    return {"lead": musicgen.lead}


@app.get("/api/sessions")
def sessions():
    folder = DATA / "sessions"
    return {"sessions": sorted((p.stem for p in folder.glob("*.json")), reverse=True) if folder.exists() else []}


@app.get("/api/desk")
def desk_state():
    return desk.state()


@app.get("/api/units")
def get_units():
    if state["active"] != "mrt2":
        return {"units": [], "note": "VAU strips run on Magenta RT 2; MusicGen has the Steer strip only, for now."}
    try:
        return mrt2.units()
    except Exception as e:
        return err(str(e), 409)


@app.post("/api/chain")
async def set_chain(request: Request):
    b = await request.json()
    if state["active"] != "mrt2":
        return err("VAU strips run on Magenta RT 2 for now.", 409)
    if (r := ready_or_409()) is not None:
        return r
    lines = b.get("lines")
    if not isinstance(lines, list) or not all(isinstance(x, str) for x in lines):
        return err("Send the strips as a list of lines.")
    try:
        ids = lambda k: [str(x)[:16] for x in (b.get(k) or [])][:16] if isinstance(b.get(k), list) else None   # snap-back: strips' ids
        return mrt2.set_chain(lines[:16], on=(bool(b["on"]) if "on" in b else None), anchor=ids("anchor"), snap=ids("snap"))
    except Exception as e:
        return err(str(e))


@app.get("/api/fxtypes")
def fxtypes():
    from abliterator import postfx
    return {"types": postfx.catalogue(), "max": postfx.MAX_SLOTS,
            "ins": postfx.catalogue(postfx.INS_TYPES, postfx.INS_PRESETS), "ins_max": postfx.INS_MAX}


@app.get("/api/calibration")
def calibration():
    """The knobs' musical ranges and curves (calibrate.py, cut to the ranges your ears set)."""
    from abliterator import calibrate
    if not calibrate.FILE.exists():
        return {"controls": {}, "ears": {}}
    import json as _j
    cal = _j.loads(calibrate.FILE.read_text())
    return {"made": cal.get("made"), "floor": cal.get("floor"), "ears": cal.get("ears", {}),
            "controls": {k: {x: c.get(x) for x in ("default", "safe", "curve", "level_db", "steps", "swept", "ears", "kind", "safe_places")}
                         for k, c in calibrate.effective(cal).items()}}


@app.get("/api/calibration/grid")
def calibration_grid():
    """Everything the Tune view shows: each control's steps on each preset, with the measures and clips."""
    from abliterator import calibrate
    if not calibrate.FILE.exists():
        return {"controls": {}}
    import json as _j
    cal = _j.loads(calibrate.FILE.read_text())
    eff = calibrate.effective(cal)
    out = {}
    for k, c in cal.get("controls", {}).items():
        out[k] = {"default": c["default"], "safe": c["safe"], "range": eff[k]["safe"] or [c["default"], c["default"]], "ears": cal.get("ears", {}).get(k),
                  "kind": c.get("kind"), "vau_default": c.get("vau_default"), "moved_default": c.get("moved_default"),
                  "values": sorted({m["value"] for ms in c["presets"].values() for m in ms}), "presets": c["presets"]}
    return {"controls": out, "floor": cal.get("floor"), "made": cal.get("made")}


@app.get("/api/calibration/clip/{folder}/{name}.flac")
def calibration_clip(folder: str, name: str):
    if not re.fullmatch(r"[a-z_]+(-[a-z_]+){0,2}", folder) or not re.fullmatch(r"[a-z-]+-s\d+--?[0-9.]+", name):
        return err("No such clip.", 404)
    p = DATA / "calibration" / "clips" / folder / f"{name}.flac"
    if not p.exists():
        return err("No such clip.", 404)
    return FileResponse(p, media_type="audio/flac")


@app.post("/api/calibration/ears")
async def calibration_ears(request: Request):
    """Set (or with clear, remove) the range you hear as musical for a control; the knob is laid
    out over it from then on, and the engine's modulation follows."""
    from abliterator import calibrate
    b = await request.json()
    try:
        if b.get("clear"):
            calibrate.clear_ears(str(b.get("control")))
        else:
            calibrate.set_ears(str(b.get("control")), float(b["lo"]), float(b["hi"]))
    except (ValueError, KeyError, TypeError) as e:
        return err(str(e))
    if state["active"] == "mrt2" and mrt2.ready():
        try:
            mrt2.call("calibration", timeout=5)
        except Exception:
            pass
    return calibration()


@app.post("/api/layerview")
async def set_layerview(request: Request):
    """The Signal path panel's Layers view: {"view": null or depth, orbit, directions, blocks, neurons,
    heads; "layer": 0 to 12; "sub": stream or mlp; "block": 0 to 11, as the units count blocks; "mode": size or motion}. With a
    view the engine reads the model's layers once a frame while it plays; null reads nothing.
    Changes no sound. Magenta RT 2 only."""
    b = await request.json()
    if state["active"] != "mrt2":
        return err("The Layers view reads Magenta RT 2's stream.", 409)
    if (r := ready_or_409()) is not None:
        return r
    if not isinstance(b, dict):
        return err("Send the view as an object.")
    kw = {}
    for k in ("view", "sub", "mode"):
        if b.get(k) is not None:
            if not isinstance(b[k], str):
                return err(f"{k} is a word.")
            kw[k] = b[k]
    for k in ("layer", "block"):
        if b.get(k) is not None:
            if not isinstance(b[k], int) or isinstance(b[k], bool):
                return err(f"{k} is a whole number.")
            kw[k] = b[k]
    kw.setdefault("view", None)
    try:
        return mrt2.set_layerview(**kw)
    except Exception as e:
        return err(str(e))


@app.post("/api/scopes")
async def set_scopes(request: Request):
    """The scopes on the model path: {"layers": [1 to 12, at most 4]}. Meters: they change nothing
    and are not recorded in sounds. Magenta RT 2 only."""
    b = await request.json()
    if state["active"] != "mrt2":
        return err("The scope reads Magenta RT 2's stream.", 409)
    if (r := ready_or_409()) is not None:
        return r
    layers = b.get("layers") if isinstance(b, dict) else None
    if not isinstance(layers, list) or not all(isinstance(x, int) and not isinstance(x, bool) for x in layers):
        return err("Send the scopes' layers as a list of whole numbers.")
    try:
        return mrt2.set_scopes(layers)
    except Exception as e:
        return err(str(e))


@app.post("/api/mod")
async def set_mod(request: Request):
    """Modulation (mod.py): {"sources": {...}, "routes": [{"src", "tgt", "depth"}]}. Magenta RT 2 only."""
    b = await request.json()
    if state["active"] != "mrt2":
        return err("Modulation is written for Magenta RT 2.", 409)
    if (r := ready_or_409()) is not None:
        return r
    if not isinstance(b, dict):
        return err("Send the modulation as an object.")
    try:
        return mrt2.set_mod(b)
    except Exception as e:
        return err(str(e))


@app.post("/api/desk/play")
def desk_play():
    try:
        desk.play()
    except Exception as e:
        traceback.print_exc()
        return err(f"{type(e).__name__}: {e}", 500)
    return desk.state()


@app.post("/api/desk/stop")
def desk_stop():
    desk.stop()
    return desk.state()


@app.post("/api/desk/snapshot")
async def desk_snapshot(request: Request):
    b = await request.json()
    ti = int(b.get("track", 0))
    if not 0 <= ti < len(desk.tracks):
        return err("No such track.")
    seconds = max(0.5, min(60.0, float(b.get("seconds", 8))))
    try:
        snap = active().snapshot(seconds)
    except Exception as e:
        return err(f"No snapshot: {e}", 409)
    desk.add_clip(ti, snap)
    return {"snapshot": snap, "desk": desk.state()}


@app.get("/api/sounds")
def sounds():
    return {"sounds": library.sounds()}


@app.get("/api/samples")
def samples():
    """Samples loaded from disk for the Loop source (data/samples/)."""
    from abliterator import src_loop
    return {"samples": src_loop.samples(), "max_s": src_loop.MAX_S}


@app.post("/api/samples")
async def add_sample(request: Request):
    """A sample for the Loop source: the file's bytes as the body, its name in X-Name."""
    from urllib.parse import unquote
    from abliterator import src_loop
    data = await request.body()
    if len(data) > 64 * 1024 * 1024:
        return err("That file is over 64 MB; a loop sample can be up to a minute long.")
    try:
        return src_loop.load(data, unquote(request.headers.get("x-name", "sample"))[:200])
    except ValueError as e:
        return err(str(e))


@app.post("/api/sounds/snapshot")
async def sound_snapshot(request: Request):
    """Save the last few seconds of what the engine generated as a sound in the library, or, with from_frame,
    everything since that frame (and from_sample, where it was heard): a recording, which may be saved after a
    stop. Off the event loop, so a stop sent meanwhile is answered at once."""
    b = await request.json()
    seconds = max(0.5, min(60.0, float(b.get("seconds", 8))))
    frm, fs = b.get("from_frame"), b.get("from_sample")
    try:
        snap = await asyncio.to_thread(active().snapshot, seconds, None if frm is None else int(frm),
                                       None if fs is None else int(fs))
    except Exception as e:
        return err(f"Nothing saved: {e}", 409)
    snap["label"] = library.rename(snap["snapshot"], str(b.get("name") or snap.get("label", "")))["name"]
    return {"snapshot": snap, "sounds": library.sounds()}


@app.get("/api/sounds/{sid}.wav")
def sound_wav(sid: str):
    if not library.exists(sid):
        return err("No such sound.", 404)
    heard = library.SOUNDS / f"{sid}.heard.wav"
    return FileResponse(heard if heard.exists() else library.SOUNDS / f"{sid}.wav", media_type="audio/wav")


@app.post("/api/sounds/{sid}")
async def sound_rename(sid: str, request: Request):
    b = await request.json()
    try:
        e = library.rename(sid, str(b.get("name", "")))
    except ValueError as ex:
        return err(str(ex), 404)
    desk.rename_sound(sid, e["name"])
    return {"sound": e, "sounds": library.sounds()}


@app.get("/api/sounds/formats")
def sound_formats():
    return soundinfo.formats()


@app.get("/api/sounds/{sid}/analysis")
async def sound_analysis(sid: str, src: str = "heard"):
    """The sound window's figures: level, loudness, stereo, spectrum, recipe, a waveform and a spectrogram."""
    if not library.exists(sid):
        return err("No such sound.", 404)
    return await asyncio.to_thread(soundinfo.analyse, sid, src)


EXPORTS: Dict[str, Dict[str, Any]] = {}                  # export jobs, by id


@app.post("/api/sounds/{sid}/export")
async def sound_export_job(sid: str, request: Request):
    """Start an export: to dest (a path the app's save panel chose), or to a temporary file fetched from
    /api/jobs/<id>/file. Progress is at /api/jobs/<id>."""
    if not library.exists(sid):
        return err("No such clip.", 404)
    b = await request.json()
    fmt, src, norm = str(b.get("fmt", "wav24")), str(b.get("src", "heard")), str(b.get("norm", "none"))
    if fmt not in soundinfo.FORMATS:
        return err(f"No format {fmt}.", 400)
    ext = soundinfo.FORMATS[fmt][1]
    fname = (re.sub(r'[\\/:*?"<>|]+', "-", library.name(sid)).strip() or "clip") + f".{ext}"
    dest = b.get("dest")
    if dest:
        d = Path(str(dest)).expanduser()
        if not d.is_absolute() or not d.parent.is_dir():
            return err("Not exported: that folder is not there.", 400)
        temp = False
    else:
        d = Path(tempfile.mkdtemp(prefix="abliterator-export-")) / fname
        temp = True
    jid = f"{int(time.time() * 1000):x}{len(EXPORTS)}"
    job = EXPORTS[jid] = {"id": jid, "state": "running", "progress": 0.0, "file": d.name, "path": str(d) if not temp else None,
                          "temp": temp, "error": None, "media": soundinfo.FORMATS[fmt][4]}
    job["_dest"] = str(d)

    def run():
        try:
            soundinfo.export_file(sid, fmt, src, norm, str(d), lambda f: job.update(progress=round(f, 3)))
            job["state"] = "done"
        except Exception as e:                                        # noqa: BLE001
            job.update(state="failed", error=f"{type(e).__name__}: {e}")
    threading.Thread(target=run, name=f"export-{jid}", daemon=True).start()
    return {k: v for k, v in job.items() if not k.startswith("_")}


@app.get("/api/jobs/{jid}")
def export_job(jid: str):
    job = EXPORTS.get(jid)
    if job is None:
        return err("No such export.", 404)
    return {k: v for k, v in job.items() if not k.startswith("_")}


@app.get("/api/jobs/{jid}/file")
def export_job_file(jid: str):
    """A finished export written to a temporary file, served once and then removed."""
    job = EXPORTS.get(jid)
    if job is None or job["state"] != "done" or not job["temp"]:
        return err("No such export.", 404)
    p = Path(job["_dest"])
    data = p.read_bytes()
    shutil.rmtree(p.parent, ignore_errors=True)
    EXPORTS.pop(jid, None)
    return Response(data, media_type=job["media"],
                    headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(job['file'])}"})


@app.get("/api/sounds/{sid}/export")
async def sound_export(sid: str, fmt: str = "wav24", src: str = "heard", norm: str = "none"):
    """The sound in another format, named after it, optionally normalised."""
    if not library.exists(sid):
        return err("No such sound.", 404)
    try:
        data, ext, media = await asyncio.to_thread(soundinfo.export, sid, fmt, src, norm)
    except (ValueError, OSError, subprocess.SubprocessError) as e:
        return err(f"Not exported: {e}", 400)
    fname = re.sub(r'[\\/:*?"<>|]+', "-", library.name(sid)).strip() or "sound"
    return Response(data, media_type=media,
                    headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(fname)}.{ext}"})


@app.post("/api/sounds/{sid}/delete")
def sound_delete(sid: str):
    try:
        library.delete(sid)
    except ValueError as ex:
        return err(str(ex), 404)
    desk.drop_sound(sid)
    return {"sounds": library.sounds(), "desk": desk.state()}


@app.post("/api/desk/track/{ti}/add")
async def desk_add(ti: int, request: Request):
    b = await request.json()
    sid = str(b.get("sound", ""))
    if not 0 <= ti < len(desk.tracks) or not library.exists(sid):
        return err("Name a track and a sound.", 404)
    e = library.entry(sid)
    desk.add_clip(ti, {"snapshot": sid, "label": e["name"], "seconds": e["seconds"]})
    return desk.state()


@app.post("/api/desk/track/{ti}/trigger")
async def desk_trigger(ti: int, request: Request):
    b = await request.json()
    if not 0 <= ti < len(desk.tracks):
        return err("No such track.", 404)
    try:
        desk.trigger(ti, int(b.get("clip", -1)))
    except (ValueError, TypeError) as e:
        return err(str(e))
    except Exception as e:
        traceback.print_exc()
        return err(f"{type(e).__name__}: {e}", 500)
    return desk.state()


@app.post("/api/desk/track/{ti}/stop")
def desk_track_stop(ti: int):
    if not 0 <= ti < len(desk.tracks):
        return err("No such track.", 404)
    desk.stop_track(ti)
    return desk.state()


@app.post("/api/desk/track/{ti}")
async def desk_track(ti: int, request: Request):
    if not 0 <= ti < len(desk.tracks):
        return err("No such track.", 404)
    try:
        desk.update_track(ti, await request.json())
    except Exception as e:
        return err(f"{type(e).__name__}: {e}")
    return desk.state()


@app.post("/api/desk/mix")
async def desk_mix(request: Request):
    desk.update_mix(await request.json())
    return desk.state()


@app.post("/api/desk/export")
async def desk_export(request: Request):
    b = await request.json()
    try:
        return desk.export(b.get("what", ""), b.get("track"), b.get("clip"))
    except (ValueError, IndexError, TypeError) as e:
        return err(str(e))


NAME = re.compile(r"[A-Za-z0-9-]+")


@app.get("/api/paths")
def paths():
    """Where this server keeps its files, for the app's Show Data Folder and Show Logs (the app may be showing a
    server started from the source tree)."""
    return {"data": str(DATA), "logs": str(LOGS)}


STORE = {"sessions": "Sessions", "exports": "Exports"}


def _size(folder: Path):
    n, b = 0, 0
    if folder.exists():
        for q in folder.iterdir():
            if q.is_file():
                n += 1
                b += q.stat().st_size
    return n, b


def _tree(folder: Path) -> int:
    return sum(q.stat().st_size for q in folder.rglob("*") if q.is_file()) if folder.exists() else 0


@app.get("/api/storage")
def storage():
    """Sessions and Exports: their files and size, and what their trash holds."""
    out = {}
    for k in STORE:
        n, b = _size(DATA / k)
        out[k] = {"files": n, "bytes": b, "trash_bytes": _tree(DATA / k / "trash")}
    return out


@app.post("/api/storage/clear")
async def storage_clear(request: Request):
    """Moves every file in data/sessions/ or data/exports/ into its trash/<time>/ folder: nothing is erased. Refused
    while the model plays, since a session is written as it plays."""
    what = (await request.json()).get("what")
    if what not in STORE:
        return err("Clear sessions or exports.")
    if active().status().get("playing"):
        return err("Stop playing first: a session is written while the model plays.")
    folder = DATA / what
    dest = folder / "trash" / time.strftime("%Y%m%d-%H%M%S")
    moved = 0
    if folder.exists():
        for q in list(folder.iterdir()):
            if q.is_file():
                dest.mkdir(parents=True, exist_ok=True)
                q.rename(dest / q.name)
                moved += 1
    return {"moved": moved, "to": str(dest.relative_to(DATA)) if moved else None, **storage()}


@app.post("/api/storage/empty")
async def storage_empty(request: Request):
    """Erases data/sessions/trash/ or data/exports/trash/, for good. The page asks first."""
    what = (await request.json()).get("what")
    if what not in STORE:
        return err("Empty the sessions' trash or the exports'.")
    t = DATA / what / "trash"
    freed = _tree(t)
    if t.exists():
        shutil.rmtree(t)
    return {"freed": freed, **storage()}


@app.get("/api/exports")
def exports():
    folder = DATA / "exports"
    return {"exports": sorted((p.stem for p in folder.glob("*.json")), reverse=True) if folder.exists() else []}


@app.get("/api/exports/{name}.{ext}")
def export_file(name: str, ext: str):
    p = DATA / "exports" / f"{name}.{ext}"
    if ext not in ("wav", "json") or not NAME.fullmatch(name) or not p.exists():
        return err("No such export.", 404)
    return FileResponse(p, media_type="audio/wav" if ext == "wav" else "application/json", filename=p.name)


@app.get("/api/sessions/{name}.post.wav")
def session_post_wav(name: str):
    p = DATA / "sessions" / f"{name}.post.wav"
    if not re.fullmatch(r"[0-9-]+", name) or not p.exists():
        return err("No such session.", 404)
    return FileResponse(p, media_type="audio/wav", filename=p.name)


@app.get("/api/sessions/{name}.wav")
def session_wav(name: str):
    p = DATA / "sessions" / f"{name}.wav"
    if not re.fullmatch(r"[0-9-]+", name) or not p.exists():
        return err("No such session.", 404)
    return FileResponse(p, media_type="audio/wav")


@app.get("/")
def index():
    stamp = str(int(max(f.stat().st_mtime for f in WEB.iterdir())))
    html = (WEB / "index.html").read_text().replace('src="app.js"', f'src="app.js?v={stamp}"')
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})


class Page(StaticFiles):
    async def get_response(self, path, scope):
        r = await super().get_response(path, scope)
        r.headers["Cache-Control"] = "no-cache"
        return r


app.mount("/", Page(directory=WEB), name="web")


if __name__ == "__main__":
    import uvicorn
    mrt2.start([p["prompt"] for p in presets()], {p["prompt"]: p["name"] for p in presets()},
               axes=[presets()[0].get("x"), presets()[0].get("y")] if presets() else None)
    threading.Thread(target=_load, daemon=True).start()
    threading.Thread(target=watch_host, name="plugin-midi", daemon=True).start()
    uvicorn.run(app, host=HOST, port=PORT, log_level="warning")
