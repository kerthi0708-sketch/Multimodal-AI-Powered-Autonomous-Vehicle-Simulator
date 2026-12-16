"""T0 feasibility: YOLO models x vehicle graphics styles on Three.js AI-camera frames.

Frames + exact visible ground truth come from scripts/threejs_feasibility_capture.py (ground truth is
used for SCORING ONLY). Models: our fine-tuned best.pt and the original pretrained YOLO26s (COCO).
Usage: .venv\\Scripts\\python -m avsim.eval.threejs_feasibility
"""
from __future__ import annotations

import json
import time
from collections import Counter, defaultdict
from pathlib import Path

import cv2
import numpy as np

from avsim.eval.gt_projection import iou, match
from avsim.paths import MODEL_PATH, REPORTS_DIR

DATA = REPORTS_DIR / "threejs_feasibility"
STYLES = ["real", "petal", "concept"]
CAR_TYPES = {"sedan", "hatchback", "suv", "concept_car"}

# expected class per GT type for each model (None = the model has no such class)
EXPECT = {
    "best": {**{t: "car" for t in CAR_TYPES}, "truck": "truck", "bus": None, "auto_rickshaw": "auto_rickshaw",
             "motorcycle": "motorcycle", "traffic_signal": "traffic_signal"},
    "coco": {**{t: "car" for t in CAR_TYPES}, "truck": "truck", "bus": "bus", "auto_rickshaw": None,
             "motorcycle": "motorcycle", "traffic_signal": "traffic light"},
}
CATEGORY_GT = {**{t: "VEHICLE" for t in CAR_TYPES}, "truck": "VEHICLE", "bus": "VEHICLE", "auto_rickshaw": "VEHICLE",
               "motorcycle": "VRU", "traffic_signal": "TRAFFIC_CONTROL"}
CAT_BEST = {"car": "VEHICLE", "truck": "VEHICLE", "auto_rickshaw": "VEHICLE", "tempo": "VEHICLE", "motorcycle": "VRU",
            "bicycle": "VRU", "pedestrian": "VRU", "animal": "VRU", "traffic_signal": "TRAFFIC_CONTROL",
            "traffic_sign": "TRAFFIC_CONTROL"}
CAT_COCO = {"car": "VEHICLE", "truck": "VEHICLE", "bus": "VEHICLE", "train": "VEHICLE", "motorcycle": "VRU",
            "bicycle": "VRU", "person": "VRU", "traffic light": "TRAFFIC_CONTROL", "stop sign": "TRAFFIC_CONTROL"}
COCO_KEEP = set(CAT_COCO)
RIDER = {"pedestrian", "person"}
DIST_BINS = [(0, 20), (20, 40), (40, 70)]


def eligible(g) -> bool:
    x1, y1, x2, y2 = g["box"]
    if g["kind"] == "signal":
        return g.get("facing") and (y2 - y1) >= 10 and g["dist"] <= 60
    return (y2 - y1) >= 12 and g["pixels"] >= 80 and g["dist"] <= 70 and g.get("visible_ratio", 1) >= 0.45


def run_model(model, name: str, conf: float, device=0):
    from ultralytics import YOLO  # noqa: F401  (model already loaded)
    out, lat = {}, []
    for style in STYLES:
        rows = json.loads((DATA / style / "gt.json").read_text())
        res = []
        for r in rows:
            img = cv2.imread(str(DATA / style / r["file"]))
            t0 = time.perf_counter()
            p = model.predict(img, imgsz=640, conf=conf, device=device, quantize=16, verbose=False)[0]
            lat.append((time.perf_counter() - t0) * 1000)
            dets = []
            for b, c, s in zip(p.boxes.xyxy.cpu().numpy(), p.boxes.cls.cpu().numpy(), p.boxes.conf.cpu().numpy()):
                cls = model.names[int(c)]
                if name == "coco" and cls not in COCO_KEEP:
                    continue
                dets.append({"bbox": [float(v) for v in b], "class": cls, "conf": float(s)})
            res.append({"gt": r["gt"], "dets": dets})
        out[style] = res
    return out, lat


def score(results, model_key: str) -> dict:
    cat_map = CAT_BEST if model_key == "best" else CAT_COCO
    exp = EXPECT[model_key]
    rep = {}
    for style, frames in results.items():
        stats = defaultdict(lambda: [0, 0])
        cls_ok, cls_n, cat_ok, cat_n = Counter(), Counter(), 0, 0
        confusion = defaultdict(Counter)
        n_det = n_tp = 0
        sig = [0, 0]
        for fr in frames:
            gts = [g for g in fr["gt"]]
            for g in gts:
                g["bbox"] = g["box"]
            dets = fr["dets"]
            # riders on motorcycles are not false positives (GT labels the motorcycle only)
            moto = [g for g in gts if g["type"] == "motorcycle"]
            dets_eval = [d for d in dets if not (d["class"] in RIDER and any(
                g["box"][0] <= (d["bbox"][0] + d["bbox"][2]) / 2 <= g["box"][2] for g in moto))]
            tp = {di for _, di, _ in match(gts, dets_eval, thr=0.3)}
            n_det += len(dets_eval); n_tp += len(tp)
            el = [g for g in gts if eligible(g)]
            m = {gi: dets_eval[di] for gi, di, _ in match(el, dets_eval, thr=0.5)}
            for gi, g in enumerate(el):
                hit = gi in m
                kind = "signal" if g["kind"] == "signal" else "vehicle"
                stats[f"{kind}_all"][0] += hit; stats[f"{kind}_all"][1] += 1
                stats[f"type_{g['type']}"][0] += hit; stats[f"type_{g['type']}"][1] += 1
                if kind == "vehicle":
                    for lo, hi in DIST_BINS:
                        if lo <= g["dist"] < hi:
                            stats[f"dist_{lo}_{hi}"][0] += hit; stats[f"dist_{lo}_{hi}"][1] += 1
                if hit:
                    d = m[gi]
                    confusion[g["type"]][d["class"]] += 1
                    e = exp.get(g["type"])
                    if e is not None:
                        cls_n[g["type"]] += 1; cls_ok[g["type"]] += d["class"] == e
                    cat_n += 1; cat_ok += cat_map.get(d["class"], "OTHER") == CATEGORY_GT[g["type"]]
        rec = {k: {"recall": round(v[0] / v[1], 3) if v[1] else None, "n": v[1]} for k, v in sorted(stats.items())}
        rep[style] = {
            "precision": round(n_tp / n_det, 3) if n_det else None, "detections": n_det,
            "recall": rec,
            "class_accuracy": {t: round(cls_ok[t] / cls_n[t], 3) for t in cls_n},
            "class_accuracy_vehicles_overall": round(sum(cls_ok[t] for t in cls_n if t != "traffic_signal") /
                                                     max(1, sum(cls_n[t] for t in cls_n if t != "traffic_signal")), 3),
            "category_accuracy": round(cat_ok / cat_n, 3) if cat_n else None,
            "confusion": {t: dict(c.most_common(4)) for t, c in confusion.items()},
        }
    return rep


def main():
    from ultralytics import YOLO
    report = {"criteria": {"recall_iou": 0.5, "precision_iou": 0.3,
                           "eligible_vehicle": "visible box >= 12 px tall, >= 80 px, <= 70 m, visible ratio >= 0.45",
                           "eligible_signal": "lamp side facing the camera, box >= 10 px, <= 60 m"},
              "frames_per_style": {s: len(json.loads((DATA / s / "gt.json").read_text())) for s in STYLES}}
    runs = [("best", "best.pt (fine-tuned, IDD)", str(MODEL_PATH), 0.15), ("best", "best.pt (fine-tuned, IDD)", str(MODEL_PATH), 0.25),
            ("coco", "yolo26s.pt (pretrained COCO)", str(MODEL_PATH.parent / "yolo26s_coco.pt"), 0.25)]
    for key, label, path, conf in runs:
        model = YOLO(path)
        for _ in range(5):
            model.predict(np.zeros((540, 960, 3), np.uint8), imgsz=640, device=0, quantize=16, verbose=False)
        results, lat = run_model(model, key, conf)
        rep = score(results, key)
        rep["latency_ms"] = {"median": round(float(np.median(lat)), 1), "p95": round(float(np.percentile(lat, 95)), 1),
                             "fps_equivalent": round(1000 / float(np.median(lat)), 1)}
        report[f"{key}@{conf}"] = {"model": label, **rep}
        print(f"\n== {label} conf {conf}  latency {rep['latency_ms']}")
        for st in STYLES:
            r = rep[st]
            print(f"  {st:8s} P {r['precision']}  R(veh) {r['recall']['vehicle_all']['recall']}  "
                  f"R 0-20/20-40/40-70 {[r['recall'].get(f'dist_{a}_{b}', {}).get('recall') for a, b in DIST_BINS]}  "
                  f"cls(veh) {r['class_accuracy_vehicles_overall']}  cat {r['category_accuracy']}  "
                  f"R(signal) {r['recall'].get('signal_all', {}).get('recall')}")
    (REPORTS_DIR / "threejs_feasibility.json").write_text(json.dumps(report, indent=2))
    print("\nreport -> reports/threejs_feasibility.json")


if __name__ == "__main__":
    main()
