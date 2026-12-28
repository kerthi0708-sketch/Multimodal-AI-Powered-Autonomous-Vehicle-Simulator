"""Three.js simulator <-> existing AI stack (YOLO26s + ByteTrack, SceneFusion, DecisionEngine, SafetySupervisor).

The browser renders the world, runs the vehicle physics and the virtual sensors, and sends one sensor
packet per AI camera frame (20 Hz): the JPEG of the exact frame, the LiDAR scan taken at the same instant,
the ego pose/speed (localisation), the driving mode and the driver's pedal/steering input. Nothing about
other road users is sent except through those two sensors; the packet schema is whitelisted below.

Per packet: decode -> publish to the perception worker -> wait (bounded) for that frame's detections
(frame-synchronised fusion) -> camera+LiDAR fusion on the same pose -> camera signal planner -> decision
engine (autopilot) or manual AEB assist -> safety supervisor alerts -> reply with the action and the overlay
data. Stale perception is reported with its age and handled by the decision engine (degraded / minimal-risk).
"""
from __future__ import annotations

import json
import math
import os
import time
from pathlib import Path
from collections import OrderedDict
from datetime import datetime

import cv2
import numpy as np

from avsim.control.baseline import BaselineController
from avsim.control.decision import DecisionEngine, DecisionParams
from avsim.control.signal_planner import SignalPlanner
from avsim.control.turn_planner import TurnPlanner
from avsim.control.route_follower import RouteFollower
from avsim.control.recovery import RecoveryPlanner
from avsim.control.supervisor import SafetySupervisor
from avsim.fusion.camera_model import CameraModel
from avsim.fusion.path import kinematic_rollout, planned_lane_path
from avsim.fusion.lidar import lidar_points
from avsim.fusion.scene import IN_PATH, OTHER, FusionConfig, SceneFusion
from avsim.paths import MODEL_PATH, RECORDINGS_DIR
from avsim.recording.recorder import Recorder
from avsim.sim.lanes import world_to_ego
from avsim.perception.client import PerceptionClient
from avsim.sim.lanes import LaneGeometry
from avsim.sim.threejs_map import EgoAgent, Navigation, ThreeMap

MODELS = {"coco": MODEL_PATH.parent / "yolo26s_coco.pt", "best": MODEL_PATH}


def select_model(requested: str | None) -> str:
    """Pretrained YOLO26s unless the page asks for the legacy fine-tuned model and that file is installed."""
    return "best" if requested == "best" and MODELS["best"].is_file() else "coco"
PACKET_KEYS = {"seq", "t", "pose", "lidar", "mode", "driver", "set_kmh", "cmd", "vehicle"}
CMD_KEYS = {"turn", "stop", "route"}            # autopilot requests: junction turn ("left"/"right"/None), controlled stop,
                                                # navigation route (v2 map: {id, legs})
VEHICLE_KEYS = {"ignition", "headlights", "camera", "indicator", "horn", "recording", "gear"}   # cockpit state; gear P/R/N/D
POSE_KEYS = {"x", "z", "h", "v", "steer"}
DRIVER_KEYS = {"throttle", "brake", "steer", "steer_cmd", "tb_cmd", "indicator_left", "indicator_right"}
# Road-relevant classes passed to fusion (all raw predictions are still returned for the AI camera view)
ROAD_CLASSES = {"car", "truck", "bus", "train", "motorcycle", "bicycle", "person", "traffic light", "stop sign",
                "cow", "dog", "horse", "sheep", "cat",
                "auto_rickshaw", "tempo", "pedestrian", "animal", "traffic_signal", "traffic_sign"}
RIDDEN = {"motorcycle", "bicycle"}
VEHICLE_CLASSES = {"car", "truck", "bus", "train", "auto_rickshaw", "tempo", "motorcycle", "bicycle"}
SIGNAL_CLASSES = {"traffic light", "stop sign", "traffic_signal", "traffic_sign"}
# Reusable vehicle control interface (keyboard, HUD buttons, window.__avsim.command, POST /api/three/command).
VEHICLE_COMMANDS = {
    "ignition": {"args": {"on": "bool (optional, toggles)"}, "doc": "Engine on/off. Off: autopilot disengages, no drive torque, parking brake"},
    "autopilot": {"args": {}, "doc": "Engage AUTOPILOT (needs ignition, a fresh AI result and a recognised lane)"},
    "manual": {"args": {}, "doc": "Disengage to MANUAL (driver in control)"},
    "stop": {"args": {"mode": "emergency (optional)"}, "doc": "Controlled stop: comfortable stop in lane, then hold (autopilot plans it; in manual a 2 m/s^2 assisted stop). mode=emergency: full braking, held until resume or autopilot activation"},
    "resume": {"args": {}, "doc": "Release a controlled stop / hold"},
    "set_speed": {"args": {"kmh": "number 10..50"}, "doc": "ACC set speed"},
    "turn_left": {"args": {}, "doc": "Autopilot: turn left at the next reachable junction (indicator on). Manual: indicator only"},
    "turn_right": {"args": {}, "doc": "Autopilot: turn right at the next reachable junction, yielding to oncoming traffic"},
    "cancel_turn": {"args": {}, "doc": "Cancel a pending turn (before the junction)"},
    "horn": {"args": {"duration_s": "number (optional, default 0.6)"}, "doc": "Sound the horn"},
    "headlights": {"args": {"on": "bool (optional, toggles)", "blink": "1..10 (optional)"}, "doc": "Headlights on/off; blink=n flashes n times, then restores the previous state"},
    "drive": {"args": {"direction": "forward | reverse", "distance_m": "1..15 (optional, default 6)"}, "doc": "Manual mode: move slowly (5 km/h) in the selected gear (D forward, R reverse) with the AEB assist, then hold"},
    "camera": {"args": {"view": "driver | chase | next (default next)"}, "doc": "Switch the camera view"},
    "gear": {"args": {"position": "P | R | N | D"}, "doc": "Select the gear (manual mode, at standstill). R = reverse, with LiDAR rear-obstacle braking"},
    "record": {"args": {"on": "bool (optional, toggles)"}, "doc": "Start/stop the session recording (annotated AI-camera MP4 + telemetry + events)"},
    "status": {"args": {}, "doc": "Current vehicle and controller state"},
    "navigate": {"args": {"to": "place / area name (or x, z map point + optional name)"}, "doc": "Plan a route from the car to the destination; the autopilot follows it (junction paths, signals, stop / give-way / roundabouts) and stops at the destination"},
    "cancel_navigation": {"args": {}, "doc": "Cancel the active route / destination"},
}
FRONT_M = 2.12                   # ego origin -> front bumper (car length 4.24 m)
L_CAR, W_CAR = 4.24, 1.78


def _r(v, n=2):
    return None if v is None else round(float(v), n)


def _filter_for_fusion(objects: list[dict]) -> list[dict]:
    """Obstacle classes only. Traffic signals/signs go to the signal planner, not to obstacle fusion (they
    are elevated: pairing them with the LiDAR cluster of the vehicle below would steal its range).
    A 'person' box overlapping a two-wheeler, or lying mostly inside any vehicle box, is a rider/occupant."""
    vehicles = [o["bbox"] for o in objects if o["class"] in VEHICLE_CLASSES]
    rides = [o["bbox"] for o in objects if o["class"] in RIDDEN]
    out = []
    for o in objects:
        if o["class"] not in ROAD_CLASSES or o["class"] in SIGNAL_CLASSES:
            continue
        if o["class"] == "person":
            x1, y1, x2, y2 = o["bbox"]
            cx, area = (x1 + x2) / 2, max((x2 - x1) * (y2 - y1), 1e-6)
            if any(b[0] <= cx <= b[2] and y2 >= b[1] and y1 <= b[3] for b in rides):
                continue
            inside = max((max(0.0, min(x2, b[2]) - max(x1, b[0])) * max(0.0, min(y2, b[3]) - max(y1, b[1])) / area
                          for b in vehicles), default=0.0)
            if inside >= 0.7:
                continue
        out.append(o)
    return out


def _confirm_camera_only(scene: dict, cloud: np.ndarray, cam: CameraModel | None = None, near_m: float = 30.0,
                         tol_m: float = 3.0, corridor_m: float = 1.25) -> dict:
    """Sensor cross-check for camera-only objects. A camera box with no LiDAR match gets its range from the
    monocular ground-plane estimate, which is wrong for partly occluded or crossing vehicles. Within near_m
    the scan would hit a real road user there, so an estimate with no raw LiDAR return within tol_m is kept
    for display but marked unconfirmed and taken out of the driving zones (no lead/ACC/AEB from it alone)."""
    _, _, pts = lidar_points(cloud)
    changed = False
    for o in scene["objects"]:
        if o.get("source") != "camera" or o.get("x") is None or o.get("range_m") is None or o["range_m"] > near_m:
            continue
        if len(pts) and np.min(np.hypot(pts[:, 0] - o["x"], pts[:, 1] - o["y"])) <= tol_m:
            if cam is not None and o.get("bbox") and o.get("path_lateral") is not None and o.get("zone") != OTHER:
                x1, _, x2, _ = o["bbox"]
                edge = 0.015 * cam.width                       # YOLO boxes rarely reach the exact border
                right, left = x2 >= cam.width - edge, x1 <= edge
                if right != left:
                    b = float(cam.column_bearing(x1 if right else x2))
                    y_inner = (o["x"] - cam.forward_m) * math.tan(b) + cam.lateral_m
                    lat_inner = o["path_lateral"] + (y_inner - o["y"])
                    if (right and lat_inner <= -corridor_m) or (left and lat_inner >= corridor_m):
                        o["truncated_clear"] = True
                        o["zone"], changed = OTHER, True
            continue
        o["unconfirmed"] = True
        if o.get("zone") != OTHER:
            o["zone"], changed = OTHER, True
    if changed:
        ranked = [o for o in scene["objects"] if o["zone"] == IN_PATH and o["x"] is not None and o["x"] > 0]
        scene["lead_id"] = min(ranked, key=lambda o: o["path_s"])["id"] if ranked else None
    return scene


def _supervisor_view(scene: dict) -> dict:
    """COCO 'person' -> 'pedestrian' for the supervisor's pedestrian alert only when it behaves like one:
    tracked long enough to have a speed, slow, and, if LiDAR-fused, a person-sized footprint. A rider whose two-wheeler
    the detector missed moves with traffic or has the vehicle's LiDAR footprint."""
    objs = []
    for o in scene["objects"]:
        if o.get("class") == "person" and (o.get("speed_mps") is not None and o["speed_mps"] < 3.0) \
                and (o.get("extent_m") is None or o["extent_m"] <= 1.2):
            o = {**o, "class": "pedestrian"}
        objs.append(o)
    return {**scene, "objects": objs}


def make_decision(set_kmh: float) -> DecisionEngine:
    return DecisionEngine(DecisionParams(set_speed_kmh=set_kmh, lead_comfort_decel_mps2=1.5, stop_lag_s=0.6,
                                         safety_net_path_half_width_m=1.2), dt=0.05)


def make_fusion() -> SceneFusion:
    return SceneFusion(FusionConfig(measured_edge=True))


class ThreeJsAISession:
    def __init__(self, hello: dict):
        self.map = ThreeMap(hello["map"])
        c = hello["camera"]
        self.cam = CameraModel(width=int(c["width"]), height=int(c["height"]), hfov_deg=float(c["hfov_deg"]),
                               vfov_deg=float(c["vfov_deg"]), height_m=float(c["height_m"]),
                               forward_m=float(c["forward_m"]), lateral_m=0.0, pitch_deg=0.0)
        v = hello.get("vehicle", {})
        self.max_steer_deg = float(v.get("max_steer_deg", 35.0))
        self.wheelbase = float(v.get("wheelbase_m", 2.6))
        self.model_key = select_model(hello.get("model"))
        self.perception = PerceptionClient(self.cam.width, self.cam.height, model_path=MODELS[self.model_key])
        self.baseline = BaselineController()
        self.decision = make_decision(float(hello.get("set_kmh", 40)))
        self.fusion = make_fusion()
        self.supervisor = SafetySupervisor()
        self.signals = SignalPlanner()
        self.turn = TurnPlanner()
        self.recovery = RecoveryPlanner(self.map, self.wheelbase, math.radians(self.max_steer_deg))
        # v2 city map: navigation routes + junction turns over the mapped junction paths and controls
        self.nav = RouteFollower(self.map, hello["map"]) if hello["map"].get("version") == 2 else None
        if self.nav is not None:
            self.recovery.junctions = sorted({tuple(j["centre"]) for j in hello["map"].get("junctions", [])})
            self.seg_speed = {d["id"]: d.get("speed_kmh") for d in hello["map"]["segments"]}
        self.set_kmh = float(hello.get("set_kmh", 40))
        self._rec_seen = ("idle", "")
        self.prev_scene: dict | None = None
        self.ctrl_stop: float | None = None     # remaining distance of a commanded controlled stop (m)
        self.recorder = None
        self.events: list[dict] = []            # browser + backend events (commands, mode changes, alerts)
        self._alert_codes: set = set()
        self.last_state: dict = {}
        self.last_t = 0.0
        ev_dir = RECORDINGS_DIR / "events"
        ev_dir.mkdir(parents=True, exist_ok=True)
        self.event_file = ev_dir / f"three_{datetime.now().strftime('%Y%m%d_%H%M%S')}.jsonl"
        self.frames: OrderedDict[int, np.ndarray] = OrderedDict()
        self.prev_lane = None
        self.prev_mode = "MANUAL"
        self.prev_t = None
        self.stats = {"packets": 0}
        # debugging aid: AVSIM_THREE_DUMP=<dir> saves the hello + every 10th sensor packet (frame + meta)
        self.dump = Path(os.environ["AVSIM_THREE_DUMP"]) if os.environ.get("AVSIM_THREE_DUMP") else None
        if self.dump:
            self.dump.mkdir(parents=True, exist_ok=True)
            (self.dump / "hello.json").write_text(json.dumps(hello))

    def wait_ready(self) -> dict:
        info = self.perception.wait_ready()
        return {"device": info.get("device"), "imgsz": info.get("imgsz"), "model": self.model_key,
                "model_file": MODELS[self.model_key].name}

    def close(self) -> None:
        self.stop_recording()
        self.perception.close()

    # ------------------------------------------------------------------ events, recording, vehicle state
    def add_event(self, t: float | None, level: str, code: str, text: str, source: str = "backend") -> dict:
        e = {"t": round(float(self.last_t if t is None else t), 2), "level": level, "code": code, "text": text,
             "source": source, "wall": datetime.now().isoformat(timespec="seconds")}
        self.events.append(e)
        del self.events[:-300]
        try:
            with open(self.event_file, "a", encoding="utf-8") as f:
                f.write(json.dumps(e) + "\n")
        except OSError:
            pass
        return e

    def start_recording(self) -> dict:
        if self.recorder is not None and self.recorder.active:
            return self.recorder.status()
        self.recorder = Recorder({"preset": "three", "source": "threejs", "model_file": MODELS[self.model_key].name,
                                  "model_path": str(MODELS[self.model_key]),
                                  "note": "Virtual simulation recording. Frames are the live Three.js AI-camera "
                                          "frames sent to YOLO26s; boxes are live YOLO26s + fusion output."})
        self.add_event(None, "info", "RECORDING_STARTED", f"Recording {self.recorder.id}")
        return self.recorder.status()

    def stop_recording(self) -> dict | None:
        rec, self.recorder = self.recorder, None
        if rec is None or not rec.active:
            return None
        m = rec.stop()
        self.add_event(None, "info", "RECORDING_STOPPED", f"Recording {m['id']}: {m['video_frames_written']} frames")
        return m

    def recording_status(self) -> dict:
        return self.recorder.status() if self.recorder is not None and self.recorder.active else {"active": False}

    def _turn_status(self) -> dict:
        """Junction-turn status for the HUD (v2 map: the route follower's single-turn mode)."""
        if self.nav is None:
            return self.turn.status()
        if self.nav.kind in ("nav", "cruise") or (self.nav.kind is None and self.nav.direction is None):
            return {"state": "idle", "direction": None, "reason": "", "yielding": False, "junction": None}
        st = self.nav.status()
        return {"state": st["state"] if st["state"] != "following" else "approach", "direction": st["direction"],
                "reason": st["yield_reason"] or st["reason"], "yielding": st["yielding"], "junction": None}

    def _overlay_lanes(self, lg) -> dict:
        lanes = []
        for b in lg.lane_boundaries(ahead=40.0, behind=0.0, step=2.0):
            sides = []
            for key in ("left", "right"):
                uv = self.cam.project_ego(world_to_ego(b[key], lg.pos, lg.heading))
                sides.append([[float(u), float(v_)] for u, v_ in uv if np.isfinite(u) and np.isfinite(v_)])
            lanes.append({"is_ego": b["is_ego"], "left_img": sides[0], "right_img": sides[1]})
        return {"lanes": lanes}

    def reset(self) -> None:
        self.perception.reset_tracker()
        self.fusion.reset()
        self.decision.reset()
        self.supervisor.reset()
        self.signals.reset()
        self.turn.reset()
        if self.nav is not None:
            self.nav.reset()
        self.prev_scene, self.ctrl_stop = None, None
        self.frames.clear()
        self.prev_lane, self.prev_t = None, None

    # ------------------------------------------------------------------ one sensor packet
    def step(self, meta: dict, jpeg: bytes) -> dict:
        unknown = set(meta) - PACKET_KEYS
        if unknown or set(meta.get("pose", {})) - POSE_KEYS or set(meta.get("driver", {})) - DRIVER_KEYS \
                or set(meta.get("cmd") or {}) - CMD_KEYS or set(meta.get("vehicle") or {}) - VEHICLE_KEYS:
            raise ValueError(f"sensor packet carries non-whitelisted fields: {sorted(unknown)}")
        t0 = time.perf_counter()
        if self.dump and self.stats["packets"] % 10 == 0:
            n = self.stats["packets"] // 10
            (self.dump / f"p{n:04d}.json").write_text(json.dumps(meta))
            (self.dump / f"p{n:04d}.jpg").write_bytes(jpeg)
        frame = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        seq, t = int(meta["seq"]), float(meta["t"])
        self.frames[seq] = frame
        while len(self.frames) > 6:
            self.frames.popitem(last=False)
        self.perception.publish(frame, seq, t)
        t1 = time.perf_counter()
        # frame synchronisation: wait (bounded) for this frame's detections
        deadline = t1 + 0.075
        latest = self.perception.poll()
        while (latest is None or latest["frame_id"] < seq) and time.perf_counter() < deadline:
            latest = self.perception.poll(block_s=0.003)
        t2 = time.perf_counter()
        det_objs = latest["objects"] if latest else []
        det_seq = latest["frame_id"] if latest else None
        det_frame = self.frames.get(det_seq) if det_seq is not None else None
        age = max(t - latest["sim_time"], 0.0) if latest else None
        if age is not None and not self.perception.status()["alive"]:
            age = None

        pose = meta["pose"]
        x, z, h, v = float(pose["x"]), float(pose["z"]), float(pose["h"]), float(pose["v"])
        lidar = np.asarray(meta["lidar"], dtype=float)
        mode = meta.get("mode", "MANUAL")
        drv = meta.get("driver", {})
        dt = 0.05 if self.prev_t is None else float(np.clip(t - self.prev_t, 0.02, 0.2))
        self.prev_t = t
        if "set_kmh" in meta:
            self.set_kmh = float(meta["set_kmh"])
            self.decision.p.set_speed_kmh = float(np.clip(meta["set_kmh"], 10, self.decision.p.speed_limit_kmh))

        veh = meta.get("vehicle") or {}
        gear = str(veh.get("gear", "D"))
        loc = self.map.locate((x, -z), h, prefer=self.prev_lane)
        reply: dict = {"type": "ai", "seq": seq, "det_seq": det_seq, "perception_age_s": _r(age, 3),
                       "raw": det_objs, "lane_ok": loc is not None, "model": self.model_key}
        ref_lane = loc[1] if loc is not None else self.prev_lane      # lane the lane follower would use
        if loc is None:
            if self.prev_lane is None:                                  # nowhere near a known lane: geometry only
                near = self.map.nearest((x, -z))
                if near is None:
                    reply.update(action=None, alerts=[], objects=[], can_engage=False)
                    return self._finish(reply, t0, t1, t2)
                seg, lane = near
            else:
                seg = self.map.lane_seg[id(self.prev_lane)]
                lane = self.prev_lane
        else:
            seg, lane, _, _ = loc
            self.prev_lane = lane
        autopilot = mode == "AUTOPILOT"
        # lane recovery: autopilot engaged outside a usable lane position (wrong lane / direction / large angle)
        if not autopilot:
            if self.recovery.state != "idle":
                self.recovery.reset()
        elif self.turn.route is None and not (self.nav is not None and self.nav.covers((x, -z), h)) and \
                (self.recovery.active or self.recovery.needed((x, -z), h, ref_lane)):
            if not self.recovery.active:
                self.recovery.state = "planning"
        recovering = autopilot and self.recovery.active
        reply["lane_ok"] = loc is not None and not recovering
        cmd = dict(meta.get("cmd") or {})
        if recovering:
            cmd["turn"] = None                  # junction turns start only after the car is back in a lane
        # junction turn: request / lane-change gap on the map lane, then drive the temporary route lane
        s_lane = lane.local_coordinates((x, -z))[0]
        nav_stops: list = []
        if self.nav is not None:
            # road speed limit of the mapped road (the set speed never exceeds it)
            lim = self.seg_speed.get(seg.id)
            if lim:
                self.decision.p.set_speed_kmh = float(np.clip(min(self.set_kmh, lim), 10, self.decision.p.speed_limit_kmh))
            if not recovering:
                self.nav.set_route(cmd.get("route"), autopilot)
                self.nav.request_turn(cmd.get("turn"), seg, lane, (x, -z), v, FRONT_M, autopilot)
                if not cmd.get("route"):
                    self.nav.cruise(seg, lane, (x, -z), v, autopilot)   # no route: junction rules still apply
            was = self.nav.active
            r = None if recovering else self.nav.update(t, (x, -z), h, v, loc, self.prev_scene, FRONT_M, autopilot)
            if r is not None:
                seg, lane, nav_stops = r
            elif was and not self.nav.active:
                self.prev_lane = None           # route / turn finished: re-localise on the map next packet
        else:
            self.turn.request(cmd.get("turn"), self.map, seg, lane, s_lane, v, FRONT_M, autopilot)
            if not autopilot and self.turn.state in ("gap", "approach", "turning"):
                self.turn.state, self.turn.reason, self.turn.route = "cancelled", "autopilot disengaged", None
            self.turn.update_gap(self.map, seg, lane, s_lane, v, FRONT_M, self.prev_scene, (x, -z), h)
            if self.turn.route is not None:
                seg, lane = self.turn.route.seg, self.turn.route.lane
        nav = Navigation(seg, lane)
        agent = EgoAgent(x, z, h, v, nav, self.max_steer_deg, self.wheelbase)
        lg = LaneGeometry(agent)
        if autopilot:
            path = planned_lane_path(lg, max(20.0, v * 3.0))
        else:
            path = kinematic_rollout(v, float(drv.get("steer_cmd", 0.0)), self.max_steer_deg)
        fused_in = _filter_for_fusion(det_objs)
        t3 = time.perf_counter()
        roi_cloud = self._lidar_roi(lidar, x, z, h)
        scene = _confirm_camera_only(self.fusion.update(fused_in, roi_cloud, self.cam, lg, v, path, t), lidar,
                                     self.cam)
        t4 = time.perf_counter()

        self.prev_scene = scene
        sig = self.signals.update(t, det_frame, det_objs, self.cam, seg, lg.s, lg.pos, lg.heading, v, FRONT_M)
        stops = ([sig["stop"]] if sig["stop"] is not None else []) + nav_stops
        if self.turn.route is not None:
            s_r, lat_r = self.turn.route.lane.local_coordinates((x, -z))
            ty = self.turn.update(s_r, lat_r, scene, lg.pos, lg.heading, FRONT_M)
            if ty is not None:
                stops.append(ty)
            if self.turn.route is None:
                self.prev_lane = None           # route finished: re-localise on the map next packet
        if cmd.get("stop"):                     # commanded controlled stop: comfortable stop in lane, then hold
            if self.ctrl_stop is None:
                self.ctrl_stop = max(v * v / (2 * 1.8), 2.0) + self.decision.p.stop_margin_m
            else:
                self.ctrl_stop = max(self.ctrl_stop - v * dt, 0.0)
            stops.append((self.ctrl_stop, "controlled_stop"))
        else:
            self.ctrl_stop = None
        stop = min(stops, key=lambda q: q[0]) if stops else None
        if seg.next is None:                    # road ends at the city edge (no successor)
            d_end = seg.length - lg.s - FRONT_M - 8.0
            if d_end < 80 and (stop is None or d_end < stop[0]):
                stop = (max(d_end, 0.0), "road_end")

        dbg, action, manual_aeb = None, None, False
        stop_d = self.baseline.stopping_distance(abs(v))
        rear = self._rear_check(lidar, v, gear, (age or 0.0) + min(max(dt, 0.05), 0.5))
        if recovering:
            act, rst = self.recovery.step(t, x, -z, h, v, gear, lidar, scene["objects"], self.prev_lane)
            action = {"steer": act["steer"], "throttleBrake": act["throttleBrake"], "gear": act["gear"]}
            dbg = {"state": "RECOVERY", "reason": rst["reason"] or rst["state"], "target_kmh": 8.0, "aeb": False,
                   "recovery": rst}
            if rst["state"] == "done":
                self.prev_lane = self.recovery.target
                self.recovery.reset()
        elif autopilot:
            if self.prev_mode != "AUTOPILOT":
                self.decision.reset(steer=float(drv.get("steer_cmd", 0.0)), throttle=float(drv.get("tb_cmd", 0.0)))
            (steer, tb), dbg = self.decision.act(agent, lg, scene, path, lidar, age, dt, stop_constraint=stop)
            # gentle acceleration (~1 m/s^2) while a pedestrian / cyclist is near the path or a junction yield is
            # active: the car has strong acceleration, and a person beside the road can step out at any moment
            if tb > 0 and ("vru" in str(dbg.get("reason", "")) or (self.nav is not None and self.nav.yielding)):
                tb = min(tb, 0.15)
            action = {"steer": steer, "throttleBrake": tb, "gear": "D"}
        else:
            manual_aeb = self.supervisor.manual_aeb_needed(scene, v * 3.6, stop_d,
                                                           latency_s=(age or 0.0) + min(max(dt, 0.05), 0.5))
        self.prev_mode = "RECOVERY" if recovering else mode     # lane follower is reset when it takes over again
        stale = age is None or age > self.decision.p.stale_degraded_s
        alerts = self.supervisor.evaluate(t, _supervisor_view(scene), lg.state(), v * 3.6, dbg, stop_d,
                                          (bool(drv.get("indicator_left")), bool(drv.get("indicator_right"))),
                                          stale and self.stats["packets"] > 20, manual_aeb)
        alerts = list(alerts) + self._signal_alerts(sig, v, autopilot) + rear["alerts"]
        rs = self.recovery.status()
        if recovering and rs["state"] == "failed":
            alerts.append({"code": "RECOVERY_FAILED", "level": "warning", "text": f"Holding: {rs['reason']}"})
        t5 = time.perf_counter()

        objs = []
        for o in scene["objects"]:
            objs.append({k: o.get(k) for k in ("id", "source", "category", "class", "confidence", "track_id", "bbox",
                                                "x", "y", "range_m", "zone", "ttc_s", "closing_mps", "rel_vx",
                                                "rel_vy", "speed_mps", "extent_m", "cut_in", "unconfirmed")})
        reply.update(
            action=action, manual_aeb=manual_aeb, can_engage=True,
            recovery=self.recovery.status() if autopilot else {"active": False, "state": "idle", "reason": ""},
            rear={k: rear[k] for k in ("clear_m", "brake", "warn")},
            objects=objs, lead_id=scene.get("lead_id"),
            alerts=[{k: a.get(k) for k in ("code", "level", "text", "range_m", "ttc_s")} for a in alerts],
            decision=dbg, signal={k: sig.get(k) for k in ("active", "state", "frame_state", "decision", "reason",
                                                         "distance_m", "heads")},
            lane={**{k: (_r(v_, 3) if isinstance(v_, float) else v_) for k, v_ in lg.state().items()},
                  "segment": seg.id, "lane_id": lane.id, "s": _r(lg.s)},
            path=np.round(path[::2], 2).tolist(),
            set_kmh=self.decision.p.set_speed_kmh,
            turn=self._turn_status(), nav=self.nav.status() if self.nav is not None else None,
            controlled_stop=self.ctrl_stop is not None,
            perception=self.perception.status(seq),
            timing_ms={"fusion": _r((t4 - t3) * 1000, 1), "decide": _r((t5 - t4) * 1000, 1)},
        )
        self.last_t = t
        # event log: new warning/critical alerts and turn-state changes (browser adds commands / mode changes)
        codes = {a["code"] for a in alerts if a.get("level") in ("warning", "critical")}
        for a in alerts:
            if a["code"] in codes - self._alert_codes:
                self.add_event(t, a["level"], a["code"], a.get("text", ""))
        self._alert_codes = codes
        ts = self._turn_status()
        if self.nav is not None and self.nav.kind == "nav":
            ns = self.nav.status()
            nk = (ns["state"], ns["reason"], ns["yield_reason"])
            if nk != getattr(self, "_nav_seen", None):
                self._nav_seen = nk
                self.add_event(t, "info", "NAV_" + ns["state"].upper(), " ".join(
                    x for x in (f"route {ns['state']}", ns["reason"], ns["yield_reason"] and f"({ns['yield_reason']})") if x))
        if (ts["state"], ts["reason"]) != getattr(self, "_turn_seen", None):
            self._turn_seen = (ts["state"], ts["reason"])
            if ts["state"] != "idle":
                self.add_event(t, "info", "TURN_" + ts["state"].upper(),
                               f"{ts['direction'] or ''} turn {ts['state']}" + (f": {ts['reason']}" if ts["reason"] else ""))
        rk = (reply["recovery"]["state"], reply["recovery"]["reason"])
        if rk != self._rec_seen and (recovering or rk[0] == "done" or dbg and dbg.get("state") == "RECOVERY"):
            lvl = "warning" if rk[0] in ("failed", "waiting") else "info"
            self.add_event(t, lvl, "RECOVERY_" + rk[0].upper(), f"Lane recovery {rk[0]}" + (f": {rk[1]}" if rk[1] else ""))
        self._rec_seen = rk
        tb = float(drv.get("tb_cmd", 0.0))
        self.last_state = {
            "t": t, "mode": mode, "speed_kmh": round(v * 3.6, 1), "set_kmh": self.decision.p.set_speed_kmh,
            "pose": {"x": round(x, 2), "z": round(z, 2), "heading": round(h, 4)}, "vehicle": veh,
            "lane": reply["lane"], "decision": None if dbg is None else {k: dbg.get(k) for k in ("state", "reason", "target_kmh")},
            "turn": ts, "controlled_stop": self.ctrl_stop is not None, "signal": reply["signal"],
            "alerts": [a["code"] for a in alerts], "objects": len(objs), "lead_id": scene.get("lead_id"),
            "recording": self.recording_status(),
        }
        if self.recorder is not None and self.recorder.active:
            img = det_frame if det_frame is not None else frame
            try:
                self.recorder.tap({
                    "sim_time": t, "display_frame_id": det_seq, "mode": "autopilot" if autopilot else "manual",
                    "status": "running", "view": "fpv",
                    "ego": {"speed_kmh": v * 3.6, "throttle": max(tb, 0.0), "brake": max(-tb, 0.0),
                            "steer_deg": math.degrees(float(pose.get("steer", 0.0))), "x": x, "z": z, "heading": h},
                    "lane": reply["lane"], "decision": dbg, "alerts": reply["alerts"],
                    "perception": reply["perception"], "scene": {"objects": objs, "lead_id": scene.get("lead_id")},
                    "overlay": self._overlay_lanes(lg), "events": self.events[-20:], "vehicle": veh,
                    "turn": ts, "signal": reply["signal"]}, img)
            except Exception as e:                      # a failing recorder must never stop driving
                self.add_event(t, "warning", "RECORDING_ERROR", f"{type(e).__name__}: {e}")
                self.recorder = None
        reply["recording"] = self.recording_status()
        return self._finish(reply, t0, t1, t2)

    def _lidar_roi(self, cloud: np.ndarray, x: float, z: float, h: float) -> np.ndarray:
        """HD-map region of interest: keep LiDAR returns on the mapped carriageway for object fusion
        (buildings, trees and poles beside the road are not road users). The raw scan is still used by the
        decision engine's independent safety net."""
        n = len(cloud)
        hit = np.nonzero(cloud < 0.999)[0]
        if not len(hit):
            return cloud
        ang = hit * (2 * np.pi / n) + h
        r = cloud[hit] * 50.0
        pts = np.column_stack([x + r * np.cos(ang), -z + r * np.sin(ang)])
        out = cloud.copy()
        out[hit[~self.map.on_road(pts)]] = 1.0
        return out

    @staticmethod
    def _rear_check(cloud: np.ndarray, v: float, gear: str, latency_s: float) -> dict:
        """Rear obstacle detection from the 360-degree LiDAR: nearest return in the corridor behind the car
        (half width W/2 + 0.35 m). While reversing, brake if it is inside the stopping distance (5 m/s^2) plus
        the latency allowance and a 0.6 m margin."""
        n = len(cloud)
        hit = np.nonzero(cloud < 0.999)[0]
        clear = 50.0
        if len(hit):
            a = hit * (2 * np.pi / n)
            r = cloud[hit] * 50.0
            px, py = r * np.cos(a), r * np.sin(a)
            m = (px < -L_CAR / 2 + 0.1) & (np.abs(py) < W_CAR / 2 + 0.35)
            if m.any():
                clear = float((-px[m] - L_CAR / 2).min())
        back = max(-v, 0.0)
        need = back * back / (2 * 5.0) + 0.6 + back * min(latency_s, 0.6)
        brake = gear == "R" and back > 0.15 and clear < need
        warn = gear == "R" and clear < 3.0
        alerts = []
        if brake:
            alerts.append({"code": "REAR_AEB", "level": "critical", "text": f"Obstacle behind {clear:.1f} m: braking"})
        elif warn:
            alerts.append({"code": "REAR_OBSTACLE", "level": "warning", "text": f"Obstacle behind {clear:.1f} m"})
        return {"clear_m": _r(clear, 2), "brake": brake, "warn": warn, "alerts": alerts}

    def _finish(self, reply: dict, t0: float, t1: float, t2: float) -> dict:
        tm = reply.setdefault("timing_ms", {})
        tm.update(decode=_r((t1 - t0) * 1000, 1), wait_detections=_r((t2 - t1) * 1000, 1),
                  backend_total=_r((time.perf_counter() - t0) * 1000, 1))
        self.stats["packets"] += 1
        return reply

    @staticmethod
    def _signal_alerts(sig: dict, v: float, autopilot: bool) -> list[dict]:
        if not sig.get("active"):
            return []
        d, st, reason = sig["distance_m"], sig["state"], sig.get("reason")
        if st == "red" and reason == "red_cannot_stop":
            return [{"code": "RED_LIGHT", "level": "critical", "text": "Red light: cannot stop in time"}]
        if st == "red" and d < 60:
            lvl = "warning" if (not autopilot and v * v / (2 * 3.5) > d - 2) else "info"
            return [{"code": "SIGNAL_RED", "level": lvl, "text": f"Red signal {max(d, 0):.0f} m"}]
        if st == "yellow" and d < 50:
            return [{"code": "SIGNAL_YELLOW", "level": "info", "text": f"Amber signal {max(d, 0):.0f} m"}]
        if st == "unknown" and autopilot and sig["decision"] == "STOP" and d < 40:
            return [{"code": "SIGNAL_UNKNOWN", "level": "warning",
                     "text": "Signal not recognised: stopping at line"}]
        return []


def _json_safe(o):
    if isinstance(o, dict):
        return {k: _json_safe(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_json_safe(v) for v in o]
    if isinstance(o, (np.floating,)):
        f = float(o)
        return None if math.isnan(f) or math.isinf(f) else f
    if isinstance(o, float) and (math.isnan(o) or math.isinf(o)):
        return None
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, np.bool_):
        return bool(o)
    if isinstance(o, np.ndarray):
        return _json_safe(o.tolist())
    return o
