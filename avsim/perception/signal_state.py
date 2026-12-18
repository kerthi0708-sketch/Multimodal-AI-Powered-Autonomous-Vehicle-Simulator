"""Traffic-signal state recognition from the camera (separate from the YOLO detector).

YOLO finds the signal head ('traffic light' box). This component classifies the lit lamp from the
pixels inside that box: it counts bright, saturated pixels per hue band (red / amber / green) and
weighs them with the lamp position expected for a vertical three-lamp head (red top, green bottom).
No simulator signal state is read; uncertain crops return "unknown" and the planner treats unknown
as not-green (conservative).
"""
from __future__ import annotations

import cv2
import numpy as np

STATES = ("red", "yellow", "green")
# OpenCV hue 0..180
_BANDS = {"red": [(0, 10), (165, 180)], "yellow": [(14, 36)], "green": [(42, 95)]}
_ROW = {"red": 0, "yellow": 1, "green": 2}


def classify_signal(frame_bgr: np.ndarray, box, min_px: int = 3, center_frac: float | None = 0.5,
                    v_min: int = 140) -> dict:
    """Return {"state": red|yellow|green|unknown, "score": 0..1, "px": {...}} for a signal box.
    center_frac: count lit pixels only in this central fraction of the box width (the lamps sit in the
    middle of the head; a box edge can include a brightly coloured building facade behind the head)."""
    h, w = frame_bgr.shape[:2]
    x1, y1, x2, y2 = (int(round(v)) for v in box)
    bx1, bx2 = x1, x2
    # small margin: YOLO boxes on tiny heads can clip the lamp
    mx, my = max(1, (x2 - x1) // 6), max(1, (y2 - y1) // 12)
    x1, y1, x2, y2 = max(0, x1 - mx), max(0, y1 - my), min(w, x2 + mx), min(h, y2 + my)
    if x2 - x1 < 2 or y2 - y1 < 3:
        return {"state": "unknown", "score": 0.0, "px": {}}
    hsv = cv2.cvtColor(frame_bgr[y1:y2, x1:x2], cv2.COLOR_BGR2HSV)
    hue, sat, val = hsv[..., 0], hsv[..., 1].astype(np.int16), hsv[..., 2].astype(np.int16)
    lit = (val >= v_min) & (sat >= 80)
    if center_frac is not None:
        cx, half = (bx1 + bx2) / 2 - x1, max((bx2 - bx1) * center_frac / 2, 1.0)
        cols = np.arange(x2 - x1)[None, :] + 0.5
        lit &= np.abs(cols - cx) <= half
    rows = np.arange(y2 - y1)[:, None] / max(y2 - y1 - 1, 1)       # 0 top .. 1 bottom
    px, score = {}, {}
    for st, bands in _BANDS.items():
        m = np.zeros_like(lit)
        for lo, hi in bands:
            m |= (hue >= lo) & (hue <= hi)
        m &= lit
        n = int(m.sum())
        px[st] = n
        if n:
            # position prior: centroid row of the lit pixels vs the expected lamp row
            cy = float((rows * m).sum() / n)
            expect = (_ROW[st] + 0.5) / 3
            score[st] = n * (1.0 if abs(cy - expect) < 0.25 else 0.5)
        else:
            score[st] = 0.0
    best = max(score, key=score.get)
    total = sum(score.values())
    if px[best] < min_px or total <= 0:
        return {"state": "unknown", "score": 0.0, "px": px}
    return {"state": best, "score": round(score[best] / total, 3), "px": px}
