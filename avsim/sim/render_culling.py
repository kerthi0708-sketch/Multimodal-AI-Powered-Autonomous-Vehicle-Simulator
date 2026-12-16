"""RENDER-ONLY distance culling of traffic vehicle models.

MetaDrive spawns every trigger-mode traffic vehicle at episode start (about 60
on a 5-block map). Each has about 23 draw calls, giving about 2,800 draw calls
per frame, CPU-bound in Panda3D. Not drawing vehicles beyond `radius` metres
halved the frame time (61 -> 30 ms, map SCrCX, density 0.3, Phase 2 report).

This touches only visibility. Physics, LiDAR ray casts and traffic behaviour are
unchanged, and nothing is returned to the driving stack. It is the single
documented exception in tests/test_no_ground_truth_leak.py.
"""
from __future__ import annotations

import numpy as np


def cull_distant_traffic(engine, ego, radius: float = 120.0) -> int:
    """Hide traffic models farther than `radius` from the ego; returns the number drawn."""
    ego_xy = np.asarray(ego.position, dtype=float)
    drawn = 0
    for v in engine.traffic_manager.vehicles:
        if v is ego:
            continue
        d = v.position
        far = (d[0] - ego_xy[0]) ** 2 + (d[1] - ego_xy[1]) ** 2 > radius * radius
        if far:
            if not v.origin.isHidden():
                v.origin.hide()
        else:
            if v.origin.isHidden():
                v.origin.show()
            drawn += 1
    return drawn
