"""Phase 4 decision/supervisor logic (formula-level; full-pipeline scenarios are in test_phase4_scenarios.py)."""
import math

import numpy as np
import pytest

from avsim.control.decision import DecisionEngine, DecisionParams, path_max_curvature
from avsim.control.supervisor import SafetySupervisor


def obj(i, zone, x, y=0.0, rng=None, cat="VEHICLE", cls="car", ttc=None, cut_in=False, path_lat=0.0, src="fused"):
    return {"id": i, "zone": zone, "x": x, "y": y, "range_m": rng if rng is not None else math.hypot(x, y),
            "category": cat, "class": cls, "ttc_s": ttc, "cut_in": cut_in, "path_lateral": path_lat,
            "source": src}


def test_lead_ignores_adjacent_and_uses_cut_in_only_for_acc():
    e = DecisionEngine(DecisionParams())
    scene = {"objects": [obj("A", "ADJACENT_LEFT", 10, 3.5), obj("B", "IN_PATH", 30),
                         obj("C", "ADJACENT_RIGHT", 15, -3.0, cut_in=True),
                         obj("D", "ADJACENT_RIGHT", 2.0, -2.6, cut_in=True)]}   # alongside: ignored
    assert e.select_lead(scene)["id"] == "C"                         # ACC: cut-in counts
    assert e.select_lead(scene, include_cut_ins=False)["id"] == "B"  # AEB: in-path only
    scene = {"objects": [obj("A", "ADJACENT_LEFT", 10, 3.5)]}
    assert e.select_lead(scene) is None


def test_path_curvature_preview():
    R = 40.0
    th = np.linspace(0, 1.2, 40)
    arc = np.column_stack([R * np.sin(th), R * (1 - np.cos(th))])
    assert path_max_curvature(arc, 30) == pytest.approx(1 / R, rel=0.05)
    straight = np.column_stack([np.arange(0, 40, 2.0), np.zeros(20)])
    assert path_max_curvature(straight, 30) == pytest.approx(0.0, abs=1e-9)


def test_colab_profile_keeps_original_envelope():
    p = DecisionParams.colab_profile()
    assert (p.set_speed_kmh, p.curve_mode, p.curve_speed_kmh, p.lateral_law) == (20, "fixed", 15, "colab")
    assert (p.min_gap_m, p.time_headway_s) == (8.0, 1.5)


LANE = {"dist_left_boundary_m": 1.75, "dist_right_boundary_m": 1.75, "heading_error_rad": 0.0}


def run_sup(sup, scene, ticks=3, lane=LANE, speed=40.0, indicators=(False, False), t0=0.0, **kw):
    out = []
    for k in range(ticks):
        out = sup.evaluate(t0 + 0.04 * k, scene, lane, speed, kw.get("decision"), kw.get("stop_d", 15.0),
                           indicators, False, False)
    return {a["code"]: a for a in out}


def test_collision_risk_on_low_ttc_in_path_only():
    s = SafetySupervisor()
    a = run_sup(s, {"objects": [obj("A", "IN_PATH", 20, ttc=1.8)], "lead_id": "A"}, ticks=1)
    assert a["COLLISION_RISK"]["level"] == "critical"                   # critical: immediate
    s = SafetySupervisor()
    a = run_sup(s, {"objects": [obj("A", "ADJACENT_LEFT", 20, 3.5, ttc=1.0)], "lead_id": None})
    assert "COLLISION_RISK" not in a


def test_pedestrian_alert_needs_persistence_and_raw_class():
    s = SafetySupervisor()
    ped = obj("C7", "EGO_LANE", 20, cat="VRU", cls="pedestrian")
    a = run_sup(s, {"objects": [ped], "lead_id": None}, ticks=2)
    assert "PEDESTRIAN" not in a
    a = run_sup(s, {"objects": [ped], "lead_id": None}, ticks=2, t0=0.08)
    assert "PEDESTRIAN" in a
    s = SafetySupervisor()   # a motorcycle is VRU but not a pedestrian alert
    a = run_sup(s, {"objects": [obj("C8", "EGO_LANE", 20, cat="VRU", cls="motorcycle")], "lead_id": None}, ticks=5)
    assert "PEDESTRIAN" not in a


def test_lane_departure_and_indicator_suppression():
    lane = {"dist_left_boundary_m": 1.0, "dist_right_boundary_m": 2.5, "heading_error_rad": 0.02}
    a = run_sup(SafetySupervisor(), {"objects": [], "lead_id": None}, lane=lane)
    assert a["LANE_DEPARTURE"]["side"] == "left"
    a = run_sup(SafetySupervisor(), {"objects": [], "lead_id": None}, lane=lane, indicators=(True, False))
    assert "LANE_DEPARTURE" not in a


def test_alert_hold_after_clear():
    s = SafetySupervisor()
    run_sup(s, {"objects": [obj("A", "IN_PATH", 20, ttc=1.5)], "lead_id": "A"}, ticks=2)
    a = run_sup(s, {"objects": [], "lead_id": None}, ticks=1, t0=0.3)
    assert "COLLISION_RISK" in a                                      # held 0.6 s
    a = run_sup(s, {"objects": [], "lead_id": None}, ticks=1, t0=1.0)
    assert "COLLISION_RISK" not in a


def test_manual_aeb_assist_only_when_imminent():
    s = SafetySupervisor()
    assert s.manual_aeb_needed({"objects": [obj("A", "IN_PATH", 20, ttc=0.7)]}, 50, 20)
    assert not s.manual_aeb_needed({"objects": [obj("A", "IN_PATH", 20, ttc=2.0)]}, 50, 20)
    assert s.manual_aeb_needed({"objects": [obj("A", "IN_PATH", 8)]}, 40, 15)       # inside 0.6 x stopping distance
    assert not s.manual_aeb_needed({"objects": [obj("A", "ADJACENT_LEFT", 5, 3.4)]}, 40, 15)


def test_vru_like_uses_motion_when_labels_fail():
    from avsim.control.decision import vru_like
    assert vru_like(obj("A", "IN_PATH", 20, cat="VRU", cls="pedestrian"))
    walker = obj("L1", "ADJACENT_RIGHT", 30, -4, cat="UNCLASSIFIED", cls=None, src="lidar")
    walker.update(speed_mps=1.4, rel_vy=1.3)
    assert vru_like(walker)
    mislabel = obj("C3", "ADJACENT_RIGHT", 28, -2.4, cat="TRAFFIC_CONTROL", cls="traffic_signal")
    mislabel.update(speed_mps=1.4, rel_vy=1.4)
    assert vru_like(mislabel)
    slow_car = obj("L3", "ADJACENT_LEFT", 20, 3.5, cat="UNCLASSIFIED", cls=None, src="lidar")
    slow_car.update(speed_mps=1.5, rel_vy=0.1, extent_m=2.4)
    assert not vru_like(slow_car)                     # jam traffic: walking pace but car-sized footprint
    car = obj("L2", "ADJACENT_LEFT", 20, 3.5, cat="UNCLASSIFIED", cls=None, src="lidar")
    car.update(speed_mps=9.0, rel_vy=0.1)
    assert not vru_like(car)
    fast_moto = obj("C5", "ADJACENT_RIGHT", 25, -3, cat="VRU", cls="motorcycle")
    fast_moto.update(speed_mps=8.0, rel_vy=1.0)
    assert not vru_like(fast_moto)                    # a 'motorcycle' at 29 km/h changing lane: vehicle-like
    sign = obj("C9", "OTHER", 30, 6, cat="TRAFFIC_CONTROL", cls="traffic_sign")
    sign.update(speed_mps=0.0, rel_vy=0.0)
    assert not vru_like(sign)


def test_collision_risk_uses_closing_speed_when_known():
    s = SafetySupervisor()
    follow = obj("A", "IN_PATH", 24)                  # following at 40 km/h, same speed as lead
    follow["closing_mps"] = 0.2
    a = run_sup(s, {"objects": [follow], "lead_id": "A"}, ticks=3, speed=40, stop_d=25.6)
    assert "COLLISION_RISK" not in a
    s = SafetySupervisor()
    stopped = obj("B", "IN_PATH", 24)                 # stationary obstacle: closing = ego speed
    stopped["closing_mps"] = 11.1
    a = run_sup(s, {"objects": [stopped], "lead_id": "B"}, ticks=1, speed=40, stop_d=25.6)
    assert "COLLISION_RISK" in a


def test_colab_profile_keeps_ego_speed_aeb():
    assert DecisionParams.colab_profile().aeb_relative_speed is False
    assert DecisionParams().aeb_relative_speed is True
