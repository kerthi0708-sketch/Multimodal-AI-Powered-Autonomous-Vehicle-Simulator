"""Junction turns for the Three.js autopilot (basic, safety-first).

A turn request ("left" / "right") selects the next signalised junction ahead that can still be reached
comfortably, and builds a temporary *route lane* with MetaDrive's lane API (PolyLane): the current lane,
an optional lane change into the lane the turn starts from, a circular arc through the junction and the
exit lane to its end. The existing DecisionEngine steers along it exactly as on any other lane (pure
pursuit), limits speed by the path curvature, and keeps ACC / AEB / signal stops on the route path.

Keep-left geometry (India):
- LEFT turn (near side): kerb lane -> inner lane of the cross road, radius 6 m (clears the kerb corner).
- RIGHT turn (across oncoming traffic): inner lane -> inner lane of the cross road, radius 9.25 m.

Safety rules (all from PERCEIVED objects + the static HD map; never simulator ground truth):
- Lane change only when no perceived object occupies the target lane from 12 m behind to 20 m ahead;
  if no gap appears before the junction the turn is rejected and the car continues straight.
- Right turns yield at the junction entry while a perceived vehicle approaches in the oncoming lanes
  (time-to-junction < 6 s, inside the junction, or unknown speed within 45 m) or occupies the junction box.
- The signal stop line on the approach still applies (signal planner, camera state).
- Pedestrians on the exit crossing are handled by the path-based ACC / AEB (the route is the planned path).
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

from avsim.sim.lanes import ego_to_world
from avsim.sim.threejs_map import StraightLane, _wrap

LEFT_R, RIGHT_R = 6.0, 9.25            # arc radii (m)
O_KERB, O_INNER = 5.25, 1.75           # lane offsets from the road centre line (left of travel)
JUNCTION_HALF = 7.5                    # carriageway half-width = junction box half-size


class PolyLane:
    """Lane along a polyline (MetaDrive lane API). Lateral > 0 = right of travel."""

    def __init__(self, pts: np.ndarray, width: float, lane_id: str):
        self.id = lane_id
        self.index = ("", "", 0)
        self.width = float(width)
        p = np.asarray(pts, dtype=float)
        keep = np.r_[True, np.hypot(*np.diff(p, axis=0).T) > 1e-6]
        self.p = p[keep]
        d = np.diff(self.p, axis=0)
        self.seg_len = np.hypot(d[:, 0], d[:, 1])
        self.u = d / self.seg_len[:, None]
        self.right = np.column_stack([self.u[:, 1], -self.u[:, 0]])
        self.S = np.r_[0.0, np.cumsum(self.seg_len)]
        self.length = float(self.S[-1])
        self.hd = np.arctan2(self.u[:, 1], self.u[:, 0])

    def _seg(self, s: float) -> int:
        return int(np.clip(np.searchsorted(self.S, s, side="right") - 1, 0, len(self.seg_len) - 1))

    def position(self, s: float, lateral: float) -> np.ndarray:
        i = self._seg(s)
        return self.p[i] + self.u[i] * (s - self.S[i]) + self.right[i] * lateral

    def local_coordinates(self, pos) -> tuple[float, float]:
        q = np.asarray(pos, dtype=float)[:2]
        rel = q[None] - self.p[:-1]
        t = (rel * self.u).sum(1)
        tc = np.clip(t, 0.0, self.seg_len)
        tc[0] = min(t[0], self.seg_len[0])                     # extend before the start
        tc[-1] = max(t[-1], 0.0)                               # ... and beyond the end
        proj = self.p[:-1] + self.u * tc[:, None]
        dist = np.hypot(*(q[None] - proj).T)
        i = int(np.argmin(dist))
        return float(self.S[i] + tc[i]), float((q - proj[i]) @ self.right[i])

    def heading_theta_at(self, s: float) -> float:
        i = self._seg(s)
        f = (s - self.S[i]) / self.seg_len[i]
        if f > 0.5 and i + 1 < len(self.hd):
            return float(self.hd[i] + _wrap(self.hd[i + 1] - self.hd[i]) * (f - 0.5))
        if f < 0.5 and i > 0:
            return float(self.hd[i] + _wrap(self.hd[i] - self.hd[i - 1]) * (f - 0.5))
        return float(self.hd[i])

    def width_at(self, s: float) -> float:
        return self.width


class RouteSegment:
    """Segment-shaped wrapper of a route lane (signal stops remapped onto route s)."""

    def __init__(self, seg_id: str, lane: PolyLane, stops: list[dict], nxt):
        self.id = seg_id
        self.lanes = [lane]
        self.stops = sorted(stops, key=lambda st: st["s"])
        self.next = nxt
        self.length = lane.length


@dataclass
class Route:
    direction: str
    entry_lane: object
    seg: RouteSegment
    lane: PolyLane
    s_arc0: float            # route s where the arc starts (junction entry)
    s_arc1: float            # route s where the arc ends (exit lane)
    s_lc0: float | None      # lane change start / end (route s) or None
    s_lc1: float | None
    centre: np.ndarray
    entry_heading: float
    oncoming: list           # oncoming straight lanes (right turns)
    exit_seg_id: str


def _straight_segments(tmap):
    return [s for s in tmap.segments.values() if all(isinstance(l, StraightLane) for l in s.lanes)]


def _lane_offset(lane: StraightLane, centre: np.ndarray) -> float:
    """Lateral offset of a straight lane from a point on the road centre line, + = left of travel."""
    left = np.array([-lane.dir[1], lane.dir[0]])
    return float((lane.start - centre) @ left)


def build_route(tmap, seg, lane, s_ego: float, v: float, direction: str, front_m: float) -> tuple[Route | None, str]:
    """Plan a turn at the first reachable junction ahead. Returns (route, '') or (None, reason).
    If the turn starts from the other lane, the route begins with a lane change 3 m ahead of the ego."""
    if not isinstance(lane, StraightLane) or not seg.stops:
        return None, "no junction ahead on this road"
    f = lane.dir
    left = np.array([-f[1], f[0]])
    need = max(v * v / (2 * 2.0), 0.0) + 8.0 + front_m       # comfortable approach to the junction entry
    for st in seg.stops:
        if not st.get("centre"):
            continue
        c = np.asarray(st["centre"], dtype=float)
        s_c = float((c - lane.start) @ f)
        b_in = (O_INNER + LEFT_R) if direction == "left" else (RIGHT_R - O_INNER)
        if s_c - b_in - s_ego < need:
            continue
        o_in = O_KERB if direction == "left" else O_INNER
        entry = min(seg.lanes, key=lambda ln: abs(_lane_offset(ln, c) - o_in))
        if abs(_lane_offset(entry, c) - o_in) > 0.5:
            return None, "entry lane not found"
        th = math.atan2(f[1], f[0])
        th_exit = th + (math.pi / 2 if direction == "left" else -math.pi / 2)
        exit_seg, exit_lane = None, None
        for s2 in _straight_segments(tmap):
            if abs(_wrap(s2.lanes[0].heading - th_exit)) > 0.05:
                continue
            cand = [ln for ln in s2.lanes if abs(_lane_offset(ln, c) - O_INNER) < 0.5]
            if cand:                                    # this road passes through the junction centre
                exit_seg, exit_lane = s2, cand[0]
                break
        if exit_lane is None:
            return None, "no exit road at the junction"
        fe = exit_lane.dir
        # arc geometry (see module docstring)
        if direction == "left":
            r, o_out = LEFT_R, O_INNER
            a, b = o_in + r, o_out + r
            C = c - f * b + left * a
            p_in = c - f * b + left * o_in
            ang0, sweep = math.atan2(*(p_in - C)[::-1]), math.pi / 2
        else:
            r, o_out = RIGHT_R, O_INNER
            a, b = r - o_in, r - o_out
            C = c - f * b - left * a
            p_in = c - f * b + left * o_in
            ang0, sweep = math.atan2(*(p_in - C)[::-1]), -math.pi / 2
        s_in = s_c - b                                               # entry-lane s of the arc start
        n_arc = max(12, int(abs(sweep) * r / 0.25))
        angs = ang0 + np.linspace(0.0, sweep, n_arc + 1)
        arc = C[None] + r * np.column_stack([np.cos(angs), np.sin(angs)])
        p_out = arc[-1]
        s_out_exit = float((p_out - exit_lane.start) @ fe)
        # entry part: from 20 m behind the ego (or lane start) to the arc start, with a lane change if needed
        s0 = max(0.0, s_ego - 20.0)
        s_entry = np.arange(s0, s_in, 1.0)
        lc0 = lc1 = None
        if entry is not lane:
            l_lc = float(np.clip(max(25.0, v * 3.0), 25.0, 45.0))
            lc0 = s_ego + 3.0
            lc1 = lc0 + l_lc
            if lc1 > s_in - 15.0:
                return None, "too close to the junction for a lane change"
        pts = []
        for s in s_entry:
            p_cur, p_ent = lane.position(s, 0.0), entry.position(s, 0.0)
            if lc0 is None or s >= lc1:
                w = 1.0 if lc0 is not None else 0.0
            elif s <= lc0:
                w = 0.0
            else:
                u = (s - lc0) / (lc1 - lc0)
                w = u * u * (3 - 2 * u)                              # smoothstep lateral blend
            pts.append(p_cur * (1 - w) + p_ent * w if lc0 is not None else p_ent)
        pts.extend(arc.tolist())
        s_exit = np.arange(s_out_exit + 1.0, exit_lane.length, 1.0)
        pts.extend(exit_lane.position(s, 0.0) for s in s_exit)
        poly = PolyLane(np.asarray(pts), lane.width, f"route_{direction}_{seg.id}_to_{exit_seg.id}")
        s_arc0 = float(poly.local_coordinates(p_in)[0])
        s_arc1 = float(poly.local_coordinates(p_out)[0])
        stops = [{**q, "s": q["s"] - s0} for q in seg.stops if q["s"] < s_in and q["s"] - s0 > 0]
        stops += [{**q, "s": q["s"] - s_out_exit + s_arc1} for q in exit_seg.stops if q["s"] > s_out_exit + 1.0]
        rseg = RouteSegment(f"ROUTE:{seg.id}>{exit_seg.id}", poly, stops, exit_seg.next)
        oncoming = []
        for s2 in _straight_segments(tmap):
            l0 = s2.lanes[0]
            if abs(_wrap(l0.heading - (th + math.pi))) < 0.05 and \
                    all(abs(_lane_offset(ln, c)) < 7.0 for ln in s2.lanes):
                oncoming = list(s2.lanes)
        return Route(direction, entry, rseg, poly, s_arc0, s_arc1,
                     None if lc0 is None else float(poly.local_coordinates(lane.position(lc0, 0))[0]),
                     None if lc1 is None else float(poly.local_coordinates(entry.position(lc1, 0))[0]),
                     c, th, oncoming, exit_seg.id), ""
    return None, "no reachable junction ahead"


def _objects_world(scene: dict, ego_pos, ego_heading) -> list[tuple[dict, np.ndarray]]:
    out = []
    for o in scene.get("objects", []):
        if o.get("x") is None or o.get("unconfirmed"):
            continue
        out.append((o, ego_to_world(np.array([[o["x"], o["y"]]]), ego_pos, ego_heading)[0]))
    return out


class TurnPlanner:
    """State machine: idle -> gap (lane change needed: wait for a perceived gap on the current lane)
    -> approach -> (yield) -> turning -> done. Rejections leave the car on its lane."""

    def __init__(self):
        self.reset()

    def reset(self):
        self.route: Route | None = None
        self.state, self.direction, self.reason = "idle", None, ""
        self.req_key = None
        self.yielding = False

    def status(self) -> dict:
        return {"state": self.state, "direction": self.direction, "reason": self.reason,
                "yielding": self.yielding, "junction": None if self.route is None else
                [round(float(v), 1) for v in self.route.centre]}

    def request(self, direction: str | None, tmap, seg, lane, s_ego: float, v: float, front_m: float,
                autopilot: bool) -> None:
        """Handle the browser's turn request (a persistent field; None = no request / cancel)."""
        if direction == self.req_key:
            return
        self.req_key = direction
        if direction is None:
            if self.state in ("approach", "gap"):
                self.state, self.reason, self.route = "cancelled", "driver", None
            return
        self.direction, self.route = direction, None
        if not autopilot:
            self.state, self.reason = "rejected", "autopilot not engaged"
            return
        route, why = build_route(tmap, seg, lane, s_ego, v, direction, front_m)
        if route is None:
            self.state, self.reason = "rejected", why
        elif route.s_lc0 is not None:
            self.state, self.reason = "gap", "checking the target lane"
        else:
            self.route, self.state, self.reason = route, "approach", ""

    def update_gap(self, tmap, seg, lane, s_ego: float, v: float, front_m: float, scene: dict | None,
                   ego_pos, ego_heading) -> None:
        """In 'gap': drive on in the current lane; build the route (lane change starting now) once the
        target lane is perceived clear, or reject when the junction gets too close."""
        if self.state != "gap":
            return
        route, why = build_route(tmap, seg, lane, s_ego, v, self.direction, front_m)
        if route is None:
            self.state, self.reason = "rejected", why
            return
        objs = _objects_world(scene or {}, ego_pos, ego_heading)
        if self._lane_blocked(objs, route.entry_lane, ego_pos):
            self.reason = "waiting for a gap in the target lane"
            return
        self.route, self.state, self.reason = route, "approach", ""

    def update(self, s_route: float, lat: float, scene: dict, ego_pos, ego_heading,
               front_m: float) -> tuple[float, str] | None:
        """Advance on the route. Returns a stop constraint (yield) or None."""
        r = self.route
        self.yielding = False
        if r is None:
            return None
        if abs(lat) > 4.0:
            self.state, self.reason, self.route = "cancelled", "left the route", None
            return None
        if self.state == "approach" and s_route > r.s_arc0 - 1.0:
            self.state = "turning"
        if self.state == "approach" and r.direction == "right":
            hold = r.s_arc0 - 1.5          # front bumper waits before the arc: car straight in its lane, 3.5 m from oncoming
            if s_route + front_m < hold + 0.5 and self._oncoming_conflict(_objects_world(scene, ego_pos, ego_heading), r):
                self.yielding = True
                self.reason = "yielding to oncoming traffic"
                return max(hold - s_route - front_m, 0.0), "turn_yield"
            self.reason = ""
        if self.state == "turning" and s_route > r.s_arc1 + 12.0:
            self.state, self.reason, self.route = "done", "", None
        return None

    @staticmethod
    def _lane_blocked(objs, target: StraightLane, ego_pos) -> bool:
        s_ego, _ = target.local_coordinates(ego_pos)
        for _, w in objs:
            s, lat = target.local_coordinates(w)
            if abs(lat) < target.width / 2 + 0.3 and -12.0 < s - s_ego < 20.0:
                return True
        return False

    @staticmethod
    def _oncoming_conflict(objs, r: Route) -> bool:
        f = np.array([math.cos(r.entry_heading), math.sin(r.entry_heading)])
        left = np.array([-f[1], f[0]])
        for o, w in objs:
            rel = w - r.centre
            if abs(rel @ f) < JUNCTION_HALF + 1.0 and abs(rel @ left) < JUNCTION_HALF + 1.0:
                return True                                          # something inside the junction box
            for ln in r.oncoming:
                s, lat = ln.local_coordinates(w)
                if abs(lat) > ln.width / 2 + 0.6:
                    continue
                d = float((r.centre - ln.start) @ ln.dir) - s        # distance before the junction centre
                if d < -JUNCTION_HALF:
                    continue                                         # already through the junction
                spd = o.get("speed_mps")
                if d < JUNCTION_HALF + 3.0:
                    return True
                if spd is None:
                    if d < 45.0:
                        return True
                elif spd > 0.5 and d / spd < 6.0:
                    return True
        return False
