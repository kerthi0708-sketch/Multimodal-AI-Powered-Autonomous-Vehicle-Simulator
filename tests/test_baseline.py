"""Reproduction of the original Colab controller baseline (MetaDrive, map SC, seed 42, density 0.2).

Colab reference: arrive_dest, no collision, no out-of-road, 356 steps, mean lateral 0.043 m,
max lateral 0.365 m, avg speed 17.32 km/h, min front LiDAR 32.24 m, 0 AEB activations.
Tolerances allow for environment differences (MetaDrive 0.4.3 here vs 0.4.2.2 in Colab).
"""
import json

import pytest

from avsim.eval.baseline_runner import COLAB_REFERENCE, compare, run_baseline
from avsim.paths import REPORTS_DIR

pytestmark = pytest.mark.sim


def _check(r):
    assert r["arrive_dest"] is True
    assert r["crash"] is False
    assert r["out_of_road"] is False
    assert r["aeb_activations"] == 0
    assert r["mean_lateral_error_m"] <= 0.06
    assert r["max_lateral_error_m"] <= 0.45
    assert r["avg_speed_kmh"] == pytest.approx(COLAB_REFERENCE["avg_speed_kmh"], rel=0.10)
    assert r["sim_time_s"] == pytest.approx(35.6, rel=0.10)


def test_baseline_reproduces_colab_at_10hz():
    rep = run_baseline(42)
    r = rep["result"]
    _check(r)
    assert r["steps"] == pytest.approx(COLAB_REFERENCE["steps"], rel=0.10)
    assert r["min_front_lidar_m"] == pytest.approx(COLAB_REFERENCE["min_front_lidar_m"], rel=0.15)
    assert rep["lidar_orientation"]["ray0_forward_ccw_verified"]
    rep["comparison"] = compare(r)
    (REPORTS_DIR / "test_baseline_10hz.json").write_text(json.dumps(rep, indent=2))


def test_baseline_holds_at_25hz_app_rate():
    rep = run_baseline(42, decision_repeat=2)
    _check(rep["result"])
    assert rep["lidar_orientation"]["ray0_forward_ccw_verified"]
    (REPORTS_DIR / "test_baseline_25hz.json").write_text(json.dumps(rep, indent=2))
