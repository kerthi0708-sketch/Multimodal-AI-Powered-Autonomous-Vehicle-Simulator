"""Autopilot scenario suite: full pipeline (MetaDrive + YOLO worker + fusion + decision engine).

Usage: .venv\\Scripts\\python -m avsim.eval.autopilot_eval [--only colab_sc_seed42]
Ground truth is used for scoring only (collisions/out-of-road from MetaDrive, lane error).
"""
from __future__ import annotations

import argparse
import json
import time
from collections import Counter

import numpy as np

from avsim.control.decision import DecisionParams
from avsim.paths import REPORTS_DIR

from avsim.config.scenarios import PRESETS


def _preset(pid: str, **sim_overrides):
    p = PRESETS[pid]
    return {**p["sim"], **sim_overrides}, (lambda: DecisionParams(**p["decision"]))


SUITE = {
    # name: (SimConfig kwargs, DecisionParams factory, max_ticks, success)
    "colab_sc_seed42": (dict(map="SC", seed=42, traffic_density=0.2), DecisionParams.colab_profile, 2500, "arrive"),
    "sc_seed42_40kmh": (dict(map="SC", seed=42, traffic_density=0.2), DecisionParams, 2500, "arrive"),
    # MetaDrive IDM traffic jams at this map's intersection (lead crawls at ~2 m/s), so the
    # criterion is safe following rather than arrival within the tick budget.
    "dense_traffic": (*_preset("dense_traffic"), 3000, "follow"),
    "curvy_road": (*_preset("curvy_road"), 3000, "arrive"),
    "intersection": (*_preset("intersection"), 3000, "arrive"),
    "highway_cruise": (*_preset("highway_cruise"), 3000, "arrive"),
    "static_obstacles": (*_preset("static_obstacles"), 1500, "no_collision"),
    "stopped_vehicle": (*_preset("stopped_vehicle"), 900, "stop_for_obstacle"),
    "pedestrian_crossing": (*_preset("pedestrian_crossing"), 1200, "pedestrian"),
    "cut_in": (*_preset("cut_in"), 1200, "cut_in"),
}


def run_scenario(name: str, client=None, verbose: bool = False, paced: bool = True) -> dict:
    """paced=True runs in real time (adaptive substeps) so perception latency is realistic, as in the game."""
    from avsim.perception.client import PerceptionClient
    from avsim.sim.env import SimConfig
    from avsim.sim.loop import AUTOPILOT, SimLoop
    sim_kw, params_factory, max_ticks, success = SUITE[name]
    cfg = SimConfig(chase_camera=False, **sim_kw)
    lp = SimLoop(cfg, autopilot_engine="fusion", decision_params=params_factory())
    own = client is None
    if own:
        client = PerceptionClient(*cfg.resolution)
        client.wait_ready()
    lp.attach_perception(client)
    t0 = time.perf_counter()
    try:
        lp.reset()
        lp.set_mode(AUTOPILOT)
        lat, speeds, lead_r, states, alerts = [], [], [], Counter(), Counter()
        aeb_events, prev_aeb, ages = 0, False, []
        reasons, min_speed_after_5s = Counter(), None
        t = None
        max_sim_s = max_ticks * 0.04
        for _ in range(max_ticks * 2):
            t = lp.tick() if paced else lp.tick(substeps=2)
            if lp.sim_time > max_sim_s:
                break
            if t["status"] != "running":
                break
            lat.append(abs(t["lane"]["lateral_offset_m"]))
            speeds.append(t["ego"]["speed_kmh"])
            d = t["decision"] or {}
            states[d.get("state")] += 1
            reasons[d.get("reason")] += 1
            if lp.sim_time > 5:
                v = t["ego"]["speed_kmh"]
                min_speed_after_5s = v if min_speed_after_5s is None else min(min_speed_after_5s, v)
            if d.get("hazard_range_m") is not None:          # nearest in-path object (not ACC cut-in leads)
                lead_r.append(d["hazard_range_m"])
            aeb = bool(d.get("aeb"))
            aeb_events += int(aeb and not prev_aeb)
            prev_aeb = aeb
            for a in t["alerts"]:
                alerts[a["code"]] += 1
            age = lp.perception_age_s()
            if age is not None:
                ages.append(age)
        end = t["end_reason"] if t else None
        crash = end == "collision"
        res = {
            "scenario": name, "config": sim_kw, "end_reason": end or "max_ticks",
            "arrive_dest": end == "arrived", "crash": crash, "out_of_road": end == "out_of_road",
            "steps": t["frame_id"], "sim_time_s": round(lp.sim_time, 2),
            "mean_lateral_error_m": round(float(np.mean(lat)), 4) if lat else None,
            "max_lateral_error_m": round(float(np.max(lat)), 4) if lat else None,
            "avg_speed_kmh": round(float(np.mean(speeds)), 2) if speeds else None,
            "max_speed_kmh": round(float(np.max(speeds)), 2) if speeds else None,
            "min_lead_range_m": round(float(np.min(lead_r)), 2) if lead_r else None,
            "aeb_activations": aeb_events,
            "decision_states_pct": {k: round(100 * v / max(sum(states.values()), 1), 1) for k, v in states.items()},
            "alert_ticks": dict(alerts),
            "decision_reasons": dict(reasons),
            "min_speed_after_5s_kmh": round(min_speed_after_5s, 2) if min_speed_after_5s is not None else None,
            "perception_age_ms_median": round(1000 * float(np.median(ages)), 1) if ages else None,
            "wall_time_s": round(time.perf_counter() - t0, 1),
        }
        safe = not crash and not res["out_of_road"]
        if success == "arrive":
            res["passed"] = res["arrive_dest"] and not crash
        elif success == "stop_for_obstacle":
            ms, ml = res["min_speed_after_5s_kmh"], res["min_lead_range_m"]
            res["passed"] = safe and ms is not None and ms < 1.0 and ml is not None and ml >= 2.5
        elif success == "follow":
            res["passed"] = safe and (res["min_lead_range_m"] or 0) >= 5.0 and states.get("FOLLOW", 0) > 0
        elif success == "pedestrian":
            ms, ml = res["min_speed_after_5s_kmh"], res["min_lead_range_m"]
            res["passed"] = (safe and alerts.get("PEDESTRIAN", 0) > 0 and ms is not None and ms < 15.0
                             and ml is not None and ml >= 5.0)
        elif success == "cut_in":
            res["passed"] = safe and reasons.get("cut_in", 0) + reasons.get("lead", 0) > 0
        else:
            res["passed"] = safe
        if verbose:
            print(json.dumps(res, indent=2))
        return res
    finally:
        lp.close()
        if own:
            client.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*", default=None)
    a = ap.parse_args()
    from avsim.perception.client import PerceptionClient
    client = PerceptionClient(960, 540)
    client.wait_ready()
    results = []
    try:
        for name in (a.only or SUITE):
            try:
                r = run_scenario(name, client=client)
            except Exception:
                import traceback
                r = {"scenario": name, "passed": False, "error": traceback.format_exc(), "end_reason": "error",
                     "mean_lateral_error_m": None, "max_lateral_error_m": None, "avg_speed_kmh": None,
                     "aeb_activations": None, "decision_states_pct": None}
                print(r["error"])
            print(f"{name:20s} passed={r['passed']} end={r['end_reason']} lat={r['mean_lateral_error_m']}/"
                  f"{r['max_lateral_error_m']} avg={r['avg_speed_kmh']} km/h aeb={r['aeb_activations']} "
                  f"states={r['decision_states_pct']}")
            results.append(r)
    finally:
        client.close()
    out = REPORTS_DIR / ("phase4_autopilot_suite.json" if not a.only else f"phase4_{'_'.join(a.only)}.json")
    out.write_text(json.dumps(results, indent=2))
    print("report ->", out)


if __name__ == "__main__":
    main()
