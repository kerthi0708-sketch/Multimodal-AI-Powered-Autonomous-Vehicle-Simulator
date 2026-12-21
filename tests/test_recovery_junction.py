"""Lane recovery when the only free road is the junction behind the car (nose to nose with traffic queued at its
stop line). Closed loop like test_recovery.py, plus moving vehicles with the tracks fusion would report."""
import math

import numpy as np
import pytest

from avsim.control.recovery import L_CAR, W_CAR, RecoveryPlanner, corners
from avsim.sim.threejs_map import ThreeMap
from test_recovery import MAX_STEER, WB, obb_overlap, on_road
from test_side_lane import BUS, CAR, scan
from test_threejs_map import _grid_map

TRUCK = (7.6, 2.4, 3.0)


def queue(front):
    """Westbound traffic waiting in both lanes, the first bumper at x = front (EW0 road, junction at x = 0)."""
    return [(front + 5.6, -1.75, math.pi, BUS), (front + 5.0, -5.25, math.pi, TRUCK),
            (front + 17.5, -1.75, math.pi, CAR), (front + 15.0, -5.25, math.pi, CAR)]


def run(x, y, h, parked, movers=(), t_max=40.0, dt=0.05, planner=RecoveryPlanner):
    """movers: (x, y, heading, size, speed). Returns planner, states, hits, rows of (t, x, v, state, reason)."""
    rp = planner(ThreeMap(_grid_map()), WB, MAX_STEER)
    v, steer, gear, hits, states, rows = 0.0, 0.0, "D", [], [], []
    for k in range(int(t_max / dt)):
        t = k * dt
        mv = [(mx + math.cos(mh) * s * t, my + math.sin(mh) * s * t, mh, size, s) for mx, my, mh, size, s in movers]
        if k % 2 == 0:
            objs = []
            for mx, my, mh, size, s in mv:
                c, sn = math.cos(mh), math.sin(mh)                        # point of its body nearest to the car
                fx = np.clip((x - mx) * c + (y - my) * sn, -size[0] / 2, size[0] / 2)
                fy = np.clip(-(x - mx) * sn + (y - my) * c, -size[1] / 2, size[1] / 2)
                dx, dy, c, sn = mx + fx * c - fy * sn - x, my + fx * sn + fy * c - y, math.cos(h), math.sin(h)
                ox, oy = dx * c + dy * sn, -dx * sn + dy * c
                if math.hypot(ox, oy) < 48:
                    objs.append({"x": ox, "y": oy, "rel_vx": s * math.cos(mh - h) - v, "rel_vy": s * math.sin(mh - h),
                                 "speed_mps": s, "extent_m": size[0], "class": "car"})
            act, st = rp.step(t, x, y, h, v, gear, scan(x, y, h, list(parked) + [m[:4] for m in mv]), objs, None)
            if not states or states[-1] != st["state"]:
                states.append(st["state"])
            rows.append((t, x, v, st["state"], st["reason"]))
            if st["state"] == "done":
                break
        if act["gear"] != gear and abs(v) < 0.3:
            gear, v = act["gear"], 0.0
        steer += max(-1.6 * dt, min(1.6 * dt, (max(-1, min(1, act["steer"])) * MAX_STEER - steer) * min(1, dt * 9)))
        tb, sgn = act["throttleBrake"], -1 if gear == "R" else 1
        drive = sgn * tb * (2.2 if gear == "R" else 3.4) if tb > 0 else 0.0
        v += (drive - math.copysign((-tb * 9.0 if tb < 0 else 0.0) + 0.12, v) if abs(v) > 1e-6 else drive) * dt
        v = min(0.0, v) if gear == "R" else max(0.0, v)
        nh = h + v * math.tan(steer) / WB * dt
        nx, ny = x + math.cos(nh) * v * dt, y + math.sin(nh) * v * dt
        me = (nx, ny, nh, L_CAR / 2, W_CAR / 2)
        if not all(on_road(cx, cy) for cx, cy in corners(np.array([[nx, ny, nh]]))):
            hits.append(("kerb", t)); v = 0.0
        elif any(obb_overlap(me, (b[0], b[1], b[2], b[3][0] / 2, b[3][1] / 2)) for b in list(parked) + mv):
            hits.append(("vehicle", t)); v = 0.0
        else:
            x, y, h = nx, ny, nh
    return rp, states, hits, rows


@pytest.mark.parametrize("x,y,h", [(10.0, -4.0, 0.0), (10.0, -4.0, 0.1), (10.0, -4.6, 0.0), (9.5, -2.5, -0.1)])
def test_backs_into_the_empty_junction_and_returns_to_its_lane(x, y, h):
    rp, states, hits, rows = run(x, y, h, queue(x + 4.5))
    assert not hits, (hits, states)
    assert rp.state == "done" and "reverse" in states, (states, rp.reason)
    assert rp.target.heading_theta_at(0) == pytest.approx(0.0) and min(r[1] for r in rows) > x - 10.5


def test_waits_for_crossing_traffic_before_backing_into_the_junction():
    crossing = [(5.25, 22.0, -math.pi / 2, CAR, 7.0), (5.25, 40.0, -math.pi / 2, CAR, 7.0)]      # at the car's rear after 4 s / 6 s
    rp, states, hits, rows = run(10.0, -4.0, 0.0, queue(14.5), crossing)
    assert not hits, (hits, states)
    assert states[0] == "waiting" and rp.state == "done", (states, rp.reason)
    assert next(r[0] for r in rows if r[2] < -0.2) > 5.5                                            # both have passed


@pytest.mark.parametrize("speed", [6.0, 9.0, 12.0])
@pytest.mark.parametrize("lane,sign", [(5.25, -1), (1.75, -1), (-1.75, 1), (-5.25, 1)])
@pytest.mark.parametrize("delay", [0.0, 1.0, 2.0, 3.0])
def test_is_never_hit_by_traffic_that_does_not_brake(speed, lane, sign, delay):
    # comes into sensor range at a different moment of the manoeuvre; a real driver would also brake
    late = [(lane, -sign * (48.0 + speed * delay), sign * math.pi / 2, CAR, speed)]
    rp, states, hits, rows = run(10.0, -4.0, 0.0, queue(14.5), late)
    assert not hits, (hits[:2], states)
    assert rp.state == "done", (states, rp.reason)


def test_stays_put_when_the_junction_behind_is_blocked():
    rp, states, hits, rows = run(10.0, -4.0, 0.0, queue(14.5) + [(5.0, -3.5, math.pi / 2, BUS)], t_max=8.0)
    assert not hits and rp.state == "failed" and abs(rows[-1][1] - 10.0) < 0.3
