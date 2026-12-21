"""Navigation route following for the Three.js autopilot on the v2 city map (junction paths + junction controls).

The browser plans the route (shortest time over lanes, junction paths and lane changes) and sends it as legs:
one leg per road segment the car drives along, with the lane the car must be in at the end of the leg and how
it leaves the leg (a junction path, the successor lane, or the destination). This module turns the current leg
and the next few into a temporary route lane (MetaDrive PolyLane, as the turn planner does): the existing
DecisionEngine steers along it (pure pursuit, curvature speed limit, ACC / AEB on the route path) and the
camera signal planner sees the mapped signal stop lines on it.

Safety rules (PERCEIVED objects + the static HD map only; never simulator ground truth):
- Lane change only when no perceived object occupies the target lane from 12 m behind to 20 m ahead and there
  is room before the junction. Otherwise the car stays in its lane and the route reports `missed` (the browser
  reroutes from the car's actual position).
- Junction controls from the HD map:
  signal     -> camera signal planner (stop lines on the route segment)
  stop       -> full stop at the line (>= 1 s at standstill), then go only when the junction box is clear and no
                perceived vehicle approaches on the priority road
  give_way   -> stop at the line only while such a conflict is perceived
  roundabout -> stop at the entry line while a perceived vehicle circulates towards the entry
  right turns across oncoming traffic (any control) -> yield while a perceived oncoming vehicle approaches
- Destination: controlled stop at the destination point, then `arrived`.
Single junction turns (turn_left / turn_right commands) use the same machinery with a one-junction route.
"""
from __future__ import annotations

import math

import numpy as np

from avsim.control.turn_planner import PolyLane, RouteSegment
from avsim.sim.lanes import ego_to_world
from avsim.sim.threejs_map import StraightLane, _wrap

HORIZON_M = 260.0          # route lane length ahead of the car
STOP_LINE_TOL = 3.0        # stop-sign: standstill within this distance of the line counts as a stop
STOP_WAIT_S = 1.0


class _NoRoadEnd:
    """`seg.next` stand-in: the route lane continues (no road-end stop at the horizon)."""
    lanes: list = []


class RouteFollower:
    def __init__(self, tmap, data: dict):
        self.map = tmap
        self.lane_by_id = {ln.id: ln for seg in tmap.segments.values() for ln in seg.lanes}
        self.seg_of = {ln.id: seg for seg in tmap.segments.values() for ln in seg.lanes}
        self.raw_seg = {d["id"]: d for d in data.get("segments", [])}
        self.junctions = {j["id"]: j for j in data.get("junctions", [])}
        self.conns = {}
        for c in data.get("connectors", []):
            self.conns[c["id"]] = {**c, "pts": np.asarray(c["pts"], dtype=float)}
        self.conns_from: dict[str, list] = {}
        for c in self.conns.values():
            self.conns_from.setdefault(c["from"], []).append(c)
        self.reset()

    # ------------------------------------------------------------------ state
    def reset(self):
        self.route_id = None
        self.legs: list[dict] = []
        self.k = 0                      # current leg
        self.kind = None                # "nav" | "turn"
        self.state, self.reason, self.direction = "idle", "", None
        self.lc = None                  # active lane change (from_id, to_id, s0, s1)
        self.lane_now = None
        self.path = None                # (seg wrapper, PolyLane, meta)
        self.path_key = None
        self.on_conn = None             # connector the car is on
        self.released: set = set()      # junctions released (stop done / gap found)
        self.stop_t = None
        self.dest_left = None
        self.yielding = None
        self.missed = 0
        self.turn_req = None

    @property
    def active(self) -> bool:
        return self.state in ("approach", "turning", "following", "gap", "arriving")

    def covers(self, pos, h: float) -> bool:
        """True while the car is on the active route lane (the lane follower does not need a map lane then)."""
        if not self.active or self.path is None:
            return False
        poly = self.path[1]
        s, lat = poly.local_coordinates(pos)
        return abs(lat) < 2.0 and abs(_wrap(h - poly.heading_theta_at(min(max(s, 0.0), poly.length)))) < 0.6

    def status(self) -> dict:
        leg = self.legs[self.k] if self.legs and self.k < len(self.legs) else None
        return {"state": self.state, "direction": self.direction, "reason": self.reason,
                "yielding": self.yielding is not None, "yield_reason": self.yielding, "route_id": self.route_id,
                "leg": self.k, "legs": len(self.legs), "segment": leg["seg"] if leg else None,
                "dest_m": None if self.dest_left is None else round(self.dest_left, 1), "missed": self.missed,
                "junction": None}

    # ------------------------------------------------------------------ requests
    def set_route(self, route: dict | None, autopilot: bool) -> None:
        """Browser navigation route {id, legs:[{seg, lane, s_end, exit:{conn|next|dest}}]} (None = no route)."""
        rid = None if not route else route.get("id")
        if rid == self.route_id and (rid is None or self.kind == "nav"):
            return
        if route is None:
            if self.kind == "nav":
                self.reset()
            return
        self.reset()
        self.route_id, self.kind, self.legs = rid, "nav", list(route.get("legs") or [])
        self.state = "following" if autopilot else "standby"
        self.reason = "" if autopilot else "autopilot not engaged"

    def request_turn(self, direction: str | None, seg, lane, pos, v: float, front_m: float, autopilot: bool):
        """Single junction turn (turn_left / turn_right): next reachable junction with that movement."""
        if direction == self.turn_req:
            return
        self.turn_req = direction
        if self.kind == "nav":
            return                                          # the navigation route decides the turns
        if direction is None:
            if self.kind == "turn" and self.state in ("approach", "gap", "following"):
                self.reset(); self.state, self.reason = "cancelled", "driver"
            return
        self.reset(); self.turn_req = direction; self.direction = direction
        if not autopilot:
            self.state, self.reason = "rejected", "autopilot not engaged"
            return
        need = v * v / (2 * 2.0) + 10.0 + front_m
        best = None
        for ln in seg.lanes:
            s_here = ln.local_coordinates(pos)[0]
            for c in self.conns_from.get(ln.id, []):
                if c["turn"] != direction or c["s_from"] - s_here < need:
                    continue
                # prefer the nearest junction, then the lane the car is already in
                key = (round(c["s_from"] - s_here, 0) // 20, ln.id != lane.id)
                if best is None or key < best[0]:
                    best = (key, c)
        if best is None:
            self.state, self.reason = "rejected", f"no {direction} turn reachable ahead on this road"
            return
        c = best[1]
        to = self.lane_by_id[c["to"]]
        self.kind, self.route_id = "turn", f"turn:{c['id']}"
        self.legs = [{"seg": seg.id, "lane": c["from"], "s_end": c["s_from"], "exit": {"conn": c["id"]}},
                     {"seg": self.seg_of[to.id].id, "lane": to.id, "s_end": min(to.length, c["s_to"] + 40.0),
                      "exit": {"end": True}, "s_done": min(to.length - 1.0, c["s_to"] + 12.0)}]
        self.state, self.reason = "approach", ""
        self.junction_id = c["junction"]

    def cruise(self, seg, lane, pos, v: float, autopilot: bool) -> None:
        """No navigation route and no turn request: drive on through the next junction (straight on where possible),
        so its stop / give-way / roundabout / priority / signal rules and the cross-traffic checks still apply."""
        if not autopilot or self.turn_req is not None or lane is None:
            return
        if self.kind in ("nav", "turn") and self.state not in ("idle", "done", "cancelled", "rejected", "arrived"):
            return
        if self.kind == "cruise" and self.state in ("approach", "gap", "turning", "following"):
            return
        # Straight-through movements are the lane itself (it runs on through the junction), so the usual case is a
        # 160 m stretch of this lane with every stop line / control on it. A lane that ends at a junction (T-junction)
        # takes its own junction path: straight, else left, else right. A lane ending at the city edge is left to the
        # lane follower (its road-end stop).
        s_here = lane.local_coordinates(pos)[0]
        self.reset()
        self.kind, self.direction = "cruise", None
        if lane.length - s_here > 60.0:
            s_end = min(lane.length - 0.5, s_here + 160.0)
            self.route_id = f"cruise:{lane.id}:{int(s_here)}"
            self.legs = [{"seg": seg.id, "lane": lane.id, "s_end": s_end, "exit": {"end": True}, "s_done": s_here + 90.0}]
            self.state, self.reason = "approach", ""
            return
        rank = {"straight": 0, "left": 1, "right": 2}
        cands = [c for c in self.conns_from.get(lane.id, []) if c["s_from"] - s_here > 1.0]
        if not cands:
            self.reset()
            return
        c = min(cands, key=lambda q: (round(q["s_from"] - s_here) // 10, rank.get(q["turn"], 3)))
        to = self.lane_by_id[c["to"]]
        self.route_id = f"cruise:{c['id']}"
        self.legs = [{"seg": seg.id, "lane": lane.id, "s_end": c["s_from"], "exit": {"conn": c["id"]}},
                     {"seg": self.seg_of[to.id].id, "lane": to.id, "s_end": min(to.length, c["s_to"] + 40.0),
                      "exit": {"end": True}, "s_done": min(to.length - 1.0, c["s_to"] + 12.0)}]
        self.state, self.reason, self.junction_id = "approach", "", c["junction"]

    # ------------------------------------------------------------------ per packet
    def update(self, t: float, pos, h: float, v: float, loc, scene: dict | None, front_m: float, autopilot: bool):
        """Advance along the route. Returns (seg wrapper, route lane, [stop constraints]) or None (lane follower)."""
        self.map_pos = np.asarray(pos, dtype=float)
        self.h = float(h)
        if not self.legs or self.state in ("idle", "arrived", "rejected", "cancelled", "done"):
            return None
        if not autopilot:
            if self.kind in ("turn", "cruise") and self.state in ("approach", "gap", "turning", "following"):
                self.reset(); self.state, self.reason = "cancelled", "autopilot disengaged"
            elif self.kind == "nav":
                self.state, self.reason, self.lc, self.path_key = "standby", "autopilot not engaged", None, None
            return None
        if self.state == "standby":
            self.state, self.reason = "following", ""
        objs = self._objects(scene or {}, pos, h, v)
        self._progress(pos, h, loc)
        if self.state in ("done", "arrived") or self.k >= len(self.legs):
            return None
        leg = self.legs[self.k]
        cur = self.lane_now if self.lane_now is not None and self.seg_of[self.lane_now.id].id == leg["seg"] else None
        if cur is None and self.on_conn is None:
            cur = self.lane_by_id.get(leg["lane"])
        # lane change towards the lane this leg must end in
        if self.on_conn is None and cur is not None and cur.id != leg["lane"] and self.lc is None:
            tgt = self.lane_by_id.get(leg["lane"])
            s_e = cur.local_coordinates(pos)[0]
            l_lc = float(np.clip(max(25.0, v * 3.0), 25.0, 45.0))
            room = leg["s_end"] - (s_e + 3.0 + l_lc) - (8.0 if "conn" in leg["exit"] else 0.0)
            if tgt is None or room < 0:
                self._missed(cur, leg, pos)
                leg = self.legs[self.k]
            elif self._lane_blocked(objs, tgt, pos, v):
                self.reason = "waiting for a gap in the target lane"
            else:
                self.lc = (cur.id, tgt.id, s_e + 3.0, s_e + 3.0 + l_lc)
                self.reason = "lane change"
                self.path_key = None
        # lane change in progress: abort (stay in the start lane) if traffic now fills the gap before the car is half across
        if self.lc is not None and self.on_conn is None:
            st, tg = self.lane_by_id[self.lc[0]], self.lane_by_id[self.lc[1]]
            frac = (st.local_coordinates(pos)[0] - self.lc[2]) / max(self.lc[3] - self.lc[2], 1.0)
            if frac < 0.5 and self._lane_blocked(objs, tg, pos, v, abort=True):
                self.lc, self.path_key = None, None
                self.reason = "lane change aborted: traffic in the target lane"
        base = self.lane_by_id[self.lc[0]] if self.lc else cur      # a lane change is drawn from its start lane
        key = (self.k, self.on_conn["id"] if self.on_conn else None, base.id if base else None, self.lc)
        if self.path is None or key != self.path_key or self._near_path_end(pos):
            self.path = self._build(pos, base, leg)
            self.path_key = key
        if self.path is None:
            return None
        rseg, poly, meta = self.path
        s_r, lat_r = poly.local_coordinates(pos)
        if abs(lat_r) > 4.5:
            self.missed += 1
            self.state, self.reason, self.path = ("rerouting" if self.kind == "nav" else "cancelled"), "left the route", None
            return None
        done = meta["turn_done_s"] is not None and s_r > meta["turn_done_s"]
        if self.kind in ("turn", "cruise") and self.on_conn is None and cur is not None and "s_done" in leg:
            done = done or cur.local_coordinates(pos)[0] > leg["s_done"]
        if self.kind in ("turn", "cruise") and done:
            self.state, self.reason, self.path = "done", "", None
            return None
        self.state = "turning" if self.on_conn is not None else ("following" if self.kind == "nav" else "approach")
        stops = self._controls(t, s_r, v, front_m, meta, objs, pos)
        return rseg, poly, stops

    # ------------------------------------------------------------------ progress / localisation on the route
    def _progress(self, pos, h, loc):
        if self.on_conn is not None:                       # on a junction path: done when on its exit lane
            c = self.on_conn
            to = self.lane_by_id[c["to"]]
            s, lat = to.local_coordinates(pos)
            if s >= c["s_to"] + 0.5 and abs(lat) < to.width / 2 + 0.3:
                self.on_conn = None
                self.lane_now = to
                self.k += 1
                self.lc, self.path_key = None, None
                self.released.discard(c["junction"])
            return
        leg = self.legs[self.k]
        ln = loc[1] if loc is not None else None
        if ln is not None and self.seg_of.get(ln.id) is not None and self.seg_of[ln.id].id == leg["seg"]:
            self.lane_now = ln
            if self.lc is not None and ln.id == self.lc[1]:
                s_ln = ln.local_coordinates(pos)[0]
                if s_ln > self.lc[3] - 2.0:
                    self.lc, self.path_key = None, None
                    if self.reason == "lane change":
                        self.reason = ""
        cur = self.lane_now if self.lane_now is not None and self.seg_of[self.lane_now.id].id == leg["seg"] else None
        if cur is None:
            return
        s = cur.local_coordinates(pos)[0]
        ex = leg["exit"]
        if "conn" in ex and cur.id == leg["lane"] and s >= self.conns[ex["conn"]]["s_from"] - 0.2:
            self.on_conn = self.conns[ex["conn"]]
            self.lc = None
        elif "next" in ex and s > cur.length:
            nxt = self.legs[self.k + 1] if self.k + 1 < len(self.legs) else None
            self.k += 1
            self.lane_now = self._successor(cur, nxt)
            self.lc, self.path_key = None, None

    def _successor(self, ln, nxt_leg):
        """Lane of the next leg's segment that continues `ln` (its start is at the end of `ln`)."""
        if nxt_leg is None:
            return None
        seg = self.map.segments.get(nxt_leg["seg"])
        if seg is None:
            return self.lane_by_id.get(nxt_leg["lane"])
        end = ln.position(ln.length, 0.0)
        return min(seg.lanes, key=lambda q: float(np.hypot(*(q.position(0.0, 0.0) - end))))

    def _missed(self, cur, leg, pos):
        """The lane this leg needs cannot be reached: keep the current lane. Through lanes go straight on (the
        browser reroutes); a lane that ends at the junction takes its own junction path (same turn if possible)."""
        self.missed += 1
        ex = leg["exit"]
        want = self.conns[ex["conn"]] if "conn" in ex else None
        s_e = cur.local_coordinates(pos)[0]
        cands = [c for c in self.conns_from.get(cur.id, []) if c["s_from"] > s_e + 4.0]
        if want is not None:
            cands = [c for c in cands if c["junction"] == want["junction"]] or cands
            cands.sort(key=lambda c: (c["turn"] != want["turn"], c["s_from"]))
        else:
            cands.sort(key=lambda c: c["s_from"])
        through_end = cur.length - 1.0
        if want is not None and cands and (cands[0]["turn"] == want["turn"] or want["s_from"] + 20 > through_end):
            c = cands[0]
            to = self.lane_by_id[c["to"]]
            self.legs[self.k] = {**leg, "lane": cur.id, "s_end": c["s_from"], "exit": {"conn": c["id"]}}
            if self.kind in ("turn", "cruise") or c["to"] != want["to"]:
                self.legs[self.k + 1:] = [{"seg": self.seg_of[to.id].id, "lane": to.id,
                                           "s_end": min(to.length, c["s_to"] + 60.0), "exit": {"end": True}}]
        else:
            self.legs[self.k] = {**leg, "lane": cur.id, "s_end": min(cur.length, s_e + HORIZON_M), "exit": {"end": True}}
            self.legs[self.k + 1:] = []
        self.reason = "lane change not possible: rerouting"
        self.path_key = None

    # ------------------------------------------------------------------ route lane
    def _near_path_end(self, pos) -> bool:
        if self.path is None:
            return True
        poly, meta = self.path[1], self.path[2]
        s, _ = poly.local_coordinates(pos)
        return not meta["final"] and s > poly.length - 120.0

    def _lane_pts(self, ln, s0: float, s1: float, step: float = 1.0):
        if s1 <= s0:
            return []
        ss = np.arange(s0, s1, step).tolist() + [s1]
        return [ln.position(s, 0.0) for s in ss]

    def _build(self, pos, cur, leg):
        pts: list = []
        stops: list = []
        controls: list = []         # (route s of the line, control, junction id, turn, lane)
        meta = {"final": False, "dest_s": None, "turn_done_s": None}

        def add_lane(ln, s0, s1, lc=None):
            base = _len(pts)
            raw = self.raw_seg.get(self.seg_of[ln.id].id, {})
            if lc is None:
                new = self._lane_pts(ln, s0, s1)
            else:                                       # blend from ln into lc-target between lc s0..s1
                tgt = self.lane_by_id[lc[1]]
                new = []
                for s in np.arange(s0, s1, 1.0).tolist() + [s1]:
                    if s <= lc[2]:
                        w = 0.0
                    elif s >= lc[3]:
                        w = 1.0
                    else:
                        u = (s - lc[2]) / (lc[3] - lc[2]); w = u * u * (3 - 2 * u)
                    new.append(ln.position(s, 0.0) * (1 - w) + tgt.position(s, 0.0) * w)
            if pts and new and np.hypot(*(np.asarray(new[0]) - np.asarray(pts[-1]))) < 0.3:
                new = new[1:]
            pts.extend(new)
            for st in raw.get("stops", []):
                if s0 + 1.0 < st["s"] <= s1:
                    stops.append({**st, "s": base + st["s"] - s0})
            return base, raw

        if self.on_conn is not None:                   # on the junction path itself
            c = self.on_conn
            pts.extend(c["pts"].tolist())
            to = self.lane_by_id[c["to"]]
            k_next = self.k + 1
            s_from_next = c["s_to"]
            if self.kind in ("turn", "cruise"):
                meta["turn_done_s"] = _len(pts) + 12.0
        else:
            if cur is None:
                return None
            s_e = cur.local_coordinates(pos)[0]
            s0 = max(0.0, s_e - 15.0)
            ex = leg["exit"]
            s_end = leg["s_end"]
            base, raw = add_lane(cur, s0, s_end, self.lc)
            lane_end = self.lane_by_id[self.lc[1]] if self.lc else cur
            for q in raw.get("controls", []):
                if s0 < q["s"] <= s_end + 0.5:
                    controls.append({"s": base + q["s"] - s0, "control": q["control"], "junction": q["junction"],
                                     "turn": self.conns[ex["conn"]]["turn"] if "conn" in ex and abs(q["sc"] - s_end) < 40
                                     else "straight", "lane": lane_end.id})
            if "dest" in ex:
                meta["final"], meta["dest_s"] = True, _len(pts)
                return self._wrap(pts, stops, controls, meta)
            if "end" in ex:
                meta["final"] = self.kind == "turn"
                return self._wrap(pts, stops, controls, meta)
            if "conn" in ex:
                c = self.conns[ex["conn"]]
                pts.extend(c["pts"].tolist()[1:])
                if self.kind in ("turn", "cruise"):
                    meta["turn_done_s"] = _len(pts) + 12.0
                to = self.lane_by_id[c["to"]]
                s_from_next = c["s_to"]
            else:                                           # successor lane
                nxt = self.legs[self.k + 1] if self.k + 1 < len(self.legs) else None
                if nxt is None:
                    meta["final"] = True
                    return self._wrap(pts, stops, controls, meta)
                to = self._successor(lane_end, nxt)
                s_from_next = 0.0
            k_next = self.k + 1
        # following legs (arrival lane, no lane changes) up to the horizon
        k = k_next
        ln, s_from = to, s_from_next
        while k < len(self.legs) and _len(pts) < HORIZON_M + 40:
            lg = self.legs[k]
            if self.seg_of[ln.id].id != lg["seg"]:
                break
            ex = lg["exit"]
            same = ln.id == lg["lane"]
            s_end = lg["s_end"] if same or "dest" in ex else min(lg["s_end"], ln.length)
            base, raw = add_lane(ln, s_from, s_end)
            for q in raw.get("controls", []):
                if s_from < q["s"] <= s_end + 0.5:
                    controls.append({"s": base + q["s"] - s_from, "control": q["control"], "junction": q["junction"],
                                     "turn": self.conns[ex["conn"]]["turn"] if "conn" in ex and same and abs(q["sc"] - s_end) < 40
                                     else "straight", "lane": ln.id})
            if "dest" in ex:
                meta["final"], meta["dest_s"] = True, _len(pts)
                break
            if "end" in ex or not same:
                meta["final"] = "end" in ex and self.kind == "turn"
                break
            if "conn" in ex:
                c = self.conns[ex["conn"]]
                pts.extend(c["pts"].tolist()[1:])
                ln, s_from = self.lane_by_id[c["to"]], c["s_to"]
            else:
                if k + 1 >= len(self.legs):
                    break
                ln, s_from = self._successor(ln, self.legs[k + 1]), 0.0
            k += 1
        return self._wrap(pts, stops, controls, meta)

    def _wrap(self, pts, stops, controls, meta):
        if len(pts) < 2:
            return None
        width = 3.5
        poly = PolyLane(np.asarray(pts, dtype=float), width, f"nav_{self.route_id}_{self.k}")
        meta["controls"] = controls
        rseg = RouteSegment(f"ROUTE:{self.route_id}:{self.k}", poly, stops, _NoRoadEnd())
        return rseg, poly, meta

    # ------------------------------------------------------------------ junction controls / destination
    def _controls(self, t, s_r, v, front_m, meta, objs, pos):
        out = []
        self.yielding = None
        nose = s_r + front_m
        for q in meta["controls"]:
            d = q["s"] - nose
            jid, ctl = q["junction"], q["control"]
            if d < -1.0 or d > 70.0 or jid in self.released:
                continue
            j = self.junctions.get(jid)
            if j is None:
                continue
            right = q["turn"] == "right"
            # right of way never means driving into a junction that a crossing vehicle still occupies: before the
            # line, hold while anything crosses the box (any control type; stop / give-way also check this below)
            if ctl in ("signal", "priority", "roundabout") and -0.5 < d < max(10.0, v * v / 6.0 + 6.0) \
                    and self._crossing_in_box(objs, j):
                out.append((max(d, 0.0), "junction_busy")); self.yielding = "vehicle crossing the junction"
                continue
            if ctl == "signal":
                if right and d < 12.0 and self._oncoming(objs, j, q["lane"]):
                    out.append((max(d, 0.0), "turn_yield")); self.yielding = "oncoming traffic"
                continue
            if ctl == "priority":
                if right and d < 12.0 and self._oncoming(objs, j, q["lane"]):
                    out.append((max(d, 0.0), "turn_yield")); self.yielding = "oncoming traffic"
                elif d < 0.5:
                    self.released.add(jid)
                continue
            if ctl == "stop":
                if d < STOP_LINE_TOL and v < 0.3:
                    self.stop_t = self.stop_t if self.stop_t is not None else t
                elif d > STOP_LINE_TOL + 2:
                    self.stop_t = None
                stopped = self.stop_t is not None and t - self.stop_t >= STOP_WAIT_S
                conflict = self._box_busy(objs, j) or self._priority_traffic(objs, j) or (right and self._oncoming(objs, j, q["lane"]))
                if stopped and not conflict:
                    self.released.add(jid); self.stop_t = None
                    continue
                out.append((max(d, 0.0), "stop_sign"))
                self.yielding = "stop sign" if not stopped else "cross traffic"
                continue
            if ctl == "give_way":
                conflict = self._box_busy(objs, j) or self._priority_traffic(objs, j) or (right and self._oncoming(objs, j, q["lane"]))
                if conflict:
                    out.append((max(d, 0.0), "give_way")); self.yielding = "give way: priority traffic"
                elif d < 6.0:
                    self.released.add(jid)
                continue
            if ctl == "roundabout":
                if d < 25.0 and self._ring_busy(objs, j, q):
                    out.append((max(d, 0.0), "roundabout_yield")); self.yielding = "roundabout: circulating traffic"
                elif d < 4.0:
                    self.released.add(jid)
        if meta.get("dest_s") is not None:
            d = meta["dest_s"] - nose - 1.0
            self.dest_left = max(d, 0.0)
            if d < 60.0:
                out.append((max(d, 0.0), "destination"))
                self.state = "arriving"
            if d < 3.0 and v < 0.2:
                self.state, self.reason = "arrived", "destination reached"
        else:
            self.dest_left = None
        return out

    def _objects(self, scene, pos, h, v):
        """Perceived (confirmed) objects with world position and world velocity (None if not tracked yet)."""
        out = []
        c, s = math.cos(h), math.sin(h)
        for o in scene.get("objects", []):
            if o.get("x") is None or o.get("unconfirmed"):
                continue
            w = ego_to_world(np.array([[o["x"], o["y"]]]), pos, h)[0]
            vel = None
            if o.get("rel_vx") is not None:
                rx, ry = o["rel_vx"], o["rel_vy"]
                vel = np.array([rx * c - ry * s + v * c, rx * s + ry * c + v * s])
            out.append((o, w, vel))
        return out

    def _crossing_in_box(self, objs, j, margin=1.5) -> bool:
        """A road user inside (or entering) the junction box that is not moving along the car's own direction."""
        cx, cy = j["centre"]; hx, hz = j["half"]
        u = np.array([math.cos(self.h), math.sin(self.h)])
        for o, w, vel in objs:
            if abs(w[0] - cx) > hx + margin or abs(w[1] - cy) > hz + margin:
                continue
            if vel is None:       # motion not tracked yet: only a camera-seen road user well inside the box counts
                if o.get("source") != "lidar" and abs(w[0] - cx) < hx and abs(w[1] - cy) < hz:
                    return True
                continue
            sp = float(np.hypot(*vel))
            if sp > 0.5 and abs(float(vel @ u)) / sp < 0.7:
                return True
        return False

    @staticmethod
    def _box_busy(objs, j, margin=0.5):
        cx, cy = j["centre"]; hx, hz = j["half"]
        return any(abs(w[0] - cx) < hx + margin and abs(w[1] - cy) < hz + margin for _, w, _ in objs)

    @staticmethod
    def _approaching(w, vel, centre, horizon_s, near_m, unknown_m=45.0):
        rel = np.asarray(centre) - w
        d = float(np.hypot(*rel))
        if vel is None:
            return d < unknown_m                           # motion not tracked yet (low perception rate): conservative
        sp = float(np.hypot(*vel))
        closing = float(rel @ vel) / max(d, 1e-3)
        if sp < 0.5:
            return False                                   # stationary outside the box: waiting / parked
        return closing > 0.5 and (d < near_m or d / closing < horizon_s)

    def _priority_traffic(self, objs, j):
        """Perceived vehicles on the priority road approaching the junction (within ~5 s)."""
        cx, cy = j["centre"]; hx, hz = j["half"]
        for o, w, vel in objs:
            if j["priority_axis"] == 0:
                band, along = abs(w[1] - cy) < hz + 1.0, abs(w[0] - cx)
            else:
                band, along = abs(w[0] - cx) < hx + 1.0, abs(w[1] - cy)
            if band and along < 80.0 and self._approaching(w, vel, j["centre"], 5.5, 15.0, 40.0):
                return True
        return False

    def _oncoming(self, objs, j, lane_id):
        """Right turn across the oncoming carriageway: perceived vehicles approaching from ahead (within ~6 s)."""
        ln = self.lane_by_id.get(lane_id)
        if ln is None:
            return False
        f = np.array([math.cos(ln.heading_theta_at(0.0)), math.sin(ln.heading_theta_at(0.0))])
        left = np.array([-f[1], f[0]])
        cx, cy = j["centre"]; hx, hz = j["half"]
        half_w = hz if abs(f[0]) > abs(f[1]) else hx
        for o, w, vel in objs:
            rel = w - np.array([cx, cy])
            ahead, lat = float(rel @ f), float(rel @ left)
            if abs(ahead) < max(hx, hz) + 1.0 and abs(lat) < max(hx, hz) + 1.0:
                return True                                  # in the junction box
            if ahead > 0 and ahead < 90.0 and -half_w - 1.0 < lat < 0.5 and self._approaching(w, vel, j["centre"], 7.0, 15.0, 50.0):
                return True                                  # oncoming carriageway (right of the centre line)
        return False

    def _ring_busy(self, objs, j, q):
        """Roundabout entry: perceived vehicles on the ring upstream of the entry (clockwise circulation)."""
        ring = j.get("ring") or {}
        R, W = ring.get("radius", 16.5), ring.get("width", 7.0)
        c = np.asarray(j["centre"], dtype=float)
        ln = self.lane_by_id.get(q["lane"])
        if ln is None:
            return False
        entry = ln.position(ln.length, 0.0)
        a0 = math.atan2(entry[1] - c[1], entry[0] - c[0])
        for o, w, vel in objs:
            r = float(np.hypot(*(w - c)))
            if np.hypot(*(w - entry)) < 6.0:
                return True
            if not (R - W / 2 - 1.5 < r < R + W / 2 + 1.5):
                continue
            da = (math.atan2(w[1] - c[1], w[0] - c[0]) - a0) % (2 * math.pi)
            if da < 2.0:                                   # clockwise circulation: upstream = larger angle
                return True
        return False

    @staticmethod
    def _lane_blocked(objs, target, ego_pos, v=0.0, abort=False) -> bool:
        """Gap check for a lane change: road users in the target lane ahead must not be slower and close, and those
        behind must not be closing in. Gaps scale with the closing speed (3 s / 3.5 s); untracked motion counts as close.
        abort=True: smaller margins, used while the change is already under way."""
        s_ego, _ = target.local_coordinates(ego_pos)
        p0, p1 = target.position(max(0.0, s_ego), 0.0), target.position(max(0.0, s_ego) + 1.0, 0.0)
        u = (p1 - p0) / max(float(np.hypot(*(p1 - p0))), 1e-6)
        base = 4.0 if abort else 7.0
        for _, w, vel in objs:
            s, lat = target.local_coordinates(w)
            if abs(lat) > target.width / 2 + 0.6:
                continue
            ds = s - s_ego
            vo = None if vel is None else float(np.asarray(vel) @ u)
            if ds >= 0.0:
                need = (18.0 if not abort else 10.0) if vo is None else base + 2.0 + max(0.0, v - vo) * 3.0
                if ds < need:
                    return True
            else:
                need = (25.0 if not abort else 12.0) if vo is None else base + max(0.0, vo - v) * 3.5
                if -ds < need:
                    return True
        return False


def _len(pts) -> float:
    if len(pts) < 2:
        return 0.0
    p = np.asarray(pts, dtype=float)
    return float(np.hypot(*np.diff(p, axis=0).T).sum())
