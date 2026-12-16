"""Driver input model: turns keyboard/gamepad state into smooth MetaDrive actions.

Digital keys are ramped like a driving game: throttle and brake build up,
steering is rate-limited, speed-sensitive and self-centring. Analogue gamepad
axes bypass the ramps. Output: MetaDrive action [steer, throttle_brake] in
[-1, 1]; positive steer = left, negative throttle_brake = brake.
"""
from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class InputState:
    """Raw controls from the UI (latest value wins)."""
    throttle: bool = False
    brake: bool = False
    left: bool = False
    right: bool = False
    handbrake: bool = False
    indicator_left: bool = False
    indicator_right: bool = False
    # Optional analogue axes (gamepad). None = not in use.
    steer_axis: float | None = None      # -1 (right) .. 1 (left)
    throttle_axis: float | None = None   # 0 .. 1
    brake_axis: float | None = None      # 0 .. 1

    def update(self, **kw) -> None:
        for k, v in kw.items():
            if hasattr(self, k):
                setattr(self, k, v)


@dataclass
class InputTuning:
    throttle_rise: float = 1.6      # per second
    throttle_fall: float = 4.0
    brake_rise: float = 3.0
    brake_fall: float = 6.0
    steer_rate: float = 2.2         # per second at standstill
    steer_return: float = 3.5       # self-centring rate
    steer_speed_ref_kmh: float = 40.0
    min_steer_limit: float = 0.30   # steering authority left at high speed
    steer_limit_speed_kmh: float = 110.0
    deadzone: float = 0.08


def _approach(value: float, target: float, rate: float, dt: float) -> float:
    step = rate * dt
    if value < target:
        return min(target, value + step)
    return max(target, value - step)


@dataclass
class DriverInput:
    tuning: InputTuning = field(default_factory=InputTuning)
    state: InputState = field(default_factory=InputState)
    steer: float = 0.0
    throttle: float = 0.0
    brake: float = 0.0

    def reset(self) -> None:
        self.steer = self.throttle = self.brake = 0.0
        self.state = InputState()

    def steer_limit(self, speed_kmh: float) -> float:
        t = self.tuning
        frac = min(max(speed_kmh, 0.0) / t.steer_limit_speed_kmh, 1.0)
        return 1.0 - frac * (1.0 - t.min_steer_limit)

    def update(self, dt: float, speed_kmh: float) -> tuple[float, float]:
        s, t = self.state, self.tuning
        # ---- longitudinal ----
        if s.throttle_axis is not None or s.brake_axis is not None:
            self.throttle = _dz(s.throttle_axis or 0.0, t.deadzone)
            self.brake = _dz(s.brake_axis or 0.0, t.deadzone)
        else:
            self.throttle = _approach(self.throttle, 1.0 if s.throttle else 0.0,
                                      t.throttle_rise if s.throttle else t.throttle_fall, dt)
            self.brake = _approach(self.brake, 1.0 if s.brake else 0.0,
                                   t.brake_rise if s.brake else t.brake_fall, dt)
        if s.handbrake:
            self.brake = 1.0
        # ---- lateral ----
        limit = self.steer_limit(speed_kmh)
        if s.steer_axis is not None:
            self.steer = _dz(s.steer_axis, t.deadzone) * limit
        else:
            direction = (1.0 if s.left else 0.0) - (1.0 if s.right else 0.0)
            if direction:
                rate = t.steer_rate / (1.0 + max(speed_kmh, 0.0) / t.steer_speed_ref_kmh)
                # counter-steering snaps back faster
                if self.steer * direction < 0:
                    rate = max(rate, t.steer_return)
                self.steer = _approach(self.steer, direction * limit, rate, dt)
            else:
                self.steer = _approach(self.steer, 0.0, t.steer_return, dt)
        self.steer = max(-limit, min(limit, self.steer))
        return self.action()

    def action(self) -> tuple[float, float]:
        # Brake always wins over throttle.
        longitudinal = -self.brake if self.brake > 0.02 else self.throttle
        return float(self.steer), float(longitudinal)

    @property
    def driver_brake_request(self) -> bool:
        s = self.state
        return s.brake or s.handbrake or (s.brake_axis or 0.0) > self.tuning.deadzone

    @property
    def driver_steer_request(self) -> bool:
        s = self.state
        return s.left or s.right or abs(s.steer_axis or 0.0) > 0.25


def _dz(v: float, dz: float) -> float:
    if abs(v) < dz:
        return 0.0
    sign = 1.0 if v > 0 else -1.0
    return sign * (abs(v) - dz) / (1.0 - dz)
