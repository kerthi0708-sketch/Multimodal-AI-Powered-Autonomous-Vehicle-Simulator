"""Three.js adapter: MetaDrive-compatible map replica, LiDAR road ROI, rider filtering, signal planner."""
import math

import numpy as np
import pytest

from avsim.control.signal_planner import SignalPlanner
from avsim.fusion.camera_model import CameraModel
from avsim.server.threejs_bridge import PACKET_KEYS, _filter_for_fusion
from avsim.sim.lanes import LaneGeometry
from avsim.sim.threejs_map import CircularLane, EgoAgent, Navigation, StraightLane, ThreeMap

# eastbound straight (two lanes, kerb lane first) feeding a CCW half circle, like web/src/three/street.ts
R = 60.0
MAP = {"segments": [
    {"id": "EW0+", "next": "CE", "lanes": [
        {"id": "EW0+1", "kind": "straight", "width": 3.5, "length": 480, "start": [-240, 5.25], "heading": 0.0},
        {"id": "EW0+0", "kind": "straight", "width": 3.5, "length": 480, "start": [-240, 1.75], "heading": 0.0}],
     "stops": [{"s": 226.5, "heads": [[10.05, 8.4, 4.35], [-13.5, 8.4, 4.35]]}]},
    {"id": "CE", "next": None, "lanes": [
        {"id": "CE1", "kind": "arc", "width": 3.5, "length": (R - 5.25) * math.pi, "center": [240, 60],
         "radius": R - 5.25, "phi0": -math.pi / 2, "dir": 1, "angle": math.pi},
        {"id": "CE0", "kind": "arc", "width": 3.5, "length": (R - 1.75) * math.pi, "center": [240, 60],
         "radius": R - 1.75, "phi0": -math.pi / 2, "dir": 1, "angle": math.pi}], "stops": []},
]}


def test_lane_roundtrip_and_conventions():
    m = ThreeMap(MAP)
    for seg in m.segments.values():
        for ln in seg.lanes:
            for s in (0.0, ln.length * 0.3, ln.length):
                for lat in (-1.0, 0.0, 1.2):
                    s2, lat2 = ln.local_coordinates(ln.position(s, lat))
                    assert s2 == pytest.approx(s, abs=1e-6) and lat2 == pytest.approx(lat, abs=1e-6)
    st, arc = m.segments["EW0+"].lanes[0], m.segments["CE"].lanes[0]
    # MetaDrive convention: lateral > 0 = right of travel (south of an eastbound lane in X/Y = (x, -z))
    assert st.local_coordinates([0.0, 5.25 - 1.0])[1] == pytest.approx(1.0)
    # continuity: the straight lane ends where the arc starts, with the same heading
    assert np.allclose(st.position(st.length, 0), arc.position(0, 0))
    assert arc.heading_theta_at(0) == pytest.approx(0.0)
    assert arc.heading_theta_at(arc.length) == pytest.approx(math.pi)
    assert isinstance(arc, CircularLane) and isinstance(st, StraightLane)


def test_lane_geometry_and_navigation_work_unchanged():
    m = ThreeMap(MAP)
    seg, lane, s, lat = m.locate((235.0, 5.0), 0.0)
    lg = LaneGeometry(EgoAgent(235.0, -5.0, 0.0, 10.0, Navigation(seg, lane), 35, 2.64))
    st = lg.state()
    assert st["lane_index"] == 0 and st["lane_count"] == 2       # kerb lane is the leftmost reference lane
    path = lg.centerline(lg.lane, ahead=40)                       # continues onto the curve
    assert path[-1][1] > 5.25 + 2.0
    on_curve = m.locate((240 + (R - 5.25), 60.0), math.pi / 2)
    assert on_curve is not None and on_curve[1].id == "CE1"


def test_lidar_roi_keeps_road_and_drops_kerbside():
    m = ThreeMap(MAP)
    pts = np.array([[0.0, 3.0], [0.0, 7.4], [0.0, 8.4], [240 + R, 60.0], [240 + R + 9.0, 60.0]])
    assert m.on_road(pts).tolist() == [True, True, False, True, False]


def test_rider_is_not_a_pedestrian_and_non_road_classes_dropped():
    objs = [{"class": "motorcycle", "bbox": [100, 100, 140, 180]}, {"class": "person", "bbox": [105, 80, 135, 150]},
            {"class": "person", "bbox": [400, 100, 420, 160]}, {"class": "potted plant", "bbox": [0, 0, 5, 5]},
            {"class": "bus", "bbox": [600, 100, 700, 200]}, {"class": "person", "bbox": [620, 120, 640, 170]},
            {"class": "traffic light", "bbox": [300, 10, 310, 40]}]
    out = _filter_for_fusion(objs)
    assert [o["class"] for o in out] == ["motorcycle", "person", "bus"]


def test_packet_schema_has_no_road_user_fields():
    assert PACKET_KEYS == {"seq", "t", "pose", "lidar", "mode", "driver", "set_kmh"}


def test_signal_planner_is_conservative_without_detections():
    m = ThreeMap(MAP)
    seg = m.segments["EW0+"]
    cam = CameraModel(960, 540, 60.0, 35.98, 1.32, 0.45)
    sp = SignalPlanner()
    frame = np.zeros((540, 960, 3), np.uint8)
    out = sp.update(0.0, frame, [], cam, seg, s_ego=200.0, ego_pos=np.array([-40.0, 5.25]), ego_heading=0.0, v=8.0, front_m=2.12)
    assert out["active"] and out["state"] == "unknown" and out["decision"] == "STOP"
    assert out["stop"][0] == pytest.approx(226.5 - 200.0 - 2.12)


def test_path_aware_safety_net_ignores_inside_of_curve():
    from avsim.control.decision import path_net_range
    n = 720
    R = 55.0
    s = np.linspace(0, 40, 21)
    path = np.column_stack([R * np.sin(s / R), R * (1 - np.cos(s / R))])        # left curve
    cloud = np.ones(n)
    # obstacle straight ahead at 20 m (inside of the curve: adjacent lane), and one on the path at 30 m
    cloud[0] = 20 / 50
    a = 30 / R
    p = np.array([R * np.sin(a), R * (1 - np.cos(a))])
    cloud[int(round(np.arctan2(p[1], p[0]) / (2 * np.pi) * n))] = np.hypot(*p) / 50
    assert path_net_range(cloud, path, 1.2, 50.0) == pytest.approx(np.hypot(*p), abs=0.5)
    straight = np.column_stack([s, np.zeros_like(s)])
    assert path_net_range(cloud, straight, 1.2, 50.0) == pytest.approx(20.0)


def test_camera_only_needs_lidar_confirmation():
    from avsim.server.threejs_bridge import _confirm_camera_only
    cloud = np.ones(720)
    cloud[0] = 20.0 / 50.0                       # one return straight ahead at 20 m
    objs = [{"id": "a", "source": "camera", "x": 6.0, "y": -1.9, "range_m": 6.3, "zone": "IN_PATH", "path_s": 6.0},
            {"id": "b", "source": "camera", "x": 19.0, "y": 0.5, "range_m": 19.0, "zone": "IN_PATH", "path_s": 19.0},
            {"id": "c", "source": "camera", "x": 45.0, "y": 0.0, "range_m": 45.0, "zone": "IN_PATH", "path_s": 45.0}]
    sc = _confirm_camera_only({"objects": objs, "lead_id": "a"}, cloud)
    assert objs[0]["unconfirmed"] and objs[0]["zone"] == "OTHER"
    assert "unconfirmed" not in objs[1] and "unconfirmed" not in objs[2]   # LiDAR-backed / beyond cross-check range
    assert sc["lead_id"] == "b"


def test_truncated_box_alongside_is_not_in_path():
    from avsim.fusion.camera_model import CameraModel
    from avsim.server.threejs_bridge import _confirm_camera_only
    cam = CameraModel(width=960, height=540, hfov_deg=60, vfov_deg=36, height_m=1.32, forward_m=0.45, lateral_m=0.0,
                      pitch_deg=0.0)
    cloud = np.ones(720)
    cloud[700] = math.hypot(5.5, -2.4) / 50.0          # bus flank to the front-right
    u_flank = float(cam.project_ego([[5.5, -2.3]])[0, 0])
    bus = {"id": "bus", "source": "camera", "x": 5.42, "y": -1.96, "range_m": 5.8, "zone": "IN_PATH", "path_s": 5.4,
           "path_lateral": -1.96, "bbox": [u_flank, 100, 960, 500]}
    car = {"id": "car", "source": "camera", "x": 5.42, "y": -0.2, "range_m": 5.4, "zone": "IN_PATH", "path_s": 5.4,
           "path_lateral": -0.2, "bbox": [300, 100, 960, 500]}       # cut off on the right but spans the path
    cloud[0] = 5.0 / 50.0
    sc = _confirm_camera_only({"objects": [bus, car], "lead_id": "bus"}, cloud, cam)
    assert bus["zone"] == "OTHER" and bus.get("truncated_clear")
    assert car["zone"] == "IN_PATH" and sc["lead_id"] == "car"
