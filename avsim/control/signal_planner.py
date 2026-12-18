"""Camera-based traffic-signal compliance for the autopilot (conservative).

Perception: YOLO 'traffic light' boxes in the current camera frame + the separate colour state classifier
(avsim.perception.signal_state). The HD map supplies only static infrastructure: the stop-line position
along the lane and where this approach's signal heads stand, used to pick the boxes that govern the ego
lane (heads serving the cross street are ignored). The simulator's signal state is never an input.

Policy (simulation parameters):
- red: stop at the line unless physically impossible (then continue and warn);
- yellow: stop if it can be done comfortably, otherwise continue;
- green: go only when confirmed in >= 3 of the last 4 frames with no red/yellow in the last 0.3 s;
- unknown / not detected: treated as not-green -> stop at the line and wait, unless the ego is already
  committed (green was confirmed recently and it cannot stop comfortably).
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass

import numpy as np

from avsim.perception.signal_state import classify_signal
from avsim.sim.lanes import world_to_ego

SIGNAL_CLASSES = {"traffic light", "traffic_signal"}


@dataclass
class SignalParams:
    horizon_m: float = 85.0          # consider stop lines this far ahead
    comfort_decel: float = 3.5       # m/s^2: yellow -> stop if achievable at this deceleration
    max_decel: float = 6.5           # red: beyond this the line cannot be held (continue, warn)
    assoc_px: float = 22.0           # head projection -> box association tolerance (pixels, + box size)
    green_votes: int = 3             # of the last 4 frames
    recent_s: float = 0.3
    committed_green_s: float = 1.5


class SignalPlanner:
    def __init__(self, params: SignalParams | None = None):
        self.p = params or SignalParams()
        self.reset()

    def reset(self) -> None:
        self.hist: deque = deque(maxlen=8)      # (t, frame_state)
        self.last_green_t = -1e9
        self.committed_stop = None              # (segment id, stop s) already passed on green

    def _frame_state(self, frame, dets, cam, heads_ego) -> tuple[str, list]:
        boxes = [d for d in dets if d["class"] in SIGNAL_CLASSES]
        if not boxes or frame is None:
            return "unknown", []
        uv = cam.project_ego(heads_ego)
        used = []
        for (u, v), hx in zip(uv, heads_ego):
            if np.isnan(u) or hx[0] < 3.0 or not (-40 <= u <= cam.width + 40 and -40 <= v <= cam.height + 40):
                continue
            best, bd = None, None
            for d in boxes:
                x1, y1, x2, y2 = d["bbox"]
                tol = self.p.assoc_px + 0.6 * max(x2 - x1, y2 - y1)
                cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
                dist = float(np.hypot(cx - u, cy - v))
                if dist <= tol and (bd is None or dist < bd):
                    best, bd = d, dist
            if best is not None and best not in [b for b, _ in used]:
                used.append((best, classify_signal(frame, best["bbox"])))
        states = [c["state"] for _, c in used]
        if "red" in states:
            st = "red"
        elif "yellow" in states:
            st = "yellow"
        elif "green" in states:
            st = "green"
        else:
            st = "unknown"
        return st, [{"bbox": b["bbox"], "conf": b.get("confidence"), "track_id": b.get("track_id"), **c} for b, c in used]

    def update(self, t: float, frame, dets: list, cam, seg, s_ego: float, ego_pos, ego_heading: float,
               v: float, front_m: float) -> dict:
        p = self.p
        stop = None
        for st in seg.stops:
            d = st["s"] - s_ego - front_m
            if d > p.horizon_m:
                break
            if d > -2.5:
                stop = (st, d)
                break
        if stop is None:
            self.hist.clear()
            return {"active": False, "state": None, "decision": "NONE", "stop": None}
        st, d = stop
        heads = np.asarray(st["heads"], dtype=float)
        ego_xy = world_to_ego(heads[:, :2], ego_pos, ego_heading)
        heads_ego = np.column_stack([ego_xy, heads[:, 2]])
        raw, used = self._frame_state(frame, dets, cam, heads_ego)
        self.hist.append((t, raw))
        recent = [s for (tt, s) in self.hist if t - tt <= p.recent_s]
        last4 = [s for _, s in list(self.hist)[-4:]]
        if "red" in recent:
            state = "red"
        elif "yellow" in recent:
            state = "yellow"
        elif last4.count("green") >= p.green_votes:
            state = "green"
        else:
            state = "unknown"
        if state == "green":
            self.last_green_t = t
        key = (seg.id, st["s"])
        need_comfort = v * v / (2 * p.comfort_decel)
        need_max = v * v / (2 * p.max_decel)
        if self.committed_stop == key or (d < 0 and v > 1.0):
            decision, reason = "GO", "committed"
            self.committed_stop = key
        elif state == "green":
            decision, reason = "GO", "green"
            if d < 1.0:
                self.committed_stop = key
        elif state == "yellow":
            decision, reason = ("STOP", "signal_yellow") if need_comfort < d else ("GO", "yellow_cannot_stop")
        elif state == "red":
            decision, reason = ("STOP", "signal_red") if need_max < d else ("GO", "red_cannot_stop")
        else:
            committed = t - self.last_green_t < p.committed_green_s and need_comfort > d
            decision, reason = ("GO", "committed_green") if committed else ("STOP", "signal_unknown")
        if decision == "GO" and reason in ("yellow_cannot_stop", "red_cannot_stop", "committed_green"):
            self.committed_stop = key
        return {"active": True, "state": state, "frame_state": raw, "decision": decision, "reason": reason,
                "distance_m": round(d, 2), "heads": used,
                "stop": (max(d, 0.0), reason) if decision == "STOP" else None}
