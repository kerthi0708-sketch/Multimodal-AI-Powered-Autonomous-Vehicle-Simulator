"""/ws/petaledge (webcam frames, hand-landmark windows and microphone audio in; recognition + lock state out),
/api/petaledge/status, and the lock checks app.py uses.

Browser -> server: text {"type":"hello","page"}, {"type":"lock"}, {"type":"authorized","labels":[...]},
  {"type":"gesture","id","window":[[64 values] x T]} (one at a time); binary b"FACE" + JPEG (one at a time, while locked),
  b"AUD1" + int16 little-endian mono PCM at the audio model's sample rate (continuous, while unlocked).
Server -> browser: {"type":"state", auth, runtime, event?}, {"type":"face", faces, ms, auth, event?},
  {"type":"gesture", id, ...prediction}, {"type":"audio", ...prediction}.
Frames and audio are analysed in memory and never stored. Gesture windows and audio are refused while the car is locked."""
from __future__ import annotations

import asyncio
import base64
import json
import mimetypes
import time
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from avsim.petaledge import config
from avsim.petaledge.auth import DriverAuth
from avsim.petaledge.sidecar import RuntimeUnavailable, Sidecar

router = APIRouter()
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
KINDS = ("face", "gesture", "audio")
mimetypes.add_type("text/javascript", ".mjs")                 # MediaPipe loads its bundle as a module
mimetypes.add_type("application/wasm", ".wasm")


class PetalEdge:
    def __init__(self):
        self.cfg = config.load()
        self.auth, self.sidecar = DriverAuth(self.cfg["auth"]), Sidecar(self.cfg["runtime"])
        self.info: dict[str, dict | None] = dict.fromkeys(KINDS)
        self.errors: dict[str, str] = dict.fromkeys(KINDS, "")
        self.ws = None

    @property
    def face(self) -> dict | None:
        return self.info["face"]

    @property
    def error(self) -> str:
        return self.errors["face"]

    def model_state(self, kind: str) -> dict:
        i = self.info[kind] or {}
        state = "error" if self.errors[kind] else "ready" if i and self.sidecar.running else "loading"
        return {"state": state, "error": self.errors[kind], "model": i.get("file"), "labels": i.get("labels", []),
                "load_ms": i.get("load_ms"), "runtime": i.get("runtime")}

    def runtime(self) -> dict:
        r = self.model_state("face")
        r.pop("runtime")
        return {**r, "models": {k: self.model_state(k) for k in ("gesture", "audio")}, "mappings": self.cfg.get("mappings", {}),
                "gesture": self.cfg.get("gesture", {}), "voice": self.cfg.get("voice", {}),
                "audio_stride_ms": self.cfg["runtime"].get("audio_stride_ms", 250)}

    async def ensure(self, kind: str = "face") -> bool:
        path = self.cfg["models"].get(kind)
        if not path:
            self.errors[kind] = f"no {kind} model configured"
            return False
        if not Path(path).is_file():
            self.errors[kind] = f"{kind} model not installed"
            return False
        try:
            self.info[kind] = await asyncio.to_thread(self.sidecar.ensure, kind, path)
            self.errors[kind] = ""
        except Exception as e:
            self.errors[kind] = str(e) or type(e).__name__
        return not self.errors[kind]

    def state(self, **extra) -> dict:
        return {"type": "state", "auth": self.auth.snapshot(time.monotonic()), "runtime": self.runtime(), **extra}


PE = PetalEdge()


def refuses(command: str, args: dict | None) -> bool:
    """True when the car is locked and this command needs an authenticated driver."""
    return PE.auth.refuses(command, args)


def guard_reply(meta: dict, reply: dict) -> dict:
    """Second line of defence: no autopilot action for a page that reports a running engine while the car is locked."""
    if PE.auth.locked and (meta.get("vehicle") or {}).get("ignition") and reply.get("type") == "ai":
        reply.update(action=None, can_engage=False)
    return reply


def shutdown() -> None:
    PE.sidecar.stop()


@router.get("/api/petaledge/status")
def status():
    s = PE.state()
    s["runtime"]["package"] = PE.face
    s["configured_models"] = PE.cfg["models"]
    return s


class AudioStream:
    """Ring buffer of the last window of microphone audio; one window is scored every stride (latest only)."""

    def __init__(self, info: dict, stride_ms: float):
        rt = info["runtime"]
        self.rate = int(rt["sample_rate"])
        self.n = int(self.rate * rt["window_ms"] / 1000)
        self.stride = int(self.rate * stride_ms / 1000)
        self.buf, self.fresh, self.busy = np.zeros(0, np.int16), 0, False

    def push(self, pcm: bytes) -> np.ndarray | None:
        x = np.frombuffer(pcm[: len(pcm) // 2 * 2], "<i2")
        self.buf, self.fresh = np.concatenate([self.buf, x])[-self.n:], self.fresh + len(x)
        if self.busy or len(self.buf) < self.n or self.fresh < self.stride:
            return None
        self.fresh, self.busy = 0, True
        return self.buf.copy()

    def clear(self) -> None:
        self.buf, self.fresh = np.zeros(0, np.int16), 0


@router.websocket("/ws/petaledge")
async def ws_petaledge(ws: WebSocket):
    # another website must not reach the lock: only this server's own page (opened on this PC, or from another PC
    # on the network through this server's address) may connect
    origin = ws.headers.get("origin")
    if origin and urlsplit(origin).hostname not in LOCAL_HOSTS and urlsplit(origin).netloc != ws.headers.get("host"):
        await ws.close(code=1008)
        return
    await ws.accept()
    out_lock = asyncio.Lock()

    async def send(o: dict) -> None:
        async with out_lock:
            await ws.send_text(json.dumps(o, separators=(",", ":")))

    async def score(kind: str, timeout: float, **body) -> dict:
        if not PE.info[kind] or not PE.sidecar.running:
            if not await PE.ensure(kind):
                raise RuntimeUnavailable(PE.errors[kind])
        r = await asyncio.wait_for(asyncio.wrap_future(PE.sidecar.submit(kind, slot=kind, **body)), timeout)
        if not r["ok"]:
            raise ValueError(r["error"])
        return r

    audio: AudioStream | None = None
    tasks: set[asyncio.Task] = set()

    def spawn(coro) -> None:
        t = asyncio.create_task(coro)
        tasks.add(t)
        t.add_done_callback(tasks.discard)

    async def run_gesture(mid, window) -> None:
        t0 = time.monotonic()
        try:
            r = await score("gesture", 3, window=window)
            r.pop("id", None)
            await send({"type": "gesture", "id": mid, **r, "rtt_ms": round((time.monotonic() - t0) * 1000, 1)})
        except Exception as e:                                        # the page sends the next window after any reply
            await send({"type": "gesture", "id": mid, "error": str(e) or type(e).__name__})
            if isinstance(e, RuntimeUnavailable):
                await PE.ensure("gesture")

    async def run_audio(a: AudioStream, pcm: np.ndarray) -> None:
        t0 = time.monotonic()
        try:
            r = await score("audio", 3, pcm16=base64.b64encode(pcm.astype("<i2").tobytes()).decode())
            r.pop("id", None)
            if not PE.auth.locked:
                await send({"type": "audio", **r, "rtt_ms": round((time.monotonic() - t0) * 1000, 1)})
        except Exception as e:
            await send({"type": "audio", "error": str(e) or type(e).__name__})
            if isinstance(e, RuntimeUnavailable):
                await PE.ensure("audio")
        finally:
            a.busy = False

    try:
        hello = json.loads(await ws.receive_text())
        if hello.get("type") != "hello" or not hello.get("page"):
            await ws.close(code=1002)
            return
        old, PE.ws = PE.ws, ws
        if old is not None:
            try:
                await old.close(code=4000)                            # one simulator page at a time
            except RuntimeError:
                pass
        PE.auth.open_page(str(hello["page"]))
        await send(PE.state())
        if PE.auth.mode == "off":                                     # baseline behaviour: no face model is loaded
            PE.errors["face"] = ""
        else:
            await PE.ensure("face")
            await send(PE.state())

        async def load_others():
            for k in ("gesture", "audio"):
                await PE.ensure(k)
            await send(PE.state())
        spawn(load_others())
        while True:
            msg = await ws.receive()
            if msg["type"] == "websocket.disconnect":
                break
            data = msg.get("bytes")
            if data:
                if PE.ws is not ws:
                    continue
                if data[:4] == b"AUD1":
                    if PE.auth.locked or not PE.info["audio"]:
                        continue
                    if audio is None:
                        audio = AudioStream(PE.info["audio"], PE.cfg["runtime"].get("audio_stride_ms", 250))
                    pcm = audio.push(data[4:])
                    if pcm is not None:
                        spawn(run_audio(audio, pcm))
                    continue
                if data[:4] != b"FACE":
                    continue
                try:
                    r = await score("face", 10, jpeg=base64.b64encode(data[4:]).decode())
                except (RuntimeUnavailable, ValueError, asyncio.TimeoutError) as e:
                    await send(PE.state(frame_error=str(e) or "Face check timed out"))
                    await PE.ensure("face")                           # restart the model process if it stopped
                    await send(PE.state())
                    continue
                now = time.monotonic()
                unlocked = PE.auth.observe(r["faces"], now)
                await send({"type": "face", "faces": r["faces"], "ms": r["ms"], "auth": PE.auth.snapshot(now),
                            **({"event": "unlocked"} if unlocked else {})})
            elif msg.get("text"):
                m, err = json.loads(msg["text"]), None
                if m.get("type") == "gesture":
                    if PE.auth.locked:
                        await send({"type": "gesture", "id": m.get("id"), "error": "locked"})
                    else:
                        spawn(run_gesture(m.get("id"), m.get("window")))
                    continue
                if m.get("type") == "audio_reset" and audio is not None:
                    audio.clear()
                    continue
                if m.get("type") == "lock":
                    PE.auth.lock("Vehicle locked")
                    if audio is not None:
                        audio.clear()
                elif m.get("type") == "authorized":
                    err = PE.auth.set_authorized(m.get("labels") or [], (PE.face or {}).get("labels", []))
                    if err is None:
                        config.save_authorized(PE.auth.authorized)
                await send(PE.state(**({"error": err} if err else {})))
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        for t in list(tasks):
            t.cancel()
        if PE.ws is ws:
            PE.ws = None
