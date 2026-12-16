"""Scenario presets (road, traffic, speed limit, behaviour). Extended in Phase 7."""
from __future__ import annotations

import copy

PRESETS: dict[str, dict] = {
    "free_drive": {
        "title": "Free Drive", "description": "Mixed road with light traffic. Drive yourself or engage autopilot.",
        "sim": {"map": "SCrCX", "seed": 7, "traffic_density": 0.12},
        "decision": {"set_speed_kmh": 40, "speed_limit_kmh": 50},
    },
    "highway_cruise": {
        "title": "Highway Cruise", "description": "Long multi-lane road, moderate traffic, 60 km/h limit.",
        "sim": {"map": "SSCSS", "seed": 21, "traffic_density": 0.15, "lane_num": 3},
        "decision": {"set_speed_kmh": 60, "speed_limit_kmh": 60},
    },
    "dense_traffic": {
        "title": "Dense Traffic", "description": "Stop-and-go following behind slower vehicles.",
        "sim": {"map": "SCrCX", "seed": 7, "traffic_density": 0.3},
        "decision": {"set_speed_kmh": 40, "speed_limit_kmh": 40},
    },
    "curvy_road": {
        "title": "Curvy Road", "description": "Consecutive bends; curve speed adaptation.",
        "sim": {"map": "SCSCS", "seed": 11, "traffic_density": 0.15},
        "decision": {"set_speed_kmh": 50, "speed_limit_kmh": 50},
    },
    "intersection": {
        "title": "Intersection", "description": "Route through a 4-way intersection with cross traffic.",
        "sim": {"map": "SXSCS", "seed": 5, "traffic_density": 0.2},
        "decision": {"set_speed_kmh": 40, "speed_limit_kmh": 40},
    },
    "static_obstacles": {
        "title": "Obstacles On Road", "description": "Broken-down vehicles and cones; LiDAR + camera braking.",
        "sim": {"map": "SCSCS", "seed": 3, "traffic_density": 0.05, "accident_prob": 1.0},
        "decision": {"set_speed_kmh": 40, "speed_limit_kmh": 50},
    },
    "pedestrian_crossing": {
        "title": "Pedestrian Crossing", "description": "A pedestrian crosses ahead. Detect, warn, slow and stop.",
        "sim": {"map": "SSS", "seed": 4, "traffic_density": 0.0,
                "events": [{"kind": "pedestrian_crossing", "at_m": 120, "trigger_m": 60, "speed_mps": 1.4}]},
        "decision": {"set_speed_kmh": 40, "speed_limit_kmh": 40},
    },
    "cut_in": {
        "title": "Cut-In", "description": "A slower car in the next lane cuts in front of you.",
        "sim": {"map": "SSS", "seed": 4, "traffic_density": 0.0,
                "events": [{"kind": "cut_in", "at_m": 45, "lane": 1, "speed_kmh": 20, "trigger_gap_m": 18}]},
        "decision": {"set_speed_kmh": 45, "speed_limit_kmh": 50},
    },
    "stopped_vehicle": {
        "title": "Stopped Vehicle", "description": "A stationary car blocks your lane. Emergency braking test.",
        "sim": {"map": "SSS", "seed": 4, "traffic_density": 0.0,
                "events": [{"kind": "stopped_vehicle", "at_m": 110, "lane": 0}]},
        "decision": {"set_speed_kmh": 50, "speed_limit_kmh": 50},
    },
    "colab_baseline": {
        "title": "Colab Baseline", "description": "Original Colab setup: map SC, seed 42, density 0.2, 20 km/h.",
        "sim": {"map": "SC", "seed": 42, "traffic_density": 0.2},
        "decision": {"set_speed_kmh": 20, "speed_limit_kmh": 20, "curve_mode": "fixed",
                     "curve_speed_kmh": 15, "throttle_max": 0.35},
    },
}

ALLOWED_SIM_KEYS = {"events", "map", "seed", "traffic_density", "traffic_mode", "accident_prob", "lane_num", "lane_width",
                    "quality", "chase_camera", "draw_distance", "shadows", "end_on_collision", "end_on_out_of_road"}
ALLOWED_DECISION_KEYS = {"set_speed_kmh", "speed_limit_kmh", "curve_mode", "curve_speed_kmh", "time_headway_s",
                         "min_gap_m", "throttle_max", "max_lat_accel"}


def build_session(preset: str = "free_drive", overrides: dict | None = None) -> dict:
    """Merge a preset with validated user overrides into a session dict for the sim process."""
    if preset not in PRESETS:
        raise KeyError(f"unknown scenario '{preset}'")
    base = copy.deepcopy(PRESETS[preset])
    ov = overrides or {}
    sim = {**base["sim"], **{k: v for k, v in ov.get("sim", {}).items() if k in ALLOWED_SIM_KEYS}}
    dec = {**base["decision"], **{k: v for k, v in ov.get("decision", {}).items() if k in ALLOWED_DECISION_KEYS}}
    sim.setdefault("chase_camera", True)
    return {
        "preset": preset, "title": base["title"], "sim": sim, "decision": dec,
        "device": ov.get("device", "auto"), "perception": ov.get("perception", True),
        "start_mode": ov.get("start_mode", "manual"), "autopilot_engine": "auto",
    }
