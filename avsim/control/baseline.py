"""Reconstruction of the original Colab rule-based controller (baseline).

Specification supplied by the project owner (Colab scripts were lost):

Steering
    lane-local (s, lateral) -> lookahead L = max(4.0, v_mps * 1.2)
    target point on current lane, or on the next reference lane past its end
    heading_error = wrap(atan2(target - pos) - heading)
    steer = clip(1.5 * heading_error, -1, 1); steer = 0.5 * prev + 0.5 * steer
ACC
    front_distance = min(LiDAR rays [-10:] + [:11])   (ray 0 = straight ahead; ±15° @ 240 rays)
    target_kmh = clip((front_distance - 8.0) / 1.5 * 3.6, 0, 20); 15 km/h on circular lanes
    throttle = clip((target_kmh - speed_kmh) * 0.06, -0.6, 0.35); throttle = 0.7 * prev + 0.3 * throttle
AEB
    stopping = 5.0 + v * 0.5 + v^2 / 8.0;  front_distance <= stopping -> throttle = -1.0

The two smoothing filters were defined per Colab step (MetaDrive default
decision_repeat=5 -> dt=0.1 s). For other control rates the filter weights are
converted so the time constant is preserved; at dt=0.1 s they are exactly the
Colab values. These are simulation parameters, not validated real-world values.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, asdict

import numpy as np


@dataclass
class BaselineParams:
    max_speed_kmh: float = 20.0
    curve_speed_kmh: float = 15.0
    min_gap_m: float = 8.0
    time_headway_s: float = 1.5
    steering_gain: float = 1.5
    lookahead_min_m: float = 4.0
    lookahead_time_s: float = 1.2
    steer_prev_weight: float = 0.5      # per reference step
    throttle_prev_weight: float = 0.7   # per reference step
    speed_gain: float = 0.06
    throttle_min: float = -0.6
    throttle_max: float = 0.35
    aeb_base_m: float = 5.0
    aeb_time_s: float = 0.5
    aeb_decel_term: float = 8.0          # v^2 / 8
    front_sector_deg: float = 15.0       # Colab: rays [-10:] + [:11] at 240 rays = -15 .. +15 deg
    lidar_range_m: float = 50.0
    reference_dt: float = 0.1            # Colab control period

    def as_dict(self) -> dict:
        return asdict(self)


def wrap_angle(a: float) -> float:
    return (a + math.pi) % (2 * math.pi) - math.pi


def sector_rays(n_rays: int, half_angle_deg: float) -> tuple[int, int]:
    """(left_count, right_count) for a forward sector; 240 rays / 15 deg -> (11, 10) = Colab [:11] + [-10:]."""
    k = int(round(half_angle_deg / 360.0 * n_rays))
    return k + 1, k


def front_distance(cloud: np.ndarray, params: BaselineParams) -> float:
    """Minimum distance (m) in the forward LiDAR sector. `cloud` is normalised [0, 1]."""
    cloud = np.asarray(cloud, dtype=float)
    left, right = sector_rays(len(cloud), params.front_sector_deg)
    sector = np.concatenate([cloud[-right:], cloud[:left]])
    return float(sector.min() * params.lidar_range_m)


def _prev_weight(w_ref: float, dt: float, dt_ref: float) -> float:
    """Convert a per-reference-step smoothing weight to an equivalent weight at dt."""
    return w_ref ** (dt / dt_ref)


def is_circular(lane) -> bool:
    return type(lane).__name__ == "CircularLane"


def select_next_lane(current_lane, next_ref_lanes):
    """Pick the next reference lane whose start is laterally closest to the current lane's end."""
    if not next_ref_lanes:
        return None
    end = current_lane.position(current_lane.length, 0)
    return min(next_ref_lanes, key=lambda ln: float(np.linalg.norm(ln.position(0, 0) - end)))


def lookahead_target(position, speed_mps, lane, next_lane, params: BaselineParams):
    s, lateral = lane.local_coordinates(position)
    lookahead = max(params.lookahead_min_m, speed_mps * params.lookahead_time_s)
    target_s = s + lookahead
    if target_s > lane.length and next_lane is not None:
        target = next_lane.position(target_s - lane.length, 0)
    else:
        target = lane.position(target_s, 0)
    return np.asarray(target, dtype=float), float(s), float(lateral), lookahead


class BaselineController:
    """Stateful baseline controller. Call `reset()` at episode start."""

    def __init__(self, params: BaselineParams | None = None, dt: float = 0.1):
        self.p = params or BaselineParams()
        self.set_dt(dt)
        self.reset()

    def set_dt(self, dt: float) -> None:
        """Control period for the next step (the real-time loop varies it with adaptive substeps)."""
        self.dt = dt
        self.w_steer = _prev_weight(self.p.steer_prev_weight, dt, self.p.reference_dt)
        self.w_thr = _prev_weight(self.p.throttle_prev_weight, dt, self.p.reference_dt)

    def reset(self, steer: float = 0.0, throttle: float = 0.0) -> None:
        """Reset filter state. Passing the current commands gives a bumpless mode transfer."""
        self.prev_steer = float(steer)
        self.prev_throttle = float(throttle)
        self.aeb_active = False

    # --- individual laws (exposed for the decision engine and tests) ---
    def steering(self, position, heading, speed_mps, lane, next_lane):
        target, s, lateral, lookahead = lookahead_target(position, speed_mps, lane, next_lane, self.p)
        d = target - np.asarray(position, dtype=float)
        heading_error = wrap_angle(math.atan2(d[1], d[0]) - heading)
        raw = float(np.clip(self.p.steering_gain * heading_error, -1.0, 1.0))
        steer = self.w_steer * self.prev_steer + (1 - self.w_steer) * raw
        self.prev_steer = steer
        return steer, dict(s=s, lateral=lateral, lookahead=lookahead, heading_error=heading_error,
                           target=target.tolist())

    def target_speed_kmh(self, front_dist_m: float, lane) -> float:
        tgt = float(np.clip((front_dist_m - self.p.min_gap_m) / self.p.time_headway_s * 3.6,
                            0.0, self.p.max_speed_kmh))
        if is_circular(lane):
            tgt = min(tgt, self.p.curve_speed_kmh)
        return tgt

    def stopping_distance(self, speed_mps: float) -> float:
        return self.p.aeb_base_m + speed_mps * self.p.aeb_time_s + speed_mps ** 2 / self.p.aeb_decel_term

    def longitudinal(self, speed_kmh: float, front_dist_m: float, lane, target_kmh: float | None = None):
        if target_kmh is None:
            target_kmh = self.target_speed_kmh(front_dist_m, lane)
        raw = float(np.clip((target_kmh - speed_kmh) * self.p.speed_gain, self.p.throttle_min, self.p.throttle_max))
        throttle = self.w_thr * self.prev_throttle + (1 - self.w_thr) * raw
        stop_d = self.stopping_distance(speed_kmh / 3.6)
        aeb = front_dist_m <= stop_d
        if aeb:
            throttle = -1.0
        self.prev_throttle = throttle
        aeb_rising = aeb and not self.aeb_active
        self.aeb_active = aeb
        return throttle, dict(target_kmh=target_kmh, stopping_distance=stop_d, aeb=aeb, aeb_rising=aeb_rising)

    # --- full baseline step from a MetaDrive agent ---
    def act(self, agent, lidar_cloud):
        nav = agent.navigation
        lane = nav.current_lane
        next_lane = select_next_lane(lane, nav.next_ref_lanes) if nav.next_ref_lanes else None
        speed_kmh = float(agent.speed_km_h)
        steer, sdbg = self.steering(agent.position, agent.heading_theta, speed_kmh / 3.6, lane, next_lane)
        fd = front_distance(lidar_cloud, self.p)
        throttle, ldbg = self.longitudinal(speed_kmh, fd, lane)
        return [steer, throttle], dict(front_distance=fd, speed_kmh=speed_kmh, circular=is_circular(lane),
                                       **sdbg, **ldbg)
