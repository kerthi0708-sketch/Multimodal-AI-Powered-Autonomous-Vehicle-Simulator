"""Phase 3 geometry units (pure math, no simulator)."""
import math

import numpy as np
import pytest

from avsim.fusion.camera_model import CameraModel
from avsim.fusion.lidar import cluster_points, lidar_points
from avsim.fusion.path import kinematic_rollout, point_to_path

CAM = CameraModel(960, 540, 60.0, 35.9834, height_m=2.03, forward_m=0.8, pitch_deg=-0.4)


def test_square_pixels_from_fov():
    assert CAM.fx == pytest.approx(831.38, abs=0.05)
    assert CAM.fy == pytest.approx(CAM.fx, rel=1e-3)


@pytest.mark.parametrize("x,y", [(5, 0), (12, 3.5), (40, -3.5), (60, 7)])
def test_project_backproject_roundtrip_with_pitch(x, y):
    u, v = CAM.project_ego([[x, y, 0.0]])[0]
    gx, gy = CAM.ground_point(u, v)
    assert gx == pytest.approx(x, abs=1e-6) and gy == pytest.approx(y, abs=1e-6)


def test_points_behind_or_above_horizon():
    assert np.isnan(CAM.project_ego([[0.2, 0, 0]])[0]).all()
    assert CAM.ground_point(480, 100) is None


def test_column_bearing_sign():
    assert CAM.column_bearing(0) == pytest.approx(math.radians(30), abs=1e-6)   # left edge = +30 deg
    assert CAM.column_bearing(960) == pytest.approx(-math.radians(30), abs=1e-6)


def test_lidar_ray_geometry_ccw_from_forward():
    cloud = np.ones(240)
    cloud[0] = 0.2      # 10 m straight ahead
    cloud[60] = 0.1     # 5 m at +90 deg (left)
    idx, d, pts = lidar_points(cloud, 50.0)
    assert list(idx) == [0, 60]
    assert pts[0] == pytest.approx([10.0, 0.0], abs=1e-9)
    assert pts[1] == pytest.approx([0.0, 5.0], abs=1e-9)


def test_lidar_clustering_and_wraparound():
    cloud = np.ones(240)
    cloud[[238, 239, 0, 1]] = 0.2      # one object straddling ray 0
    cloud[[100, 101]] = 0.3            # another object
    idx, d, pts = lidar_points(cloud, 50.0)
    cl = cluster_points(idx, d, pts, 240)
    assert sorted(len(c.ranges) for c in cl) == [2, 4]


def test_point_to_path_sign_and_station():
    path = np.column_stack([np.arange(0, 50, 2.0), np.zeros(25)])
    s, lat = point_to_path(path, (20, 1.5))
    assert s == pytest.approx(20) and lat == pytest.approx(1.5)
    s, lat = point_to_path(path, (70, -2.0))         # beyond the end: extended
    assert s == pytest.approx(70) and lat == pytest.approx(-2.0)


def test_kinematic_rollout_bends_left_for_positive_steer():
    p = kinematic_rollout(10.0, 0.2, 40.0)
    assert p[-1, 1] > 1.0 and p[-1, 0] > 0
    straight = kinematic_rollout(10.0, 0.0, 40.0)
    assert np.allclose(straight[:, 1], 0)
