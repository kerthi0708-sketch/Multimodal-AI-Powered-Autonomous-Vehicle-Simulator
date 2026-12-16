"""Soak test: continuous real-time autopilot driving with perception; watches memory and rates.

Usage: .venv\\Scripts\\python -m avsim.eval.soak [--minutes 10] [--preset free_drive]
Writes reports/phase9_soak.json.
"""
from __future__ import annotations

import argparse
import json
import time

import numpy as np
import psutil

from avsim.config.scenarios import PRESETS
from avsim.control.decision import DecisionParams
from avsim.eval.concurrency_bench import gpu_memory_used_mb
from avsim.paths import REPORTS_DIR


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=10.0)
    ap.add_argument("--preset", default="free_drive")
    a = ap.parse_args()
    from avsim.perception.client import PerceptionClient
    from avsim.sim.env import SimConfig
    from avsim.sim.loop import AUTOPILOT, SimLoop
    p = PRESETS[a.preset]
    lp = SimLoop(SimConfig(chase_camera=True, **p["sim"]), decision_params=DecisionParams(**p["decision"]))
    client = PerceptionClient(*lp.cfg.resolution)
    client.wait_ready()
    lp.attach_perception(client)
    me = psutil.Process()
    samples, episodes, ends, seed = [], 0, {}, p["sim"].get("seed", 1)
    t0 = time.time()
    last = t0
    ticks = 0
    try:
        lp.reset()
        lp.set_mode(AUTOPILOT)
        while time.time() - t0 < a.minutes * 60:
            t = lp.tick()
            ticks += 1
            if ticks % 300 == 150:                      # exercise the chase camera too
                lp.set_view("chase" if lp.view == "fpv" else "fpv")
            if t["status"] == "ended":
                episodes += 1
                ends[t["end_reason"]] = ends.get(t["end_reason"], 0) + 1
                seed += 1
                lp.reset(seed)
                lp.set_mode(AUTOPILOT)
            if time.time() - last >= 30:
                last = time.time()
                worker = psutil.Process(client.proc.pid) if client.proc else None
                samples.append({
                    "t_min": round((last - t0) / 60, 2), "sim_rss_mb": round(me.memory_info().rss / 2**20),
                    "worker_rss_mb": round(worker.memory_info().rss / 2**20) if worker else None,
                    "gpu_mb": gpu_memory_used_mb(), "fps": t["fps"], "perception_fps": t["perception"]["fps"],
                    "rtf": t["real_time_factor"], "episodes": episodes})
                print(samples[-1], flush=True)
    finally:
        lp.close()
        client.close()
    tm = np.array([s["t_min"] for s in samples])
    rss = np.array([s["sim_rss_mb"] for s in samples], dtype=float)
    wrss = np.array([s["worker_rss_mb"] or 0 for s in samples], dtype=float)
    slope = lambda y: round(float(np.polyfit(tm, y, 1)[0]), 2) if len(tm) > 2 else None
    rep = {"minutes": a.minutes, "preset": a.preset, "ticks": ticks, "episodes": episodes, "episode_ends": ends,
           "samples": samples, "sim_rss_slope_mb_per_min": slope(rss), "worker_rss_slope_mb_per_min": slope(wrss),
           "fps_median": float(np.median([s["fps"] for s in samples if s["fps"]])) if samples else None,
           "perception_fps_median": float(np.median([s["perception_fps"] for s in samples])) if samples else None}
    (REPORTS_DIR / "phase9_soak.json").write_text(json.dumps(rep, indent=2))
    print(json.dumps({k: v for k, v in rep.items() if k != "samples"}, indent=2))


if __name__ == "__main__":
    main()
