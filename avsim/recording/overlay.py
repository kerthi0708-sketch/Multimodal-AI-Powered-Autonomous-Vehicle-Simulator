"""Server-side annotation for recordings (mirrors the browser overlay, drawn with OpenCV)."""
from __future__ import annotations

import cv2
import numpy as np

ZONE_BGR = {"IN_PATH": (59, 59, 255), "EGO_LANE": (32, 176, 255), "ADJACENT_LEFT": (245, 214, 61),
            "ADJACENT_RIGHT": (245, 214, 61), "OTHER": (163, 148, 138)}
STRIP_H = 64
FONT = cv2.FONT_HERSHEY_SIMPLEX


def _pts(poly) -> np.ndarray:
    return np.asarray(poly, dtype=np.float32).reshape(-1, 1, 2).round().astype(np.int32)


def annotate(frame: np.ndarray, s: dict) -> np.ndarray:
    img = frame.copy()
    ov = s.get("overlay") or {}
    if s.get("view", "fpv") == "fpv" and ov.get("lanes"):
        layer = img.copy()
        for lane in ov["lanes"]:
            if lane["is_ego"] and len(lane["left_img"]) > 1 and len(lane["right_img"]) > 1:
                cv2.fillPoly(layer, [_pts(lane["left_img"] + lane["right_img"][::-1])], (245, 214, 61))
        cl, cr = ov.get("corridor_left_img", []), ov.get("corridor_right_img", [])
        if len(cl) > 1 and len(cr) > 1:
            col = (245, 214, 61) if s.get("mode") == "autopilot" else (255, 255, 255)
            cv2.fillPoly(layer, [_pts(cl + cr[::-1])], col)
        img = cv2.addWeighted(layer, 0.16, img, 0.84, 0)
        for lane in ov["lanes"]:
            for side in (lane["left_img"], lane["right_img"]):
                if len(side) > 1:
                    cv2.polylines(img, [_pts(side)], False, (241, 236, 232) if lane["is_ego"] else (120, 120, 120),
                                  2 if lane["is_ego"] else 1, cv2.LINE_AA)
        lead = (s.get("scene") or {}).get("lead_id")
        for o in (s.get("scene") or {}).get("objects", []):
            col = ZONE_BGR.get(o["zone"], (200, 200, 200))
            if o.get("bbox"):
                x1, y1, x2, y2 = (int(v) for v in o["bbox"])
                cv2.rectangle(img, (x1, y1), (x2, y2), col, 3 if o["zone"] == "IN_PATH" else 2, cv2.LINE_AA)
                txt = f"{o['class']} {o['confidence']:.2f}" + (f" #{o['track_id']}" if o.get("track_id") is not None else "")
                sub = []
                if o.get("range_m") is not None:
                    sub.append(f"{o['range_m']:.0f}m")
                if o["zone"] == "IN_PATH" and o.get("ttc_s") is not None and o["ttc_s"] < 10:
                    sub.append(f"TTC {o['ttc_s']:.1f}s")
                if o["id"] == lead:
                    sub.append("LEAD")
                _label(img, x1, y1, [txt, " ".join(sub)] if sub else [txt], col)
            else:
                a = ov.get("objects_img", {}).get(o["id"])
                if a:
                    u, v = int(a[0]), int(a[1])
                    cv2.drawMarker(img, (u, v), col, cv2.MARKER_DIAMOND, 16, 2, cv2.LINE_AA)
                    _label(img, u - 8, v - 10, [f"LiDAR {o['range_m']:.0f}m"], col)
    return np.vstack([img, _strip(img.shape[1], s)])


def _label(img, x, y, lines, col):
    h = 16 * len(lines) + 4
    w = max(cv2.getTextSize(l, FONT, 0.42, 1)[0][0] for l in lines) + 10
    top = max(0, y - h)
    cv2.rectangle(img, (x, top), (x + w, top + h), (13, 10, 8), -1)
    cv2.rectangle(img, (x, top), (x + 3, top + h), col, -1)
    for i, l in enumerate(lines):
        cv2.putText(img, l, (x + 7, top + 14 + 16 * i), FONT, 0.42, (241, 236, 232), 1, cv2.LINE_AA)


def _strip(width: int, s: dict) -> np.ndarray:
    st = np.full((STRIP_H, width, 3), (16, 13, 11), np.uint8)
    e = s.get("ego") or {}
    ap = s.get("mode") == "autopilot"
    d = s.get("decision") or {}
    mode = ("AUTOPILOT " + d.get("state", "")) if ap else "MANUAL"
    cv2.putText(st, mode, (14, 26), FONT, 0.62, (245, 214, 61) if ap else (220, 220, 220), 2, cv2.LINE_AA)
    cv2.putText(st, f"t {s.get('sim_time', 0):6.1f}s", (14, 52), FONT, 0.5, (160, 150, 140), 1, cv2.LINE_AA)
    cv2.putText(st, f"{e.get('speed_kmh', 0):5.1f} km/h", (240, 40), FONT, 0.9, (255, 255, 255), 2, cv2.LINE_AA)
    # pedal bars
    for i, (name, val, col) in enumerate((("ACC", e.get("throttle", 0), (122, 209, 59)),
                                          ("BRK", e.get("brake", 0), (59, 59, 255)))):
        x = 470 + i * 110
        cv2.putText(st, name, (x, 22), FONT, 0.42, (160, 150, 140), 1, cv2.LINE_AA)
        cv2.rectangle(st, (x, 30), (x + 90, 44), (60, 55, 50), -1)
        cv2.rectangle(st, (x, 30), (x + int(90 * min(max(val, 0), 1)), 44), col, -1)
    cv2.putText(st, f"steer {e.get('steer_deg', 0):+5.1f} deg", (700, 40), FONT, 0.5, (220, 220, 220), 1, cv2.LINE_AA)
    alerts = [a["code"] for a in s.get("alerts", []) if a["level"] in ("critical", "warning")]
    if alerts:
        cv2.putText(st, " | ".join(alerts)[:48], (470, 60), FONT, 0.42, (59, 59, 255), 1, cv2.LINE_AA)
    cv2.putText(st, "VIRTUAL SIMULATION", (width - 190, 58), FONT, 0.4, (110, 100, 90), 1, cv2.LINE_AA)
    return st
