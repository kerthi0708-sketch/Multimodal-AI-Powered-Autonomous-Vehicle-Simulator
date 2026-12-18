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

import cv2
import numpy as np

from avsim.control.baseline import BaselineController
from avsim.control.decision import DecisionEngine, DecisionParams
from avsim.control.signal_planner import SignalPlanner
from avsim.control.supervisor import SafetySupervisor
from avsim.fusion.camera_model import CameraModel
from avsim.fusion.path import kinematic_rollout, planned_lane_path
from avsim.fusion.lidar import lidar_points
from avsim.fusion.scene import IN_PATH, OTHER, SceneFusion
from avsim.paths import MODEL_PATH
from avsim.perception.client import PerceptionClient
from avsim.sim.lanes import LaneGeometry
from avsim.sim.threejs_map import EgoAgent, Navigation, ThreeMap

MODELS = {"coco": MODEL_PATH.parent / "yolo26s_coco.pt", "best": MODEL_PATH}
PACKET_KEYS = {"seq", "t", "pose", "lidar", "mode", "driver", "set_kmh"}
POSE_KEYS = {"x", "z", "h", "v", "steer"}
DRIVER_KEYS = {"throttle", "brake", "steer", "steer_cmd", "tb_cmd", "indicator_left", "indicator_right"}
# Road-relevant classes passed to fusion (all raw predictions are still returned for the AI camera view)
ROAD_CLASSES = {"car", "truck", "bus", "train", "motorcycle", "bicycle", "person", "traffic light", "stop sign",
                "auto_rickshaw", "tempo", "pedestrian", "animal", "traffic_signal", "traffic_sign"}
RIDDEN = {"motorcycle", "bicycle"}
VEHICLE_CLASSES = {"car", "truck", "bus", "train", "auto_rickshaw", "tempo", "motorcycle", "bicycle"}
SIGNAL_CLASSES = {"traffic light", "stop sign", "traffic_signal", "traffic_sign"}
FRONT_M = 2.12                   # ego origin -> front bumper (car length 4.24 m)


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
        self.model_key = hello.get("model", "coco") if hello.get("model") in MODELS else "coco"
        self.perception = PerceptionClient(self.cam.width, self.cam.height, model_path=MODELS[self.model_key])
        self.baseline = BaselineController()
        self.decision = DecisionEngine(DecisionParams(set_speed_kmh=float(hello.get("set_kmh", 40)),
                                                     lead_comfort_decel_mps2=1.5, stop_lag_s=0.6,
                                                     safety_net_path_half_width_m=1.2), dt=0.05)
        self.fusion = SceneFusion()
        self.supervisor = SafetySupervisor()
        self.signals = SignalPlanner()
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
        self.perception.close()

    def reset(self) -> None:
        self.perception.reset_tracker()
        self.fusion.reset()
        self.decision.reset()
        self.supervisor.reset()
        self.signals.reset()
        self.frames.clear()
        self.prev_lane, self.prev_t = None, None

    # ------------------------------------------------------------------ one sensor packet
    def step(self, meta: dict, jpeg: bytes) -> dict:
        unknown = set(meta) - PACKET_KEYS
        if unknown or set(meta.get("pose", {})) - POSE_KEYS or set(meta.get("driver", {})) - DRIVER_KEYS:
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
            self.decision.p.set_speed_kmh = float(np.clip(meta["set_kmh"], 10, self.decision.p.speed_limit_kmh))

        loc = self.map.locate((x, -z), h, prefer=self.prev_lane)
        reply: dict = {"type": "ai", "seq": seq, "det_seq": det_seq, "perception_age_s": _r(age, 3),
                       "raw": det_objs, "lane_ok": loc is not None, "model": self.model_key}
        if loc is None:
            if self.prev_lane is None:
                reply.update(action=None, alerts=[], objects=[], can_engage=False)
                return self._finish(reply, t0, t1, t2)
            seg = self.map.lane_seg[id(self.prev_lane)]
            lane = self.prev_lane
        else:
            seg, lane, _, _ = loc
            self.prev_lane = lane
        nav = Navigation(seg, lane)
        agent = EgoAgent(x, z, h, v, nav, self.max_steer_deg, self.wheelbase)
        lg = LaneGeometry(agent)
        autopilot = mode == "AUTOPILOT"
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

        sig = self.signals.update(t, det_frame, det_objs, self.cam, seg, lg.s, lg.pos, lg.heading, v, FRONT_M)
        stop = sig["stop"]
        if seg.next is None:                    # road ends at the city edge (no successor)
            d_end = seg.length - lg.s - FRONT_M - 8.0
            if d_end < 80 and (stop is None or d_end < stop[0]):
                stop = (max(d_end, 0.0), "road_end")

        dbg, action, manual_aeb = None, None, False
        stop_d = self.baseline.stopping_distance(v)
        if autopilot:
            if self.prev_mode != "AUTOPILOT":
                self.decision.reset(steer=float(drv.get("steer_cmd", 0.0)), throttle=float(drv.get("tb_cmd", 0.0)))
            (steer, tb), dbg = self.decision.act(agent, lg, scene, path, lidar, age, dt, stop_constraint=stop)
            action = {"steer": steer, "throttleBrake": tb}
        else:
            manual_aeb = self.supervisor.manual_aeb_needed(scene, v * 3.6, stop_d)
        self.prev_mode = mode
        stale = age is None or age > self.decision.p.stale_degraded_s
        alerts = self.supervisor.evaluate(t, _supervisor_view(scene), lg.state(), v * 3.6, dbg, stop_d,
                                          (bool(drv.get("indicator_left")), bool(drv.get("indicator_right"))),
                                          stale and self.stats["packets"] > 20, manual_aeb)
        alerts = list(alerts) + self._signal_alerts(sig, v, autopilot)
        t5 = time.perf_counter()

        objs = []
        for o in scene["objects"]:
            objs.append({k: o.get(k) for k in ("id", "source", "category", "class", "confidence", "track_id", "bbox",
                                                "x", "y", "range_m", "zone", "ttc_s", "closing_mps", "rel_vx",
                                                "rel_vy", "speed_mps", "extent_m", "cut_in", "unconfirmed")})
        reply.update(
            action=action, manual_aeb=manual_aeb, can_engage=True,
            objects=objs, lead_id=scene.get("lead_id"),
            alerts=[{k: a.get(k) for k in ("code", "level", "text", "range_m", "ttc_s")} for a in alerts],
            decision=dbg, signal={k: sig.get(k) for k in ("active", "state", "frame_state", "decision", "reason",
                                                         "distance_m", "heads")},
            lane={**{k: (_r(v_, 3) if isinstance(v_, float) else v_) for k, v_ in lg.state().items()},
                  "segment": seg.id, "lane_id": lane.id, "s": _r(lg.s)},
            path=np.round(path[::2], 2).tolist(),
            set_kmh=self.decision.p.set_speed_kmh,
            perception=self.perception.status(seq),
            timing_ms={"fusion": _r((t4 - t3) * 1000, 1), "decide": _r((t5 - t4) * 1000, 1)},
        )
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
