"""Autopilot lane recovery for the Three.js simulator.

When the autopilot is engaged while the car is outside a mapped lane, crossed over lanes, facing the wrong way,
or at a large angle to its lane, this planner brings it back into a correct driving position without teleporting
or scripting the motion. It outputs ordinary {steer, throttleBrake, gear} actions, which go through the same
vehicle physics, collision detection and kerb checks as manual driving.

Perception only, no simulator ground truth:
  * static clearance: the 360-degree LiDAR returns of the current packet (vehicles, pedestrians, buildings, poles),
    minus the returns of tracked moving vehicles when planning (their future positions are predicted instead);
  * moving traffic and pedestrians: fused tracks (camera + LiDAR) with their estimated velocities;
  * road surface: the static map (lanes cover the carriageway; kerbs and footpaths are off-limits).

Planning (re-planned whenever a manoeuvre ends, traffic blocks it or the scene changes):
  1. Candidate goals: a point 7-25 m ahead on every nearby lane, with the lane's own driving direction, outside
     junction boxes. Facing the wrong way therefore usually means merging into an opposite-direction lane
     rather than U-turning.
  2. Forward merge: a cubic Bezier path from the current pose to the goal; feasible if its curvature is within
     the steering limit, the inflated footprint stays on the road, and no LiDAR return lies inside it.
  3. Otherwise a short reverse arc (with LiDAR rear clearance) followed by a forward merge.
  4. Otherwise one K-turn step (forward or reverse arc) that brings the car closest to a lane, then re-plan.
  5. Every manoeuvre (forward, reverse, K-turn step) is only started if no tracked moving object is predicted
     within 1.2 m of the car body while it follows the path, and the next ~4 s are re-checked every tick
     (0.8 m) while moving. Otherwise the car stops and waits for the gap.
  If nothing is feasible the car holds with the brake on and reports why, retrying every 2 s.
Execution uses pure pursuit at walking pace (forward 8 km/h, reverse 4.3 km/h). A per-tick LiDAR check of the next
metres of the swept path in the direction of travel brakes the car if anything appears (front and rear AEB).
"""
from __future__ import annotations

import math

import numpy as np

L_CAR, W_CAR = 4.24, 1.78
V_FWD, V_REV = 2.2, 1.2          # m/s manoeuvring speeds
ROAD_MARGIN = 0.30               # map lanes +- width/2 + margin (kerb lane edge 7.0 m + 0.3 < 7.5 m kerb)
LIDAR_MARGIN = 0.40              # clearance around the footprint for planning
TRACK_MARGIN = 0.22              # per-tick clearance check while moving (narrower: the car is already committed)
RANGE = 50.0


def _wrap(a):
    return (a + math.pi) % (2 * math.pi) - math.pi


def footprint_hits(poses: np.ndarray, pts: np.ndarray, margin, front: float = L_CAR / 2,
                   rear: float = L_CAR / 2) -> np.ndarray:
    """Per pose (N,3): any point (M,2) inside the car rectangle [-rear, front] x [-W/2, W/2] inflated by margin
    (scalar or per pose)."""
    if len(pts) == 0 or len(poses) == 0:
        return np.zeros(len(poses), bool)
    m = np.broadcast_to(np.asarray(margin, float), (len(poses),))[:, None]
    c, s = np.cos(poses[:, 2])[:, None], np.sin(poses[:, 2])[:, None]
    dx = pts[None, :, 0] - poses[:, 0:1]
    dy = pts[None, :, 1] - poses[:, 1:2]
    lx, ly = dx * c + dy * s, -dx * s + dy * c
    inside = (lx < front + m) & (lx > -rear - m) & (np.abs(ly) < W_CAR / 2 + m)
    return inside.any(axis=1)


def _arclen(poses: np.ndarray) -> np.ndarray:
    return np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(poses[:, :2], axis=0).T))])


def corners(poses: np.ndarray, grow: float = 0.0) -> np.ndarray:
    c, s = np.cos(poses[:, 2]), np.sin(poses[:, 2])
    out = []
    for a, b in ((1, 1), (1, -1), (-1, 1), (-1, -1)):
        fx, fy = a * (L_CAR / 2 + grow), b * (W_CAR / 2 + grow)
        out.append(np.stack([poses[:, 0] + c * fx - s * fy, poses[:, 1] + s * fx + c * fy], 1))
    return np.concatenate(out)


def bezier_path(p0, h0, p1, h1, k: float, step: float = 0.25) -> np.ndarray:
    """Cubic Bezier with tangent handles of length k; returns poses (N,3) with tangent headings."""
    p0, p1 = np.asarray(p0, float), np.asarray(p1, float)
    c1 = p0 + k * np.array([math.cos(h0), math.sin(h0)])
    c2 = p1 - k * np.array([math.cos(h1), math.sin(h1)])
    n = max(int(np.hypot(*(p1 - p0)) * 1.6 / step), 12)
    t = np.linspace(0, 1, n)[:, None]
    pts = (1 - t) ** 3 * p0 + 3 * (1 - t) ** 2 * t * c1 + 3 * (1 - t) * t ** 2 * c2 + t ** 3 * p1
    d = np.gradient(pts, axis=0)
    return np.column_stack([pts, np.arctan2(d[:, 1], d[:, 0])])


def path_curvature(poses: np.ndarray) -> np.ndarray:
    ds = np.hypot(*np.diff(poses[:, :2], axis=0).T)
    dh = np.array([_wrap(a) for a in np.diff(poses[:, 2])])
    return np.abs(dh) / np.maximum(ds, 1e-3)


def arc_poses(x, y, h, direction: int, curv: float, length: float, step: float = 0.25) -> np.ndarray:
    """Kinematic-bicycle arc (same model as the simulator: centre reference point)."""
    n = max(int(length / step), 1)
    out, px, py, ph = [], x, y, h
    for _ in range(n):
        ph += direction * step * curv
        px += direction * step * math.cos(ph)
        py += direction * step * math.sin(ph)
        out.append((px, py, ph))
    return np.array(out)


class RecoveryPlanner:
    START_LAT, START_HEAD = 2.5, 0.6          # beyond these (m, rad) the lane follower is not used
    DONE_LAT, DONE_HEAD = 0.55, 0.18

    def __init__(self, tmap, wheelbase: float, max_steer_rad: float):
        self.map, self.wb, self.max_steer = tmap, wheelbase, max_steer_rad
        self.kmax = math.tan(max_steer_rad) / wheelbase
        self.junctions = sorted({tuple(st["centre"]) for seg in tmap.segments.values() for st in seg.stops if "centre" in st})
        self.lanes = [ln for seg in tmap.segments.values() for ln in seg.lanes]
        self.reset()

    def reset(self):
        self.state, self.reason, self.target, self.plan = "idle", "", None, []
        self.seg_i, self.progress, self.t_start, self.t_wait, self.t_plan = 0, 0, None, None, -1e9
        self.k_steps, self.attempts = 0, 0
        self.gear = "D"

    @property
    def active(self) -> bool:
        return self.state not in ("idle", "done")

    # ------------------------------------------------------------------ trigger
    def needed(self, pos, h, ref_lane) -> bool:
        """True if the lane follower cannot take over from here (no lane, far off it, or large heading error)."""
        if ref_lane is None:
            return True
        s, lat = ref_lane.local_coordinates(pos)
        herr = abs(_wrap(h - ref_lane.heading_theta_at(min(max(s, 0.0), ref_lane.length))))
        return abs(lat) > self.START_LAT or herr > self.START_HEAD

    def recovered(self, pos, h):
        loc = self.map.locate(pos, h)
        if loc is None:
            return None
        seg, ln, s, lat = loc
        herr = abs(_wrap(h - ln.heading_theta_at(min(max(s, 0.0), ln.length))))
        return ln if abs(lat) < self.DONE_LAT and herr < self.DONE_HEAD else None

    # ------------------------------------------------------------------ helpers
    def _in_junction(self, p, margin=2.5):
        return any(abs(p[0] - cx) < 7.5 + margin and abs(p[1] - cy) < 7.5 + margin for cx, cy in self.junctions)

    def _enters_junction(self, poses) -> bool:
        """True if the car footprint centre enters a junction box it did not start in (recovery manoeuvres do not
        evaluate traffic signals, so they never drive into a junction; a car already inside one may leave it)."""
        if not self.junctions:
            return False
        j = np.asarray(self.junctions, float)
        inside = (np.abs(poses[:, None, 0] - j[None, :, 0]) < 7.5 + 1.0) & (np.abs(poses[:, None, 1] - j[None, :, 1]) < 7.5 + 1.0)
        start = inside[0]
        return bool((inside[:, ~start]).any())

    def _road_ok(self, poses):
        sl = _arclen(poses)
        near = sl < 1.0                     # the start may already be close to the kerb (the car can leave it)
        ok = True
        if near.any():
            ok = bool(self.map.on_road(corners(poses[near]), margin=0.5).all())
        if ok and (~near).any():
            ok = bool(self.map.on_road(corners(poses[~near]), margin=ROAD_MARGIN).all())
        return ok

    def _static_ok(self, poses, pts, margin=LIDAR_MARGIN, direction=1):
        """Road + LiDAR clearance. Only the leading half of the car gets the full margin, and the margin grows
        from 0.08 m at the start of the path, so a car parked close to something can still move away from it."""
        if not self._road_ok(poses) or self._enters_junction(poses):
            return False
        m = np.minimum(margin, 0.08 + 0.25 * _arclen(poses))
        front, rear = (L_CAR / 2, L_CAR / 2 - 0.3) if direction > 0 else (L_CAR / 2 - 0.3, L_CAR / 2)
        return not footprint_hits(poses, pts, m, front, rear).any()

    def _goals(self, pos, h):
        out = []
        for ln in self.lanes:
            s0, lat0 = ln.local_coordinates(pos)
            if s0 < -20 or s0 > ln.length + 5 or abs(lat0) > 14:
                continue
            for d in (7.0, 10.0, 14.0, 19.0, 25.0):
                st = max(s0, 0.0) + d
                if st > ln.length - 1.0:
                    continue
                p = np.asarray(ln.position(st, 0.0), float)
                th = float(ln.heading_theta_at(st))
                ahead = p + 6.0 * np.array([math.cos(th), math.sin(th)])
                if self._in_junction(p) or self._in_junction(ahead):   # >= 6 m to react to a signal ahead
                    continue
                out.append((ln, st, p, th))
        return out

    def _merge(self, x, y, h, goals, pts, prev_lane, budget: int = 60):
        """Best feasible forward Bezier merge from (x, y, h): (cost, poses, lane) or None.
        Goals are tried cheapest lower bound first; stops when no remaining goal can beat the best."""
        cands = []
        for ln, st, p, th in goals:
            dist = float(np.hypot(p[0] - x, p[1] - y))
            turn = abs(_wrap(th - h))
            if dist < 4.0 or turn > 2.2:                 # > 126 deg: needs a reversal first
                continue
            cands.append((dist + 6.0 * turn - (3.0 if ln is prev_lane else 0.0), dist, turn, ln, p, th))
        cands.sort(key=lambda q: q[0])
        best, tried = None, 0
        for lb, dist, turn, ln, p, th in cands:
            if best is not None and lb >= best[0]:
                break
            if tried >= budget:
                break
            for kf in (0.35, 0.5):
                poses = bezier_path((x, y), h, p, th, dist * kf)
                if path_curvature(poses).max() > self.kmax * 0.85:
                    continue
                cost = float(_arclen(poses)[-1]) + 6.0 * turn - (3.0 if ln is prev_lane else 0.0)
                if best is not None and cost >= best[0]:
                    continue
                tried += 1
                if not self._static_ok(poses, pts):
                    continue
                best = (cost, poses, ln)
        return best

    def _heuristic(self, x, y, h):
        best = 1e9
        for ln in self.lanes:
            s, lat = ln.local_coordinates((x, y))
            if s < -10 or s > ln.length + 5:
                continue
            herr = abs(_wrap(h - ln.heading_theta_at(min(max(s, 0.0), ln.length))))
            best = min(best, 0.35 * abs(lat) + 3.0 * herr)
        return best

    def _traffic_conflict(self, poses, objects, ego_xy, ego_h, ego_v, speed, tail: float = 3.0,
                          ignore_followers: int = 0, clearance: float = 1.2):
        """A tracked moving object predicted near the car's body while it follows `poses` (time-aware).
        Objects are LiDAR / camera points on the near face of a vehicle, so the test is the distance from the
        predicted point to the car rectangle, which is the real body-to-body gap; `clearance` covers the
        prediction error (traffic passing in the next lane, ~1.7 m away, is not a conflict)."""
        if not objects or len(poses) == 0:
            return None
        seg = np.hypot(*np.diff(poses[:, :2], axis=0).T)
        s_cum = np.concatenate([[0.0], np.cumsum(seg)])
        T = s_cum[-1] / speed + tail
        c, s = math.cos(ego_h), math.sin(ego_h)
        ts = np.arange(0.0, T + 1e-6, 0.25)
        k = np.minimum(np.searchsorted(s_cum, speed * ts), len(poses) - 1)
        px, py, ph = poses[k, 0], poses[k, 1], poses[k, 2]
        cph, sph = np.cos(ph), np.sin(ph)
        for o in objects:
            if o.get("x") is None or o.get("rel_vx") is None or o.get("unconfirmed"):
                continue
            ox, oy = o["x"], o["y"]
            wx, wy = ego_xy[0] + c * ox - s * oy, ego_xy[1] + s * ox + c * oy
            vx, vy = o["rel_vx"] + ego_v, o["rel_vy"]                     # ego-frame velocity over ground
            gvx, gvy = c * vx - s * vy, s * vx + c * vy
            sp = math.hypot(gvx, gvy)
            if sp < 0.6:
                continue                                                   # static: covered by the LiDAR check
            if ignore_followers:
                # once the car is committed to a manoeuvre, traffic behind it moving the same way follows it
                # (and yields to it), so it is not a reason to stop in the middle of the road
                ux, uy = ignore_followers * c, ignore_followers * s
                if (wx - ego_xy[0]) * ux + (wy - ego_xy[1]) * uy < -L_CAR / 2 and (gvx * ux + gvy * uy) / sp > 0.7:
                    continue
            # the body behind / ahead of the measured near point, along the direction of travel
            ext = float(np.clip(o.get("extent_m") or 4.0, 2.0, 12.0))
            for off in (-ext, -ext / 2, 0.0, ext / 2):
                bx, by = wx + off * gvx / sp, wy + off * gvy / sp
                qx, qy = bx + gvx * ts - px, by + gvy * ts - py            # object relative to the car pose at t
                lx, ly = qx * cph + qy * sph, -qx * sph + qy * cph
                dx = np.maximum(np.abs(lx) - L_CAR / 2, 0.0)
                dy = np.maximum(np.abs(ly) - W_CAR / 2, 0.0)
                if (np.hypot(dx, dy) < clearance).any():
                    return o.get("class") or "moving vehicle"
        return None

    @staticmethod
    def _static_points(pts, objects, x, y, h):
        """LiDAR returns for the static clearance check of a plan: returns that belong to a tracked moving
        vehicle (speed >= 1 m/s, within its measured cluster extent of its near point) are left to the
        time-aware traffic check, which predicts where that vehicle will be. The per-tick stop check while
        moving still uses every return."""
        if not len(pts) or not objects:
            return pts
        c, s = math.cos(h), math.sin(h)
        keep = np.ones(len(pts), bool)
        for o in objects:
            if o.get("x") is None or (o.get("speed_mps") or 0.0) < 1.0 or o.get("unconfirmed"):
                continue
            ext = o.get("extent_m")
            if ext is None:
                continue
            wx, wy = x + c * o["x"] - s * o["y"], y + s * o["x"] + c * o["y"]
            keep &= np.hypot(pts[:, 0] - wx, pts[:, 1] - wy) > min(float(ext), 13.0) + 0.3
        return pts[keep]

    # ------------------------------------------------------------------ planning
    def _plan(self, x, y, h, pts, objects, v, prev_lane, now):
        self.t_plan = now
        goals = self._goals((x, y), h)
        if not goals:
            return self._fail("no mapped lane within reach", now)
        m = self._merge(x, y, h, goals, pts, prev_lane)
        if m is not None:
            who = self._traffic_conflict(m[1], objects, (x, y), h, v, V_FWD)
            if who:
                self.state, self.reason, self.plan, self.t_wait = "waiting", f"waiting for {who} to pass", [], now
                return
            self._set_plan([(1, m[1])], m[2], "merging into lane")
            return
        # reverse arc then merge, else a single K-turn step that best improves the lane heuristic
        best, step_best = None, None
        h0 = self._heuristic(x, y, h)
        for direction in (-1, 1):
            for frac in (-1.0, -0.6, 0.0, 0.6, 1.0):
                # longer straight / gentle reverses make room for a merge before a junction or an obstacle
                for length in ((1.5, 3.0, 4.5, 8.0, 12.0) if direction < 0 and abs(frac) < 0.7 else (1.5, 3.0, 4.5)):
                    arc = arc_poses(x, y, h, direction, frac * self.kmax * 0.9, length)
                    if not self._static_ok(arc, pts, 0.3, direction):
                        continue
                    ex, ey, eh = arc[-1]
                    if direction < 0:
                        mm = self._merge(ex, ey, eh, goals, pts, prev_lane, budget=12)
                        if mm is not None:
                            cost = mm[0] + 2.0 * length + 6.0
                            if best is None or cost < best[0]:
                                best = (cost, arc, mm)
                    hv = self._heuristic(ex, ey, eh) + 0.05 * length + (0.3 if direction < 0 else 0.0)
                    if step_best is None or hv < step_best[0]:
                        step_best = (hv, direction, arc)
        if best is not None:
            who = self._traffic_conflict(best[1], objects, (x, y), h, v, V_REV, tail=1.5)
            if who:
                self.state, self.reason, self.plan, self.t_wait = "waiting", f"waiting for {who} to pass", [], now
                return
            self._set_plan([(-1, best[1]), (1, best[2][1])], best[2][2], "reversing to make room")
            return
        if step_best is not None and step_best[0] < h0 - 0.05 and self.k_steps < 14:
            who = self._traffic_conflict(step_best[2], objects, (x, y), h, v,
                                         V_REV if step_best[1] < 0 else V_FWD, tail=1.5)
            if who:
                self.state, self.reason, self.plan, self.t_wait = "waiting", f"waiting for {who} to pass", [], now
                return
            self.k_steps += 1
            self._set_plan([(step_best[1], step_best[2])], None,
                           f"manoeuvring ({'reverse' if step_best[1] < 0 else 'forward'} step {self.k_steps})")
            return
        if self._back_into_junction(x, y, h, goals, pts, objects, v, prev_lane, now):
            return
        self._fail("no safe recovery path (blocked by obstacles or kerbs)", now)

    def _set_plan(self, segments, lane, why):
        self.plan, self.target, self.seg_i, self.progress = segments, lane, 0, 0
        self.state, self.reason = "reverse" if segments[0][0] < 0 else "forward", why

    def _fail(self, why, now):
        self.state, self.reason, self.plan, self.t_wait = "failed", why, [], now

    junction_plan = None                      # the current plan, if it backs into a junction

    def _back_into_junction(self, x, y, h, goals, pts, objects, v, prev_lane, now) -> bool:
        """Last resort, e.g. nose to nose with queued traffic just past a junction: the only free road is the
        junction behind. Back into it by the shortest distance that allows a merge, if the LiDAR shows the way
        clear and no tracked vehicle is predicted to cross the whole manoeuvre (checked again every tick)."""
        for length in (3.0, 4.5, 6.0, 8.0, 10.0):
            best = None
            for frac in (0.0, -0.6, 0.6, -1.0, 1.0):
                arc = arc_poses(x, y, h, -1, frac * self.kmax * 0.9, length)
                m = np.minimum(0.3, 0.08 + 0.25 * _arclen(arc))
                if not self._road_ok(arc) or footprint_hits(arc, pts, m, L_CAR / 2 - 0.3, L_CAR / 2).any():
                    continue
                mm = self._merge(*arc[-1], goals, pts, prev_lane, budget=12)
                if mm is not None and (best is None or mm[0] < best[1][0]):
                    best = (arc, mm)
            if best is None:
                continue
            arc, mm = best
            who = self._crossing(np.vstack([arc, mm[1]]), objects, (x, y), h, v)
            if who:
                self.state, self.reason, self.plan, self.t_wait = "waiting", f"waiting for {who} to pass", [], now
                return True
            self._set_plan([(-1, arc), (1, mm[1])], mm[2], "reversing into the junction to make room")
            self.junction_plan, self.junction_start = self.plan, (x, y, h)
            return True
        return False

    def _crossing(self, poses, objects, ego_xy, ego_h, ego_v, speed: float = V_REV, tail: float = 2.0):
        """A moving vehicle whose predicted body comes within 1 m of the car body while it follows `poses`, with
        1 s of timing error either way. Tracks are points on the vehicle's near side, so its body is taken as the
        line from 2 m ahead of that point to 5 m behind it along its motion."""
        ts = np.arange(0.0, float(_arclen(poses)[-1]) / speed + tail, 0.25)
        q = poses[np.minimum(np.searchsorted(_arclen(poses), speed * ts), len(poses) - 1)]
        cq, sq, c, s = np.cos(q[:, 2])[:, None], np.sin(q[:, 2])[:, None], math.cos(ego_h), math.sin(ego_h)
        for o in objects or []:
            if o.get("x") is None or o.get("rel_vx") is None or o.get("unconfirmed"):
                continue
            vx, vy = o["rel_vx"] + ego_v, o["rel_vy"]
            sp = math.hypot(vx, vy)
            if sp < 0.6:
                continue
            g = np.array([c * vx - s * vy, s * vx + c * vy])
            p = np.array([ego_xy[0] + c * o["x"] - s * o["y"], ego_xy[1] + s * o["x"] + c * o["y"]])
            along = np.concatenate([np.arange(-5.0, 2.1, 0.5) + sp * e for e in (-1.0, 0.0, 1.0)])
            d = p[None, None] + g[None, None] * (ts[:, None, None] + along[None, :, None] / sp) - q[:, None, :2]
            lx, ly = d[..., 0] * cq + d[..., 1] * sq, -d[..., 0] * sq + d[..., 1] * cq
            if ((np.abs(lx) < L_CAR / 2 + 1.0) & (np.abs(ly) < W_CAR / 2 + 1.0)).any():
                return o.get("class") or "moving vehicle"
        return None

    # ------------------------------------------------------------------ control
    def step(self, now: float, x: float, y: float, h: float, v: float, gear: str, lidar: np.ndarray,
             objects: list, prev_lane) -> tuple[dict, dict]:
        """One control tick. v is signed (negative while reversing). Returns (action, status)."""
        if self.t_start is None:
            self.t_start = now
        a = np.arange(len(lidar)) * 2 * math.pi / len(lidar)
        hit = lidar < 0.999
        r = lidar[hit] * RANGE
        lx, ly = r * np.cos(a[hit]), r * np.sin(a[hit])
        c, s = math.cos(h), math.sin(h)
        pts = np.column_stack([x + c * lx - s * ly, y + s * lx + c * ly])

        done_lane = self.recovered((x, y), h) if abs(v) < 4 else None
        if done_lane is not None and (not self.plan or self.plan[self.seg_i][0] > 0):
            self.state, self.reason, self.target = "done", "back in lane", done_lane
            return {"steer": 0.0, "throttleBrake": 0.0, "gear": "D"}, self.status()

        hold = {"steer": 0.0, "throttleBrake": -0.6, "gear": gear if gear in ("D", "R") else "D"}
        if abs(v) > 2.6 and self.state in ("idle", "planning"):          # slow to manoeuvring speed first
            self.state, self.reason = "planning", "slowing down"
            return {**hold, "throttleBrake": -0.45}, self.status()
        retry = 1.0 if self.state == "waiting" else 2.0                 # traffic gaps open quickly
        if self.state in ("idle", "planning") or (self.state in ("waiting", "failed") and now - self.t_wait > retry):
            if abs(v) > 0.3:
                return hold, self.status()
            self._plan(x, y, h, self._static_points(pts, objects, x, y, h), objects, v, prev_lane, now)
        if not self.plan:
            return hold, self.status()

        direction, poses = self.plan[self.seg_i]
        want_gear = "R" if direction < 0 else "D"
        if gear != want_gear:                                            # shift only at standstill
            return {**hold, "gear": want_gear if abs(v) < 0.3 else gear}, self.status()
        # progress along the segment (monotone)
        lo = self.progress
        d = np.hypot(poses[lo:, 0] - x, poses[lo:, 1] - y)
        self.progress = lo + int(np.argmin(d[: max(int(4.0 / 0.25), 2)]))
        remaining = (len(poses) - 1 - self.progress) * 0.25
        if self.plan is self.junction_plan and direction < 0:              # crossing traffic while backing up
            who = self._crossing(poses[self.progress:], objects, (x, y), h, v, max(abs(v), 0.5))
            if who:                                                        # drive forward again, out of its way
                back = np.vstack([poses[: self.progress + 1][::-1], self.junction_start])
                self._set_plan([(1, back)], None, f"clearing the junction for {who}")
                return {**hold, "throttleBrake": -1.0}, self.status()
        # per-tick safety: LiDAR inside the next metres of the swept path, plus moving objects about to cut in
        speed = abs(v)
        look = max(1.2, speed * 0.4 + speed * speed / 4.0 + 0.9)      # 0.4 s link / perception latency
        nxt = poses[self.progress: self.progress + int(look / 0.25) + 1]
        ext = (L_CAR / 2, 0.0) if direction > 0 else (0.0, L_CAR / 2)      # leading half of the car only
        m = np.minimum(TRACK_MARGIN, 0.05 + 0.2 * _arclen(nxt)) if len(nxt) else TRACK_MARGIN
        if len(nxt) and footprint_hits(nxt, pts, m, *ext).any():
            self.state, self.reason, self.plan, self.t_wait = "waiting", (
                "obstacle behind" if direction < 0 else "obstacle ahead") + ": stopped, re-planning", [], now
            return {**hold, "throttleBrake": -1.0}, self.status()
        # moving traffic: the whole segment before it starts (and the next segment start after a gear change),
        # then the next ~4 s of the path every tick (traffic that appears mid-manoeuvre)
        vref = V_REV if direction < 0 else V_FWD
        if self.progress < 4:
            who = self._traffic_conflict(poses[self.progress:], objects, (x, y), h, v, vref,
                                         tail=3.0 if direction > 0 else 1.5)
        else:
            who = self._traffic_conflict(poses[self.progress: self.progress + int(vref * 4.0 / 0.25) + 1],
                                         objects, (x, y), h, v, max(speed, 0.5), tail=0.5,
                                         ignore_followers=direction, clearance=0.8)
        if who:
            self.state, self.reason, self.plan, self.t_wait = "waiting", f"waiting for {who} to pass", [], now
            return {**hold, "throttleBrake": -1.0}, self.status()
        if remaining < 0.35:
            if speed > 0.2:
                return {**hold, "throttleBrake": -0.8}, self.status()
            if self.seg_i + 1 < len(self.plan):
                self.seg_i, self.progress = self.seg_i + 1, 0
                self.state = "reverse" if self.plan[self.seg_i][0] < 0 else "forward"
                self.reason = "reversing" if self.state == "reverse" else "merging into lane"
            else:
                self.plan, self.state = [], "planning"
            return {**hold, "gear": want_gear}, self.status()
        # pure pursuit (same formula forward and reverse: curvature of the circle through the target point)
        ld = 2.6 if direction > 0 else 1.8
        k = min(self.progress + int(ld / 0.25), len(poses) - 1)
        tx, ty = poses[k, 0], poses[k, 1]
        if k == len(poses) - 1:                                          # extend beyond the end along its heading
            ext = ld - remaining
            tx, ty = tx + direction * ext * math.cos(poses[k, 2]), ty + direction * ext * math.sin(poses[k, 2])
        ex, ey = tx - x, ty - y
        fx, fy = c * ex + s * ey, -s * ex + c * ey
        curv = 2.0 * fy / max(fx * fx + fy * fy, 0.25)
        steer = float(np.clip(math.atan(curv * self.wb) / self.max_steer, -1, 1))
        vmax = V_REV if direction < 0 else V_FWD
        v_t = min(vmax, math.sqrt(2 * 0.7 * max(remaining - 0.3, 0.0)) + 0.25)
        tb = float(np.clip(0.6 * (v_t - speed), -1.0, 0.55))
        return {"steer": steer, "throttleBrake": tb, "gear": want_gear}, self.status()

    def status(self) -> dict:
        return {"active": self.active, "state": self.state, "reason": self.reason,
                "target_lane": getattr(self.target, "id", None) if self.target is not None else None,
                "segments": len(self.plan), "segment": self.seg_i, "k_steps": self.k_steps}
