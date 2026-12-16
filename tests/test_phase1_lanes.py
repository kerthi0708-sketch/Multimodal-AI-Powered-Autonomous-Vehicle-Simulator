import numpy as np
import pytest

from avsim.eval.baseline_runner import make_env
from avsim.sim.lanes import LaneGeometry, world_to_ego, ego_to_world

pytestmark = pytest.mark.sim


@pytest.fixture(scope="module")
def lanes():
    env = make_env(42, traffic_density=0.0)
    env.reset()
    for _ in range(3):
        env.step([0.0, 0.0])
    lg = LaneGeometry(env.agent)
    yield lg
    env.close()


def test_lane_state_on_sc_map(lanes):
    st = lanes.state()
    assert st["source"] == "simulator_map"
    assert st["lane_count"] == 3
    assert st["lane_index"] == 1
    assert abs(st["lateral_offset_m"]) < 0.05
    assert st["lane_width_m"] == pytest.approx(3.5)
    assert st["dist_left_boundary_m"] == pytest.approx(1.75, abs=0.05)


def test_boundaries_are_contiguous_and_left_is_left(lanes):
    b = lanes.lane_boundaries(ahead=30, behind=0, step=5)
    for i in range(1, len(b)):
        assert np.allclose(b[i]["left"], b[i - 1]["right"], atol=1e-6)
    ego = next(x for x in b if x["is_ego"])
    left_e = world_to_ego(ego["left"], lanes.pos, lanes.heading)
    right_e = world_to_ego(ego["right"], lanes.pos, lanes.heading)
    assert left_e[0, 1] == pytest.approx(1.75, abs=0.1)     # y > 0 = left in ego frame
    assert right_e[0, 1] == pytest.approx(-1.75, abs=0.1)
    assert np.all(np.diff(left_e[:, 0]) > 0)                 # points run forward


def test_lane_of_point(lanes):
    left_pt = ego_to_world(np.array([[10.0, 3.5]]), lanes.pos, lanes.heading)[0]
    right_pt = ego_to_world(np.array([[10.0, -3.5]]), lanes.pos, lanes.heading)[0]
    same_pt = ego_to_world(np.array([[10.0, 0.0]]), lanes.pos, lanes.heading)[0]
    assert lanes.lane_of_point(left_pt)[0] == 0
    assert lanes.lane_of_point(right_pt)[0] == 2
    idx, s_rel, off = lanes.lane_of_point(same_pt)
    assert idx == 1 and s_rel == pytest.approx(10.0, abs=0.2) and abs(off) < 0.1


def test_frame_transforms_roundtrip():
    pts = np.array([[1.0, 2.0], [-3.0, 4.5]])
    back = ego_to_world(world_to_ego(pts, (5, 6), 0.7), (5, 6), 0.7)
    assert np.allclose(back, pts)
