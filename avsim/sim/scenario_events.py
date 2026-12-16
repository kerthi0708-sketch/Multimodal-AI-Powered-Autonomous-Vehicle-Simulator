"""Scripted scenario actors that live in the SIMULATED WORLD (not in the driving stack).

They are physical MetaDrive objects: the camera renders them and the LiDAR ray casts
hit them, and the perception stack has to detect them like any other road user.

Event specs (positions measured along the ego route from its spawn point):
  {"kind": "pedestrian_crossing", "at_m": 90, "trigger_m": 38, "speed_mps": 1.4}
      A pedestrian waits at the right road edge and crosses to the left when the ego
      comes within trigger_m.
  {"kind": "stopped_vehicle", "at_m": 80, "lane": 0}
      A stationary vehicle in a lane (lane offset relative to the ego spawn lane).
  {"kind": "cut_in", "at_m": 35, "lane": 1, "speed_kmh": 22, "trigger_gap_m": 16}
      A vehicle in the adjacent lane ahead drives slower and changes into the ego lane
      when the ego closes to trigger_gap_m.
"""
from __future__ import annotations

import math

import numpy as np
from metadrive.manager.base_manager import BaseManager


class RouteLanes:
    """Lane sequence along the ego route for a given lane index (0 = leftmost)."""

    def __init__(self, nav, lane_idx: int):
        graph = nav.map.road_network.graph
        cps = nav.checkpoints
        self.lanes = []
        for a, b in zip(cps[:-1], cps[1:]):
            lanes = graph[a][b]
            self.lanes.append(lanes[min(max(lane_idx, 0), len(lanes) - 1)])

    def locate(self, s: float):
        for ln in self.lanes:
            if s <= ln.length:
                return ln, s
            s -= ln.length
        ln = self.lanes[-1]
        return ln, min(s, ln.length)

    def point(self, s: float, offset_left: float = 0.0) -> np.ndarray:
        ln, ls = self.locate(s)
        return np.asarray(ln.position(ls, -offset_left), dtype=float)   # MetaDrive lateral + = right

    def heading(self, s: float) -> float:
        ln, ls = self.locate(s)
        return float(ln.heading_theta_at(ls))

    def width(self, s: float) -> float:
        ln, ls = self.locate(s)
        return float(ln.width_at(ls))

    def project(self, pos) -> tuple[float, float]:
        """(route s, offset_left) of a world position, searching all segments."""
        best, acc = None, 0.0
        for ln in self.lanes:
            s, lat = ln.local_coordinates(np.asarray(pos, dtype=float))
            if -2.0 <= s <= ln.length + 2.0:
                cand = (acc + s, -lat)
                if best is None or abs(cand[1]) < abs(best[1]):
                    best = cand
            acc += ln.length
        return best if best is not None else (0.0, 0.0)


class ScenarioEventManager(BaseManager):
    PRIORITY = 100  # after map, agent and traffic managers (needs the ego vehicle to exist)

    def __init__(self, events: list[dict]):
        super().__init__()
        self.events_spec = [dict(e) for e in events]
        self.actors: list[dict] = []

    def _ego(self):
        agents = self.engine.agent_manager.active_agents
        return next(iter(agents.values())) if agents else None

    def after_reset(self):
        from metadrive.component.traffic_participants.pedestrian import Pedestrian
        from metadrive.component.vehicle.vehicle_type import MVehicle, SVehicle
        self.actors = []
        ego = self._ego()
        if ego is None:
            return
        nav = ego.navigation
        ego_lane_idx = nav.current_ref_lanes.index(nav.current_lane) if nav.current_lane in nav.current_ref_lanes else 0
        n_lanes = len(nav.current_ref_lanes)
        ego_route = RouteLanes(nav, ego_lane_idx)
        s0, _ = ego_route.project(ego.position)
        for spec in self.events_spec:
            kind = spec["kind"]
            s = s0 + float(spec.get("at_m", 60.0))
            if kind == "pedestrian_crossing":
                right = RouteLanes(nav, n_lanes - 1)
                left = RouteLanes(nav, 0)
                start = right.point(s, -(right.width(s) / 2 + 1.2))      # 1.2 m beyond the right edge
                end = left.point(s, left.width(s) / 2 + 1.2)
                d = end - start
                heading = math.atan2(d[1], d[0])
                ped = self.spawn_object(Pedestrian, position=list(start), heading_theta=heading)
                # Bullet puts bodies that stand still to sleep; a sleeping body ignores set_velocity.
                ped._body.setDeactivationEnabled(False)
                # Driving the body velocity directly bypasses Pedestrian.standup(); lock rotation so the
                # cylinder cannot tip over (a fallen pedestrian drops below the LiDAR plane).
                from panda3d.core import LVector3
                ped._body.setAngularFactor(LVector3(0, 0, 0))
                self.actors.append({"kind": kind, "obj": ped, "start": start, "dir": d / np.linalg.norm(d),
                                    "length": float(np.linalg.norm(d)), "speed": float(spec.get("speed_mps", 1.4)),
                                    "trigger_m": float(spec.get("trigger_m", 38.0)), "triggered": False})
            elif kind in ("stopped_vehicle", "cut_in"):
                lane_idx = int(np.clip(ego_lane_idx + int(spec.get("lane", 0)), 0, n_lanes - 1))
                route = RouteLanes(nav, lane_idx)
                ln, ls = route.locate(s)
                cls = MVehicle if kind == "cut_in" else SVehicle
                v = self.spawn_object(cls, vehicle_config={"spawn_lane_index": ln.index, "spawn_longitude": ls,
                                                           "enable_reverse": False})
                actor = {"kind": kind, "obj": v, "route": route, "lane_idx": lane_idx, "prev_steer": 0.0}
                if kind == "cut_in":
                    actor.update(target_route=ego_route, speed_kmh=float(spec.get("speed_kmh", 22.0)),
                                 trigger_gap_m=float(spec.get("trigger_gap_m", 16.0)), changing=False)
                self.actors.append(actor)

    def reset(self):
        self.clear_objects(list(self.spawned_objects.keys()), force_destroy=True)
        self.actors = []

    def before_step(self):
        ego = self._ego()
        if ego is None:
            return {}
        for a in self.actors:
            obj = a["obj"]
            if a["kind"] == "pedestrian_crossing":
                if not a["triggered"] and np.linalg.norm(np.asarray(ego.position) - a["start"]) < a["trigger_m"]:
                    a["triggered"] = True
                walked = float(np.dot(np.asarray(obj.position) - a["start"], a["dir"]))
                was_moving = a.get("moving", False)
                a["moving"] = a["triggered"] and walked < a["length"]
                if a["moving"] != was_moving:
                    # Pedestrian.set_velocity() also re-applies the node transform (standup), which
                    # teleports the body back to its last synced pose; call it only on state changes
                    # (it selects the walking/standing animation) and drive the body directly below.
                    obj._body.setActive(True, True)
                    obj.set_velocity(list(a["dir"]), a["speed"] if a["moving"] else 0.0)
                self._apply_walk(a)
            elif a["kind"] == "stopped_vehicle":
                obj.before_step([0.0, -1.0])
            elif a["kind"] == "cut_in":
                ego_s, _ = a["target_route"].project(ego.position)
                my_s, _ = a["target_route"].project(obj.position)
                if not a["changing"] and 0 < my_s - ego_s < a["trigger_gap_m"]:
                    a["changing"] = True
                route = a["target_route"] if a["changing"] else a["route"]
                obj.before_step(self._drive(obj, route, a))
        return {}

    def step(self):
        """Called every 0.02 s physics substep: hold the walking speed (ground friction slows bodies)."""
        for a in self.actors:
            if a["kind"] == "pedestrian_crossing":
                self._apply_walk(a)
        return {}

    @staticmethod
    def _apply_walk(a: dict) -> None:
        from panda3d.core import LVector3
        body = a["obj"]._body
        v = a["speed"] if a.get("moving") else 0.0
        body.setLinearVelocity(LVector3(a["dir"][0] * v, a["dir"][1] * v, body.getLinearVelocity()[2]))

    def _drive(self, v, route: RouteLanes, a: dict):
        """Lookahead steering onto `route` + speed hold (same law family as the ego baseline)."""
        s, _ = route.project(v.position)
        speed = v.speed_km_h / 3.6
        target = route.point(s + max(6.0, speed * 1.4))
        d = target - np.asarray(v.position)
        err = (math.atan2(d[1], d[0]) - v.heading_theta + math.pi) % (2 * math.pi) - math.pi
        steer = 0.5 * a["prev_steer"] + 0.5 * float(np.clip(1.5 * err, -1, 1))
        a["prev_steer"] = steer
        throttle = float(np.clip((a["speed_kmh"] - v.speed_km_h) * 0.08, -0.6, 0.5))
        return [steer, throttle]

    def after_step(self, *args, **kwargs):
        for a in self.actors:
            if a["kind"] != "pedestrian_crossing":
                a["obj"].after_step()
        return {}
