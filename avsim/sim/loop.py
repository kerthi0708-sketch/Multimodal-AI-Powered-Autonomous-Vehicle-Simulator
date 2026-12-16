"""Real-time simulation loop (runs in the simulation process).

- Physics runs in fixed 0.02 s substeps. The pacer picks 2..4 substeps per
  rendered frame from the measured lag, so vehicle dynamics stay real-time
  while the render rate floats with machine load (about 20-30 FPS here).
- Manual and autopilot modes share one pipeline. Switching is bumpless, and a
  driver brake or steering input overrides (disengages) autopilot.
- Every tick returns a JSON-serialisable telemetry dict built from the live
  vehicle state; nothing is synthesised.
"""
from __future__ import annotations

import math
import time
from collections import deque
from dataclasses import dataclass

import numpy as np

from avsim.control.baseline import BaselineController, front_distance
from avsim.control.decision import DecisionEngine, DecisionParams
from avsim.control.supervisor import SafetySupervisor
from avsim.fusion.camera_model import CameraModel
from avsim.fusion.path import kinematic_rollout, planned_lane_path
from avsim.fusion.scene import SceneFusion
from avsim.sim.env import SimConfig, SimEnv
from avsim.sim.input import DriverInput
from avsim.sim.lanes import LaneGeometry

PHYSICS_DT = 0.02

MANUAL = "manual"
AUTOPILOT = "autopilot"


@dataclass
class Pacer:
    """Maps wall-clock time to simulation substeps."""
    base_dt: float = 0.04
    min_substeps: int = 2
    max_substeps: int = 4
    max_lag: float = 0.25       # beyond this, drop time (slow motion) instead of catching up
    time_scale: float = 1.0

    def start(self) -> None:
        self.t0 = time.perf_counter()
        self.sim_time = 0.0
        self.dropped_time = 0.0

    def resync(self) -> None:
        """Call after a pause so paused wall time is not 'owed' to the simulation."""
        self.t0 = time.perf_counter() - self.sim_time / self.time_scale

    def next_substeps(self, sleep: bool = True) -> int:
        lag = (time.perf_counter() - self.t0) * self.time_scale - self.sim_time
        if lag < self.base_dt and sleep:
            time.sleep((self.base_dt - lag) / self.time_scale)
            lag = self.base_dt
        n = int(min(max(round(lag / PHYSICS_DT), self.min_substeps), self.max_substeps))
        excess = lag - n * PHYSICS_DT
        if excess > self.max_lag:
            self.t0 += excess / self.time_scale
            self.dropped_time += excess
        self.sim_time += n * PHYSICS_DT
        return n


class SimLoop:
    def __init__(self, cfg: SimConfig | None = None, autopilot_engine: str = "auto",
                 decision_params: DecisionParams | None = None):
        """autopilot_engine: 'fusion' (perception + LiDAR + lanes), 'baseline' (reconstructed Colab
        controller: raw LiDAR cone + lanes) or 'auto' (= fusion when a perception worker is attached)."""
        self.cfg = cfg or SimConfig()
        self.sim = SimEnv(self.cfg)
        self.driver = DriverInput()
        self.autopilot = BaselineController(dt=self.cfg.dt)
        self.decision = DecisionEngine(decision_params, dt=self.cfg.dt)
        self.supervisor = SafetySupervisor()
        self.autopilot_engine = autopilot_engine
        self.alerts: list[dict] = []
        self._decision_dbg: dict | None = None
        self._det_sim_time: float | None = None
        self.pacer = Pacer(base_dt=self.cfg.dt)
        self.events: deque = deque(maxlen=50)
        self.mode = MANUAL
        self.view = "fpv"
        self.status = "idle"
        self.end_reason: str | None = None
        self.frame_id = 0
        self.sim_time = 0.0
        self.last_action = (0.0, 0.0)
        self._fps_ema = None
        self._last_wall = None
        self.lane: LaneGeometry | None = None
        self.lidar_cloud: np.ndarray | None = None
        self.perception = None          # PerceptionClient (optional)
        self._fpv: np.ndarray | None = None
        self.fusion = SceneFusion()
        self.scene: dict | None = None
        self.cam_model: CameraModel | None = None
        self.path_ego: np.ndarray | None = None
        self._det_frame_id: int | None = None

    def attach_perception(self, client) -> None:
        """Attach a PerceptionClient; detections run on every FPV frame in both modes."""
        self.perception = client

    # ------------------------------------------------------------------ control
    def reset(self, seed: int | None = None) -> None:
        self.sim.reset(seed)
        self.sim.set_view(self.view)
        self.driver.reset()
        self.autopilot.reset()
        self.status, self.end_reason = "running", None
        self.sim_time = 0.0
        self.last_action = (0.0, 0.0)
        self.pacer.start()
        self._fps_ema, self._last_wall = None, None
        self.lane = LaneGeometry(self.sim.agent)
        self._fpv = None
        self.fusion.reset()
        self.scene = None
        self._det_frame_id = None
        self._det_sim_time = None
        self.decision.reset()
        self.supervisor.reset()
        self.alerts = []
        self._decision_dbg = None
        if self.perception is not None:
            self.perception.reset_tracker()
        self._event("info", "scenario_start", f"Scenario started (seed {self.sim.env.config['start_seed']})")

    def set_mode(self, mode: str, reason: str = "driver") -> None:
        if mode == self.mode:
            return
        steer, longi = self.last_action
        if mode == AUTOPILOT:
            self.autopilot.reset(steer=steer, throttle=longi)          # bumpless engage
            self.decision.reset(steer=steer, throttle=longi)
        else:
            self.driver.steer = steer                                   # bumpless hand-back
            self.driver.throttle = max(longi, 0.0)
            self.driver.brake = max(-longi, 0.0) if reason == "driver" else self.driver.brake
        self.mode = mode
        kind = "warning" if reason not in ("driver",) else "info"
        self._event(kind, f"{mode}_engaged" if mode == AUTOPILOT else "autopilot_disengaged",
                    "Autopilot engaged" if mode == AUTOPILOT else f"Autopilot disengaged ({reason})")

    def toggle_autopilot(self) -> None:
        self.set_mode(MANUAL if self.mode == AUTOPILOT else AUTOPILOT)

    def set_view(self, view: str) -> None:
        self.sim.set_view(view)
        self.view = self.sim.view

    def _event(self, level: str, code: str, text: str) -> None:
        self.events.append({"t": round(self.sim_time, 2), "level": level, "code": code, "text": text})

    # ------------------------------------------------------------------ stepping
    def tick(self, substeps: int | None = None) -> dict:
        """One control step + render. Uses the pacer when substeps is None."""
        if self.status != "running":
            return self.telemetry()
        n = substeps or self.pacer.next_substeps()
        dt = n * PHYSICS_DT
        agent = self.sim.agent
        speed = float(agent.speed_km_h)

        # ---- sense: every input below describes the same instant (pose of the last rendered frame) ----
        self.lidar_cloud = self.sim.lidar()
        self.lane = LaneGeometry(agent)
        self._sense_and_fuse(speed)
        manual_action = self.driver.update(dt, speed)

        if self.mode == AUTOPILOT:
            if self.driver.driver_brake_request:
                self.set_mode(MANUAL, "brake override")
            elif self.driver.driver_steer_request:
                self.set_mode(MANUAL, "steering override")

        ap_dbg = None
        self._decision_dbg = None
        manual_aeb = False
        if self.mode == AUTOPILOT:
            if self.engine == "fusion":
                action, self._decision_dbg = self.decision.act(
                    agent, self.lane, self.scene, self.path_ego, self.lidar_cloud, self.perception_age_s(), dt)
                aeb = self._decision_dbg["aeb"]
                action = list(action)
            else:
                self.autopilot.set_dt(dt)
                action, ap_dbg = self.autopilot.act(agent, self.lidar_cloud)
                aeb = ap_dbg["aeb"]
            if self.driver.throttle > max(action[1], 0.0) and not aeb:
                action[1] = self.driver.throttle                        # accelerator override
            action = (float(action[0]), float(action[1]))
        else:
            action = manual_action
            stop_d = self.autopilot.stopping_distance(speed / 3.6)
            if self.supervisor.manual_aeb_needed(self.scene, speed, stop_d):
                manual_aeb = True
                action = (action[0], -1.0)                              # AEB assist overrides the driver
        self._run_supervisor(speed, manual_aeb)

        term, trunc, info = self.sim.step(action, substeps=n)
        self.sim_time += dt
        self.frame_id += 1
        self._fpv = self.sim.fpv_frame()
        if self.perception is not None:
            self.perception.publish(self._fpv, self.frame_id, self.sim_time)
        self.last_action = action
        self._update_fps()
        self._ap_dbg = ap_dbg
        self._info = info
        if term or trunc:
            self._end(info)
        return self.telemetry()

    @property
    def engine(self) -> str:
        if self.autopilot_engine == "auto":
            return "fusion" if self.perception is not None else "baseline"
        return self.autopilot_engine

    def perception_age_s(self) -> float | None:
        """Age of the newest detection result in simulation time (None = no result yet)."""
        if self.perception is None or self._det_sim_time is None:
            return None
        if not self.perception.status()["alive"]:
            return None
        return max(self.sim_time - self._det_sim_time, 0.0)

    def _run_supervisor(self, speed_kmh: float, manual_aeb: bool) -> None:
        age = self.perception_age_s()
        stale = self.perception is not None and (age is None or age > self.decision.p.stale_degraded_s) \
            and self.sim_time > 2.0
        prev = {a["code"] for a in self.alerts}
        self.alerts = self.supervisor.evaluate(
            self.sim_time, self.scene, self.lane.state() if self.lane else None, speed_kmh, self._decision_dbg,
            self.autopilot.stopping_distance(speed_kmh / 3.6),
            (self.driver.state.indicator_left, self.driver.state.indicator_right), stale, manual_aeb)
        for a in self.alerts:
            if a["code"] not in prev and a["level"] in ("critical", "warning"):
                self._event(a["level"], f"alert_{a['code'].lower()}", a["text"])

    def _sense_and_fuse(self, speed_kmh: float) -> None:
        """Camera + LiDAR fusion on the current pose. Detections come from the frame rendered at
        this pose (published at the end of the previous tick); if they are not back yet the newest
        older result is used and its age is reported."""
        dets = []
        if self.perception is not None:
            latest = self.perception.poll()
            if latest is not None:
                dets = latest["objects"]
                self._det_frame_id = latest["frame_id"]
                self._det_sim_time = latest["sim_time"]
        self.cam_model = CameraModel.from_sim(self.sim)
        v = speed_kmh / 3.6
        if self.mode == AUTOPILOT:
            self.path_ego = planned_lane_path(self.lane, max(20.0, v * 3.0))
        else:
            self.path_ego = kinematic_rollout(v, self.last_action[0], self.sim.max_steering_deg)
        self.scene = self.fusion.update(dets, self.lidar_cloud, self.cam_model, self.lane, v, self.path_ego,
                                        self.sim_time)

    def overlay_geometry(self) -> dict:
        """Lane boundaries and predicted path in image pixels (for the camera overlay) and ego metres
        (for the minimap). Lane geometry source: simulator map."""
        if self.cam_model is None or self.lane is None:
            return {}
        from avsim.sim.lanes import world_to_ego
        cm = self.cam_model

        def img(poly):
            uv = cm.project_ego(poly)
            ok = ~np.isnan(uv[:, 0]) & (uv[:, 1] > cm.cy - 2)
            return [[round(float(u), 1), round(float(v), 1)] for u, v in uv[ok]]

        lanes = []
        for b in self.lane.lane_boundaries(ahead=60.0, behind=2.0, step=3.0):
            le = world_to_ego(b["left"], self.lane.pos, self.lane.heading)
            ri = world_to_ego(b["right"], self.lane.pos, self.lane.heading)
            lanes.append({"index": b["index"] - self.lane.lane_index, "is_ego": b["is_ego"],
                          "left_img": img(le), "right_img": img(ri),
                          "left_ego": np.round(le, 2).tolist(), "right_ego": np.round(ri, 2).tolist()})
        from avsim.fusion.path import offset_polyline
        path = self.path_ego if self.path_ego is not None else np.zeros((0, 2))
        half = self.fusion.cfg.ego_half_width + self.fusion.cfg.corridor_margin
        objects_img = {}
        for o in (self.scene or {}).get("objects", []):
            if o["x"] is not None and o["x"] > 1.0:
                uv = cm.project_ego([[o["x"], o["y"], 0.0]])[0]
                if not np.isnan(uv[0]):
                    objects_img[o["id"]] = [round(float(uv[0]), 1), round(float(uv[1]), 1)]
        return {"source": "simulator_map", "lanes": lanes,
                "path_img": img(path), "path_ego": np.round(path, 2).tolist(),
                "corridor_left_img": img(offset_polyline(path, half)) if len(path) > 1 else [],
                "corridor_right_img": img(offset_polyline(path, -half)) if len(path) > 1 else [],
                "corridor_half_width_m": half, "objects_img": objects_img,
                "camera": cm.as_dict(), "frame_id": self._det_frame_id}

    def _end(self, info: dict) -> None:
        if info.get("arrive_dest"):
            self.end_reason, msg, lvl = "arrived", "Destination reached", "success"
        elif info.get("crash_vehicle") or info.get("crash_object") or info.get("crash_human") \
                or info.get("crash_building") or info.get("crash_sidewalk"):
            self.end_reason, msg, lvl = "collision", "Collision", "critical"
        elif info.get("out_of_road"):
            self.end_reason, msg, lvl = "out_of_road", "Left the road", "critical"
        else:
            self.end_reason, msg, lvl = "time_limit", "Time limit reached", "info"
        self.status = "ended"
        self._event(lvl, f"end_{self.end_reason}", msg)

    def _update_fps(self) -> None:
        now = time.perf_counter()
        if self._last_wall is not None:
            inst = 1.0 / max(now - self._last_wall, 1e-6)
            self._fps_ema = inst if self._fps_ema is None else 0.9 * self._fps_ema + 0.1 * inst
        self._last_wall = now

    # ------------------------------------------------------------------ outputs
    def frame(self) -> np.ndarray:
        """Displayed view (BGR). FPV is also the perception camera."""
        if self.view == "chase":
            f = self.sim.chase_frame()
            if f is not None:
                return f
        return self.fpv_frame()

    def fpv_frame(self) -> np.ndarray:
        return self._fpv if self._fpv is not None else self.sim.fpv_frame()

    def perception_telemetry(self) -> dict | None:
        if self.perception is None:
            return None
        latest = self.perception.latest
        out = self.perception.status(self.frame_id)
        out["frame_id"] = latest["frame_id"] if latest else None
        out["objects"] = latest["objects"] if latest else []
        return out

    def telemetry(self) -> dict:
        agent = self.sim.agent
        steer, longi = self.last_action
        info = getattr(self, "_info", {}) or {}
        cloud = self.lidar_cloud
        front = front_distance(cloud, self.autopilot.p) if cloud is not None else None
        wall = time.perf_counter() - self.pacer.t0 if hasattr(self.pacer, "t0") else 0.0
        t = {
            "frame_id": self.frame_id,
            "sim_time": round(self.sim_time, 3),
            "status": self.status, "end_reason": self.end_reason,
            "mode": self.mode, "view": self.view,
            "fps": round(self._fps_ema, 1) if self._fps_ema else None,
            "real_time_factor": round(self.sim_time / wall, 3) if wall > 0.5 else None,
            "ego": {
                "speed_kmh": round(float(agent.speed_km_h), 2),
                "steer_cmd": round(steer, 4),
                "steer_deg": round(steer * self.sim.max_steering_deg, 2),
                "throttle": round(max(longi, 0.0), 4),
                "brake": round(max(-longi, 0.0), 4),
                "position": [round(float(v), 3) for v in agent.position],
                "heading_deg": round(math.degrees(agent.heading_theta), 2),
            },
            "driver_input": {"throttle": round(self.driver.throttle, 3), "brake": round(self.driver.brake, 3),
                             "steer": round(self.driver.steer, 3)},
            "lane": self.lane.state() if self.lane else None,
            "lidar": {"front_m": round(front, 2) if front is not None else None,
                      "min_m": round(float(cloud.min() * self.cfg.lidar_distance), 2) if cloud is not None else None},
            "autopilot": None,
            "route_completion": round(float(info.get("route_completion", 0.0)), 4),
            "perception": self.perception_telemetry(),
            "scene": self.scene,
            "alerts": self.alerts,
            "decision": self._decision_dbg,
            "autopilot_engine": self.engine,
            "events": list(self.events)[-5:],
        }
        if self._ap_dbg_safe():
            d = self._ap_dbg
            t["autopilot"] = {"target_kmh": round(d["target_kmh"], 2), "aeb": bool(d["aeb"]),
                              "stopping_distance_m": round(d["stopping_distance"], 2),
                              "lookahead_m": round(d["lookahead"], 2)}
        return t

    def _ap_dbg_safe(self) -> bool:
        return getattr(self, "_ap_dbg", None) is not None

    def close(self) -> None:
        self.sim.close()
