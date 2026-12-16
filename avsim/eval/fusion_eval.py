"""Fusion accuracy vs simulator ground truth (evaluation only).

Usage: .venv\\Scripts\\python -m avsim.eval.fusion_eval [--ticks 500]
Perception runs synchronously in-process here so every frame's detections align
exactly with the ground truth at that pose.
"""
from __future__ import annotations

import argparse
import json
import math
from collections import defaultdict

import numpy as np

from avsim.control.baseline import BaselineController
from avsim.eval.gt_projection import iou, project_traffic
from avsim.fusion.camera_model import CameraModel
from avsim.fusion.path import planned_lane_path
from avsim.fusion.scene import SceneFusion
from avsim.paths import MODEL_PATH, REPORTS_DIR
from avsim.sim.lanes import LaneGeometry

SCENARIOS = [("SCrCX", 7, 0.3), ("SCSCS", 11, 0.3), ("SXSCS", 5, 0.3)]


def gt_vehicles(sim):
    ego = sim.agent
    p0 = np.asarray(ego.position, dtype=float)
    h = ego.heading_theta
    c, s = math.cos(h), math.sin(h)
    out = []
    for v in sim.engine.traffic_manager.vehicles:
        if v is ego:
            continue
        hv = v.heading_theta
        fwd = np.array([math.cos(hv), math.sin(hv)])
        left = np.array([-fwd[1], fwd[0]])
        L, W = v.LENGTH / 2, v.WIDTH / 2
        ctr = np.asarray(v.position, dtype=float)
        # sample the footprint outline in the world, then to ego frame
        outline = [ctr + a * L * fwd + b * W * left for a in np.linspace(-1, 1, 9) for b in (-1, 1)] + \
                  [ctr + a * L * fwd + b * W * left for a in (-1, 1) for b in np.linspace(-1, 1, 5)]
        o = np.array(outline) - p0
        oe = np.column_stack([o[:, 0] * c + o[:, 1] * s, -o[:, 0] * s + o[:, 1] * c])
        r = np.hypot(oe[:, 0], oe[:, 1])
        rel = ctr - p0
        vel = np.asarray(v.velocity, dtype=float)[:2]
        out.append({"gt_id": v.name, "world": ctr, "near_range": float(r.min()), "near_pt": oe[np.argmin(r)],
                    "x": rel[0] * c + rel[1] * s, "y": -rel[0] * s + rel[1] * c, "vel_world": vel,
                    "footprint_ego": oe})
    return out


def evaluate(ticks: int = 500, fusion_cfg=None, scenarios=None) -> dict:
    from avsim.perception.perception_engine import SIM_CONF, OptimizedPerception
    from avsim.sim.env import SimConfig, SimEnv
    eng = OptimizedPerception(MODEL_PATH, conf=SIM_CONF)
    eng.warmup((540, 960, 3))
    range_err = defaultdict(list)
    lat_err = defaultdict(list)
    lane_ok = defaultdict(lambda: [0, 0])
    cov = {"camera": [0, 0], "fused_system": [0, 0], "camera_fov_only": [0, 0], "fused_fov_only": [0, 0]}
    lead = {"gt_lead_frames": 0, "detected": 0, "range_err": []}
    relv_err = []
    frames = 0
    for map_, seed, dens in (scenarios or SCENARIOS):
        sim = SimEnv(SimConfig(map=map_, seed=seed, traffic_density=dens, chase_camera=False))
        sim.reset()
        eng.reset_tracker()
        fusion = SceneFusion(fusion_cfg)
        ctrl = BaselineController(dt=sim.cfg.dt)
        t = 0.0
        try:
            for k in range(ticks):
                # sense at the current pose (frame rendered at this pose by the previous step)
                cloud = sim.lidar()
                lane = LaneGeometry(sim.agent)
                frame = sim.fpv_frame()
                dets = eng.detect(frame)
                cam = CameraModel.from_sim(sim)
                v = sim.agent.speed_km_h / 3.6
                path = planned_lane_path(lane, max(20.0, 3 * v))
                scene = fusion.update(dets, cloud, cam, lane, v, path, t)
                gts = gt_vehicles(sim)
                boxes = {g["gt_id"]: g for g in project_traffic(sim)}
                frames += 1
                objs = [o for o in scene["objects"] if o["x"] is not None]
                ego_vel = v * np.array([math.cos(lane.heading), math.sin(lane.heading)])
                # --- per-object accuracy ---
                for o in objs:
                    g = None
                    if o["bbox"] is not None:
                        cands = [(iou(o["bbox"], boxes[gg["gt_id"]]["bbox"]), gg) for gg in gts if gg["gt_id"] in boxes]
                        cands = [cg for cg in cands if cg[0] >= 0.5]
                        if cands:
                            g = max(cands, key=lambda cg: cg[0])[1]
                    else:
                        d = [(np.min(np.hypot(*(gg["footprint_ego"] - [o["x"], o["y"]]).T)), gg) for gg in gts]
                        d = [dg for dg in d if dg[0] <= 2.5]
                        if d:
                            g = min(d, key=lambda dg: dg[0])[1]
                    if g is None:
                        continue
                    if g["near_range"] > 50:
                        continue
                    range_err[o["source"]].append(abs(o["range_m"] - g["near_range"]))
                    lat_err[o["source"]].append(abs(o["y"] - g["near_pt"][1]))
                    gl = lane.lane_of_point(g["world"])[0]
                    if gl is not None and o["lane"] is not None:
                        lane_ok[o["source"]][0] += int(gl - lane.lane_index == o["lane"])
                        lane_ok[o["source"]][1] += 1
                    if o["rel_vx"] is not None:
                        rel = g["vel_world"] - ego_vel
                        ch, sh = math.cos(lane.heading), math.sin(lane.heading)
                        relv_err.append(abs(o["rel_vx"] - (rel[0] * ch + rel[1] * sh)))
                # --- hazard coverage: GT vehicles in the ego lane, ahead, within 50 m ---
                gt_lead = None
                for g in gts:
                    gl = lane.lane_of_point(g["world"])[0]
                    if gl != lane.lane_index or g["x"] <= 0 or g["near_range"] > 50:
                        continue
                    if gt_lead is None or g["near_range"] < gt_lead["near_range"]:
                        gt_lead = g
                    in_fov = abs(math.degrees(math.atan2(g["near_pt"][1], g["near_pt"][0] - cam.forward_m))) < 30
                    cam_hit = any(o["bbox"] is not None and g["gt_id"] in boxes and
                                  iou(o["bbox"], boxes[g["gt_id"]]["bbox"]) >= 0.3 for o in scene["objects"])
                    sys_hit = cam_hit or any(np.min(np.hypot(*(g["footprint_ego"] - [o["x"], o["y"]]).T)) <= 2.5
                                             for o in objs)
                    cov["camera"][0] += cam_hit; cov["camera"][1] += 1
                    cov["fused_system"][0] += sys_hit; cov["fused_system"][1] += 1
                    if in_fov:
                        cov["camera_fov_only"][0] += cam_hit; cov["camera_fov_only"][1] += 1
                        cov["fused_fov_only"][0] += sys_hit; cov["fused_fov_only"][1] += 1
                if gt_lead is not None:
                    lead["gt_lead_frames"] += 1
                    lo = next((o for o in objs if o["id"] == scene["lead_id"]), None)
                    if lo is not None and np.min(np.hypot(*(gt_lead["footprint_ego"] - [lo["x"], lo["y"]]).T)) <= 2.5:
                        lead["detected"] += 1
                        lead["range_err"].append(abs(lo["range_m"] - gt_lead["near_range"]))
                # --- drive on (baseline controller), advance clock ---
                action, _ = ctrl.act(sim.agent, cloud)
                term, trunc, _ = sim.step(action)
                t += sim.cfg.dt
                if term or trunc:
                    break
        finally:
            sim.close()

    def stats(v):
        return {"n": len(v), "mae": round(float(np.mean(v)), 3), "p90": round(float(np.percentile(v, 90)), 3)} if v else None

    return {
        "frames": frames, "scenarios": scenarios or SCENARIOS,
        "fusion_config": (fusion_cfg.__dict__ if fusion_cfg else "default"),
        "range_error_m": {k: stats(v) for k, v in range_err.items()},
        "lateral_error_m": {k: stats(v) for k, v in lat_err.items()},
        "lane_assignment_accuracy": {k: round(a / n, 3) if n else None for k, (a, n) in lane_ok.items()},
        "ego_lane_hazard_coverage_50m": {k: {"rate": round(a / n, 3) if n else None, "n": n} for k, (a, n) in cov.items()},
        "lead_vehicle": {"gt_lead_frames": lead["gt_lead_frames"],
                         "detected_rate": round(lead["detected"] / lead["gt_lead_frames"], 3) if lead["gt_lead_frames"] else None,
                         "range_error": stats(lead["range_err"])},
        "relative_speed_error_mps": stats(relv_err),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ticks", type=int, default=500)
    a = ap.parse_args()
    rep = evaluate(a.ticks)
    (REPORTS_DIR / "phase3_fusion_eval.json").write_text(json.dumps(rep, indent=2))
    print(json.dumps(rep, indent=2))


if __name__ == "__main__":
    main()
