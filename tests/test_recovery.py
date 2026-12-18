"""Lane-recovery planner (avsim/control/recovery.py) in closed loop on the 3 x 3 grid map.

The test car uses the same kinematic bicycle, steering-rate limit, gear rules (D forward only, R backward only,
shift at standstill) and kerb / obstacle collision rules as the browser simulator. LiDAR is synthetic: 720 ray
casts against the obstacle boxes, so the planner sees only what a scan would show."""
import math

import numpy as np
import pytest

from avsim.control.recovery import L_CAR, W_CAR, RecoveryPlanner, corners
from avsim.sim.threejs_map import ThreeMap
from test_threejs_map import _grid_map

WB, MAX_STEER = 2.64, 0.61
HALF, ROADS, EXT = 7.5, (-120.0, 0.0, 120.0), 240.0


def on_road(x, y):
    return any((abs(y - c) <= HALF and abs(x) <= EXT) or (abs(x - c) <= HALF and abs(y) <= EXT) for c in ROADS)


def lidar_scan(x, y, h, boxes, n=720, rng=50.0):
    out = np.ones(n)
    for i in range(n):
        a = h + i * 2 * math.pi / n
        dx, dy = math.cos(a), math.sin(a)
        best = rng
        for (bx, by, bh, hl, hw) in boxes:
            c, s = math.cos(bh), math.sin(bh)
            ox, oy = x - bx, y - by
            px, py = ox * c + oy * s, -ox * s + oy * c                 # ray origin / direction in box frame
            ux, uy = dx * c + dy * s, -dx * s + dy * c
            t0, t1 = -1e9, 1e9
            ok = True
            for p, u, e in ((px, ux, hl), (py, uy, hw)):
                if abs(u) < 1e-9:
                    if abs(p) > e:
                        ok = False
                    continue
                ta, tb = (-e - p) / u, (e - p) / u
                t0, t1 = max(t0, min(ta, tb)), min(t1, max(ta, tb))
            if ok and t1 >= max(t0, 0) and 0 < t0 < best:
                best = t0
        out[i] = best / rng
    return out


def obb_overlap(a, b):
    (ax, ay, ah, ahl, ahw), (bx, by, bh, bhl, bhw) = a, b
    for th in (ah, ah + math.pi / 2, bh, bh + math.pi / 2):
        ux, uy = math.cos(th), math.sin(th)
        ra = ahl * abs(math.cos(ah) * ux + math.sin(ah) * uy) + ahw * abs(-math.sin(ah) * ux + math.cos(ah) * uy)
        rb = bhl * abs(math.cos(bh) * ux + math.sin(bh) * uy) + bhw * abs(-math.sin(bh) * ux + math.cos(bh) * uy)
        if abs((bx - ax) * ux + (by - ay) * uy) > ra + rb:
            return False
    return True


def perceived(x, y, h, v, movers, t):
    """Tracks as fusion reports them: nearest point of each moving vehicle in the ego frame, ego-relative
    velocity (no identities or full boxes)."""
    out, c, s = [], math.cos(h), math.sin(h)
    for (x0, y0, bh, sp, hl, hw) in movers:
        bx, by = x0 + math.cos(bh) * sp * t, y0 + math.sin(bh) * sp * t
        cb, sb = math.cos(bh), math.sin(bh)
        lx, ly = (x - bx) * cb + (y - by) * sb, -(x - bx) * sb + (y - by) * cb
        lx, ly = max(-hl, min(hl, lx)), max(-hw, min(hw, ly))            # nearest point of the box to the ego
        nx, ny = bx + lx * cb - ly * sb, by + lx * sb + ly * cb
        if math.hypot(nx - x, ny - y) > 50:
            continue
        ex, ey = (nx - x) * c + (ny - y) * s, -(nx - x) * s + (ny - y) * c
        gvx, gvy = math.cos(bh) * sp, math.sin(bh) * sp
        rvx, rvy = gvx * c + gvy * s - v, -gvx * s + gvy * c
        out.append({"x": ex, "y": ey, "rel_vx": rvx, "rel_vy": rvy, "class": "car", "speed_mps": sp,
                    "extent_m": 2 * hl})
    return out


def run(x, y, h, boxes=(), t_max=60.0, dt=0.05, movers=()):
    """movers: (x0, y0, heading, speed, half_length, half_width) vehicles driving straight at constant speed
    that never yield (worst case: the planner alone must keep clear of them)."""
    m = ThreeMap(_grid_map())
    rp = RecoveryPlanner(m, WB, MAX_STEER)
    v, steer, gear, t, hits, states = 0.0, 0.0, "D", 0.0, [], []
    lid = None
    static = list(boxes)
    for k in range(int(t_max / dt)):
        boxes = static + [(x0 + math.cos(bh) * sp * t, y0 + math.sin(bh) * sp * t, bh, hl, hw)
                          for (x0, y0, bh, sp, hl, hw) in movers]
        if movers and any(obb_overlap((x, y, h, L_CAR / 2, W_CAR / 2), b) for b in boxes[len(static):]):
            hits.append(("struck by traffic", round(t, 2)))
            return rp, states, hits, (x, y, h)
        if k % 2 == 0:                                                  # 10 Hz perception / control
            lid = lidar_scan(x, y, h, boxes)
            act, st = rp.step(t, x, y, h, v, gear, lid, perceived(x, y, h, v, movers, t), None)
            if not states or states[-1] != st["state"]:
                states.append(st["state"])
            if st["state"] == "done":
                return rp, states, hits, (x, y, h)
        if act["gear"] != gear and abs(v) < 0.3:
            gear, v = act["gear"], 0.0
        tgt = max(-1, min(1, act["steer"])) * MAX_STEER
        steer += max(-1.6 * dt, min(1.6 * dt, (tgt - steer) * min(1, dt * 9)))
        tb = act["throttleBrake"]
        sgn = -1 if gear == "R" else 1
        drive = sgn * tb * (2.2 if gear == "R" else 3.4) if tb > 0 else 0.0
        brake = -tb * 9.0 if tb < 0 else 0.0
        acc = drive - math.copysign(brake + 0.12, v) if abs(v) > 1e-6 else drive
        v = v + acc * dt
        v = min(0.0, v) if gear == "R" else max(0.0, v)
        nh = h + v * math.tan(steer) / WB * dt
        nx, ny = x + math.cos(nh) * v * dt, y + math.sin(nh) * v * dt
        pose = np.array([[nx, ny, nh]])
        if not all(on_road(cx, cy) for cx, cy in corners(pose)):
            hits.append(("kerb", t)); v = 0.0
        elif any(obb_overlap((nx, ny, nh, L_CAR / 2, W_CAR / 2), b) for b in boxes):
            hits.append(("vehicle", t)); v = 0.0
        else:
            x, y, h = nx, ny, nh
        t += dt
    return rp, states, hits, (x, y, h)


# EW0 road: eastbound lanes (heading 0) at y = +1.75 / +5.25 (inner / kerb), westbound at y = -1.75 / -5.25
@pytest.mark.parametrize("name,x,y,h", [
    ("off-centre and angled", -60.0, 3.0, 0.5),
    ("facing the wrong way in an eastbound lane", -60.0, 5.25, math.pi),
    ("perpendicular across the road", -60.0, 0.0, math.pi / 2),
    ("diagonal near the kerb", -60.0, -5.0, -2.4),
])
def test_recovers_from_bad_poses_without_collision(name, x, y, h):
    rp, states, hits, (fx, fy, fh) = run(x, y, h)
    assert not hits, (name, hits, states)
    assert rp.state == "done", (name, states, rp.reason)
    loc = rp.map.locate((fx, fy), fh)
    assert loc is not None and abs(loc[3]) < 0.6, (name, loc)


def test_reverses_away_from_a_vehicle_in_front():
    # car nose 1.0 m from a stopped car, angled across the lane: must reverse (rear clear) then merge
    boxes = [(-60.0 + 2.12 + 1.0 + 2.3, 3.5, 0.0, 2.3, 0.95)]
    rp, states, hits, _ = run(-60.0, 3.5, 0.9, boxes)
    assert not hits, (hits, states)
    assert "reverse" in states and rp.state == "done", (states, rp.reason)


def test_boxed_in_car_stops_and_reports():
    boxes = [(-60.0 + 3.0, 3.5, 0.0, 0.6, 3.0), (-60.0 - 3.0, 3.5, 0.0, 0.6, 3.0), (-60.0, 3.5 + 2.1, 0.0, 3.5, 0.5),
             (-60.0, 3.5 - 2.1, 0.0, 3.5, 0.5)]
    rp, states, hits, (x, y, h) = run(-60.0, 3.5, 0.0, boxes, t_max=8.0)
    assert not hits
    assert rp.state == "failed" and "no safe recovery path" in rp.reason
    assert abs(x + 60.0) < 0.3


def test_recovery_path_never_enters_a_junction():
    # facing the wrong way 15 m before the x = -120 junction: must merge on this road, not through the junction
    rp, states, hits, (x, y, h) = run(-105.0, 5.25, math.pi)
    assert not hits and rp.state == "done", (states, rp.reason)
    assert rp.target.id.startswith("EW0") and x > -120 + 8.5, (rp.target.id, x)


def test_recovery_keeps_clear_of_moving_traffic():
    # across the road between two kerb-lane streams of traffic that do not yield (9 m/s, 22 m apart): the car must
    # only pull into a lane when the predicted gap is clear, and never be hit or hit anything
    movers = [(-60.0 + 25.0 + 22.0 * i, -5.25, math.pi, 9.0, 2.3, 0.95) for i in range(6)] + \
             [(-60.0 - 25.0 - 22.0 * i, 5.25, 0.0, 9.0, 2.3, 0.95) for i in range(6)]
    rp, states, hits, (x, y, h) = run(-60.0, 0.0, math.pi / 2, movers=movers, t_max=40.0)
    assert not hits, (hits, states, rp.reason)
    assert rp.state == "done", (states, rp.reason)


def test_merges_into_a_gap_in_a_dense_stream():
    # facing the wrong way in the eastbound inner lane; the westbound inner lane beside it carries a non-yielding
    # stream (8 m/s, a vehicle every 30 m). Moving vehicles must not count as static walls: the car waits for a
    # predicted gap and merges without contact
    movers = [(-60.0 + 20.0 + 30.0 * i, -1.75, math.pi, 8.0, 2.3, 0.95) for i in range(10)]
    rp, states, hits, (x, y, h) = run(-60.0, 1.75, math.pi, movers=movers, t_max=60.0)
    assert not hits, (hits, states, rp.reason)
    assert rp.state == "done", (states, rp.reason)
