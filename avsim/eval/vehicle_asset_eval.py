"""Per-candidate detection scores for GLB vehicle assets (staged AI-camera frames from the asset lab).
Ground truth is used for scoring only. Usage: .venv\\Scripts\\python -m avsim.eval.vehicle_asset_eval"""
import json
from collections import Counter
from pathlib import Path
import cv2, numpy as np
from avsim.eval.gt_projection import match
from avsim.paths import MODEL_PATH, REPORTS_DIR

D = REPORTS_DIR / "vehicle_assets"
VEH = {"car", "truck", "bus", "motorcycle", "auto_rickshaw", "tempo", "bicycle"}

def main():
    from ultralytics import YOLO
    meta = json.loads((D / "lab_meta.json").read_text())
    models = {"coco": YOLO(str(MODEL_PATH.parent / "yolo26s_coco.pt")), "best": YOLO(str(MODEL_PATH))}
    out = []
    for c in meta:
        rows = json.loads((D / "frames" / f"{c['i']:02d}" / "gt.json").read_text())
        res = {"i": c["i"], "type": c["type"], "title": c["title"], "id": c["id"], "dims": c["dims"]}
        for k, m in models.items():
            hit = n = ndet = ntp = 0; cls = Counter()
            for r in rows:
                img = cv2.imread(str(D / "frames" / f"{c['i']:02d}" / r["file"]))
                p = m.predict(img, imgsz=640, conf=0.25 if k == "coco" else 0.15, device=0, quantize=16, verbose=False)[0]
                dets = [{"bbox": [float(v) for v in b], "class": m.names[int(cl)]} for b, cl in zip(p.boxes.xyxy.cpu().numpy(), p.boxes.cls.cpu().numpy())]
                dets = [d for d in dets if d["class"] in VEH | {"person", "pedestrian"}]
                gts = [{**g, "bbox": g["box"]} for g in r["gt"]]
                # riders are not false positives
                dets_e = [d for d in dets if d["class"] not in ("person", "pedestrian")]
                ndet += len(dets_e); ntp += len({di for _, di, _ in match(gts, dets_e, thr=0.3)})
                el = [g for g in gts if (g["box"][3] - g["box"][1]) >= 12 and g["pixels"] >= 80 and g["dist"] <= 70]
                for gi, di, _ in match(el, dets_e, thr=0.5):
                    hit += 1; cls[dets_e[di]["class"]] += 1
                n += len(el)
            res[k] = {"recall": round(hit / n, 3) if n else None, "n": n, "precision": round(ntp / ndet, 3) if ndet else None,
                      "classes": dict(cls.most_common(3))}
        out.append(res)
        print(f"{c['i']:2d} {c['type']:13s} {c['title'][:22]:22s} COCO R {res['coco']['recall']} P {res['coco']['precision']} {res['coco']['classes']} | best R {res['best']['recall']} {res['best']['classes']}", flush=True)
    (REPORTS_DIR / "vehicle_assets" / "asset_detection.json").write_text(json.dumps(out, indent=1))

if __name__ == "__main__":
    main()
