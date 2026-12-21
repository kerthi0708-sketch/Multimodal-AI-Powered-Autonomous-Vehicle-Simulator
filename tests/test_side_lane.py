"""Vehicles that stay in the next lane must not brake the autopilot; vehicles in the car's own path still must.

The real fusion and decision code runs on synthetic 720-ray LiDAR scans and projected camera boxes of moving
vehicles (no detector, no ground truth inside the pipeline), in the innermost lane next to oncoming traffic."""
import math

import numpy as np
import pytest

from avsim.control.decision import DecisionEngine, DecisionParams
from avsim.fusion.camera_model import CameraModel
from avsim.fusion.path import planned_lane_path, point_to_path, points_lateral
from avsim.fusion.scene import IN_PATH
from avsim.server import threejs_bridge as tb
from avsim.sim.lanes import LaneGeometry
from avsim.sim.threejs_map import EgoAgent, Navigation, ThreeMap
from test_threejs_map import _grid_map

CAM = CameraModel(960, 540, 60.0, math.degrees(2 * math.atan(math.tan(math.radians(30)) * 540 / 960)), 1.32, 0.45)
BUS, CAR = (11.2, 2.55, 3.15), (4.45, 1.74, 1.48)                # length, width, height (traffic fleet)
EGO_LANE, KERB_LANE, ONCOMING = 1.75, 5.25, -1.75                # y of the lane centres, road along x


def scan(x, y, h, boxes, n=720, rng=50.0):
    a = h + np.arange(n) * 2 * math.pi / n
    best = np.full(n, rng)
    for bx, by, bh, (L, W, _) in boxes:
        c, s = math.cos(bh), math.sin(bh)
        o = ((x - bx) * c + (y - by) * s, -(x - bx) * s + (y - by) * c)
        d = (np.cos(a) * c + np.sin(a) * s, -np.cos(a) * s + np.sin(a) * c)
        t0, t1 = np.full(n, -1e9), np.full(n, 1e9)
        for p, u, e in zip(o, d, (L / 2, W / 2)):
            u = np.where(np.abs(u) < 1e-9, 1e-9, u)
            ta, tb_ = (-e - p) / u, (e - p) / u
            t0, t1 = np.maximum(t0, np.minimum(ta, tb_)), np.minimum(t1, np.maximum(ta, tb_))
        best = np.where((t1 >= t0) & (t0 > 0) & (t0 < best), t0, best)
    return best / rng


def detection(x, y, h, box, tid):
    bx, by, bh, (L, W, H) = box
    c, s = math.cos(bh), math.sin(bh)
    p = np.array([[bx + c * a * L / 2 - s * b * W / 2, by + s * a * L / 2 + c * b * W / 2, z]
                  for a in (-1, 1) for b in (-1, 1) for z in (0.0, H)])
    dx, dy = p[:, 0] - x, p[:, 1] - y
    uv = CAM.project_ego(np.column_stack([dx * math.cos(h) + dy * math.sin(h), -dx * math.sin(h) + dy * math.cos(h), p[:, 2]]))
    if np.isnan(uv).any():
        return None
    x1, x2 = np.clip([uv[:, 0].min(), uv[:, 0].max()], 0, 960)
    y1, y2 = np.clip([uv[:, 1].min(), uv[:, 1].max()], 0, 540)
    if x2 - x1 < 12:
        return None
    return {"class": "bus" if L > 6 else "car", "category": "VEHICLE", "confidence": 0.7, "track_id": tid, "bbox": [x1, y1, x2, y2]}


def drive(vehicles, v=8.0, off=0.0, head=0.0, camera=True, seconds=8.0, dt=0.1):
    """Ego at constant speed (open loop). vehicles: (x, y, heading, size, vx, vy). Returns one row per tick."""
    s = tb.ThreeJsAISession.__new__(tb.ThreeJsAISession)          # the session's own fusion + decision settings
    s.map = ThreeMap(_grid_map())
    s.fusion, s.decision = tb.make_fusion(), tb.make_decision(40.0)
    rows = []
    for k in range(int(seconds / dt)):
        t = k * dt
        x, y = -100 + v * t, EGO_LANE + off
        boxes = [(bx + vx * t, by + vy * t, bh, size) for bx, by, bh, size, vx, vy in vehicles]
        cloud = scan(x, y, head, boxes)
        dets = [d for i, b in enumerate(boxes) if camera and (d := detection(x, y, head, b, i + 1))]
        seg, lane, _, _ = s.map.locate((x, y), head)
        agent = EgoAgent(x, -y, head, v, Navigation(seg, lane), 35, 2.64)
        lg = LaneGeometry(agent)
        path = planned_lane_path(lg, max(20.0, v * 3.0))
        scene = tb._confirm_camera_only(s.fusion.update(dets, s._lidar_roi(cloud, x, -y, head), CAM, lg, v, path, t), cloud, CAM)
        (_, thr), dbg = s.decision.act(agent, lg, scene, path, cloud, 0.05, dt)
        gaps = [bx - size[0] / 2 - x - 2.12 for bx, _, _, size in boxes]
        rows.append({"t": t, "cut": any(o["cut_in"] for o in scene["objects"]), "reason": dbg["reason"], "aeb": dbg["aeb"], "src": dbg["aeb_source"], "thr": thr, "gap": gaps[0] if gaps else None,
                     "in_path": [o for o in scene["objects"] if o["zone"] == IN_PATH and o["x"] > 0]})
    return rows


@pytest.mark.parametrize("camera", [True, False])
@pytest.mark.parametrize("size", [BUS, (7.6, 2.4, 3.0), CAR])
@pytest.mark.parametrize("wander", [-0.3, 0.0, 0.3])            # the simulator's traffic uses up to 0.15 m
def test_traffic_that_keeps_its_lane_is_not_a_hazard(camera, size, wander):
    for v in (2.0, 8.0, 11.0):
        for vehicle in ((-100 + (v + 8) * 4, ONCOMING + wander, math.pi, size, -8, 0),
                        (-92 + max(v - 2.5, 0) * 4, KERB_LANE + wander, 0.0, size, 2.5, 0)):
            rows = drive([vehicle], v=v, camera=camera, seconds=6)
            assert not any(r["aeb"] or r["in_path"] or r["cut"] for r in rows)
            # vru_near_path: pedestrian caution (20 km/h cap) for small slow LiDAR fragments, deliberately kept
            assert {r["reason"] for r in rows} <= {"set_speed", "vru_near_path"}


def test_points_lateral_equals_point_to_path():
    rng = np.random.default_rng(1)
    a = np.linspace(0, 1.5, 20)
    for path in (np.column_stack([np.arange(0, 22, 2.0), np.zeros(11)]), np.column_stack([30 * np.sin(a), 30 * (1 - np.cos(a))])):
        pts = rng.uniform([-10, -15], [40, 25], (300, 2))
        assert np.allclose(points_lateral(path, pts), [point_to_path(path, p)[1] for p in pts])


@pytest.mark.parametrize("camera", [True, False])
@pytest.mark.parametrize("across", [0.0, 1.0, 1.75])            # fully in the lane ... half across the lane line
def test_vehicle_in_the_path_still_triggers_emergency_braking(camera, across):
    rows = drive([(-50, EGO_LANE + across, 0.0, CAR, 0, 0)], camera=camera)
    first = next(r for r in rows if r["aeb"])
    assert first["gap"] > 12.0 and first["thr"] == -1.0           # 8 m/s needs about 6 m at 5 m/s^2


@pytest.mark.parametrize("camera", [True, False])
@pytest.mark.parametrize("vy", [-0.8, -1.2, -2.0])
def test_real_cut_in_is_answered_before_it_is_in_front(camera, vy):
    rows = drive([(-78, KERB_LANE, math.atan2(vy, 6), CAR, 6, vy)], camera=camera, seconds=5)
    react = next(r["t"] for r in rows if r["reason"] in ("cut_in", "lead"))
    assert react <= (KERB_LANE - CAR[1] / 2 - EGO_LANE - 0.95) / -vy      # before its edge reaches the car's side line
