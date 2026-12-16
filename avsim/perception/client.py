"""Perception client used inside the simulation process (never imports torch).

Owns the shared-memory frame ring and the perception worker process,
publishes FPV frames and returns the newest detection result.
"""
from __future__ import annotations

import multiprocessing as mp
import os
import queue
import time
import uuid

from avsim.ipc.shm_ring import FrameRing, RingSpec
from avsim.paths import MODEL_PATH
from avsim.perception.worker import perception_worker


class PerceptionClient:
    def __init__(self, width: int, height: int, device: str = "auto", conf: float | None = None,
                 model_path=MODEL_PATH, cpu_threads: int = 2):
        self.width, self.height = width, height
        self.conf = conf
        self.model_path = str(model_path)
        self.cpu_threads = cpu_threads
        self._ctx = mp.get_context("spawn")
        self.spec = RingSpec(name=f"avsim_{os.getpid()}_{uuid.uuid4().hex[:6]}", height=height, width=width)
        self.ring = FrameRing.create(self.spec)
        self.proc = None
        self._start(device)

    # ---------------------------------------------------------------- lifecycle
    def _start(self, device: str) -> None:
        self.device_request = device
        self.out_q = self._ctx.Queue(maxsize=4)
        self.cmd_q = self._ctx.Queue()
        self.stop_event = self._ctx.Event()
        self.proc = self._ctx.Process(
            target=perception_worker,
            args=(self.spec, self.out_q, self.cmd_q, self.stop_event, self.model_path, device),
            kwargs=dict(conf=self.conf, cpu_threads=self.cpu_threads), daemon=True)
        self.proc.start()
        self.ready = False
        self.info: dict = {}
        self.error: str | None = None
        self.latest: dict | None = None
        self._times: list[float] = []
        self._lat_ema = self._e2e_ema = None

    def wait_ready(self, timeout: float = 180.0) -> dict:
        t0 = time.time()
        while not self.ready and self.error is None and time.time() - t0 < timeout:
            self.poll(block_s=0.2)
        if self.error:
            raise RuntimeError(self.error)
        if not self.ready:
            raise TimeoutError("perception worker did not become ready")
        return self.info

    def restart(self, device: str) -> None:
        """Switch inference device (e.g. GPU <-> CPU) by restarting the worker."""
        self._stop_worker()
        self._start(device)

    def _stop_worker(self) -> None:
        if self.proc is not None:
            self.stop_event.set()
            self.proc.join(timeout=10)
            if self.proc.is_alive():
                self.proc.terminate()
            self.proc = None

    def close(self) -> None:
        self._stop_worker()
        self.ring.close()

    # ---------------------------------------------------------------- data path
    def publish(self, frame, frame_id: int, sim_time: float) -> None:
        self.ring.write(frame, frame_id, sim_time)

    def reset_tracker(self) -> None:
        self.cmd_q.put({"type": "reset_tracker"})
        self.latest = None

    def poll(self, block_s: float = 0.0) -> dict | None:
        """Drain the result queue; keep the newest detection result."""
        try:
            first = True
            while True:
                msg = self.out_q.get(timeout=block_s) if (first and block_s) else self.out_q.get_nowait()
                first = False
                kind = msg.get("type")
                if kind == "ready":
                    self.ready, self.info = True, msg
                elif kind == "error":
                    self.error = msg["traceback"]
                elif kind == "detections":
                    now = time.time()
                    self.latest = msg
                    self._times.append(now)
                    self._times = [t for t in self._times if now - t < 2.0]
                    e2e = (msg["done_wall"] - msg["capture_wall"]) * 1000
                    a = 0.1
                    self._lat_ema = msg["latency_ms"] if self._lat_ema is None else (1 - a) * self._lat_ema + a * msg["latency_ms"]
                    self._e2e_ema = e2e if self._e2e_ema is None else (1 - a) * self._e2e_ema + a * e2e
        except queue.Empty:
            pass
        return self.latest

    def status(self, current_frame_id: int | None = None) -> dict:
        alive = self.proc is not None and self.proc.is_alive()
        span = self._times[-1] - self._times[0] if len(self._times) > 2 else 0.0
        fps = (len(self._times) - 1) / span if span > 1e-3 else 0.0
        age = None
        if self.latest and current_frame_id is not None:
            age = current_frame_id - self.latest["frame_id"]
        return {
            "ready": self.ready, "alive": alive, "error": self.error is not None,
            "device": self.info.get("device"), "imgsz": self.info.get("imgsz"),
            "fps": round(fps, 1),
            "inference_ms": round(self._lat_ema, 1) if self._lat_ema else None,
            "end_to_end_ms": round(self._e2e_ema, 1) if self._e2e_ema else None,
            "age_frames": age,
        }
