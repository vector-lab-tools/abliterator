# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
The Steer's doses swept on every layer, as bench/sweep.py sweeps them at layer 6: the same presets,
seeds, doses, frames and measures, so calibrate.py judges each layer's safe range by the same tests.
Rows go to _tmp/sweep/results.jsonl as control "dose:<direction>@<layer>" (a rerun skips what is
there). Dose 0 adds nothing at any layer, so its row is copied from the layer-6 sweep rather than
rendered again. No clips are kept.

    .venv-mrt2/bin/python bench/sweep_steer.py [--layers 1,2,3,4,5,7,8,9,10,11,12] [--presets ...]

The live engine shares the GPU while this runs, so live play will drop out meanwhile.
"""
from __future__ import annotations

import argparse
import contextlib
import json
import sys
import time

sys.path.insert(0, "backend")

from abliterator import ROOT  # noqa: E402
from abliterator import measure as ms  # noqa: E402
from abliterator import presets as pr  # noqa: E402

sys.path.insert(0, str(ROOT / "bench"))
from sweep import DOSES, SKIP_S  # noqa: E402

OUT = ROOT / "_tmp" / "sweep" / "results.jsonl"


def main():
    a = argparse.ArgumentParser()
    a.add_argument("--frames", type=int, default=175)
    a.add_argument("--presets", default="warm-drone,shimmer,dark-field,glass")
    a.add_argument("--layers", default="1,2,3,4,5,7,8,9,10,11,12")
    args = a.parse_args()
    layers = [int(x) for x in args.layers.split(",")]
    rows = [json.loads(l) for l in OUT.read_text().splitlines()]
    done = {(r["preset"], r["seed"], r["control"], r["value"]) for r in rows}
    zero = {(r["preset"], r["control"]): r for r in rows if r["control"].startswith("dose:") and "@" not in r["control"] and r["value"] == 0.0}
    from abliterator import mrt2_proc as M
    p = M.Proc()
    with contextlib.redirect_stdout(sys.stderr):
        p.load([x["prompt"] for x in pr.presets()])
    jobs = []
    for pid in args.presets.split(","):
        pre = pr.find(pid)
        seed = pre["seeds"][0]
        for d in sorted(p.vectors):
            for L in layers:
                ctl = f"dose:{d}@{L}"
                z = zero.get((pid, f"dose:{d}"))
                if z and (pid, seed, ctl, 0.0) not in done:        # dose 0 is the plain model on every layer
                    with OUT.open("a") as f:
                        f.write(json.dumps({**z, "control": ctl, "layer": L, "copied_from": "layer 6, dose 0"}) + "\n")
                    done.add((pid, seed, ctl, 0.0))
                jobs += [(pre, seed, d, L, v) for v in DOSES if v != 0.0]
    todo = [j for j in jobs if (j[0]["id"], j[1], f"dose:{j[2]}@{j[3]}", j[4]) not in done]
    print(f"{len(jobs)} renders, {len(todo)} to do", file=sys.stderr, flush=True)
    t0 = time.time()
    for i, (pre, seed, d, L, v) in enumerate(todo):
        sampling = {**M.DEFAULTS, **(pre.get("mrt2") or {})}
        doses = {k: 0.0 for k in p.vectors}
        doses[d] = v
        out = p.render({"prompt": pre["prompt"], "seed": seed, "start": {"doses": doses, "sampling": sampling, "steer_layer": L}}, args.frames)["pre"]
        m = ms.measure(out[int(SKIP_S * M.SR):])
        row = {"preset": pre["id"], "seed": seed, "control": f"dose:{d}@{L}", "value": v, "layer": L, **m}
        with OUT.open("a") as f:
            f.write(json.dumps(row) + "\n")
        el = time.time() - t0
        print(f"{i + 1}/{len(todo)} {pre['id']} {d}@{L}={v}: {m['rms_db']} dB, clip {m['clip']}, flat {m['flatness']} "
              f"({el / (i + 1):.1f} s each, {el / (i + 1) * (len(todo) - i - 1) / 60:.0f} min left)", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
