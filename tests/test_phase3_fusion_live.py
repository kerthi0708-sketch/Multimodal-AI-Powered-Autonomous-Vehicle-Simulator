"""Phase 3: fusion on live simulator data (perception, LiDAR, lanes)."""
import json
import math

import numpy as np
import pytest
from panda3d.core import LPoint3f, Point2, Point3

from avsim.control.baseline import BaselineController
from avsim.fusion.camera_model import CameraModel
from avsim.perception.client import PerceptionClient
from avsim.sim.env import SimConfig, SimEnv
from avsim.sim.loop import AUTOPILOT, MANUAL, SimLoop

pytestmark = pytest.mark.sim


def test_camera_model_matches_renderer_projection():
    """Ground points under traffic vehicles: our pinhole model vs Panda3D's lens (GT used to validate only)."""
    sim = SimEnv(SimConfig(map="SCrCX", seed=7, traffic_density=0.3, chase_camera=False))
    try:
        sim.reset()
        ctrl = BaselineController(dt=sim.cfg.dt)
        errs = []
        for k in range(300):
            a, _ = ctrl.act(sim.agent, sim.lidar())
            sim.step(a)
            if k % 10:
                continue
            cm = CameraModel.from_sim(sim)
            ag = sim.agent
            p0, h = np.asarray(ag.position), ag.heading_theta
            for v in sim.engine.traffic_manager.vehicles:
                if v is ag:
                    continue
                d = np.asarray(v.position) - p0
                x, y = d[0] * math.cos(h) + d[1] * math.sin(h), -d[0] * math.sin(h) + d[1] * math.cos(h)
                if not (5 < x < 60 and abs(y) < 15):
                    continue
                pc = sim.fpv.cam.getRelativePoint(sim.engine.render, LPoint3f(v.position[0], v.position[1], 0.0))
                p2 = Point2()
                if not sim.fpv.get_lens().project(Point3(pc), p2):
                    continue
                ref = np.array([(p2.x + 1) / 2 * 960, (1 - p2.y) / 2 * 540])
                errs.append(np.hypot(*(cm.project_ego([[x, y, 0]])[0] - ref)))
        assert len(errs) > 20
        assert max(errs) < 0.5, max(errs)
    finally:
        sim.close()


@pytest.mark.legacy
@pytest.mark.gpu
def test_live_scene_fusion_and_overlay():
    lp = SimLoop(SimConfig(map="SCrCX", seed=7, traffic_density=0.3, chase_camera=False))
    client = PerceptionClient(*lp.cfg.resolution)
    try:
        client.wait_ready()
        lp.attach_perception(client)
        lp.reset()
        lp.set_mode(AUTOPILOT)
        sources, zones, leads = set(), set(), 0
        for i in range(250):
            t = lp.tick(substeps=2)
            for o in t["scene"]["objects"]:
                sources.add(o["source"]); zones.add(o["zone"])
            leads += t["scene"]["lead_id"] is not None
        assert {"fused", "lidar"} <= sources
        assert "IN_PATH" in zones and ({"ADJACENT_LEFT", "ADJACENT_RIGHT"} & zones)
        assert leads > 50
        g = lp.overlay_geometry()
        assert g["source"] == "simulator_map" and len(g["path_img"]) > 3
        ego_lane = next(l for l in g["lanes"] if l["is_ego"])
        assert len(ego_lane["left_img"]) > 5
        # ego lane boundaries straddle the image centre near the bottom of the frame
        assert ego_lane["left_img"][0][0] < 480 < ego_lane["right_img"][0][0]
        json.dumps({"telemetry": t, "overlay": g})              # wire-serialisable
        # manual mode: predicted path follows steering
        lp.set_mode(MANUAL)
        lp.driver.state.update(left=True)
        for _ in range(8):
            t = lp.tick(substeps=2)
        assert lp.path_ego[-1, 1] > 0.5
    finally:
        lp.close()
        client.close()


@pytest.mark.legacy
@pytest.mark.gpu
def test_fusion_accuracy_regression():
    from avsim.eval.fusion_eval import evaluate
    r = evaluate(ticks=300, scenarios=[("SCrCX", 7, 0.3)])
    assert r["range_error_m"]["fused"]["mae"] < 0.5
    assert r["lane_assignment_accuracy"]["fused"] > 0.9
    cov = r["ego_lane_hazard_coverage_50m"]
    assert cov["fused_system"]["rate"] > cov["camera"]["rate"]
    assert r["lead_vehicle"]["range_error"]["mae"] < 0.5
