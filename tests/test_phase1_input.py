import pytest

from avsim.sim.input import DriverInput

DT = 0.04


def run(drv, ticks, speed=0.0, **keys):
    drv.state.update(**keys)
    out = None
    for _ in range(ticks):
        out = drv.update(DT, speed)
    return out


def test_throttle_ramps_up_and_releases():
    d = DriverInput()
    steer, longi = run(d, 5, throttle=True)
    assert 0.2 < longi < 0.5                       # ramped, not instant
    steer, longi = run(d, 30, throttle=True)
    assert longi == pytest.approx(1.0)
    steer, longi = run(d, 10, throttle=False)
    assert longi == pytest.approx(0.0)


def test_brake_wins_over_throttle():
    d = DriverInput()
    run(d, 30, throttle=True)
    _, longi = run(d, 3, throttle=True, brake=True)
    assert longi < 0


def test_handbrake_is_full_brake_immediately():
    d = DriverInput()
    _, longi = run(d, 1, handbrake=True)
    assert longi == -1.0


def test_steering_left_positive_rate_limited_and_self_centring():
    d = DriverInput()
    s1, _ = run(d, 2, left=True)
    assert 0 < s1 < 0.3
    s2, _ = run(d, 40, left=True)
    assert s2 == pytest.approx(1.0)
    s3, _ = run(d, 40, left=False)
    assert s3 == pytest.approx(0.0)
    s4, _ = run(d, 40, right=True)
    assert s4 == pytest.approx(-1.0)


def test_steering_authority_reduced_at_speed():
    d = DriverInput()
    s_fast, _ = run(d, 100, speed=100.0, left=True)
    assert s_fast < 0.5
    assert d.steer_limit(0) == 1.0


def test_gamepad_axes_with_deadzone():
    d = DriverInput()
    s, longi = run(d, 1, steer_axis=0.05, throttle_axis=0.5)
    assert s == 0.0 and longi > 0.4
    s, _ = run(d, 1, steer_axis=-1.0)
    assert s == pytest.approx(-1.0)


def test_override_requests():
    d = DriverInput()
    d.state.update(brake=True)
    assert d.driver_brake_request
    d.state.update(brake=False, left=True)
    assert d.driver_steer_request
