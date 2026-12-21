"""Starts and supervises the model process (petaledge_runtime in its own environment) over stdin/stdout JSON lines."""
from __future__ import annotations

import collections
import itertools
import json
import os
import subprocess
import threading
import time
from concurrent.futures import Future
from pathlib import Path

from avsim.paths import ROOT


class RuntimeUnavailable(RuntimeError):
    pass


class Sidecar:
    MAX_STARTS, PER_S = 4, 120.0                     # crash-loop guard

    def __init__(self, cfg: dict):
        self.python = Path(cfg["python"])
        self.python = self.python if self.python.is_absolute() else ROOT / self.python
        self.threads = str(cfg.get("face_threads", 2))
        self.proc: subprocess.Popen | None = None
        self.ids, self.pending, self.slots = itertools.count(1), {}, {}
        self.lock, self.start_lock = threading.Lock(), threading.Lock()
        self.starts: collections.deque = collections.deque(maxlen=self.MAX_STARTS)
        self.stderr: collections.deque = collections.deque(maxlen=20)

    @property
    def running(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def _start(self) -> None:
        if not self.python.exists():
            raise RuntimeUnavailable("PetalEdge runtime environment is missing. Run scripts\\petaledge_setup.bat")
        now = time.monotonic()
        if len(self.starts) == self.MAX_STARTS and now - self.starts[0] < self.PER_S:
            raise RuntimeUnavailable("PetalEdge runtime keeps stopping: " + (self.stderr[-1] if self.stderr else "no message"))
        self.starts.append(now)
        self.slots = {}
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)
        p = subprocess.Popen([str(self.python), "-m", "petaledge_runtime"], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", creationflags=flags,
                             env={**os.environ, "PYTHONUTF8": "1", "PETALEDGE_FACE_THREADS": self.threads})
        self.proc = p
        threading.Thread(target=self._read, args=(p,), daemon=True).start()
        threading.Thread(target=lambda: [self.stderr.append(x.rstrip()) for x in p.stderr], daemon=True).start()

    def _read(self, p: subprocess.Popen) -> None:
        for line in p.stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                fut = self.pending.pop(msg.get("id"), (None, None))[1]
            if fut is not None and not fut.done():
                fut.set_result(msg)
        with self.lock:                              # process ended: fail its open requests
            dead = [k for k, (owner, _) in self.pending.items() if owner is p]
            futs = [self.pending.pop(k)[1] for k in dead]
        for f in futs:
            if not f.done():
                f.set_exception(RuntimeUnavailable("PetalEdge runtime stopped"))

    def submit(self, op: str, **body) -> Future:
        p = self.proc
        if p is None or p.poll() is not None:
            raise RuntimeUnavailable("PetalEdge runtime is not running")
        fut, rid = Future(), next(self.ids)
        with self.lock:
            self.pending[rid] = (p, fut)
            try:
                p.stdin.write(json.dumps({"id": rid, "op": op, **body}) + "\n")
                p.stdin.flush()
            except (OSError, ValueError) as e:
                self.pending.pop(rid, None)
                raise RuntimeUnavailable("PetalEdge runtime stopped") from e
        return fut

    def call(self, op: str, timeout: float = 10.0, **body) -> dict:
        r = self.submit(op, **body).result(timeout)
        if not r.get("ok"):
            raise ValueError(r.get("error") or "PetalEdge runtime error")
        return r

    def ensure(self, slot: str, path: str) -> dict:
        """Process running and `path` loaded in `slot`; returns the model's info. Restarts after a crash."""
        with self.start_lock:
            if not self.running:
                self._start()
            if self.slots.get(slot, {}).get("path") != path:
                self.slots[slot] = {"path": path, "info": self.call("load", timeout=90, slot=slot, path=path)["info"]}
            return self.slots[slot]["info"]

    def stop(self) -> None:
        p, self.proc = self.proc, None
        if p is None or p.poll() is not None:
            return
        try:
            p.stdin.close()                          # the runtime exits when its input closes
            p.wait(5)
        except (OSError, subprocess.TimeoutExpired):
            p.kill()
