"""Simulation + offscreen rendering + YOLO in separate processes, on live frames."""
import json

import pytest

from avsim.eval.concurrency_bench import run
from avsim.paths import REPORTS_DIR

pytestmark = [pytest.mark.sim, pytest.mark.gpu]


@pytest.mark.legacy
def test_concurrent_sim_render_inference():
    rep = run(duration=15, device="auto", quality="default", chase=False, paced=True, map_="SC", seed=42,
              density=0.2)
    (REPORTS_DIR / "test_concurrency.json").write_text(json.dumps(rep, indent=2))
    sim, per = rep["simulation"], rep["perception"]
    assert sim["collisions"] == 0
    # Floors are conservative: this host also runs other workloads (see PHASE0_REPORT.md).
    assert sim["sim_fps"] >= 12
    assert per["perception_fps"] >= 10
    assert per["end_to_end_ms_median"] < 120
    assert per["mean_detections_per_frame"] > 0
