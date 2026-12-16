"""EVALUATION ONLY: simulator ground-truth boxes projected into the FPV camera.

Used to measure perception and fusion accuracy. This module must never be
imported by the driving stack (sim loop, fusion, decision engine); a test
enforces this (tests/test_no_ground_truth_leak.py).
"""
from __future__ import annotations

import math

import numpy as np
from panda3d.core import LPoint3f, Point2, Point3


def _box_corners(lo, hi):
    return [LPoint3f(x, y, z) for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])]


def project_traffic(sim, max_range: float = 80.0) -> list[dict]:
    """Return visible GT vehicle boxes in FPV pixel coords with occlusion estimate.

    Each item: {gt_id, type, bbox [x1,y1,x2,y2], distance_m, rel_x, rel_y (ego frame, m),
                visible_fraction, truncated}
    """
    cam = sim.fpv.cam
    lens = sim.fpv.get_lens()
    w, h = sim.cfg.resolution
    ego = sim.agent
    ego_pos = np.asarray(ego.position, dtype=float)
    hd = ego.heading_theta
    c, s = math.cos(hd), math.sin(hd)
    items = []
    for v in sim.engine.traffic_manager.vehicles:
        if v is ego:
            continue
        rel = np.asarray(v.position, dtype=float) - ego_pos
        rel_x, rel_y = rel[0] * c + rel[1] * s, -rel[0] * s + rel[1] * c
        dist = float(np.hypot(rel_x, rel_y))
        if dist > max_range or rel_x < 0:
            continue
        lo, hi = v.origin.getTightBounds(v.origin)
        pts = []
        behind = False
        for corner in _box_corners(lo, hi):
            pc = cam.getRelativePoint(v.origin, corner)
            if pc.y <= 0.1:                    # behind the camera plane
                behind = True
                break
            p2 = Point2()
            lens.project(Point3(pc), p2)       # may be outside [-1, 1]; we clip later
            pts.append(((p2.x + 1) * 0.5 * w, (1 - p2.y) * 0.5 * h))
        if behind or not pts:
            continue
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
        cx1, cy1, cx2, cy2 = max(x1, 0), max(y1, 0), min(x2, w - 1), min(y2, h - 1)
        if cx2 <= cx1 or cy2 <= cy1:
            continue
        full_area = (x2 - x1) * (y2 - y1)
        items.append({
            "gt_id": v.name, "type": type(v).__name__,
            "bbox": [cx1, cy1, cx2, cy2], "distance_m": dist, "rel_x": rel_x, "rel_y": rel_y,
            "truncated": 1 - ((cx2 - cx1) * (cy2 - cy1)) / max(full_area, 1e-6),
        })
    # occlusion: rasterise near -> far
    mask = np.zeros((h // 4 + 1, w // 4 + 1), dtype=bool)
    for it in sorted(items, key=lambda d: d["distance_m"]):
        x1, y1, x2, y2 = (int(round(v / 4)) for v in it["bbox"])
        region = mask[y1:y2 + 1, x1:x2 + 1]
        it["visible_fraction"] = float(1 - region.mean()) if region.size else 0.0
        mask[y1:y2 + 1, x1:x2 + 1] = True
    return items


def iou(a, b) -> float:
    ix1, iy1, ix2, iy2 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(ix2 - ix1, 0) * max(iy2 - iy1, 0)
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def match(gts: list[dict], dets: list[dict], thr: float = 0.5):
    """Greedy IoU matching. Returns list of (gt_idx, det_idx, iou)."""
    pairs = sorted(((iou(g["bbox"], d["bbox"]), gi, di) for gi, g in enumerate(gts) for di, d in enumerate(dets)),
                   reverse=True)
    used_g, used_d, out = set(), set(), []
    for v, gi, di in pairs:
        if v < thr:
            break
        if gi in used_g or di in used_d:
            continue
        used_g.add(gi); used_d.add(di)
        out.append((gi, di, v))
    return out
