"""Reproduce the original Colab controller baseline and write a report.

Usage:  .venv\\Scripts\\python -m avsim.eval.baseline_runner [--seed 42] [--out reports/phase0_baseline.json]

Simulator ground truth (vehicle poses) is used here ONLY to verify the LiDAR
ray orientation; the controller itself sees only LiDAR + lane geometry.
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import platform
import time
from pathlib import Path

import numpy as np

from avsim.control.baseline import BaselineController, BaselineParams
from avsim.paths import REPORTS_DIR
from avsim.sim.env import sanitize_process_env

COLAB_REFERENCE = {
    "metadrive_version": "0.4.2.2",
    "arrive_dest": True, "crash": False, "out_of_road": False, "steps": 356,
    "mean_lateral_error_m": 0.043, "max_lateral_error_m": 0.365, "avg_speed_kmh": 17.32,
    "min_front_lidar_m": 32.24, "aeb_activations": 0,
}

BASELINE_ENV = dict(
    map="SC", start_seed=42, num_scenarios=1, traffic_density=0.2, horizon=2000,
    vehicle_config=dict(lidar=dict(num_lasers=240, distance=50, num_others=0)),
    use_render=False, log_level=50,
)


def make_env(seed: int = 42, **overrides):
    from metadrive.envs.metadrive_env import MetaDriveEnv
    cfg = dict(BASELINE_ENV, start_seed=seed)
    cfg.update(overrides)
    return MetaDriveEnv(cfg)


def read_lidar(env, agent, num_lasers=240, distance=50.0):
    lidar = env.engine.get_sensor("lidar")
    cloud, _ = lidar.perceive(agent, physics_world=env.engine.physics_world.dynamic_world,
                              num_lasers=num_lasers, distance=distance)
    return np.asarray(cloud, dtype=float)


def lidar_orientation_votes(env, agent, cloud, distance=50.0):
    """For each LiDAR hit, test whether its endpoint lies on a traffic vehicle under the
    counter-clockwise (ray0=forward, +i = left) vs clockwise hypothesis. Verification only."""
    others = [v for v in env.engine.traffic_manager.vehicles if v is not agent]
    if not others:
        return 0, 0, 0
    centers = np.array([v.position for v in others], dtype=float)
    pos = np.asarray(agent.position, dtype=float)
    n = len(cloud)
    ccw = cw = hits = 0
    for i, c in enumerate(cloud):
        if c >= 0.999:
            continue
        hits += 1
        d = c * distance
        for sign in (1, -1):
            ang = agent.heading_theta + sign * i * 2 * math.pi / n
            end = pos + d * np.array([math.cos(ang), math.sin(ang)])
            if np.min(np.linalg.norm(centers - end, axis=1)) < 3.0:
                if sign == 1:
                    ccw += 1
                else:
                    cw += 1
    return hits, ccw, cw


def run_baseline(seed: int = 42, params: BaselineParams | None = None, trace_path: Path | None = None,
                 verify_lidar: bool = True, decision_repeat: int | None = None) -> dict:
    """decision_repeat=None uses the MetaDrive default (5 -> 10 Hz, as in Colab); 2 -> 25 Hz (app rate)."""
    import metadrive
    env = make_env(seed, **({"decision_repeat": decision_repeat} if decision_repeat else {}))
    ctrl = BaselineController(params, dt=env.config["physics_world_step_size"] * env.config["decision_repeat"])
    t0 = time.perf_counter()
    try:
        env.reset()
        sanitize_process_env()
        ctrl.reset()
        agent = env.agent
        lat_errors, speeds, front = [], [], []
        aeb_rising = aeb_steps = 0
        votes = [0, 0, 0]
        crash = out_of_road = arrive = False
        rows = []
        steps = 0
        info = {}
        for steps in range(1, env.config["horizon"] + 1):
            cloud = read_lidar(env, agent)
            if verify_lidar:
                h, a, b = lidar_orientation_votes(env, agent, cloud)
                votes[0] += h; votes[1] += a; votes[2] += b
            action, dbg = ctrl.act(agent, cloud)
            _, _, term, trunc, info = env.step(action)
            # metrics after the step, on the lane the vehicle is actually on
            lane = agent.navigation.current_lane
            _, lat = lane.local_coordinates(agent.position)
            lat_errors.append(abs(float(lat)))
            speeds.append(float(agent.speed_km_h))
            front.append(dbg["front_distance"])
            aeb_rising += int(dbg["aeb_rising"]); aeb_steps += int(dbg["aeb"])
            crash |= bool(info.get("crash_vehicle") or info.get("crash_object") or info.get("crash_building")
                          or info.get("crash_human") or info.get("crash_sidewalk"))
            out_of_road |= bool(info.get("out_of_road"))
            arrive |= bool(info.get("arrive_dest"))
            rows.append(dict(step=steps, steer=round(action[0], 4), throttle=round(action[1], 4),
                             speed_kmh=round(speeds[-1], 3), lateral_m=round(float(lat), 4),
                             front_m=round(dbg["front_distance"], 3), target_kmh=round(dbg["target_kmh"], 3),
                             circular=dbg["circular"], aeb=dbg["aeb"]))
            if term or trunc:
                break
        wall = time.perf_counter() - t0
        result = {
            "arrive_dest": arrive, "crash": crash, "out_of_road": out_of_road, "steps": steps,
            "mean_lateral_error_m": round(float(np.mean(lat_errors)), 4),
            "max_lateral_error_m": round(float(np.max(lat_errors)), 4),
            "avg_speed_kmh": round(float(np.mean(speeds)), 3),
            "min_front_lidar_m": round(float(np.min(front)), 3),
            "aeb_activations": aeb_rising, "aeb_steps": aeb_steps,
            "route_completion": round(float(info.get("route_completion", float("nan"))), 4),
            "sim_time_s": round(steps * ctrl.dt, 2), "wall_time_s": round(wall, 2),
        }
        lidar_check = None
        if verify_lidar:
            hits, ccw, cw = votes
            lidar_check = {"hits_checked": hits, "on_vehicle_ccw_hypothesis": ccw, "on_vehicle_cw_hypothesis": cw,
                           # Objects straight ahead/behind satisfy both hypotheses, so require near-total
                           # agreement for CCW and a clear minority for CW.
                           "ray0_forward_ccw_verified": bool(hits > 0 and ccw / hits > 0.95 and cw / hits < 0.5)}
        if trace_path:
            trace_path.parent.mkdir(parents=True, exist_ok=True)
            with open(trace_path, "w", newline="") as f:
                w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
                w.writeheader(); w.writerows(rows)
        return {
            "result": result, "lidar_orientation": lidar_check,
            "config": {"env": {k: v for k, v in BASELINE_ENV.items() if k != "log_level"} | {"start_seed": seed},
                       "decision_repeat": env.config["decision_repeat"],
                       "physics_step_s": env.config["physics_world_step_size"],
                       "control_dt_s": ctrl.dt, "params": ctrl.p.as_dict()},
            "versions": {"metadrive": getattr(metadrive, "__version__", "0.4.3"), "python": platform.python_version()},
        }
    finally:
        env.close()


def compare(result: dict, ref: dict = COLAB_REFERENCE) -> dict:
    out = {}
    for k in ("arrive_dest", "crash", "out_of_road", "aeb_activations"):
        out[k] = {"reference": ref[k], "reproduced": result[k], "match": ref[k] == result[k]}
    for k in ("steps", "mean_lateral_error_m", "max_lateral_error_m", "avg_speed_kmh", "min_front_lidar_m"):
        r, v = ref[k], result[k]
        out[k] = {"reference": r, "reproduced": v, "rel_diff_pct": round(100 * (v - r) / r, 1)}
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--decision-repeat", type=int, default=None, help="5 = Colab 10 Hz (default), 2 = 25 Hz")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()
    name = "phase0_baseline" + (f"_dr{args.decision_repeat}" if args.decision_repeat else "")
    out = Path(args.out or REPORTS_DIR / f"{name}.json")
    report = run_baseline(args.seed, trace_path=out.with_suffix(".trace.csv"), decision_repeat=args.decision_repeat)
    report["colab_reference"] = COLAB_REFERENCE
    report["comparison"] = compare(report["result"])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2))
    print(json.dumps({"result": report["result"], "lidar_orientation": report["lidar_orientation"]}, indent=2))
    print(f"report -> {out}")


if __name__ == "__main__":
    main()
