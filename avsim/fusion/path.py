"""Predicted ego driving path (ego frame polyline) and point-to-path geometry."""
from __future__ import annotations

import math

import numpy as np

from avsim.sim.lanes import LaneGeometry, world_to_ego

WHEELBASE_M = 2.5


def planned_lane_path(lane: LaneGeometry, length_m: float, step: float = 2.0) -> np.ndarray:
    """Autopilot plan: ego lane centreline ahead (continues onto the next segment)."""
    world = lane.centerline(lane.lane, ahead=length_m, behind=0.0, step=step)
    return world_to_ego(world, lane.pos, lane.heading)


def kinematic_rollout(speed_mps: float, steer_cmd: float, max_steer_deg: float, horizon_s: float = 3.0,
                      min_len: float = 20.0, step: float = 1.0) -> np.ndarray:
    """Manual mode: bicycle-model rollout of the current steering command."""
    delta = steer_cmd * math.radians(max_steer_deg)
    length = max(min_len, speed_mps * horizon_s)
    n = int(length / step) + 1
    curvature = math.tan(delta) / WHEELBASE_M
    s = np.arange(n) * step
    if abs(curvature) < 1e-4:
        return np.column_stack([s, np.zeros(n)])
    th = s * curvature
    return np.column_stack([np.sin(th) / curvature, (1 - np.cos(th)) / curvature])


def point_to_path(path: np.ndarray, pt) -> tuple[float, float]:
    """Return (s along path, signed lateral distance, + = left) of a point relative to the polyline.
    Points beyond the end are measured against the extension of the last segment."""
    p = np.asarray(pt, dtype=float)
    best_s, best_d, best_sign = 0.0, float("inf"), 1.0
    s_acc = 0.0
    nseg = len(path) - 1
    for i in range(nseg):
        a, b = path[i], path[i + 1]
        seg = b - a
        L = float(np.hypot(*seg))
        if L < 1e-6:
            continue
        u = seg / L
        t = float(np.dot(p - a, u))
        lo = -np.inf if i == 0 else 0.0            # first segment extends backwards
        hi = np.inf if i == nseg - 1 else L         # last segment extends forwards
        t = min(max(t, lo), hi)
        rel = p - (a + u * t)
        d = float(np.hypot(*rel))
        if d < best_d:
            cross = u[0] * rel[1] - u[1] * rel[0]
            best_s, best_d, best_sign = s_acc + t, d, (1.0 if cross >= 0 else -1.0)
        s_acc += L
    return best_s, best_sign * best_d


def offset_polyline(path: np.ndarray, offset_left: float) -> np.ndarray:
    """Polyline shifted sideways by `offset_left` metres (+ = left) along local normals."""
    if len(path) < 2:
        return path.copy()
    d = np.gradient(path, axis=0)
    n = np.column_stack([-d[:, 1], d[:, 0]])
    n /= np.maximum(np.hypot(n[:, 0], n[:, 1]), 1e-9)[:, None]
    return path + offset_left * n
