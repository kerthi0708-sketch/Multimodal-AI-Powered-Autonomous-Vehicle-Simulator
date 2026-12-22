import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _cuda() -> bool:
    try:
        import torch
        return torch.cuda.is_available()
    except Exception:
        return False


def pytest_configure(config):
    config.addinivalue_line("markers", "legacy: MetaDrive simulator tests that need the optional models/best.pt")


def pytest_collection_modifyitems(config, items):
    if not (ROOT / "models" / "best.pt").is_file():
        skip_legacy = pytest.mark.skip(reason="legacy MetaDrive test: models/best.pt is not installed")
        for item in items:
            if "legacy" in item.keywords:
                item.add_marker(skip_legacy)
    if not _cuda():
        skip = pytest.mark.skip(reason="CUDA GPU not available")
        for item in items:
            if "gpu" in item.keywords:
                item.add_marker(skip)


@pytest.fixture(scope="session")
def sim_frames():
    """Real MetaDrive FPV frames (seed 42, map SC, traffic) for perception tests."""
    from avsim.control.baseline import BaselineController
    from avsim.sim.env import SimConfig, SimEnv
    sim = SimEnv(SimConfig(chase_camera=False))
    frames = []
    try:
        sim.reset()
        ctrl = BaselineController(dt=sim.cfg.dt)
        for i in range(60):
            action, _ = ctrl.act(sim.agent, sim.lidar())
            sim.step(action)
            if i >= 40:
                frames.append(sim.fpv_frame().copy())
    finally:
        sim.close()
    return frames
