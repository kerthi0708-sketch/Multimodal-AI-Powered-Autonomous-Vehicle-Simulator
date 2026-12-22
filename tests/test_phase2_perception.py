"""Phase 2: perception worker integrated in the live loop (both modes), device switch, accuracy."""
import json

import numpy as np
import pytest

from avsim.paths import REPORTS_DIR
from avsim.perception.client import PerceptionClient
from avsim.sim.env import SimConfig
from avsim.sim.loop import AUTOPILOT, MANUAL, SimLoop

pytestmark = [pytest.mark.sim, pytest.mark.gpu]


@pytest.mark.legacy
def test_detection_active_in_both_modes_live():
    # Long straight road so the manual phase (throttle only, no steering) stays on the road.
    lp = SimLoop(SimConfig(map="SSSS", seed=3, traffic_density=0.3, chase_camera=False))
    w, h = lp.cfg.resolution
    client = PerceptionClient(w, h, device="auto")
    try:
        info = client.wait_ready()
        assert "GPU" in info["device"]
        lp.attach_perception(client)
        lp.reset()
        stats = {AUTOPILOT: [], MANUAL: []}
        lp.set_mode(AUTOPILOT)
        for i in range(500):
            if i == 250:
                lp.set_mode(MANUAL)
            if lp.mode == MANUAL:                            # gentle manual speed hold ~20 km/h
                lp.driver.state.update(throttle=lp.sim.agent.speed_km_h < 20)
            t = lp.tick()
            p = t["perception"]
            if p["frame_id"] is not None:
                stats[t["mode"]].append((p["age_frames"], len(p["objects"]),
                                         sum(o["track_id"] is not None for o in p["objects"]), p["fps"]))
            if t["status"] == "ended":
                break
        rep = {}
        for mode, rows in stats.items():
            a = np.array(rows, dtype=float)
            rep[mode] = {"frames_with_results": len(rows), "median_age_frames": float(np.median(a[:, 0])),
                         "frames_with_detections_pct": round(100 * float((a[:, 1] > 0).mean()), 1),
                         "tracked_objects_total": int(a[:, 2].sum()),
                         "perception_fps_median": float(np.median(a[:, 3]))}
            assert len(rows) > 100, mode
            assert rep[mode]["median_age_frames"] <= 2, rep
            assert rep[mode]["frames_with_detections_pct"] > 30, rep
            assert rep[mode]["tracked_objects_total"] > 0, rep
        (REPORTS_DIR / "phase2_live_perception.json").write_text(json.dumps(rep, indent=2))
    finally:
        lp.close()
        client.close()


@pytest.mark.legacy
def test_switch_to_cpu_inference():
    lp = SimLoop(SimConfig(map="SC", seed=42, traffic_density=0.3, chase_camera=False))
    w, h = lp.cfg.resolution
    client = PerceptionClient(w, h, device="auto")
    try:
        client.wait_ready()
        client.restart("cpu")
        info = client.wait_ready()
        assert info["device"] == "CPU FP32" and info["imgsz"] == 480
        lp.attach_perception(client)
        lp.reset()
        lp.set_mode(AUTOPILOT)
        got = 0
        for _ in range(150):
            t = lp.tick()
            got += t["perception"]["frame_id"] is not None
        assert got > 50
        assert client.status()["alive"]
    finally:
        lp.close()
        client.close()


@pytest.mark.legacy
def test_detection_accuracy_regression():
    """Short version of avsim.eval.detection_eval (full results in reports/phase2_*.json)."""
    import avsim.eval.detection_eval as de
    old = de.SCENARIOS
    de.SCENARIOS = [("SCrCX", 7, 0.3)]
    try:
        r = de.evaluate(ticks=300, conf=0.15)
    finally:
        de.SCENARIOS = old
    assert r["precision"] >= 0.85
    assert r["recall"]["all"]["recall"] >= 0.25
    assert r["obstacle_category_rate"] >= 0.98      # every matched vehicle is an obstacle (VEHICLE or VRU)
    assert r["category_accuracy_vehicle"] >= 0.70   # 0.966 over 3 scenarios; lower on short single runs
