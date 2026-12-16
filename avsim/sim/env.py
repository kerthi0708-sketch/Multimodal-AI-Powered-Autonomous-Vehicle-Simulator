"""MetaDrive environment wrapper for the interactive simulator (runs in the sim process).

- Offscreen rendering only (no Panda3D window): measured ~2x faster than the
  native window on the P4000 and avoids 30-70 ms readback stalls.
- Cameras are mounted ONCE with `track()` and read with `get_rgb_array_cpu()`;
  MetaDrive's `perceive(new_parent_node=...)` would render an extra full frame per grab.
- `DummyObservation` keeps MetaDrive from doing hidden image/LiDAR work; we
  read sensors explicitly.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field

import numpy as np

from avsim.sim.render_culling import cull_distant_traffic
from avsim.sim.render_setup import configure_rendering

# Camera mounts in the vehicle frame (Panda3D: x right, y forward, z up), hpr in degrees.
FPV_MOUNT = dict(position=(0.0, 0.8, 1.5), hpr=(0.0, 0.0, 0.0))
CHASE_MOUNT = dict(position=(0.0, -8.0, 3.2), hpr=(0.0, -12.0, 0.0))

QUALITY = {
    "default": dict(width=960, height=540, msaa=0),   # MSAA 4x measured 22.9 vs 31.6 fps (msaa 0)
    "quality": dict(width=1280, height=720, msaa=0),
}


@dataclass
class SimConfig:
    map: str | int = "SC"
    seed: int = 42
    traffic_density: float = 0.2
    traffic_mode: str = "trigger"   # MetaDrive default (used by the Colab baseline)
    accident_prob: float = 0.0
    lane_num: int = 3
    lane_width: float = 3.5
    horizon: int | None = None
    decision_repeat: int = 2           # 2 x 0.02 s = 25 Hz control
    quality: str = "default"
    chase_camera: bool = True
    lidar_lasers: int = 720            # 0.5 deg; 240 (Colab, 1.5 deg) missed pedestrians beyond ~30 m
    lidar_distance: float = 50.0
    events: list = field(default_factory=list)   # scripted world actors (avsim/sim/scenario_events.py)
    end_on_collision: bool = True
    end_on_out_of_road: bool = True
    shadows: bool = False              # PSSM shadows cost ~2-4 ms/frame on the P4000
    draw_distance: float | None = 100.0  # render-only culling of traffic models (None = off); > LiDAR 50 m / YOLO ~60 m
    render_threading: str = "Cull/Draw"  # pipelined cull+draw threads: fastest measured mode
    extra: dict = field(default_factory=dict)

    @property
    def dt(self) -> float:
        return 0.02 * self.decision_repeat

    @property
    def resolution(self) -> tuple[int, int]:
        q = QUALITY[self.quality]
        return q["width"], q["height"]


def sanitize_process_env() -> None:
    """MetaDrive's asset loader sets PYTHONUTF8="on", which Python 3.11 rejects; any child
    process spawned afterwards dies with 'invalid PYTHONUTF8 environment variable value'.
    Normalise it to the valid equivalent "1"."""
    if os.environ.get("PYTHONUTF8") not in (None, "0", "1"):
        os.environ["PYTHONUTF8"] = "1"


def build_metadrive_config(cfg: SimConfig) -> dict:
    from metadrive.component.sensors.rgb_camera import RGBCamera
    from metadrive.obs.observation_base import DummyObservation

    w, h = cfg.resolution
    sensors = {"fpv_camera": (RGBCamera, w, h)}
    if cfg.chase_camera:
        sensors["chase_camera"] = (RGBCamera, w, h)
    md = dict(
        map=cfg.map, start_seed=cfg.seed, num_scenarios=1,
        traffic_density=cfg.traffic_density, traffic_mode=cfg.traffic_mode,
        accident_prob=cfg.accident_prob,
        map_config=dict(lane_num=cfg.lane_num, lane_width=cfg.lane_width),
        horizon=cfg.horizon, decision_repeat=cfg.decision_repeat,
        image_observation=True, norm_pixel=False, stack_size=1,
        agent_observation=DummyObservation,
        sensors=sensors,
        vehicle_config=dict(
            lidar=dict(num_lasers=cfg.lidar_lasers, distance=cfg.lidar_distance, num_others=0),
            side_detector=dict(num_lasers=0), lane_line_detector=dict(num_lasers=0),
        ),
        crash_vehicle_done=cfg.end_on_collision, crash_object_done=cfg.end_on_collision,
        crash_human_done=cfg.end_on_collision, out_of_road_done=cfg.end_on_out_of_road,
        use_render=False, show_interface=False, show_logo=False,
        multi_thread_render=True, multi_thread_render_mode=cfg.render_threading,
        log_level=50,
    )
    md.update(cfg.extra)
    return md


def _make_env(md_cfg: dict, events: list):
    from metadrive.envs.metadrive_env import MetaDriveEnv
    if not events:
        return MetaDriveEnv(md_cfg)
    from avsim.sim.scenario_events import ScenarioEventManager

    class AVScenarioEnv(MetaDriveEnv):
        def setup_engine(self):
            super().setup_engine()
            self.engine.register_manager("scenario_events", ScenarioEventManager(events))

    return AVScenarioEnv(md_cfg)


class SimEnv:
    """Thin stateful wrapper: reset/step, camera frames, LiDAR, lane geometry."""

    def __init__(self, cfg: SimConfig):
        configure_rendering(QUALITY[cfg.quality]["msaa"])
        self.cfg = cfg
        self.env = _make_env(build_metadrive_config(cfg), cfg.events)
        self.frame_id = 0
        self.last_info: dict = {}

    # ---------------- lifecycle ----------------
    def reset(self, seed: int | None = None):
        if seed is not None:
            self.env.config["start_seed"] = seed
        self.env.reset()
        sanitize_process_env()
        self._mount_cameras()
        self._apply_render_settings()
        self.last_info = {}
        return self.agent

    def step(self, action, substeps: int | None = None):
        """Advance one control step. `substeps` x 0.02 s physics (default: cfg.decision_repeat)."""
        self.env.config["decision_repeat"] = int(substeps or self.cfg.decision_repeat)
        if self.cfg.draw_distance:
            cull_distant_traffic(self.engine, self.agent, self.cfg.draw_distance)
        _, _, term, trunc, info = self.env.step([float(action[0]), float(action[1])])
        self.frame_id += 1
        self.last_info = info
        return term, trunc, info

    def close(self):
        self.env.close()

    # ---------------- accessors ----------------
    @property
    def agent(self):
        return self.env.agent

    @property
    def engine(self):
        return self.env.engine

    @property
    def sim_time(self) -> float:
        """Approximate: assumes fixed decision_repeat. SimLoop keeps the exact clock."""
        return self.env.engine.episode_step * self.cfg.dt

    @property
    def max_steering_deg(self) -> float:
        return float(self.agent.max_steering)

    def _mount_cameras(self):
        origin = self.agent.origin
        self.fpv = self.engine.get_sensor("fpv_camera")
        self.fpv.track(origin, list(FPV_MOUNT["position"]), list(FPV_MOUNT["hpr"]))
        self.chase = None
        if self.cfg.chase_camera:
            self.chase = self.engine.get_sensor("chase_camera")
            self.chase.track(origin, list(CHASE_MOUNT["position"]), list(CHASE_MOUNT["hpr"]))

    def _apply_render_settings(self):
        pssm = getattr(self.engine, "pssm", None)
        if pssm is not None and getattr(pssm, "buffer", None) is not None:
            pssm.buffer.setActive(self.cfg.shadows)
        # The hidden main window is 1x1 offscreen, but its camera still culls the scene.
        for region in self.engine.win.getDisplayRegions():
            region.setActive(False)
        self.set_view(getattr(self, "view", "fpv"))

    def set_view(self, view: str):
        """'fpv' or 'chase'. The chase camera buffer only renders while it is displayed."""
        self.view = view if (view != "chase" or self.chase is not None) else "fpv"
        if self.chase is not None:
            self.chase.buffer.setActive(self.view == "chase")

    def fpv_frame(self) -> np.ndarray:
        """BGR uint8 frame from the driver camera (rendered with the last frame)."""
        return self.fpv.get_rgb_array_cpu()

    def chase_frame(self) -> np.ndarray | None:
        return self.chase.get_rgb_array_cpu() if self.chase is not None else None

    def fpv_fov_deg(self) -> tuple[float, float]:
        fov = self.fpv.get_lens().getFov()
        return float(fov[0]), float(fov[1])

    def lidar(self) -> np.ndarray:
        """Normalised [0, 1] ranges, ray i at heading + i * 2*pi/n (counter-clockwise, ray 0 forward)."""
        sensor = self.engine.get_sensor("lidar")
        cloud, _ = sensor.perceive(self.agent, physics_world=self.engine.physics_world.dynamic_world,
                                   num_lasers=self.cfg.lidar_lasers, distance=self.cfg.lidar_distance)
        return np.asarray(cloud, dtype=float)
