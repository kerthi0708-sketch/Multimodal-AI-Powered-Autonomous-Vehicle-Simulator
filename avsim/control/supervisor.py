"""Safety supervisor: live driver alerts in BOTH modes, plus optional AEB assist in manual mode.

Alerts (code, level):
  COLLISION_RISK   critical  in-path object with TTC below FCW threshold, or inside stopping distance
  AEB_ACTIVE       critical  emergency braking engaged (autopilot or manual assist)
  PEDESTRIAN       warning   raw YOLO 'pedestrian' (persisting >= 3 frames) near the path / ego lane
  OBSTACLE_AHEAD   warning   UNCLASSIFIED (LiDAR-only) obstacle in path within 30 m
  LANE_DEPARTURE   warning   ego body within 0.15 m of a lane boundary, drifting out, no indicator
  PERCEPTION_DEGRADED warning detections stale
  FORWARD_VEHICLE  info      lead vehicle in path within 40 m
Raised after `raise_ticks` consecutive ticks (critical: immediately); held `hold_s` after clearing.
"""
from __future__ import annotations

from dataclasses import dataclass

from avsim.fusion.scene import ADJ_L, ADJ_R, EGO_LANE, IN_PATH
from avsim.perception.class_map import UNCLASSIFIED, VEHICLE

LEVEL_ORDER = {"critical": 0, "warning": 1, "info": 2}


def _stop_d(closing, ego_stop_d: float) -> float:
    """Colab stopping-distance formula on closing speed when known (else the ego-speed value)."""
    if closing is None:
        return ego_stop_d
    c = max(float(closing), 0.0)
    return 5.0 + c * 0.5 + c * c / 8.0


@dataclass
class SupervisorParams:
    fcw_ttc_s: float = 2.5
    forward_vehicle_m: float = 40.0
    pedestrian_m: float = 35.0
    obstacle_m: float = 30.0
    lane_edge_margin_m: float = 0.15
    ego_half_width_m: float = 0.95
    raise_ticks: int = 2
    hold_s: float = 0.6
    pedestrian_min_frames: int = 3
    manual_aeb_assist: bool = True


class SafetySupervisor:
    def __init__(self, params: SupervisorParams | None = None):
        self.p = params or SupervisorParams()
        self.reset()

    def reset(self) -> None:
        self._count: dict[str, int] = {}
        self._active: dict[str, dict] = {}
        self._ped_frames: dict[str, int] = {}

    def evaluate(self, t: float, scene: dict | None, lane_state: dict | None, speed_kmh: float,
                 decision: dict | None, stopping_distance_m: float, indicators: tuple[bool, bool],
                 perception_stale: bool, manual_aeb: bool) -> list[dict]:
        p = self.p
        raw: dict[str, dict] = {}
        objs = scene["objects"] if scene else []
        lead = None
        if scene and scene.get("lead_id"):
            lead = next((o for o in objs if o["id"] == scene["lead_id"]), None)

        # collision risk
        for o in objs:
            if o["zone"] != IN_PATH or o["range_m"] is None or o["x"] <= 0:
                continue
            ttc = o.get("ttc_s")
            if (ttc is not None and ttc < p.fcw_ttc_s) or (
                    o["range_m"] <= _stop_d(o.get("closing_mps"), stopping_distance_m) and speed_kmh > 3):
                raw["COLLISION_RISK"] = {"level": "critical", "object": o["id"], "range_m": o["range_m"],
                                         "ttc_s": ttc, "text": f"Collision risk {o['range_m']:.0f} m"
                                         + (f" · TTC {ttc:.1f} s" if ttc else "")}
                break
        if (decision and decision.get("aeb")) or manual_aeb:
            raw["AEB_ACTIVE"] = {"level": "critical", "text": "Emergency braking"}

        # pedestrians (raw class, persistent track)
        seen = set()
        for o in objs:
            if o.get("class") != "pedestrian":
                continue
            key = o["id"]
            seen.add(key)
            self._ped_frames[key] = self._ped_frames.get(key, 0) + 1
            near = o["range_m"] is not None and o["range_m"] < p.pedestrian_m and o["x"] > 0
            relevant = o["zone"] in (IN_PATH, EGO_LANE, ADJ_L, ADJ_R) or (o["path_lateral"] is not None
                                                                          and abs(o["path_lateral"]) < 5)
            if self._ped_frames[key] >= p.pedestrian_min_frames and near and relevant:
                raw["PEDESTRIAN"] = {"level": "warning", "object": key, "range_m": o["range_m"],
                                     "text": f"Pedestrian ahead {o['range_m']:.0f} m"}
        self._ped_frames = {k: v for k, v in self._ped_frames.items() if k in seen}

        # Stationary LiDAR-only obstacle in path (moving ones are reported as objects ahead)
        for o in objs:
            if o["category"] == UNCLASSIFIED and o["zone"] == IN_PATH and o["range_m"] is not None \
                    and o["range_m"] < p.obstacle_m and (o.get("speed_mps") is None or o["speed_mps"] < 1.5):
                moving = (o.get("speed_mps") or 0) >= 0.5
                raw["OBSTACLE_AHEAD"] = {"level": "warning", "object": o["id"], "range_m": o["range_m"],
                                         "text": f"{'Moving object' if moving else 'Obstacle'} ahead {o['range_m']:.0f} m (LiDAR)"}
                break

        # forward vehicle
        if lead is not None and lead["range_m"] < p.forward_vehicle_m and (
                lead["category"] == VEHICLE or (lead["category"] == UNCLASSIFIED and (lead.get("speed_mps") or 0) >= 1.5)):
            what = "Vehicle" if lead["category"] == VEHICLE else "Object (LiDAR)"
            raw["FORWARD_VEHICLE"] = {"level": "info", "object": lead["id"], "range_m": lead["range_m"],
                                      "text": f"{what} ahead {lead['range_m']:.0f} m"}

        # lane departure (driver warning; suppressed by the matching indicator)
        if lane_state and speed_kmh > 10:
            left_gap = lane_state["dist_left_boundary_m"] - p.ego_half_width_m
            right_gap = lane_state["dist_right_boundary_m"] - p.ego_half_width_m
            he = lane_state["heading_error_rad"]
            if left_gap < p.lane_edge_margin_m and he > -0.005 and not indicators[0]:
                raw["LANE_DEPARTURE"] = {"level": "warning", "side": "left", "text": "Lane departure ◀"}
            elif right_gap < p.lane_edge_margin_m and he < 0.005 and not indicators[1]:
                raw["LANE_DEPARTURE"] = {"level": "warning", "side": "right", "text": "Lane departure ▶"}

        if perception_stale:
            raw["PERCEPTION_DEGRADED"] = {"level": "warning", "text": "Perception degraded"}

        # debounce + hold
        for code in list(self._count):
            if code not in raw:
                self._count[code] = 0
        for code, a in raw.items():
            self._count[code] = self._count.get(code, 0) + 1
            if a["level"] == "critical" or self._count[code] >= p.raise_ticks:
                self._active[code] = {**a, "code": code, "since": self._active.get(code, {}).get("since", t),
                                      "last": t}
        for code in list(self._active):
            if code not in raw and t - self._active[code]["last"] > p.hold_s:
                del self._active[code]
        return sorted(self._active.values(), key=lambda a: (LEVEL_ORDER[a["level"]], a["code"]))

    def manual_aeb_needed(self, scene: dict | None, speed_kmh: float, stopping_distance_m: float,
                          full_brake_ttc_s: float = 0.9, latency_s: float = 0.0) -> bool:
        """AEB assist in manual mode: only for imminent collisions. latency_s (perception age + command interval)
        moves the trigger earlier by the distance covered before the brake command can take effect."""
        if not self.p.manual_aeb_assist or not scene or speed_kmh < 3:
            return False
        lat = min(max(latency_s, 0.0), 0.6)
        for o in scene["objects"]:
            if o["zone"] != IN_PATH or o["range_m"] is None or o["x"] <= 0:
                continue
            ttc = o.get("ttc_s")
            closing = o.get("closing_mps")
            if (ttc is not None and ttc < full_brake_ttc_s + lat) or \
                    o["range_m"] <= 0.6 * _stop_d(closing, stopping_distance_m) + max(closing or 0.0, 0.0) * lat:
                return True
        return False
