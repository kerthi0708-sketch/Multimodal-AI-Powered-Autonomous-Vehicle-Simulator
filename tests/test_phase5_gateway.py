"""Phase 5: gateway end-to-end. Real server process, real simulator, real perception, WebSocket client."""
import asyncio
import json
import os
import struct
import subprocess
import sys
import time
from pathlib import Path

import cv2
import httpx
import numpy as np
import pytest
import websockets

from avsim.paths import REPORTS_DIR

pytestmark = [pytest.mark.sim, pytest.mark.gpu]
ROOT = Path(__file__).resolve().parent.parent
PORT = 8765
BASE = f"http://127.0.0.1:{PORT}"


@pytest.fixture(scope="module")
def server():
    env = {**os.environ, "PYTHONUTF8": "1"}
    proc = subprocess.Popen([sys.executable, "-m", "avsim.server", "--port", str(PORT)], cwd=ROOT, env=env)
    for _ in range(120):
        try:
            if httpx.get(f"{BASE}/api/health", timeout=1).status_code == 200:
                break
        except httpx.HTTPError:
            time.sleep(0.5)
    yield proc
    try:
        httpx.delete(f"{BASE}/api/session", timeout=30)
    except httpx.HTTPError:
        pass
    proc.terminate()
    proc.wait(timeout=30)


async def _collect(ws, seconds, sink, until=None):
    end = time.time() + seconds
    while time.time() < end:
        try:
            msg = await asyncio.wait_for(ws.recv(), timeout=end - time.time())
        except asyncio.TimeoutError:
            break
        now = time.time()
        if isinstance(msg, bytes):
            magic, fid, kind = struct.unpack("<4sIB3x", msg[:12])
            sink.append(("frame", fid, kind, msg[12:], now))
        else:
            d = json.loads(msg)
            sink.append(("json", d, now))
            if until and until(d):
                return


async def _scenario():
    out = {}
    async with websockets.connect(f"ws://127.0.0.1:{PORT}/ws", max_size=8 << 20) as ws:
        msgs = []
        await _collect(ws, 2, msgs)
        assert msgs and msgs[0][1]["type"] == "hello"
        r = httpx.post(f"{BASE}/api/session", json={"preset": "free_drive", "start_mode": "autopilot"}, timeout=60)
        assert r.status_code == 200
        msgs = []
        await _collect(ws, 240, msgs, until=lambda d: (d.get("type") == "session" and d.get("status") == "running")
                       or d.get("type") == "error")
        assert any(m[0] == "json" and m[1].get("status") == "running" for m in msgs), msgs[-3:]

        # ---- streaming in autopilot ----
        msgs = []
        await _collect(ws, 15, msgs)
        states = [m for m in msgs if m[0] == "json" and m[1]["type"] == "state"]
        frames = [m for m in msgs if m[0] == "frame" and m[2] == 0]
        assert len(states) > 100 and len(frames) > 100
        # every frame is preceded by its state (same display_frame_id)
        last_state_id, paired = None, 0
        for m in msgs:
            if m[0] == "json" and m[1]["type"] == "state":
                last_state_id = m[1]["display_frame_id"]
            elif m[0] == "frame" and m[2] == 0:
                paired += int(m[1] == last_state_id)
        img = cv2.imdecode(np.frombuffer(frames[-1][3], np.uint8), cv2.IMREAD_COLOR)
        assert img.shape == (540, 960, 3) and img.std() > 10
        s = states[-1][1]
        for key in ("ego", "lane", "scene", "overlay", "alerts", "perception", "decision"):
            assert key in s
        assert s["mode"] == "autopilot" and s["autopilot_engine"] == "fusion"
        lat = [(m[2] - m[1]["wall_time"]) * 1000 for m in states]
        span = frames[-1][4] - frames[0][4]
        out["autopilot_stream"] = {"states": len(states), "frames": len(frames), "paired_pct": round(100 * paired / len(frames), 1),
                                   "fps": round((len(frames) - 1) / span, 2),
                                   "state_to_client_ms_median": round(float(np.median(lat)), 1),
                                   "state_to_client_ms_p95": round(float(np.percentile(lat, 95)), 1),
                                   "jpeg_kb_median": round(float(np.median([len(f[3]) for f in frames])) / 1024, 1),
                                   "perception_fps": s["perception"]["fps"], "sim_fps": s["fps"],
                                   "detections_last": len(s["perception"]["objects"])}
        assert out["autopilot_stream"]["paired_pct"] > 95

        # ---- manual driving through input messages ----
        await ws.send(json.dumps({"type": "set_mode", "mode": "manual"}))
        await ws.send(json.dumps({"type": "input", "throttle": False, "brake": True}))
        msgs = []
        await _collect(ws, 3, msgs)
        v0 = [m[1] for m in msgs if m[0] == "json" and m[1]["type"] == "state"][-1]["ego"]["speed_kmh"]
        await ws.send(json.dumps({"type": "input", "throttle": True, "brake": False}))
        msgs = []
        await _collect(ws, 3, msgs)
        st = [m[1] for m in msgs if m[0] == "json" and m[1]["type"] == "state"][-1]
        assert st["mode"] == "manual"
        assert st["ego"]["speed_kmh"] > v0 + 5 and st["ego"]["throttle"] > 0.5
        await ws.send(json.dumps({"type": "input", "throttle": False, "brake": True}))

        # ---- chase view with picture-in-picture ----
        await ws.send(json.dumps({"type": "set_view", "view": "chase"}))
        msgs = []
        await _collect(ws, 3, msgs)
        pips = [m for m in msgs if m[0] == "frame" and m[2] == 1]
        assert pips, "no PiP frames in chase view"
        pip = cv2.imdecode(np.frombuffer(pips[-1][3], np.uint8), cv2.IMREAD_COLOR)
        assert pip.shape == (270, 480, 3)
        out["chase_view_pip"] = True
    return out


@pytest.mark.legacy
def test_gateway_end_to_end(server):
    r = httpx.get(f"{BASE}/api/scenarios", timeout=10).json()
    assert {"free_drive", "colab_baseline"} <= {x["id"] for x in r}
    out = asyncio.run(_scenario())
    out["health"] = httpx.get(f"{BASE}/api/health", timeout=10).json()
    (REPORTS_DIR / "phase5_gateway.json").write_text(json.dumps(out, indent=2, default=str))
    assert out["autopilot_stream"]["fps"] >= 12
    assert out["autopilot_stream"]["state_to_client_ms_median"] < 100
    r = httpx.delete(f"{BASE}/api/session", timeout=60).json()
    assert r["status"] == "idle"
