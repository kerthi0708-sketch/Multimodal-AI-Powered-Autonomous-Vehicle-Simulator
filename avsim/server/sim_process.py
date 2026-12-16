"""Simulation process (P1): SimLoop + perception client, driven by commands from the gateway.

Publishes per tick:
- the displayed frame (and an FPV picture-in-picture in chase view) into shared-memory rings;
- a JSON-serialisable state message on a latest-wins queue.

Frame/overlay alignment: frame k is published together with the scene computed at the
start of tick k+1, which uses exactly frame k's detections, LiDAR and lane geometry. Boxes
and lane overlays therefore line up with the image (cost: one frame of display latency).
"""
from __future__ import annotations

import queue
import time
import traceback

import cv2
import numpy as np

from avsim.ipc.shm_ring import FrameRing, RingSpec

PIP_SIZE = (480, 270)


def _put_latest(q, item):
    try:
        q.put_nowait(item)
    except queue.Full:
        try:
            q.get_nowait()
        except queue.Empty:
            pass
        try:
            q.put_nowait(item)
        except queue.Full:
            pass


def sim_process_main(session: dict, main_spec: RingSpec, pip_spec: RingSpec, cmd_q, state_q, stop_event,
                     parent_pid: int | None = None):
    try:
        _run(session, main_spec, pip_spec, cmd_q, state_q, stop_event, parent_pid)
    except Exception:
        _put_latest(state_q, {"type": "error", "traceback": traceback.format_exc()})


def _run(session, main_spec, pip_spec, cmd_q, state_q, stop_event, parent_pid=None):
    import psutil
    from avsim.control.decision import DecisionParams
    from avsim.perception.client import PerceptionClient
    from avsim.sim.env import SimConfig
    from avsim.sim.loop import AUTOPILOT, MANUAL, SimLoop

    sim_cfg = SimConfig(**session.get("sim", {}))
    dparams = DecisionParams(**session.get("decision", {}))
    loop = SimLoop(sim_cfg, autopilot_engine=session.get("autopilot_engine", "auto"), decision_params=dparams)
    main_ring = FrameRing.attach(main_spec)
    pip_ring = FrameRing.attach(pip_spec)
    client = None
    if session.get("perception", True):
        client = PerceptionClient(*sim_cfg.resolution, device=session.get("device", "auto"))
        _put_latest(state_q, {"type": "status", "text": "Loading perception model..."})
        client.wait_ready()
        loop.attach_perception(client)
    loop.reset()
    if session.get("start_mode") == AUTOPILOT:
        loop.set_mode(AUTOPILOT)
    _put_latest(state_q, {"type": "ready", "session": session,
                          "perception": client.info.get("device") if client else None})

    paused = False
    prev_main = prev_pip = None
    prev_id = None
    last_health_check = last_restart = 0.0
    try:
        while not stop_event.is_set():
            # ---------------- commands ----------------
            try:
                while True:
                    cmd = cmd_q.get_nowait()
                    kind = cmd.get("type")
                    if kind == "input":
                        loop.driver.state.update(**{k: v for k, v in cmd.items() if k != "type"})
                    elif kind == "toggle_autopilot":
                        loop.toggle_autopilot()
                    elif kind == "set_mode":
                        loop.set_mode(AUTOPILOT if cmd["mode"] == AUTOPILOT else MANUAL)
                    elif kind == "set_view":
                        loop.set_view(cmd["view"])
                    elif kind == "pause":
                        paused = bool(cmd.get("paused", not paused))
                        if not paused:
                            loop.pacer.resync()
                    elif kind == "restart":
                        loop.reset(cmd.get("seed"))
                        prev_main = prev_pip = None
                        if session.get("start_mode") == AUTOPILOT:
                            loop.set_mode(AUTOPILOT)
                    elif kind == "set_speed":
                        loop.decision.p.set_speed_kmh = float(np.clip(cmd["kmh"], 5, 130))
                    elif kind == "set_gap":
                        loop.decision.p.time_headway_s = float(np.clip(cmd["seconds"], 0.8, 3.0))
                    elif kind == "set_device" and client is not None:
                        client.restart(cmd["device"])
                        client.wait_ready()
            except queue.Empty:
                pass

            # ---------------- watchdogs ----------------
            now = time.time()
            if parent_pid and now - last_health_check > 1.0 and not psutil.pid_exists(parent_pid):
                break                                             # gateway gone: shut down
            if client is not None and now - last_health_check > 1.0:
                last_health_check = now
                if not client.status()["alive"] and now - last_restart > 5.0:
                    last_restart = now
                    loop._event("warning", "perception_restart", "Perception worker stopped - restarting")
                    client.restart(client.device_request)        # non-blocking; poll() picks up 'ready'

            if paused or loop.status != "running":
                if loop.status != "running" and prev_id is not None:
                    _put_latest(state_q, _state(loop, prev_id, paused))
                time.sleep(0.03)
                continue

            loop.tick()
            # publish frame k (rendered last tick) with the scene sensed at its pose (this tick)
            if prev_main is not None:
                main_ring.write(prev_main, prev_id, loop.sim_time)
                if prev_pip is not None:
                    pip_ring.write(prev_pip, prev_id, loop.sim_time)
                _put_latest(state_q, _state(loop, prev_id, paused, pip=prev_pip is not None))
            prev_id = loop.frame_id
            prev_main = loop.frame().copy()
            prev_pip = cv2.resize(loop.fpv_frame(), PIP_SIZE, interpolation=cv2.INTER_AREA) \
                if loop.view == "chase" else None
    finally:
        loop.close()
        if client is not None:
            client.close()
        main_ring.close()
        pip_ring.close()


def _state(loop, display_frame_id: int, paused: bool, pip: bool = False) -> dict:
    t = loop.telemetry()
    t["type"] = "state"
    t["display_frame_id"] = display_frame_id
    t["paused"] = paused
    t["pip"] = pip
    t["overlay"] = loop.overlay_geometry()
    t["config"] = {"set_speed_kmh": loop.decision.p.set_speed_kmh, "speed_limit_kmh": loop.decision.p.speed_limit_kmh,
                   "time_headway_s": loop.decision.p.time_headway_s, "map": loop.cfg.map, "seed": loop.cfg.seed,
                   "traffic_density": loop.cfg.traffic_density}
    t["wall_time"] = time.time()
    return t
