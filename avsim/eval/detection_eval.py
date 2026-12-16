"""Domain-gap evaluation: YOLO26s + ByteTrack on live MetaDrive frames vs simulator ground truth.

Usage: .venv\\Scripts\\python -m avsim.eval.detection_eval [--ticks 600]
Ground truth is used for scoring only.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter, defaultdict

import numpy as np

from avsim.control.baseline import BaselineController
from avsim.eval.gt_projection import match, project_traffic
from avsim.paths import MODEL_PATH, REPORTS_DIR
from avsim.perception.class_map import VEHICLE

SCENARIOS = [("SCrCX", 7, 0.3), ("SCSCS", 11, 0.3), ("SXSCS", 5, 0.3)]
DIST_BINS = [(0, 15), (15, 30), (30, 60)]


def eligible(g) -> bool:
    h = g["bbox"][3] - g["bbox"][1]
    return g["visible_fraction"] >= 0.5 and g["truncated"] <= 0.5 and h >= 12 and g["distance_m"] <= 60


def evaluate(ticks: int = 600, every: int = 2, device=None, conf: float = 0.25, tracker: str = "default") -> dict:
    from avsim.perception.perception_engine import SIM_TRACKER, OptimizedPerception
    from avsim.sim.env import SimConfig, SimEnv
    eng = OptimizedPerception(MODEL_PATH, device=device, conf=conf,
                              tracker=SIM_TRACKER if tracker == "sim" else "bytetrack.yaml")
    eng.warmup((540, 960, 3))
    stats = defaultdict(lambda: [0, 0])            # key -> [matched, total]
    n_det = n_det_tp = 0
    ious, confs_tp, confs_fp = [], [], []
    raw_classes = Counter()
    by_type_class = defaultdict(Counter)
    tracks_per_gt = defaultdict(set)
    frames = 0
    for map_, seed, dens in SCENARIOS:
        sim = SimEnv(SimConfig(map=map_, seed=seed, traffic_density=dens, chase_camera=False))
        sim.reset()
        eng.reset_tracker()
        ctrl = BaselineController(dt=sim.cfg.dt)
        try:
            for t in range(ticks):
                action, _ = ctrl.act(sim.agent, sim.lidar())
                term, trunc, _ = sim.step(action)
                if term or trunc:
                    break
                if t % every:
                    continue
                frame = sim.fpv_frame()
                dets = eng.detect(frame)
                gts = project_traffic(sim)
                frames += 1
                n_det += len(dets)
                # precision: a detection is a TP if it overlaps ANY GT vehicle (occluded ones included)
                tp_d = {di for _, di, _ in match(gts, dets, thr=0.3)}
                n_det_tp += len(tp_d)
                for di, d in enumerate(dets):
                    (confs_tp if di in tp_d else confs_fp).append(d["confidence"])
                # recall on eligible GT
                el = [g for g in gts if eligible(g)]
                m = {gi: (di, v) for gi, di, v in match(el, dets, thr=0.5)}
                for gi, g in enumerate(el):
                    hit = gi in m
                    for lo, hi in DIST_BINS:
                        if lo <= g["distance_m"] < hi:
                            stats[f"dist_{lo}_{hi}"][0] += hit; stats[f"dist_{lo}_{hi}"][1] += 1
                    stats[f"type_{g['type']}"][0] += hit; stats[f"type_{g['type']}"][1] += 1
                    stats["all"][0] += hit; stats["all"][1] += 1
                    if hit:
                        di, v = m[gi]
                        ious.append(v)
                        d = dets[di]
                        raw_classes[d["class"]] += 1
                        by_type_class[g["type"]][d["class"]] += 1
                        if d["track_id"] is not None:
                            tracks_per_gt[(map_, g["gt_id"])].add(d["track_id"])
        finally:
            sim.close()
    recall = {k: {"recall": round(v[0] / v[1], 3) if v[1] else None, "matched": v[0], "eligible": v[1]}
              for k, v in sorted(stats.items())}
    n_matched = sum(raw_classes.values())
    switches = [len(s) - 1 for s in tracks_per_gt.values()]
    return {
        "frames_evaluated": frames, "scenarios": SCENARIOS, "conf_threshold": conf, "tracker": tracker,
        "criteria": {"match_iou": 0.5, "eligible": "visible>=50%, truncated<=50%, height>=12px, <=60 m",
                     "precision_iou": 0.3},
        "recall": recall,
        "precision": round(n_det_tp / n_det, 3) if n_det else None, "detections": n_det,
        "mean_iou_matched": round(float(np.mean(ious)), 3) if ious else None,
        "confidence_median_tp": round(float(np.median(confs_tp)), 3) if confs_tp else None,
        "confidence_median_fp": round(float(np.median(confs_fp)), 3) if confs_fp else None,
        "raw_class_distribution_of_matched_vehicles": dict(raw_classes.most_common()),
        "raw_class_by_metadrive_type": {k: dict(v.most_common()) for k, v in by_type_class.items()},
        "category_accuracy_vehicle": round(sum(c for k, c in raw_classes.items()
                                               if k in ("car", "truck", "auto_rickshaw", "tempo")) / n_matched, 3)
        if n_matched else None,
        # Safety-relevant: a GT vehicle classed as VEHICLE or VRU is treated as an obstacle either way.
        "obstacle_category_rate": round(sum(c for k, c in raw_classes.items()
                                            if k not in ("traffic_signal", "traffic_sign")) / n_matched, 3)
        if n_matched else None,
        "tracking": {"gt_objects_tracked": len(switches),
                     "mean_id_switches_per_object": round(float(np.mean(switches)), 3) if switches else None,
                     "objects_without_switch_pct": round(100 * float(np.mean([s == 0 for s in switches])), 1)
                     if switches else None},
        "note": f"Categories used by the decision engine: {VEHICLE} covers car/truck/auto_rickshaw/tempo.",
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ticks", type=int, default=600)
    ap.add_argument("--conf", type=float, default=0.25)
    ap.add_argument("--tracker", default="default", choices=["default", "sim"])
    a = ap.parse_args()
    rep = evaluate(a.ticks, conf=a.conf, tracker=a.tracker)
    REPORTS_DIR.mkdir(exist_ok=True)
    suffix = "" if a.tracker == "default" else "_simtracker"
    (REPORTS_DIR / f"phase2_detection_eval_conf{a.conf:.2f}{suffix}.json").write_text(json.dumps(rep, indent=2))
    print(json.dumps(rep, indent=2))


if __name__ == "__main__":
    main()
