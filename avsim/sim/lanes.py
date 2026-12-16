"""Lane geometry API (SIMULATOR-PROVIDED, i.e. an HD-map + localisation assumption).

This is the one ground-truth-like input the driving stack is allowed to use:
the road layout. It never exposes other road users. Everything here is
labelled `source: "simulator_map"` so the UI can identify it as such.

Conventions (verified empirically, see reports/PHASE1_REPORT.md):
- World frame is MetaDrive's: right-handed, heading CCW, positive steer turns left.
- MetaDrive lane-local lateral > 0 means RIGHT of the lane centre (both straight
  and circular lanes); reference lane 0 is the LEFTMOST lane.
- This API exposes `offset_left` = -lateral (positive = left), matching the ego
  frame used everywhere else: x forward, y left.
"""
from __future__ import annotations

import math

import numpy as np

SOURCE = "simulator_map"


def _next_lane(lane, next_ref_lanes):
    if not next_ref_lanes:
        return None
    end = lane.position(lane.length, 0)
    return min(next_ref_lanes, key=lambda ln: float(np.linalg.norm(ln.position(0, 0) - end)))


def _lane_curvature(lane, s: float) -> float:
    if type(lane).__name__ == "CircularLane":
        return float(lane.direction) / float(lane.radius) if hasattr(lane, "direction") else 1.0 / lane.radius
    return 0.0


def world_to_ego(points: np.ndarray, ego_pos, ego_heading: float) -> np.ndarray:
    """(N,2) world -> ego frame (x forward, y left)."""
    d = np.asarray(points, dtype=float) - np.asarray(ego_pos, dtype=float)[:2]
    c, s = math.cos(ego_heading), math.sin(ego_heading)
    return np.stack([d[:, 0] * c + d[:, 1] * s, -d[:, 0] * s + d[:, 1] * c], axis=1)


def ego_to_world(points: np.ndarray, ego_pos, ego_heading: float) -> np.ndarray:
    p = np.asarray(points, dtype=float)
    c, s = math.cos(ego_heading), math.sin(ego_heading)
    x = p[:, 0] * c - p[:, 1] * s + ego_pos[0]
    y = p[:, 0] * s + p[:, 1] * c + ego_pos[1]
    return np.stack([x, y], axis=1)


class LaneGeometry:
    """Per-tick lane snapshot for the ego vehicle."""

    def __init__(self, agent):
        self.agent = agent
        nav = agent.navigation
        self.lane = nav.current_lane
        self.ref_lanes = list(nav.current_ref_lanes or [self.lane])
        self.next_ref_lanes = list(nav.next_ref_lanes or [])
        self.pos = np.asarray(agent.position, dtype=float)
        self.heading = float(agent.heading_theta)
        self.s, self.lateral = (float(v) for v in self.lane.local_coordinates(self.pos))
        self.offset_left = -self.lateral
        self.width = float(self.lane.width_at(self.s))
        try:
            self.lane_index = self.ref_lanes.index(self.lane)
        except ValueError:
            self.lane_index = int(self.lane.index[2]) if hasattr(self.lane, "index") else 0

    # ---------------- scalar state ----------------
    def heading_error(self) -> float:
        lane_heading = self.lane.heading_theta_at(self.s)
        return (self.heading - lane_heading + math.pi) % (2 * math.pi) - math.pi

    def state(self) -> dict:
        half = self.width / 2
        return {
            "source": SOURCE,
            "lane_index": self.lane_index,            # 0 = leftmost reference lane
            "lane_count": len(self.ref_lanes),
            "lateral_offset_m": self.offset_left,     # + = left of lane centre
            "lane_width_m": self.width,
            "dist_left_boundary_m": half - self.offset_left,
            "dist_right_boundary_m": half + self.offset_left,
            "heading_error_rad": self.heading_error(),
            "curvature": _lane_curvature(self.lane, self.s),
            "is_curve": type(self.lane).__name__ == "CircularLane",
        }

    # ---------------- geometry for overlays / path assignment ----------------
    def centerline(self, lane, ahead: float = 60.0, behind: float = 5.0, step: float = 2.0,
                   offset_left: float = 0.0) -> np.ndarray:
        """World points along `lane` (continuing on the matching next lane), offset to the left."""
        lateral = -offset_left
        s0, _ = lane.local_coordinates(self.pos)
        nxt = _next_lane(lane, self.next_ref_lanes)
        pts = []
        for s in np.arange(s0 - behind, s0 + ahead + 1e-6, step):
            if s > lane.length and nxt is not None:
                pts.append(nxt.position(s - lane.length, lateral))
            else:
                pts.append(lane.position(s, lateral))
        return np.asarray(pts, dtype=float)

    def lane_boundaries(self, ahead: float = 60.0, behind: float = 5.0, step: float = 2.0) -> list[dict]:
        """Left/right boundary polylines (world) for every reference lane, leftmost first."""
        out = []
        for i, ln in enumerate(self.ref_lanes):
            w = ln.width_at(0)
            out.append({
                "index": i, "is_ego": ln is self.lane,
                "left": self.centerline(ln, ahead, behind, step, +w / 2),
                "right": self.centerline(ln, ahead, behind, step, -w / 2),
                "width": float(w),
                "center": self.centerline(ln, ahead, behind, step, 0.0),
            })
        return out

    def lane_of_point(self, world_xy) -> tuple[int | None, float, float]:
        """Which reference lane contains a world point.
        Returns (lane_idx or None, s relative to ego along the lane, offset_left from that lane's centre)."""
        best = (None, 0.0, 0.0)
        for i, ln in enumerate(self.ref_lanes):
            s, lat = ln.local_coordinates(np.asarray(world_xy, dtype=float))
            if abs(lat) <= ln.width_at(s) / 2:
                return i, float(s - self.s), float(-lat)
        # Not on a current reference lane: try the next road segment's lanes
        for ln in self.next_ref_lanes:
            s, lat = ln.local_coordinates(np.asarray(world_xy, dtype=float))
            if abs(lat) <= ln.width_at(s) / 2 and s >= -1.0:
                nxt_idx = self._index_of_next(ln)
                return nxt_idx, float(s + self.lane.length - self.s), float(-lat)
        return best

    def _index_of_next(self, next_lane) -> int | None:
        start = next_lane.position(0, 0)
        for i, ln in enumerate(self.ref_lanes):
            if np.linalg.norm(ln.position(ln.length, 0) - start) < 1.0:
                return i
        return None
