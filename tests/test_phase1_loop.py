"""Phase 1: real-time loop, manual driving through the input model, mode switching."""
import json
import time

import numpy as np
import pytest

from avsim.paths import REPORTS_DIR
from avsim.sim.env import SimConfig
from avsim.sim.loop import AUTOPILOT, MANUAL, SimLoop

pytestmark = pytest.mark.sim


@pytest.fixture
def loop_empty():
    lp = SimLoop(SimConfig(map="SC", seed=42, traffic_density=0.0, chase_camera=True))
    lp.reset()
    yield lp
    lp.close()


def drive(lp, ticks, **keys):
    lp.driver.state.update(**keys)
    t = None
    for _ in range(ticks):
        t = lp.tick(substeps=2)
    return t


def test_manual_accelerate_steer_brake(loop_empty):
    lp = loop_empty
    t = drive(lp, 100, throttle=True)                       # 4 s full throttle
    assert t["ego"]["speed_kmh"] > 25
    assert t["ego"]["throttle"] > 0.9 and t["ego"]["brake"] == 0
    h0 = t["ego"]["heading_deg"]
    off0 = t["lane"]["lateral_offset_m"]
    t = drive(lp, 5, throttle=False, left=True)             # short left steer
    assert t["ego"]["steer_cmd"] > 0
    assert t["ego"]["heading_deg"] > h0                      # CCW = left
    t = drive(lp, 8, left=False)
    assert t["lane"]["lateral_offset_m"] > off0              # moved left in lane frame
    assert t["status"] == "running", t["events"]
    v_before = t["ego"]["speed_kmh"]
    t = drive(lp, 25, brake=True)                            # 1 s progressive brake
    assert t["ego"]["brake"] > 0.9
    assert t["ego"]["speed_kmh"] < v_before - 15             # > 4 m/s^2 average
    t = drive(lp, 75, brake=True)
    assert t["ego"]["speed_kmh"] < 1.0
    assert t["status"] == "running", t["events"]
    assert t["frame_id"] == 213 and t["sim_time"] == pytest.approx(213 * 0.04)


def test_frames_are_live_and_views_switch(loop_empty):
    lp = loop_empty
    drive(lp, 5, throttle=True)
    f1 = lp.frame().copy()
    lp.set_view("chase")
    drive(lp, 2)
    f2 = lp.frame()
    assert f1.shape == f2.shape == (540, 960, 3)
    assert np.abs(f1.astype(int) - f2.astype(int)).mean() > 10   # different camera
    lp.set_view("fpv")
    assert lp.view == "fpv"


def test_bumpless_engage_and_brake_override(loop_empty):
    lp = loop_empty
    drive(lp, 50, throttle=True)
    drive(lp, 6, throttle=False, left=True)
    steer_before = lp.last_action[0]
    lp.driver.state.update(left=False)
    lp.set_mode(AUTOPILOT)
    t = lp.tick(substeps=2)
    assert t["mode"] == AUTOPILOT
    assert abs(t["ego"]["steer_cmd"] - steer_before) < 0.25   # no steering jump
    t = drive(lp, 1, brake=True)
    assert t["mode"] == MANUAL
    assert any(e["code"] == "autopilot_disengaged" and "brake" in e["text"] for e in t["events"])


def test_autopilot_reaches_destination_with_variable_substeps():
    """Baseline autopilot driven through the loop with 2..4 substeps (variable dt), live traffic."""
    lp = SimLoop(SimConfig(map="SC", seed=42, traffic_density=0.2, chase_camera=False))
    try:
        lp.reset()
        lp.set_mode(AUTOPILOT)
        rng = np.random.default_rng(0)
        lat = []
        for _ in range(2000):
            t = lp.tick(substeps=int(rng.integers(2, 5)))
            lat.append(abs(t["lane"]["lateral_offset_m"]))
            if t["status"] == "ended":
                break
        assert t["end_reason"] == "arrived", t["events"]
        assert np.mean(lat) < 0.06 and np.max(lat) < 0.45
    finally:
        lp.close()


@pytest.mark.legacy
def test_realtime_pacing_with_traffic_rendering():
    """Paced loop: physics must keep real time while render FPS floats."""
    lp = SimLoop(SimConfig(map="SCrCX", seed=7, traffic_density=0.2, chase_camera=False))
    try:
        lp.reset()
        lp.set_mode(AUTOPILOT)
        fps, n, t0 = [], 0, time.perf_counter()
        while time.perf_counter() - t0 < 12:
            t = lp.tick()
            n += 1
            if t["fps"]:
                fps.append(t["fps"])
            if t["status"] == "ended":
                lp.reset(); lp.set_mode(AUTOPILOT)
        wall = time.perf_counter() - t0
        render_fps = n / wall
        rtf = (lp.sim_time if lp.status == "running" else lp.sim_time) / wall
        report = {"render_fps": round(render_fps, 2), "pacer_sim_time": round(lp.pacer.sim_time, 2),
                  "wall_s": round(wall, 2), "real_time_factor": round(lp.pacer.sim_time / wall, 3),
                  "dropped_time_s": round(lp.pacer.dropped_time, 3)}
        (REPORTS_DIR / "phase1_realtime.json").write_text(json.dumps(report, indent=2))
        assert report["real_time_factor"] > 0.93, report
        assert render_fps >= 18, report
    finally:
        lp.close()
