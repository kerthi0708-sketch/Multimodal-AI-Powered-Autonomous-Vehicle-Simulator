"""Session manager (gateway side): owns the frame rings and the simulation process."""
from __future__ import annotations

import multiprocessing as mp
import os
import queue
import uuid

from avsim.ipc.shm_ring import FrameRing, RingSpec
from avsim.server.sim_process import PIP_SIZE, sim_process_main
from avsim.sim.env import QUALITY


class SessionManager:
    def __init__(self):
        self._ctx = mp.get_context("spawn")
        self.proc = None
        self.session: dict | None = None
        self.status = "idle"            # idle | starting | running | error
        self.error: str | None = None
        self.info: dict = {}
        self.main_ring = self.pip_ring = None

    # ------------------------------------------------------------------ lifecycle
    def start(self, session: dict) -> None:
        self.stop()
        q = QUALITY[session["sim"].get("quality", "default")]
        tag = f"avsim_gw_{os.getpid()}_{uuid.uuid4().hex[:6]}"
        self.main_spec = RingSpec(tag + "_main", q["height"], q["width"])
        self.pip_spec = RingSpec(tag + "_pip", PIP_SIZE[1], PIP_SIZE[0])
        self.main_ring = FrameRing.create(self.main_spec)
        self.pip_ring = FrameRing.create(self.pip_spec)
        self.cmd_q = self._ctx.Queue()
        self.state_q = self._ctx.Queue(maxsize=3)
        self.stop_event = self._ctx.Event()
        # Not a daemon: daemonic processes may not start children (the perception worker).
        # Lifetime is managed by stop(); the sim process also exits if the gateway disappears.
        self.proc = self._ctx.Process(target=sim_process_main, daemon=False,
                                      args=(session, self.main_spec, self.pip_spec, self.cmd_q, self.state_q,
                                            self.stop_event, os.getpid()))
        self.proc.start()
        self.session = session
        self.status, self.error, self.info = "starting", None, {}

    def stop(self) -> None:
        if self.proc is not None:
            self.stop_event.set()
            self.proc.join(timeout=15)
            if self.proc.is_alive():
                self.proc.terminate()
                self.proc.join(timeout=5)
            self.proc = None
        for r in (self.main_ring, self.pip_ring):
            if r is not None:
                r.close()
        self.main_ring = self.pip_ring = None
        self.status = "idle"

    # ------------------------------------------------------------------ io
    def send(self, cmd: dict) -> None:
        if self.proc is not None:
            self.cmd_q.put(cmd)

    def poll(self) -> dict | None:
        """Newest message from the sim process (state/ready/status/error), or None."""
        if self.proc is None:
            return None
        latest = None
        try:
            while True:
                msg = self.state_q.get_nowait()
                kind = msg.get("type")
                if kind == "ready":
                    self.status, self.info = "running", msg
                elif kind == "error":
                    self.status, self.error = "error", msg["traceback"]
                latest = msg
                if kind != "state":
                    break                      # deliver control messages promptly
        except queue.Empty:
            pass
        if latest is None and self.status in ("starting", "running") and not self.proc.is_alive():
            self.status, self.error = "error", f"simulation process exited (code {self.proc.exitcode})"
            latest = {"type": "error", "traceback": self.error}
        return latest

    def read_frame(self, frame_id: int, pip: bool = False):
        ring = self.pip_ring if pip else self.main_ring
        if ring is None:
            return None
        got = ring.read(frame_id)
        return got[0] if got else None
