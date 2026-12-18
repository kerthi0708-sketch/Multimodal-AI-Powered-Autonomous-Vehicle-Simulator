"""Gateway (P0): FastAPI + WebSocket. Streams live frames + state to the browser, relays input.

WebSocket protocol (/ws):
  server -> client  text   {"type": "state", ...telemetry, overlay, display_frame_id}
                    text   {"type": "session"|"status"|"error"|"hello", ...}
                    binary 12-byte header + JPEG: b"AVF1" | uint32 frame_id | uint8 kind (0 main, 1 pip) | 3 pad
  client -> server  text   {"type": "input", throttle, brake, left, right, handbrake, indicator_*, *_axis}
                           {"type": "toggle_autopilot"} {"type": "set_view", "view": "fpv"|"chase"}
                           {"type": "pause", "paused": bool} {"type": "restart"} {"type": "set_speed", "kmh"}
                           {"type": "set_gap", "seconds"} {"type": "set_device", "device": "auto"|"cpu"|"0"}
"""
from __future__ import annotations

import asyncio
import json
import struct
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

import cv2
import numpy as np
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from avsim.config.scenarios import PRESETS, build_session
from avsim.paths import RECORDINGS_DIR, WEB_DIST_DIR
from avsim.recording.recorder import Recorder, list_recordings
from avsim.server.session import SessionManager
from avsim.server.threejs_bridge import ThreeJsAISession, _json_safe

JPEG_QUALITY = 82
CLIENT_CMDS = {"input", "toggle_autopilot", "set_mode", "set_view", "pause", "restart", "set_speed", "set_gap",
               "set_device"}


def _json_default(o):
    if isinstance(o, (np.floating,)):
        return float(o)
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, np.bool_):
        return bool(o)
    if isinstance(o, np.ndarray):
        return o.tolist()
    raise TypeError(type(o))


def dumps(obj) -> str:
    return json.dumps(obj, default=_json_default, separators=(",", ":"))


class Hub:
    def __init__(self):
        self.manager = SessionManager()
        self.clients: set[WebSocket] = set()
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.recorder: Recorder | None = None
        self.stats = {"frames_sent": 0, "encode_ms": 0.0, "last_state_wall": None}
        self._task = None

    async def broadcast_loop(self):
        loop = asyncio.get_running_loop()
        while True:
            msg = self.manager.poll()
            if msg is None:
                await asyncio.sleep(0.004)
                continue
            if msg["type"] != "state":
                await self._send_text(dumps(msg if msg["type"] != "ready" else
                                            {"type": "session", "status": "running", "info": msg}))
                continue
            fid = msg["display_frame_id"]
            frame = self.manager.read_frame(fid)
            pip = self.manager.read_frame(fid, pip=True) if msg.get("pip") else None
            if frame is None:
                continue
            t0 = time.perf_counter()
            jpg = await loop.run_in_executor(self.pool, _encode, frame)
            jpg_pip = await loop.run_in_executor(self.pool, _encode, pip) if pip is not None else None
            self.stats["encode_ms"] = 0.9 * self.stats["encode_ms"] + 0.1 * (time.perf_counter() - t0) * 1000
            msg["gateway"] = {"encode_ms": round(self.stats["encode_ms"], 1), "send_wall": time.time()}
            rec = self.recorder
            if rec is not None:
                try:
                    rec.tap(msg, frame)
                    msg["recording"] = rec.status()
                except Exception:      # a failing recorder must never stop the stream
                    pass
                if msg.get("status") == "ended" and rec.active:
                    await loop.run_in_executor(None, self.stop_recording)
            await self._send_text(dumps(msg))
            await self._send_bytes(struct.pack("<4sIB3x", b"AVF1", fid, 0) + jpg)
            if jpg_pip is not None:
                await self._send_bytes(struct.pack("<4sIB3x", b"AVF1", fid, 1) + jpg_pip)
            self.stats["frames_sent"] += 1
            self.stats["last_state_wall"] = msg.get("wall_time")

    def start_recording(self) -> dict:
        if self.recorder is not None and self.recorder.active:
            return self.recorder.status()
        self.recorder = Recorder(self.manager.session)
        return self.recorder.status()

    def stop_recording(self) -> dict | None:
        rec = self.recorder
        if rec is None or not rec.active:
            return None
        manifest = rec.stop()
        return manifest

    async def _send_text(self, text: str):
        for ws in list(self.clients):
            try:
                await ws.send_text(text)
            except Exception:
                self.clients.discard(ws)

    async def _send_bytes(self, data: bytes):
        for ws in list(self.clients):
            try:
                await ws.send_bytes(data)
            except Exception:
                self.clients.discard(ws)


def _encode(frame) -> bytes:
    ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, JPEG_QUALITY])
    return buf.tobytes()


hub = Hub()


@asynccontextmanager
async def lifespan(app: FastAPI):
    hub._task = asyncio.create_task(hub.broadcast_loop())
    yield
    hub._task.cancel()
    await asyncio.get_running_loop().run_in_executor(None, hub.stop_recording)
    await asyncio.get_running_loop().run_in_executor(None, hub.manager.stop)


app = FastAPI(title="AV Sim", lifespan=lifespan)


@app.get("/api/health")
def health():
    m = hub.manager
    return {"status": m.status, "session": m.session, "error": m.error, "clients": len(hub.clients),
            "frames_sent": hub.stats["frames_sent"], "encode_ms": round(hub.stats["encode_ms"], 1)}


@app.get("/api/scenarios")
def scenarios():
    return [{"id": k, "title": v["title"], "description": v["description"], "sim": v["sim"],
             "decision": v["decision"]} for k, v in PRESETS.items()]


@app.post("/api/session")
async def start_session(body: dict):
    try:
        session = build_session(body.get("preset", "free_drive"), body)
    except KeyError as e:
        raise HTTPException(404, str(e))
    await asyncio.get_running_loop().run_in_executor(None, hub.manager.start, session)
    await hub._send_text(dumps({"type": "session", "status": "starting", "session": session}))
    return {"status": "starting", "session": session}


@app.post("/api/recording/start")
async def recording_start():
    if hub.manager.status != "running":
        raise HTTPException(409, "no running session")
    st = await asyncio.get_running_loop().run_in_executor(None, hub.start_recording)
    await hub._send_text(dumps({"type": "recording", "status": "started", **st}))
    return st


@app.post("/api/recording/stop")
async def recording_stop():
    m = await asyncio.get_running_loop().run_in_executor(None, hub.stop_recording)
    await hub._send_text(dumps({"type": "recording", "status": "stopped", "manifest": m}))
    return m or {"status": "not recording"}


@app.get("/api/recordings")
def recordings():
    return list_recordings()


@app.get("/api/recordings/{rec_id}/{name}")
def recording_file(rec_id: str, name: str):
    if name not in {"annotated.mp4", "telemetry.jsonl", "events.csv", "manifest.json"} or "/" in rec_id or ".." in rec_id:
        raise HTTPException(404)
    path = RECORDINGS_DIR / rec_id / name
    if not path.exists():
        raise HTTPException(404)
    return FileResponse(path)


@app.delete("/api/session")
async def stop_session():
    await asyncio.get_running_loop().run_in_executor(None, hub.stop_recording)
    await asyncio.get_running_loop().run_in_executor(None, hub.manager.stop)
    await hub._send_text(dumps({"type": "session", "status": "idle"}))
    return {"status": "idle"}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    hub.clients.add(ws)
    await ws.send_text(dumps({"type": "hello", "status": hub.manager.status, "session": hub.manager.session}))
    try:
        while True:
            data = json.loads(await ws.receive_text())
            if data.get("type") in CLIENT_CMDS:
                hub.manager.send(data)
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        hub.clients.discard(ws)
        # safety: release controls when a client disconnects
        hub.manager.send({"type": "input", "throttle": False, "brake": False, "left": False, "right": False})


# ---------------------------------------------------------------- Three.js simulator <-> AI stack
THREE = {"session": None}
three_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="three-ai")   # ordered, one GPU session


@app.websocket("/ws/three")
async def ws_three(ws: WebSocket):
    """Protocol: client text {"type":"hello", map, camera, vehicle, model, set_kmh} -> server text
    {"type":"status","state":"loading"|"ready"|"error"}; then client binary packets
    [uint32 LE json length][json sensor meta][JPEG] -> server text {"type":"ai", ...} (one reply per packet);
    client text {"type":"reset"} clears tracker/fusion/decision state (scenario restart)."""
    await ws.accept()
    loop = asyncio.get_running_loop()
    sess = None
    try:
        hello = json.loads(await ws.receive_text())
        if hello.get("type") != "hello":
            await ws.close(code=1002)
            return
        old, THREE["session"] = THREE["session"], None
        if old is not None:
            await loop.run_in_executor(three_pool, old.close)
        await ws.send_text(dumps({"type": "status", "state": "loading", "model": hello.get("model", "coco")}))
        sess = await loop.run_in_executor(three_pool, ThreeJsAISession, hello)
        info = await loop.run_in_executor(three_pool, sess.wait_ready)
        THREE["session"] = sess
        await ws.send_text(dumps({"type": "status", "state": "ready", **info}))
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            if msg.get("bytes") is not None:
                data = msg["bytes"]
                n = struct.unpack_from("<I", data, 0)[0]
                meta = json.loads(data[4:4 + n])
                try:
                    reply = await loop.run_in_executor(three_pool, sess.step, meta, data[4 + n:])
                except Exception as e:          # report, keep the link (the browser treats it as stale perception)
                    reply = {"type": "error", "seq": meta.get("seq"), "text": f"{type(e).__name__}: {e}"}
                await ws.send_text(json.dumps(_json_safe(reply), separators=(",", ":")))
            elif msg.get("text"):
                cmd = json.loads(msg["text"])
                if cmd.get("type") == "reset":
                    await loop.run_in_executor(three_pool, sess.reset)
    except (WebSocketDisconnect, RuntimeError):
        pass
    except Exception as e:
        import traceback
        try:
            await ws.send_text(dumps({"type": "status", "state": "error", "text": f"{type(e).__name__}: {e}",
                                      "traceback": traceback.format_exc()[-2000:]}))
        except Exception:
            pass
    finally:
        if sess is not None:
            if THREE["session"] is sess:
                THREE["session"] = None
            await loop.run_in_executor(three_pool, sess.close)


if WEB_DIST_DIR.exists():
    app.mount("/assets", StaticFiles(directory=WEB_DIST_DIR / "assets"), name="assets")

    @app.get("/")
    def index():
        return FileResponse(WEB_DIST_DIR / "index.html")

    @app.get("/three.html")
    def three_prototype():
        """Three.js street prototype (T0, branch threejs-adapter)."""
        return FileResponse(WEB_DIST_DIR / "three.html")
else:
    @app.get("/")
    def index_missing():
        return JSONResponse({"message": "Web UI not built. Run: cd web && npm install && npm run build"})
