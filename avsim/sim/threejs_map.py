"""Three.js street map (static road layout sent by the browser) behind MetaDrive's lane API.

The browser sends its lane graph once per connection (`mapJson()` in web/src/three/street.ts). This module
rebuilds it as lanes with MetaDrive's interface (`local_coordinates`, `position`, `heading_theta_at`,
`width_at`, `length`) so the existing LaneGeometry, SceneFusion, DecisionEngine and SafetySupervisor run
unchanged. Like MetaDrive's map, it is an HD-map + localisation assumption: road layout, stop lines and
signal-head positions only. Other road users and signal states are never part of it.

Frame: X = three.x, Y = -three.z (right-handed, heading CCW, + steer = left), as in MetaDrive.
MetaDrive conventions kept: lane-local lateral > 0 = RIGHT of the centre line; reference lane 0 = leftmost.
"""
from __future__ import annotations

import math

import numpy as np


def _wrap(a: float) -> float:
    return (a + math.pi) % (2 * math.pi) - math.pi


class StraightLane:
    def __init__(self, d: dict):
        self.id = d["id"]
        self.index = ("", "", 0)
        self.start = np.asarray(d["start"], dtype=float)
        self.heading = float(d["heading"])
        self.length = float(d["length"])
        self.width = float(d["width"])
        self.dir = np.array([math.cos(self.heading), math.sin(self.heading)])
        self.right = np.array([self.dir[1], -self.dir[0]])

    def position(self, s: float, lateral: float) -> np.ndarray:
        return self.start + self.dir * s + self.right * lateral

    def local_coordinates(self, pos) -> tuple[float, float]:
        d = np.asarray(pos, dtype=float)[:2] - self.start
        return float(d @ self.dir), float(d @ self.right)

    def heading_theta_at(self, s: float) -> float:
        return self.heading

    def width_at(self, s: float) -> float:
        return self.width


class CircularLane:
    """Arc lane; `dir` +1 = counter-clockwise travel (centre on the left)."""

    def __init__(self, d: dict):
        self.id = d["id"]
        self.index = ("", "", 0)
        self.center = np.asarray(d["center"], dtype=float)
        self.radius = float(d["radius"])
        self.phi0 = float(d["phi0"])
        self.direction = int(d["dir"])
        self.angle = float(d["angle"])
        self.length = float(d["length"])
        self.width = float(d["width"])

    def position(self, s: float, lateral: float) -> np.ndarray:
        phi = self.phi0 + self.direction * s / self.radius
        r = self.radius + self.direction * lateral          # right of CCW travel = away from the centre
        return self.center + r * np.array([math.cos(phi), math.sin(phi)])

    def local_coordinates(self, pos) -> tuple[float, float]:
        d = np.asarray(pos, dtype=float)[:2] - self.center
        mid = self.phi0 + self.direction * self.angle / 2
        dphi = self.direction * _wrap(math.atan2(d[1], d[0]) - mid) + self.angle / 2
        return float(dphi * self.radius), float(self.direction * (math.hypot(*d) - self.radius))

    def heading_theta_at(self, s: float) -> float:
        return self.phi0 + self.direction * (s / self.radius + math.pi / 2)

    def width_at(self, s: float) -> float:
        return self.width


class Segment:
    def __init__(self, d: dict):
        self.id = d["id"]
        self.lanes = [CircularLane(x) if x["kind"] == "arc" else StraightLane(x) for x in d["lanes"]]
        self.next_id = d.get("next")
        self.next: Segment | None = None
        self.stops = sorted(d.get("stops", []), key=lambda st: st["s"])
        self.length = self.lanes[0].length


class ThreeMap:
    def __init__(self, data: dict):
        self.segments = {d["id"]: Segment(d) for d in data["segments"]}
        for seg in self.segments.values():
            seg.next = self.segments.get(seg.next_id) if seg.next_id else None
        self.lane_seg = {id(ln): seg for seg in self.segments.values() for ln in seg.lanes}
        st = [ln for seg in self.segments.values() for ln in seg.lanes if isinstance(ln, StraightLane)]
        self._st = (np.array([ln.start for ln in st]), np.array([ln.dir for ln in st]),
                    np.array([ln.length for ln in st]), np.array([ln.width for ln in st]))
        self._arcs = [ln for seg in self.segments.values() for ln in seg.lanes if isinstance(ln, CircularLane)]

    def on_road(self, pts: np.ndarray, margin: float = 0.6) -> np.ndarray:
        """Boolean mask: world points (N, 2) on the mapped carriageway (any lane +- width/2 + margin).
        Static map only: used as the LiDAR region of interest (drivable surface)."""
        pts = np.asarray(pts, dtype=float).reshape(-1, 2)
        start, d, length, width = self._st
        rel = pts[:, None, :] - start[None]                             # (N, lanes, 2)
        s = (rel * d[None]).sum(-1)
        lat = rel[..., 0] * d[None, :, 1] - rel[..., 1] * d[None, :, 0]
        ok = ((s >= -1.0) & (s <= length[None] + 1.0) & (np.abs(lat) <= width[None] / 2 + margin)).any(axis=1)
        for ln in self._arcs:
            r = np.hypot(pts[:, 0] - ln.center[0], pts[:, 1] - ln.center[1])
            ang = np.arctan2(pts[:, 1] - ln.center[1], pts[:, 0] - ln.center[0])
            mid = ln.phi0 + ln.direction * ln.angle / 2
            dphi = np.abs((ang - mid + np.pi) % (2 * np.pi) - np.pi)
            ok |= (np.abs(r - ln.radius) <= ln.width / 2 + margin) & (dphi <= ln.angle / 2 + 0.02)
        return ok

    def locate(self, pos, heading: float, prefer=None, max_heading_err: float = 1.2):
        """Lane containing `pos` with a compatible heading -> (segment, lane, s, lateral) or None.
        `prefer` (the previous lane) wins ties so the ego does not flicker between overlapping lanes."""
        best, best_d = None, float("inf")
        for seg in self.segments.values():
            for ln in seg.lanes:
                s, lat = ln.local_coordinates(pos)
                if s < -0.5 or s > ln.length + 0.5 or abs(lat) > ln.width / 2 + 0.6:
                    continue
                if abs(_wrap(heading - ln.heading_theta_at(min(max(s, 0.0), ln.length)))) > max_heading_err:
                    continue
                d = abs(lat) - (0.3 if ln is prefer else 0.0)
                if d < best_d:
                    best, best_d = (seg, ln, s, lat), d
        return best

    def nearest(self, pos, max_lat: float = 15.0):
        """(segment, lane) whose centre line is laterally closest to `pos`, ignoring heading (geometry fallback
        for perception when the car is outside every lane)."""
        best, best_d = None, max_lat
        for seg in self.segments.values():
            for ln in seg.lanes:
                s, lat = ln.local_coordinates(pos)
                if -2.0 <= s <= ln.length + 2.0 and abs(lat) < best_d:
                    best, best_d = (seg, ln), abs(lat)
        return best


class Navigation:
    """MetaDrive-like navigation view for the ego: current lane + reference lanes of this and the next segment."""

    def __init__(self, seg: Segment, lane):
        self.current_lane = lane
        self.current_ref_lanes = seg.lanes
        self.next_ref_lanes = seg.next.lanes if seg.next else []


class EgoAgent:
    """MetaDrive-agent-shaped view of the browser's ego state (pose from the vehicle's own localisation)."""
    FRONT_WHEELBASE = 1.3
    REAR_WHEELBASE = 1.3

    def __init__(self, x_three: float, z_three: float, heading: float, speed_mps: float, nav: Navigation,
                 max_steering_deg: float, wheelbase: float):
        self.position = np.array([x_three, -z_three], dtype=float)
        self.heading_theta = float(heading)
        self.speed_km_h = float(speed_mps) * 3.6
        self.navigation = nav
        self.max_steering = float(max_steering_deg)
        self.FRONT_WHEELBASE = self.REAR_WHEELBASE = wheelbase / 2
