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
    Points beyond the end are measured against the extension of the last segment.
    (Vectorised; same result as the per-segment loop: nearest segment, first one on ties.)"""
    p = np.asarray(pt, dtype=float)
    path = np.asarray(path, dtype=float)
    nseg = len(path) - 1
    if nseg < 1:
        return 0.0, float("inf")
    a, b = path[:-1], path[1:]
    seg = b - a
    L = np.hypot(seg[:, 0], seg[:, 1])
    ok = L >= 1e-6
    if not ok.any():
        return 0.0, float("inf")
    u = seg / np.where(ok, L, 1.0)[:, None]
    t = ((p - a) * u).sum(axis=1)
    lo = np.zeros(nseg)
    hi = L.copy()
    lo[0] = -np.inf                      # first segment extends backwards
    hi[-1] = np.inf                      # last segment extends forwards
    t = np.minimum(np.maximum(t, lo), hi)
    rel = p - (a + u * t[:, None])
    d = np.hypot(rel[:, 0], rel[:, 1])
    d[~ok] = np.inf
    i = int(np.argmin(d))
    s_acc = float(np.concatenate([[0.0], np.cumsum(np.where(ok, L, 0.0))])[i])
    cross = u[i, 0] * rel[i, 1] - u[i, 1] * rel[i, 0]
    return s_acc + float(t[i]), (1.0 if cross >= 0 else -1.0) * float(d[i])


def points_lateral(path: np.ndarray, pts) -> np.ndarray:
    """Signed lateral distance (+ = left) of each point to the polyline: point_to_path for many points at once."""
    p, path = np.asarray(pts, dtype=float), np.asarray(path, dtype=float)
    seg = np.diff(path, axis=0)
    L = np.hypot(seg[:, 0], seg[:, 1])
    keep = L >= 1e-6
    if not keep.any():
        return np.full(len(p), np.inf)
    a, L = path[:-1][keep], L[keep]
    u = seg[keep] / L[:, None]
    lo, hi = np.zeros(len(L)), L.copy()
    lo[0], hi[-1] = -np.inf, np.inf
    d = p[:, None, :] - a[None]
    t = np.clip((d * u).sum(-1), lo, hi)
    rel = d - u * t[..., None]
    dist = np.hypot(rel[..., 0], rel[..., 1])
    i = dist.argmin(1)
    k = np.arange(len(p))
    cross = u[i, 0] * rel[k, i, 1] - u[i, 1] * rel[k, i, 0]
    return np.where(cross >= 0, 1.0, -1.0) * dist[k, i]


def offset_polyline(path: np.ndarray, offset_left: float) -> np.ndarray:
    """Polyline shifted sideways by `offset_left` metres (+ = left) along local normals."""
    if len(path) < 2:
        return path.copy()
    d = np.gradient(path, axis=0)
    n = np.column_stack([-d[:, 1], d[:, 0]])
    n /= np.maximum(np.hypot(n[:, 0], n[:, 1]), 1e-9)[:, None]
    return path + offset_left * n
