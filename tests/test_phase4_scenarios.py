"""Phase 4/7: full-pipeline autopilot scenarios (MetaDrive + YOLO worker + fusion + decision engine).

Full suite results: reports/phase4_autopilot_suite.json (python -m avsim.eval.autopilot_eval).
"""
import json

import numpy as np
import pytest

from avsim.paths import REPORTS_DIR

pytestmark = [pytest.mark.sim, pytest.mark.gpu]


@pytest.fixture(scope="module")
def client():
    from avsim.perception.client import PerceptionClient
    c = PerceptionClient(960, 540)
    c.wait_ready()
    yield c
    c.close()


@pytest.mark.legacy
@pytest.mark.parametrize("name", ["colab_sc_seed42", "stopped_vehicle", "pedestrian_crossing", "cut_in"])
def test_scenario(name, client):
    from avsim.eval.autopilot_eval import run_scenario
    r = run_scenario(name, client=client)
    (REPORTS_DIR / f"test_scenario_{name}.json").write_text(json.dumps(r, indent=2))
    assert r["passed"], r
    if name == "colab_sc_seed42":
        assert r["mean_lateral_error_m"] <= 0.06 and r["max_lateral_error_m"] <= 0.45
        assert r["aeb_activations"] == 0


@pytest.mark.legacy
def test_scenario_actors_are_physical():
    """The scripted pedestrian/vehicle are real physics objects: the LiDAR sees them."""
    from avsim.config.scenarios import PRESETS
    from avsim.sim.env import SimConfig, SimEnv
    for pid in ("stopped_vehicle", "pedestrian_crossing"):
        sim = SimEnv(SimConfig(chase_camera=False, **PRESETS[pid]["sim"]))
        try:
            sim.reset()
            mgr = sim.engine.managers["scenario_events"]
            assert len(mgr.actors) == 1
            hits = 0
            for _ in range(250):                   # drive towards the actor
                sim.step([0.0, 0.4])
                hits = max(hits, int((sim.lidar() < 0.999).sum()))
                if sim.agent.speed_km_h > 35:
                    sim.step([0.0, -0.2])
            assert hits > 0, pid
        finally:
            sim.close()
