"""Unit tests for the reconstructed baseline control laws (formula level).

Lane geometry uses real MetaDrive lane classes (StraightLane / CircularLane).
"""
import math

import numpy as np
import pytest
from metadrive.component.lane.circular_lane import CircularLane
from metadrive.component.lane.straight_lane import StraightLane

from avsim.control.baseline import (BaselineController, BaselineParams, front_distance, is_circular,
                                    lookahead_target, wrap_angle)

P = BaselineParams()


def test_sector_rays_match_colab_indices_at_240():
    from avsim.control.baseline import sector_rays
    assert sector_rays(240, 15.0) == (11, 10)        # Colab: [:11] and [-10:]
    assert sector_rays(720, 15.0) == (31, 30)        # same +/-15 deg at 0.5 deg spacing


def test_front_sector_uses_rays_minus10_to_plus10():
    cloud = np.ones(240)
    cloud[11] = 0.1          # 16.5 deg left: outside the sector
    cloud[-11] = 0.1         # 16.5 deg right: outside
    assert front_distance(cloud, P) == pytest.approx(50.0)
    cloud[10] = 0.5          # 15 deg left: inside
    assert front_distance(cloud, P) == pytest.approx(25.0)
    cloud[-10] = 0.2         # 15 deg right: inside
    assert front_distance(cloud, P) == pytest.approx(10.0)


@pytest.mark.parametrize("dist,expected", [(8.0, 0.0), (5.0, 0.0), (12.0, (4 / 1.5) * 3.6), (50.0, 20.0)])
def test_target_speed_time_headway(dist, expected):
    lane = StraightLane([0, 0], [100, 0])
    assert BaselineController(P).target_speed_kmh(dist, lane) == pytest.approx(expected)


def test_curve_speed_limit():
    lane = CircularLane([0, 0], 50, 0, math.pi / 2, True)
    assert is_circular(lane)
    assert BaselineController(P).target_speed_kmh(50.0, lane) == pytest.approx(15.0)


def test_stopping_distance_formula():
    c = BaselineController(P)
    v = 5.0
    assert c.stopping_distance(v) == pytest.approx(5.0 + v * 0.5 + v * v / 8.0)


def test_aeb_overrides_throttle():
    c = BaselineController(P)
    lane = StraightLane([0, 0], [100, 0])
    thr, dbg = c.longitudinal(speed_kmh=36.0, front_dist_m=10.0, lane=lane)  # stop dist @10 m/s = 22.5 m
    assert dbg["aeb"] and thr == -1.0 and dbg["aeb_rising"]
    thr, dbg = c.longitudinal(speed_kmh=36.0, front_dist_m=10.0, lane=lane)
    assert dbg["aeb"] and not dbg["aeb_rising"]


def test_throttle_clip_and_smoothing_at_reference_rate():
    c = BaselineController(P, dt=0.1)
    lane = StraightLane([0, 0], [100, 0])
    thr, _ = c.longitudinal(speed_kmh=0.0, front_dist_m=50.0, lane=lane)
    # raw = clip(20 * 0.06, -0.6, 0.35) = 0.35; smoothed = 0.7*0 + 0.3*0.35
    assert thr == pytest.approx(0.3 * 0.35)


def test_smoothing_time_constant_preserved_at_25hz():
    c10, c25 = BaselineController(P, dt=0.1), BaselineController(P, dt=0.04)
    # After 0.2 s the remaining weight of the initial value must match.
    assert c10.w_thr ** 2 == pytest.approx(c25.w_thr ** 5)
    assert c10.w_steer ** 2 == pytest.approx(c25.w_steer ** 5)


def test_lookahead_distance_and_next_lane():
    lane = StraightLane([0, 0], [10, 0])
    nxt = StraightLane([10, 0], [10, 50])  # turns 90 deg left
    target, s, lat, L = lookahead_target(np.array([8.0, 0.0]), 10.0, lane, nxt, P)
    assert L == pytest.approx(12.0)  # max(4, 10 * 1.2)
    assert target == pytest.approx([10.0, 10.0])  # 8 + 12 = 20 -> 10 m along next lane
    _, _, _, L = lookahead_target(np.array([0.0, 0.0]), 1.0, lane, nxt, P)
    assert L == pytest.approx(4.0)


def test_steering_sign_and_gain():
    c = BaselineController(P, dt=0.1)
    lane = StraightLane([0, 0], [100, 0])
    # Vehicle on the lane centre, heading 0.2 rad to the left -> heading error -0.2
    steer, dbg = c.steering(np.array([0.0, 0.0]), 0.2, 2.0, lane, None)
    assert dbg["heading_error"] == pytest.approx(-0.2)
    assert steer == pytest.approx(0.5 * 1.5 * -0.2)


def test_wrap_angle():
    assert wrap_angle(3 * math.pi / 2) == pytest.approx(-math.pi / 2)
    assert wrap_angle(-3 * math.pi / 2) == pytest.approx(math.pi / 2)
