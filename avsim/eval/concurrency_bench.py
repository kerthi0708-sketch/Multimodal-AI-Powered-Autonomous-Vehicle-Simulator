"""Verify concurrent simulation + offscreen rendering + YOLO inference (separate processes).

Usage: .venv\\Scripts\\python -m avsim.eval.concurrency_bench [--duration 40] [--device auto|cpu|0]
       [--quality default|quality] [--chase] [--unpaced]

The sim process drives the reconstructed baseline controller at 25 Hz on live
MetaDrive frames; the perception worker runs YOLO26s + ByteTrack on those frames.
"""
from __future__ import annotations

import argparse
import json
import multiprocessing as mp
import os
import platform
import queue
import subprocess
import time
from pathlib import Path

import numpy as np
import psutil

from avsim.control.baseline import BaselineController
from avsim.ipc.shm_ring import FrameRing, RingSpec
from avsim.paths import MODEL_PATH, REPORTS_DIR
from avsim.perception.worker import perception_worker
from avsim.sim.env import SimConfig, SimEnv


def gpu_memory_used_mb() -> float | None:
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=10).stdout
        return float(out.strip().splitlines()[0])
    except Exception:
        return None


def pct(values, q):
    return round(float(np.percentile(values, q)), 1) if values else None


def run(duration: float, device: str, quality: str, chase: bool, paced: bool, map_: str, seed: int,
        density: float, threading: str = "Cull/Draw", shadows: bool = False, cpu_threads: int = 2,
        perception_max_hz: float | None = None) -> dict:
    ctx = mp.get_context("spawn")
    cfg = SimConfig(map=map_, seed=seed, traffic_density=density, quality=quality, chase_camera=chase,
                    render_threading=threading, shadows=shadows)
    w, h = cfg.resolution
    spec = RingSpec(name=f"avsim_bench_{os.getpid()}", height=h, width=w)
    ring = FrameRing.create(spec)
    out_q, cmd_q, stop = ctx.Queue(maxsize=4), ctx.Queue(), ctx.Event()
    worker = ctx.Process(target=perception_worker, args=(spec, out_q, cmd_q, stop, str(MODEL_PATH), device),
                         kwargs=dict(cpu_threads=cpu_threads, max_hz=perception_max_hz),
                         daemon=True)
    worker.start()
    ready = out_q.get(timeout=180)
    if ready["type"] == "error":
        raise RuntimeError(ready["traceback"])

    sim = SimEnv(cfg)
    sim.reset()
    if chase:
        sim.set_view("chase")
    ctrl = BaselineController(dt=cfg.dt)
    proc = psutil.Process()
    wproc = psutil.Process(worker.pid)
    psutil.cpu_percent(None); proc.cpu_percent(None); wproc.cpu_percent(None)
    step_ms, render_grab_ms, e2e_ms, inf_ms, skipped = [], [], [], [], 0
    n_results = n_steps = episodes = arrivals = collisions = 0
    lat_err = []
    det_counts = []
    t_start = time.perf_counter()
    next_tick = t_start
    frame_id = 0
    try:
        while time.perf_counter() - t_start < duration:
            t0 = time.perf_counter()
            action, _ = ctrl.act(sim.agent, sim.lidar())
            term, trunc, info = sim.step(action)
            t1 = time.perf_counter()
            frame = sim.fpv_frame()
            if chase:
                sim.chase_frame()
            frame_id += 1
            ring.write(frame, frame_id, sim.sim_time)
            t2 = time.perf_counter()
            step_ms.append((t1 - t0) * 1000)
            render_grab_ms.append((t2 - t1) * 1000)
            n_steps += 1
            lane = sim.agent.navigation.current_lane
            lat_err.append(abs(lane.local_coordinates(sim.agent.position)[1]))
            try:
                while True:
                    r = out_q.get_nowait()
                    if r["type"] == "detections":
                        n_results += 1
                        e2e_ms.append((r["done_wall"] - r["capture_wall"]) * 1000)
                        inf_ms.append(r["latency_ms"])
                        skipped += r["skipped"]
                        det_counts.append(len(r["objects"]))
                    elif r["type"] == "error":
                        raise RuntimeError(r["traceback"])
            except queue.Empty:
                pass
            if term or trunc:
                episodes += 1
                arrivals += int(bool(info.get("arrive_dest")))
                collisions += int(bool(info.get("crash_vehicle") or info.get("crash_object")))
                sim.reset()
                ctrl.reset()
                cmd_q.put({"type": "reset_tracker"})
            if paced:
                next_tick += cfg.dt
                delay = next_tick - time.perf_counter()
                if delay > 0:
                    time.sleep(delay)
                else:
                    next_tick = time.perf_counter()  # fell behind: don't try to catch up
        wall = time.perf_counter() - t_start
        gpu_mb = gpu_memory_used_mb()
        cpu = psutil.cpu_percent(None)
        sim_cpu = proc.cpu_percent(None) / psutil.cpu_count()
        worker_cpu = wproc.cpu_percent(None) / psutil.cpu_count()
        rss_mb = proc.memory_info().rss / 2**20
        worker_rss = psutil.Process(worker.pid).memory_info().rss / 2**20
    finally:
        stop.set()
        worker.join(timeout=10)
        if worker.is_alive():
            worker.terminate()
        sim.close()
        ring.close()

    return {
        "config": {"duration_s": duration, "device": ready["device"], "imgsz": ready["imgsz"],
                   "resolution": [w, h], "chase_camera": chase, "paced_realtime": paced, "map": map_,
                   "seed": seed, "traffic_density": density, "control_hz": round(1 / cfg.dt, 1),
                   "render_threading": threading, "shadows": shadows, "worker_cpu_threads": cpu_threads,
                   "perception_max_hz": perception_max_hz},
        "simulation": {
            "steps": n_steps, "sim_fps": round(n_steps / wall, 2),
            "real_time_factor": round(n_steps * cfg.dt / wall, 3),
            "physics_ms_median": pct(step_ms, 50), "render_readback_ms_median": pct(render_grab_ms, 50),
            "episodes_finished": episodes, "arrivals": arrivals, "collisions": collisions,
            "mean_lateral_error_m": round(float(np.mean(lat_err)), 4),
            "max_lateral_error_m": round(float(np.max(lat_err)), 4),
        },
        "perception": {
            "results": n_results, "perception_fps": round(n_results / wall, 2),
            "frames_skipped_by_worker": skipped,
            "inference_ms_median": pct(inf_ms, 50), "inference_ms_p95": pct(inf_ms, 95),
            "end_to_end_ms_median": pct(e2e_ms, 50), "end_to_end_ms_p95": pct(e2e_ms, 95),
            "mean_detections_per_frame": round(float(np.mean(det_counts)), 2) if det_counts else 0,
        },
        "resources": {"gpu_memory_used_total_mb": gpu_mb, "system_cpu_percent": cpu,
                      "sim_process_cpu_percent": round(sim_cpu, 1), "perception_process_cpu_percent": round(worker_cpu, 1),
                      "sim_process_rss_mb": round(rss_mb), "perception_process_rss_mb": round(worker_rss)},
        "machine": {"python": platform.python_version(), "cpu_count": psutil.cpu_count()},
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--duration", type=float, default=40.0)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--quality", default="default", choices=["default", "quality"])
    ap.add_argument("--chase", action="store_true")
    ap.add_argument("--unpaced", action="store_true")
    ap.add_argument("--map", default="SC")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--density", type=float, default=0.2)
    ap.add_argument("--threading", default="Cull/Draw")
    ap.add_argument("--shadows", action="store_true")
    ap.add_argument("--cpu-threads", type=int, default=2)
    ap.add_argument("--perception-hz", type=float, default=None)
    ap.add_argument("--out", default=None)
    a = ap.parse_args()
    rep = run(a.duration, a.device, a.quality, a.chase, not a.unpaced, a.map, a.seed, a.density,
              a.threading, a.shadows, a.cpu_threads, a.perception_hz)
    print(json.dumps(rep, indent=2))
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        Path(a.out).write_text(json.dumps(rep, indent=2))


if __name__ == "__main__":
    main()
