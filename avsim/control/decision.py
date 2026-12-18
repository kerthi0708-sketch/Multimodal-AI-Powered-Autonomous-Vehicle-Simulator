"""Autopilot decision engine: camera detections + LiDAR + lane geometry -> steering/throttle/brake.

Built on the validated Colab baseline laws (avsim/control/baseline.py):
- Lateral: the same lookahead steering law on the simulator lane geometry.
- Longitudinal: the same time-headway target speed and throttle law, but the lead
  object comes from SCENE FUSION (lane/path-aware YOLO+LiDAR objects and LiDAR-only
  obstacles) instead of a raw +/-15 deg LiDAR cone that also catches adjacent lanes.
- Category-aware behaviour: vulnerable road users get a larger gap, a speed cap
  when near the path and earlier TTC braking stages.
- Braking: the Colab stopping-distance AEB rule stays primary (velocity-free, robust);
  TTC stages add forward-collision warning and partial braking.
- Independent LiDAR safety net: a narrow raw-LiDAR sector straight ahead can always
  trigger AEB, whatever perception and fusion concluded.
- Degraded mode when perception is stale: speed cap; minimal-risk stop if it stays stale.
Simulation parameters only, not validated for real vehicles.
"""
from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field

import numpy as np

from avsim.control.baseline import BaselineController, BaselineParams
from avsim.fusion.scene import IN_PATH
from avsim.perception.class_map import TRAFFIC_CONTROL, UNCLASSIFIED, VRU

CRUISE, FOLLOW, STOP_HOLD, AEB, DEGRADED, MRM = "CRUISE", "FOLLOW", "STOP_HOLD", "AEB", "DEGRADED", "MINIMAL_RISK_STOP"


@dataclass
class DecisionParams:
    set_speed_kmh: float = 40.0
    speed_limit_kmh: float = 50.0
    curve_mode: str = "lateral_accel"     # "lateral_accel" | "fixed" (Colab: 15 km/h on circular lanes)
    curve_speed_kmh: float = 15.0
    max_lat_accel: float = 2.0            # m/s^2 comfort limit for curve speed
    curve_preview_extra_m: float = 15.0
    min_gap_m: float = 8.0                # Colab
    time_headway_s: float = 1.5           # Colab
    vru_min_gap_m: float = 12.0
    vru_near_path_speed_kmh: float = 20.0
    vru_near_path_m: float = 40.0
    vru_caution_lateral_m: float = 6.0    # VRU this close to the path (laterally) caps speed
    vru_yield_margin_s: float = 2.0       # yield if the VRU will be in the corridor within arrival +/- margin
    corridor_half_width_m: float = 1.65
    lead_max_range_m: float = 50.0
    fcw_ttc_s: float = 2.5
    partial_brake_ttc_s: float = 1.5
    full_brake_ttc_s: float = 0.9
    vru_ttc_factor: float = 1.3
    partial_brake: float = -0.5
    safety_sector_deg: float = 4.5        # raw-LiDAR safety net half-angle
    stale_degraded_s: float = 0.3
    stale_mrm_s: float = 1.5
    degraded_speed_kmh: float = 25.0
    mrm_decel_cmd: float = -0.3
    throttle_max: float = 0.5
    lateral_law: str = "pure_pursuit"     # "pure_pursuit" | "colab" (1.5 x heading error; valid <= ~20 km/h)
    stop_decel_mps2: float = 2.0          # stop-line approach profile (camera-perceived signals, road end)
    # Optional kinematic ACC cap: target <= v_lead + sqrt(2 a (range - gap)); the lead counts as stationary
    # until its fused speed is known. None = original range-only law (MetaDrive default).
    lead_comfort_decel_mps2: float | None = None
    # Optional path-aware LiDAR safety net: raw returns within this half-width of the planned path's arc
    # (instead of the straight +-safety_sector_deg cone, which looks across the inside of tight curves).
    safety_net_path_half_width_m: float | None = None
    stop_margin_m: float = 1.5
    # Speed-tracking lag allowance for the stop profile: v*t_lag + v^2/(2a) = d - margin. 0 = original profile.
    stop_lag_s: float = 0.0
    # Stopping-distance AEB on CLOSING speed (fall back to ego speed when unknown). With ego speed, the
    # ACC following gap lies inside the AEB envelope above ~30 km/h and normal following triggers AEB.
    aeb_relative_speed: bool = True
    baseline: BaselineParams = field(default_factory=BaselineParams)

    @classmethod
    def colab_profile(cls) -> "DecisionParams":
        """Speed envelope of the Colab baseline (max 20 km/h, 15 km/h on curves)."""
        return cls(set_speed_kmh=20.0, speed_limit_kmh=20.0, curve_mode="fixed", curve_speed_kmh=15.0,
                   throttle_max=0.35, lateral_law="colab", aeb_relative_speed=False)

    def as_dict(self) -> dict:
        return asdict(self)


def vru_like(o: dict) -> bool:
    """Camera VRU, or any LiDAR-only / mislabelled object that MOVES like a pedestrian
    (walking pace or clear lateral motion). Raw labels on synthetic frames are unreliable
    (a crossing pedestrian was labelled bicycle/animal/traffic_signal before 'pedestrian')."""
    if o["category"] == VRU:
        # Sim-to-real gap: distant cars are often labelled 'motorcycle'. A "VRU" moving faster than
        # cycling pace is treated as vehicle-like (no crossing yield); pedestrians always count.
        sp = o.get("speed_mps")
        return o.get("class") == "pedestrian" or sp is None or sp < 4.0
    if o["category"] not in (UNCLASSIFIED, TRAFFIC_CONTROL):
        return False
    sp = o.get("speed_mps")
    if sp is None:
        return False
    ext = o.get("extent_m")
    if ext is not None and ext > 1.2:          # LiDAR footprint too large for a person (slow car in a jam)
        return False
    lateral_motion = o.get("rel_vy") is not None and abs(o["rel_vy"]) > 0.5
    return 0.5 < sp < 3.0 or (lateral_motion and sp < 6.0)


def path_net_range(cloud: np.ndarray, path_ego: np.ndarray, half_width: float, max_range: float) -> float:
    """Nearest raw LiDAR return inside the planned path's swept corridor. The path is approximated by the
    circular arc through the ego origin (tangent to its heading) and the path point ~15 m ahead."""
    n = len(cloud)
    idx = np.nonzero(cloud < 0.999)[0]
    if not len(idx):
        return max_range
    d = cloud[idx] * max_range
    a = idx * (2 * np.pi / n)
    x, y = d * np.cos(a), d * np.sin(a)
    pd = np.hypot(path_ego[:, 0], path_ego[:, 1])
    px, py = path_ego[int(np.argmin(np.abs(pd - 15.0)))]
    k = 2 * py / max(px * px + py * py, 1e-6)
    if abs(k) < 1e-4:
        inside = (x > 0) & (np.abs(y) <= half_width)
    else:
        r = 1.0 / k                                     # signed radius; centre (0, r)
        lat = np.abs(np.hypot(x, y - r) - abs(r))
        ang = np.arctan2(x, np.sign(r) * (r - y))       # angle travelled along the arc
        inside = (lat <= half_width) & (ang > 0) & (ang < np.pi / 2)
    return float(d[inside].min()) if inside.any() else max_range


def path_max_curvature(path_ego: np.ndarray, within_m: float) -> float:
    """Largest |curvature| along the planned path within a preview distance."""
    if path_ego is None or len(path_ego) < 3:
        return 0.0
    d = np.diff(path_ego, axis=0)
    seg = np.hypot(d[:, 0], d[:, 1])
    s = np.concatenate([[0], np.cumsum(seg)])
    hd = np.unwrap(np.arctan2(d[:, 1], d[:, 0]))
    k = np.abs(np.diff(hd)) / np.maximum(seg[1:], 1e-3)
    mask = s[1:-1] <= within_m
    return float(k[mask].max()) if mask.any() else 0.0


class DecisionEngine:
    def __init__(self, params: DecisionParams | None = None, dt: float = 0.04):
        self.p = params or DecisionParams()
        bp = BaselineParams(**{**asdict(self.p.baseline), "throttle_max": self.p.throttle_max,
                               "max_speed_kmh": max(self.p.set_speed_kmh, self.p.speed_limit_kmh)})
        self.ctrl = BaselineController(bp, dt=dt)
        self.state = CRUISE

    def reset(self, steer: float = 0.0, throttle: float = 0.0) -> None:
        self.ctrl.reset(steer=steer, throttle=throttle)
        self.state = CRUISE

    # ------------------------------------------------------------------ helpers
    def select_lead(self, scene: dict | None, include_cut_ins: bool = True):
        """Nearest in-path object; with include_cut_ins, adjacent vehicles cutting in also count
        (used for ACC following only, never for emergency braking)."""
        if not scene:
            return None
        cands = [o for o in scene["objects"] if o["zone"] == IN_PATH and o["range_m"] is not None
                 and o["x"] > 0 and o["range_m"] <= self.p.lead_max_range_m]
        if include_cut_ins:
            cands += [o for o in scene["objects"] if o.get("cut_in") and o["range_m"] is not None
                      and 4.0 < o["x"] < 40]          # ahead of the ego's front bumper, not alongside
        return min(cands, key=lambda o: o["range_m"]) if cands else None

    def _steer(self, agent, v: float, lane, next_lane):
        if self.p.lateral_law == "colab":
            return self.ctrl.steering(agent.position, agent.heading_theta, v, lane, next_lane)
        # pure pursuit on the same lookahead target: delta = atan(2 L sin(alpha) / Ld)
        from avsim.control.baseline import lookahead_target, wrap_angle
        target, s, lateral, ld = lookahead_target(agent.position, v, lane, next_lane, self.ctrl.p)
        d = target - np.asarray(agent.position, dtype=float)
        alpha = wrap_angle(math.atan2(d[1], d[0]) - agent.heading_theta)
        dist = max(float(np.hypot(*d)), 1e-3)
        wb = float(getattr(agent, "FRONT_WHEELBASE", 1.05) + getattr(agent, "REAR_WHEELBASE", 1.42))
        delta = math.atan2(2 * wb * math.sin(alpha), dist)
        raw = float(np.clip(delta / math.radians(agent.max_steering), -1.0, 1.0))
        c = self.ctrl
        steer = c.w_steer * c.prev_steer + (1 - c.w_steer) * raw
        c.prev_steer = steer
        return steer, dict(s=s, lateral=lateral, lookahead=ld, heading_error=alpha, target=target.tolist())

    def cruise_target_kmh(self, lane, path_ego, speed_mps: float) -> tuple[float, str]:
        p = self.p
        target, reason = min(p.set_speed_kmh, p.speed_limit_kmh), "set_speed"
        if p.curve_mode == "fixed":
            if lane.state()["is_curve"] and p.curve_speed_kmh < target:
                target, reason = p.curve_speed_kmh, "curve"
        else:
            preview = speed_mps ** 2 / (2 * 1.5) + p.curve_preview_extra_m
            k = path_max_curvature(path_ego, preview)
            if k > 1e-4:
                v_curve = math.sqrt(p.max_lat_accel / k) * 3.6
                if v_curve < target:
                    target, reason = v_curve, "curve"
        return target, reason

    # ------------------------------------------------------------------ main
    def act(self, agent, lane, scene: dict | None, path_ego, lidar_cloud, perception_age_s: float | None,
            dt: float, stop_constraint: tuple[float, str] | None = None) -> tuple[tuple[float, float], dict]:
        """stop_constraint: optional (distance to a stop line from the front bumper in m, reason), e.g. from
        the camera signal planner; the target speed follows a comfortable stopping profile to that line."""
        p = self.p
        self.ctrl.set_dt(dt)
        nav = agent.navigation
        from avsim.control.baseline import select_next_lane
        next_lane = select_next_lane(nav.current_lane, nav.next_ref_lanes) if nav.next_ref_lanes else None
        v = float(agent.speed_km_h) / 3.6
        steer, sdbg = self._steer(agent, v, nav.current_lane, next_lane)

        target, reason = self.cruise_target_kmh(lane, path_ego, v)
        if stop_constraint is not None:
            d_stop, why = stop_constraint
            a, tl = p.stop_decel_mps2, p.stop_lag_s
            v_stop = (math.sqrt((a * tl) ** 2 + 2 * a * max(d_stop - p.stop_margin_m, 0.0)) - a * tl) * 3.6
            if v_stop < target:
                target, reason = v_stop, why
        lead = self.select_lead(scene)                              # ACC (includes cut-ins)
        hazard = self.select_lead(scene, include_cut_ins=False)    # AEB (in-path only)
        lead_range = float("inf")
        is_vru = False
        if lead is not None:
            is_vru = vru_like(lead)
            gap = p.vru_min_gap_m if is_vru else p.min_gap_m
            lead_range = float(lead["range_m"])
            follow = float(np.clip((lead_range - gap) / p.time_headway_s * 3.6, 0.0, target))
            if p.lead_comfort_decel_mps2:
                closing = lead.get("closing_mps")
                v_lead = max(v - closing, 0.0) if closing is not None else 0.0
                v_kin = (v_lead + math.sqrt(2 * p.lead_comfort_decel_mps2 * max(lead_range - gap, 0.0))) * 3.6
                follow = min(follow, v_kin)
            if follow < target:
                target, reason = follow, ("cut_in" if lead.get("cut_in") and lead["zone"] != IN_PATH
                                          else "lead_vru" if is_vru else "lead")
        hazard_range = float(hazard["range_m"]) if hazard is not None else float("inf")
        # Vulnerable road users near the path: caution speed, and yield to predicted crossings
        yield_to = None
        if scene:
            for o in scene["objects"]:
                if not vru_like(o) or o["range_m"] is None or o["x"] is None or o["x"] <= 0 \
                        or o["range_m"] > p.vru_near_path_m or o["path_lateral"] is None:
                    continue
                lat = abs(o["path_lateral"])
                if lat < p.vru_caution_lateral_m and p.vru_near_path_speed_kmh < target:
                    target, reason = p.vru_near_path_speed_kmh, "vru_near_path"
                if o.get("rel_vy") is None:
                    continue
                toward = float(-np.sign(o["path_lateral"]) * o["rel_vy"])
                if toward > 0.2 and lat > p.corridor_half_width_m:
                    t_enter = (lat - p.corridor_half_width_m) / toward
                    t_exit = (lat + p.corridor_half_width_m) / toward
                    t_arrive = o["x"] / max(v, 0.5)
                    if t_enter <= t_arrive + p.vru_yield_margin_s and t_exit >= t_arrive - 1.0:
                        if yield_to is None or o["x"] < yield_to["x"]:
                            yield_to = o
        if yield_to is not None:
            follow = float(np.clip((yield_to["x"] - p.vru_min_gap_m) / p.time_headway_s * 3.6, 0.0, target))
            if follow < target:
                target, reason = follow, "yield_vru"

        # perception health
        state = None
        if perception_age_s is None or perception_age_s > p.stale_degraded_s:
            if perception_age_s is not None and perception_age_s > p.stale_mrm_s:
                state = MRM
                target, reason = 0.0, "perception_lost"
            else:
                state = DEGRADED
                if p.degraded_speed_kmh < target:
                    target, reason = p.degraded_speed_kmh, "perception_degraded"

        # independent raw-LiDAR safety net (narrow sector straight ahead)
        cloud = np.asarray(lidar_cloud, dtype=float)
        if p.safety_net_path_half_width_m and path_ego is not None and len(path_ego) > 2:
            net_range = path_net_range(cloud, path_ego, p.safety_net_path_half_width_m, p.baseline.lidar_range_m)
        else:
            from avsim.control.baseline import sector_rays
            left, right = sector_rays(len(cloud), p.safety_sector_deg)
            net_range = float(np.concatenate([cloud[-right:], cloud[:left]]).min() * p.baseline.lidar_range_m)
        aeb_range = min(hazard_range, net_range)
        # the safety-net return also bounds the ACC target (prevents brake/accelerate chatter)
        if net_range < p.baseline.lidar_range_m * 0.999:
            follow = float(np.clip((net_range - p.min_gap_m) / p.time_headway_s * 3.6, 0.0, target))
            if follow < target:
                target, reason = follow, "lidar_safety_net"

        aeb_source = None
        if p.aeb_relative_speed:
            throttle, ldbg = self.ctrl.longitudinal(v * 3.6, float("inf"), nav.current_lane, target_kmh=target)
            closing = hazard.get("closing_mps") if hazard is not None else None
            v_h = max(closing, 0.0) if closing is not None else v
            stop_h = self.ctrl.stopping_distance(v_h)
            same_obj = hazard is not None and abs(net_range - hazard_range) < 2.0
            stop_n = self.ctrl.stopping_distance(v_h if same_obj else v)
            if hazard_range <= stop_h:
                aeb_source = "stopping_distance"
            elif net_range <= stop_n:
                aeb_source = "lidar_safety_net"
            if aeb_source:
                throttle = -1.0
            ldbg["stopping_distance"] = stop_h
        else:
            throttle, ldbg = self.ctrl.longitudinal(v * 3.6, aeb_range, nav.current_lane, target_kmh=target)
            if ldbg["aeb"]:
                aeb_source = "lidar_safety_net" if net_range < hazard_range else "stopping_distance"
        # TTC stages on the in-path hazard only
        ttc = hazard.get("ttc_s") if hazard else None
        if hazard is not None:
            is_vru = vru_like(hazard)
        stage = None
        if ttc is not None:
            f = p.vru_ttc_factor if is_vru else 1.0
            if ttc < p.full_brake_ttc_s * f:
                stage = "full"
            elif ttc < p.partial_brake_ttc_s * f:
                stage = "partial"
            elif ttc < p.fcw_ttc_s * f:
                stage = "warning"
        if stage == "full" and throttle > -1.0:
            throttle, aeb_source = -1.0, aeb_source or "ttc"
        elif stage == "partial" and throttle > p.partial_brake:
            throttle = p.partial_brake
        if state == MRM and throttle > p.mrm_decel_cmd:
            throttle = p.mrm_decel_cmd
        self.ctrl.prev_throttle = throttle

        if aeb_source is not None or stage == "full":
            self.state = AEB
        elif state is not None:
            self.state = state
        elif v < 0.3 and target < 0.5:
            self.state = STOP_HOLD
        elif reason.startswith("lead") or reason.startswith("signal") or reason.startswith("turn") or reason in (
                "controlled_stop",
                "vru_near_path", "yield_vru", "cut_in", "lidar_safety_net", "road_end"):
            self.state = FOLLOW
        else:
            self.state = CRUISE
        return (float(steer), float(throttle)), {
            "state": self.state, "target_kmh": round(target, 2), "reason": reason,
            "lead_id": lead["id"] if lead else None, "lead_range_m": round(lead_range, 2) if lead else None,
            "lead_category": lead["category"] if lead else None, "lead_ttc_s": ttc,
            "hazard_range_m": round(hazard_range, 2) if hazard is not None else None,
            "yield_to": yield_to["id"] if yield_to else None,
            "ttc_stage": stage, "aeb": aeb_source is not None or stage == "full", "aeb_source": aeb_source,
            "lidar_safety_net_m": round(net_range, 2),
            "stopping_distance_m": round(ldbg["stopping_distance"], 2),
            "lookahead_m": round(sdbg["lookahead"], 2),
        }
