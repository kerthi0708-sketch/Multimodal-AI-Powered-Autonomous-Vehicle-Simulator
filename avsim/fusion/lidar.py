"""LiDAR geometry: normalised ranges -> ego-frame points -> clusters.

Ray i points at bearing i * 2*pi / n from the vehicle heading (counter-clockwise,
ray 0 = forward; verified in Phase 0). Only beam ranges are used; MetaDrive's
detected-object list is never read.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np


@dataclass
class LidarCluster:
    rays: np.ndarray        # ray indices
    pts: np.ndarray         # (k, 2) ego frame
    ranges: np.ndarray      # (k,) metres from the vehicle origin

    @property
    def near_idx(self) -> int:
        return int(np.argmin(self.ranges))

    @property
    def near_range(self) -> float:
        return float(self.ranges.min())

    @property
    def near_point(self) -> np.ndarray:
        return self.pts[self.near_idx]

    @property
    def centroid(self) -> np.ndarray:
        return self.pts.mean(axis=0)


def lidar_points(cloud, max_range: float = 50.0):
    cloud = np.asarray(cloud, dtype=float)
    n = len(cloud)
    idx = np.nonzero(cloud < 0.999)[0]
    d = cloud[idx] * max_range
    ang = idx * (2 * np.pi / n)
    pts = np.column_stack([d * np.cos(ang), d * np.sin(ang)])
    return idx, d, pts


def cluster_points(idx, d, pts, n_rays: int, max_gap_m: float = 1.6, max_ray_gap: int = 2) -> list[LidarCluster]:
    """Group hits that are angularly adjacent and spatially close (handles wrap-around)."""
    if len(idx) == 0:
        return []
    groups = [[0]]
    for k in range(1, len(idx)):
        adjacent = idx[k] - idx[k - 1] <= max_ray_gap
        close = np.linalg.norm(pts[k] - pts[k - 1]) <= max_gap_m
        if adjacent and close:
            groups[-1].append(k)
        else:
            groups.append([k])
    # merge across the 0/n wrap
    if len(groups) > 1:
        first, last = groups[0][0], groups[-1][-1]
        if (idx[first] + n_rays - idx[last]) <= max_ray_gap and np.linalg.norm(pts[first] - pts[last]) <= max_gap_m:
            groups[0] = groups.pop() + groups[0]
    return [LidarCluster(rays=idx[g], pts=pts[g], ranges=d[g]) for g in groups]
