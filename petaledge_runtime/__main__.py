"""python -m petaledge_runtime            JSON-lines server on stdin/stdout (started by avsim.petaledge.sidecar)
python -m petaledge_runtime --verify F...  check packages and print a report

Requests (one JSON object per line, each with an "id"):
  {"op":"load","slot","path"} {"op":"unload","slot"} {"op":"face","slot","jpeg"(base64)}
  {"op":"gesture","slot","window"} {"op":"audio","slot","pcm16"(base64)} {"op":"ping"}
Replies repeat the "id" and carry "ok"; failures carry "error". stdin closing ends the process."""
from __future__ import annotations

import base64
import json
import os
import sys
import threading
import time

import numpy as np

from .packages import PackageError, read_package

THREADS = int(os.environ.get("PETALEDGE_FACE_THREADS", "2"))


def load_model(path: str) -> tuple[object, dict]:
    t0 = time.perf_counter()
    pkg = read_package(path)
    if pkg.modality == "face":
        from .face import FaceModel as M
    elif pkg.modality == "gesture":
        from .gesture import GestureModel as M
    else:
        from .audio import AudioModel as M
    model = M(pkg, THREADS if pkg.modality == "face" else 1)
    check = model.check()
    return model, {**pkg.summary(), "runtime": model.info(), "check": check, "load_ms": round((time.perf_counter() - t0) * 1000)}


class Server:
    def __init__(self, out):
        self.out, self.lock, self.slots = out, threading.Lock(), {}

    def reply(self, msg: dict) -> None:
        with self.lock:
            self.out.write(json.dumps(msg, ensure_ascii=True, separators=(",", ":")) + "\n")
            self.out.flush()

    def _model(self, req: dict, modality: str):
        e = self.slots.get(req.get("slot"))
        if e is None or e[1]["modality"] != modality:
            raise ValueError(f"no {modality} model loaded in slot {req.get('slot')!r}")
        return e[0]

    def handle(self, req: dict) -> dict:
        op = req.get("op")
        if op == "face":
            return self._model(req, "face").run_jpeg(base64.b64decode(req["jpeg"]))
        if op == "gesture":
            return self._model(req, "gesture").run(req["window"])
        if op == "audio":
            return self._model(req, "audio").run(np.frombuffer(base64.b64decode(req["pcm16"]), "<i2") / 32768.0)
        if op == "load":
            model, info = load_model(req["path"])
            if not info["check"]["ok"]:
                raise PackageError("package failed its check: " + "; ".join(info["check"]["checks"]))
            self.slots[req["slot"]] = (model, info)
            return {"info": info}
        if op == "unload":
            self.slots.pop(req.get("slot"), None)
            return {}
        if op == "ping":
            return {"slots": {k: v[1] for k, v in self.slots.items()}}
        raise ValueError(f"unknown op {op!r}")

    def serve(self, lines) -> None:
        # one worker per modality, so a slow face frame never delays gesture or audio (Phase 2)
        import queue
        queues: dict[str, queue.Queue] = {}

        def work(q):
            while True:
                req = q.get()
                try:
                    self.reply({"id": req.get("id"), "ok": True, **self.handle(req)})
                except Exception as e:
                    self.reply({"id": req.get("id"), "ok": False, "error": str(e) or type(e).__name__})
        for line in lines:
            try:
                req = json.loads(line)
            except ValueError:
                continue
            key = req["op"] if req.get("op") in ("face", "gesture", "audio") else "control"
            if key not in queues:
                queues[key] = queue.Queue()
                threading.Thread(target=work, args=(queues[key],), daemon=True).start()
            queues[key].put(req)


def main() -> int:
    if sys.argv[1:2] == ["--verify"]:
        ok = True
        for p in sys.argv[2:]:
            try:
                _, info = load_model(p)
                ok &= info["check"]["ok"]
            except Exception as e:
                ok, info = False, {"file": p, "error": f"{type(e).__name__}: {e}"}
            info.get("runtime", {}).pop("channels", None)
            print(json.dumps(info, indent=2))
        return 0 if ok else 1
    out = os.fdopen(os.dup(1), "w", encoding="utf-8")       # protocol channel; stray library prints go to stderr
    os.dup2(2, 1)
    s = Server(out)
    s.reply({"event": "ready", "pid": os.getpid()})
    s.serve(sys.stdin)
    return 0


if __name__ == "__main__":
    sys.exit(main())
