"""Stage 3: per-vehicle-type detection on the stage-2 Three.js street (in-traffic GLB fleet, riders included)
plus the camera signal-state classifier. Ground truth (flat-colour ID pass) is used for SCORING ONLY.

Frames: scripts/threejs_feasibility_capture.py --out reports/threejs_stage3/frames
Usage:  .venv\\Scripts\\python -m avsim.eval.threejs_stage3_detection
"""
from __future__ import annotations

import json
import time
from collections import Counter, defaultdict

import cv2
import numpy as np

from avsim.eval.gt_projection import match
from avsim.paths import MODEL_PATH, REPORTS_DIR
from avsim.perception.signal_state import classify_signal

DATA = REPORTS_DIR / "threejs_stage3" / "frames"
TYPES = ["sedan", "hatchback", "suv", "pickup", "truck", "bus", "auto_rickshaw", "motorcycle"]
# acceptable raw classes per type (class accuracy); None = the model has no matching class
ACCEPT = {
    "coco": {"sedan": {"car"}, "hatchback": {"car"}, "suv": {"car", "truck"}, "pickup": {"car", "truck"},
             "truck": {"truck"}, "bus": {"bus"}, "auto_rickshaw": None, "motorcycle": {"motorcycle"}},
    "best": {"sedan": {"car"}, "hatchback": {"car"}, "suv": {"car"}, "pickup": {"car", "truck", "tempo"},
             "truck": {"truck"}, "bus": None, "auto_rickshaw": {"auto_rickshaw"}, "motorcycle": {"motorcycle"}},
}
CAT = {"car": "VEHICLE", "truck": "VEHICLE", "bus": "VEHICLE", "train": "VEHICLE", "auto_rickshaw": "VEHICLE",
       "tempo": "VEHICLE", "motorcycle": "VRU", "bicycle": "VRU", "person": "VRU", "pedestrian": "VRU",
       "animal": "VRU", "traffic light": "TRAFFIC_CONTROL", "traffic_signal": "TRAFFIC_CONTROL",
       "stop sign": "TRAFFIC_CONTROL", "traffic_sign": "TRAFFIC_CONTROL"}
CAT_GT = {**{t: "VEHICLE" for t in TYPES}, "motorcycle": "VRU"}
SIGNAL_CLASS = {"coco": "traffic light", "best": "traffic_signal"}
RIDER = {"pedestrian", "person"}
DIST_BINS = [(0, 20), (20, 40), (40, 70)]


def eligible(g) -> bool:
    x1, y1, x2, y2 = g["box"]
    if g["kind"] == "signal":
        return bool(g.get("facing")) and (y2 - y1) >= 10 and g["dist"] <= 60
    return (y2 - y1) >= 12 and g["pixels"] >= 80 and g["dist"] <= 70 and g.get("visible_ratio", 1) >= 0.45


def ratio(a, b):
    return round(a / b, 3) if b else None


def run(model, key: str, conf: float, rows, imgs):
    sig_cls = SIGNAL_CLASS[key]
    lat, stats = [], defaultdict(lambda: [0, 0])
    cls_ok, cls_n, conf_m = Counter(), Counter(), defaultdict(Counter)
    cat_ok = cat_n = n_det = n_tp = 0
    sig_state, sig45 = Counter(), Counter()   # end-to-end: detected + state (all facing / facing within 45 deg)
    for r, img in zip(rows, imgs):
        t0 = time.perf_counter()
        p = model.predict(img, imgsz=640, conf=conf, device=0, quantize=16, verbose=False)[0]
        lat.append((time.perf_counter() - t0) * 1000)
        dets = [{"bbox": [float(v) for v in b], "class": model.names[int(c)], "conf": float(s)}
                for b, c, s in zip(p.boxes.xyxy.cpu().numpy(), p.boxes.cls.cpu().numpy(), p.boxes.conf.cpu().numpy())]
        dets = [d for d in dets if d["class"] in CAT]
        gts = [{**g, "bbox": g["box"]} for g in r["gt"]]
        moto = [g for g in gts if g["type"] == "motorcycle"]
        # riders on motorcycles / autos are not false positives (GT labels the vehicle only)
        dets = [d for d in dets if not (d["class"] in RIDER and any(
            g["box"][0] <= (d["bbox"][0] + d["bbox"][2]) / 2 <= g["box"][2] for g in moto))]
        veh_g = [g for g in gts if g["kind"] == "vehicle"]
        sig_g = [g for g in gts if g["kind"] == "signal"]
        veh_d = [d for d in dets if d["class"] != sig_cls and CAT[d["class"]] != "TRAFFIC_CONTROL"]
        sig_d = [d for d in dets if d["class"] == sig_cls]
        for gg, dd in ((veh_g, veh_d), (sig_g, sig_d)):
            n_det += len(dd); n_tp += len({di for _, di, _ in match(gg, dd, thr=0.3)})
        for gg, dd, kind in ((veh_g, veh_d, "vehicle"), (sig_g, sig_d, "signal")):
            el = [g for g in gg if eligible(g)]
            m = {gi: dd[di] for gi, di, _ in match(el, dd, thr=0.5)}
            for gi, g in enumerate(el):
                hit = gi in m
                stats[f"{kind}_all"][0] += hit; stats[f"{kind}_all"][1] += 1
                if kind == "signal":
                    near45 = g.get("facing_cos", 1.0) >= 0.7
                    if near45:
                        stats["signal_45"][0] += hit; stats["signal_45"][1] += 1
                    if hit:
                        k2 = (g["state"], classify_signal(img, m[gi]["bbox"])["state"])
                        sig_state[k2] += 1
                        if near45:
                            sig45[k2] += 1
                    continue
                stats[f"type_{g['type']}"][0] += hit; stats[f"type_{g['type']}"][1] += 1
                for lo, hi in DIST_BINS:
                    if lo <= g["dist"] < hi:
                        stats[f"dist_{lo}_{hi}"][0] += hit; stats[f"dist_{lo}_{hi}"][1] += 1
                        stats[f"type_{g['type']}_{lo}_{hi}"][0] += hit; stats[f"type_{g['type']}_{lo}_{hi}"][1] += 1
                if hit:
                    d = m[gi]
                    conf_m[g["type"]][d["class"]] += 1
                    acc = ACCEPT[key].get(g["type"])
                    if acc is not None:
                        cls_n[g["type"]] += 1; cls_ok[g["type"]] += d["class"] in acc
                    cat_n += 1; cat_ok += CAT[d["class"]] == CAT_GT[g["type"]]
    per_type = {}
    for t in TYPES:
        s = stats.get(f"type_{t}", [0, 0])
        per_type[t] = {"recall": ratio(*s), "n": s[1],
                       "recall_by_dist": {f"{lo}-{hi}": ratio(*stats.get(f"type_{t}_{lo}_{hi}", [0, 0])) for lo, hi in DIST_BINS},
                       "class_accuracy": ratio(cls_ok[t], cls_n[t]) if t in cls_n else None,
                       "classes": dict(conf_m[t].most_common(4))}
    ss_n = sum(sig_state.values())
    return {
        "precision": ratio(n_tp, n_det), "detections": n_det,
        "vehicle_recall": ratio(*stats["vehicle_all"]), "vehicles_eligible": stats["vehicle_all"][1],
        "vehicle_recall_by_dist": {f"{lo}-{hi}": ratio(*stats[f"dist_{lo}_{hi}"]) for lo, hi in DIST_BINS},
        "category_accuracy": ratio(cat_ok, cat_n),
        "signal_recall": ratio(*stats["signal_all"]), "signals_eligible": stats["signal_all"][1],
        "signal_state_accuracy_on_detected": ratio(sum(v for (g, p), v in sig_state.items() if g == p), ss_n),
        "signal_state_confusion": {f"{g}->{p}": v for (g, p), v in sorted(sig_state.items())},
        "signal_recall_facing_45deg": ratio(*stats["signal_45"]), "signals_facing_45deg": stats["signal_45"][1],
        "signal_state_accuracy_facing_45deg": ratio(sum(v for (g, p), v in sig45.items() if g == p), sum(sig45.values())),
        "signal_state_confusion_facing_45deg": {f"{g}->{p}": v for (g, p), v in sorted(sig45.items())},
        "per_type": per_type,
        "latency_ms": {"median": round(float(np.median(lat)), 1), "p95": round(float(np.percentile(lat, 95)), 1)},
    }


def classifier_on_gt(rows, imgs, min_cos: float = 0.0) -> dict:
    """State classifier alone, on exact GT boxes of camera-facing heads (min_cos 0.7: within +/-45 deg)."""
    conf, n = Counter(), Counter()
    for r, img in zip(rows, imgs):
        for g in r["gt"]:
            if g["kind"] == "signal" and eligible(g) and g.get("facing_cos", 1.0) >= min_cos:
                p = classify_signal(img, g["box"])["state"]
                conf[(g["state"], p)] += 1; n[g["state"]] += 1
    tot = sum(n.values())
    return {"n": tot, "accuracy": ratio(sum(v for (g, p), v in conf.items() if g == p), tot),
            "per_state_recall": {s: ratio(conf[(s, s)], n[s]) for s in ("red", "yellow", "green")},
            "unsafe_green_errors": sum(v for (g, p), v in conf.items() if p == "green" and g != "green"),
            "confusion": {f"{g}->{p}": v for (g, p), v in sorted(conf.items())}}


def main():
    from ultralytics import YOLO
    rows = json.loads((DATA / "gt.json").read_text())
    imgs = [cv2.imread(str(DATA / r["file"])) for r in rows]
    types = Counter(g["type"] for r in rows for g in r["gt"] if g["kind"] == "vehicle" and eligible(g))
    report = {"frames": len(rows), "eligible_vehicles_by_type": dict(types),
              "criteria": {"recall_iou": 0.5, "precision_iou": 0.3,
                           "eligible_vehicle": "visible box >= 12 px tall, >= 80 px, <= 70 m, visible ratio >= 0.45",
                           "eligible_signal": "lamp side facing the camera, box >= 10 px tall, <= 60 m"},
              "signal_classifier_on_gt_boxes": classifier_on_gt(rows, imgs),
              "signal_classifier_on_gt_boxes_facing_45deg": classifier_on_gt(rows, imgs, 0.7)}
    runs = [("coco", "YOLO26s pretrained COCO (default)", MODEL_PATH.parent / "yolo26s_coco.pt", 0.25),
            ("coco", "YOLO26s pretrained COCO (default)", MODEL_PATH.parent / "yolo26s_coco.pt", 0.15),
            ("best", "best.pt (fine-tuned)", MODEL_PATH, 0.15)]
    for key, label, path, conf in (r for r in runs if r[2].is_file()):      # best.pt is optional
        model = YOLO(str(path))
        for _ in range(5):
            model.predict(np.zeros((540, 960, 3), np.uint8), imgsz=640, device=0, quantize=16, verbose=False)
        rep = run(model, key, conf, rows, imgs)
        report[f"{key}@{conf}"] = {"model": label, **rep}
        print(f"\n== {label} @ {conf}: P {rep['precision']}  R(veh) {rep['vehicle_recall']} {rep['vehicle_recall_by_dist']}  "
              f"cat {rep['category_accuracy']}  R(signal) {rep['signal_recall']} / 45deg {rep['signal_recall_facing_45deg']}  "
              f"state acc {rep['signal_state_accuracy_on_detected']} / 45deg {rep['signal_state_accuracy_facing_45deg']} {rep['signal_state_confusion_facing_45deg']}  "
              f"lat {rep['latency_ms']}")
        for t, v in rep["per_type"].items():
            print(f"   {t:13s} n {v['n']:4d}  R {v['recall']}  {v['recall_by_dist']}  cls {v['class_accuracy']}  {v['classes']}")
    print("\nsignal classifier on GT boxes:", report["signal_classifier_on_gt_boxes"])
    print("signal classifier on GT boxes facing within 45 deg:", report["signal_classifier_on_gt_boxes_facing_45deg"])
    (REPORTS_DIR / "threejs_stage3_detection.json").write_text(json.dumps(report, indent=2))
    print("report -> reports/threejs_stage3_detection.json")


if __name__ == "__main__":
    main()
