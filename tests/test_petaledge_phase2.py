"""Phase 2: hand-gesture and sound models through the server, label mappings, and the audio window rule.
Uses the provided packages read-only and PetalEdge's own reference windows; skipped where the packages are not on this machine."""
import json
import re
import wave
from pathlib import Path

import numpy as np
import pytest

from avsim.petaledge import config
from petaledge_runtime.packages import read_package

ROOT = Path(__file__).resolve().parents[1]
CFG = config.load()
PKG = {k: Path(v) for k, v in CFG["models"].items()}
have = pytest.mark.skipif(not (PKG["gesture"].exists() and PKG["audio"].exists()), reason="PetalEdge packages not on this machine")
CLIPS = Path(r"C:/Users/Admin/Downloads/mini_speech_commands 2/mini_speech_commands/mini_speech_commands")


def page_actions() -> set[str]:
    src = (ROOT / "web/src/petaledge/controller.ts").read_text("utf-8")
    return set(re.findall(r'"(\w+)"', re.search(r"export const ACTIONS = \[(.*?)\] as const", src, re.S).group(1)))


@have
def test_every_model_label_is_mapped_to_a_known_action():
    acts, m = page_actions(), CFG["mappings"]
    assert set(m["gesture"]) == set(read_package(PKG["gesture"]).labels)
    assert set(m["audio"]) == set(read_package(PKG["audio"]).labels)
    assert set(m["gesture"].values()) | set(m["audio"].values()) <= acts
    assert m["gesture"] == {"ON": "autopilot_on", "OFF": "emergency_brake"}
    assert m["audio"]["noise"] == "ignore" and m["audio"]["happy"] == "blink_headlights" and m["audio"]["backward"] == "reverse"


def test_audio_window_every_stride_latest_only():
    from avsim.petaledge.api import AudioStream
    a = AudioStream({"runtime": {"sample_rate": 16000, "window_ms": 1000}}, 250)
    chunk = np.arange(1600, dtype="<i2").tobytes()                     # 100 ms
    got = [a.push(chunk) is not None for _ in range(10)]
    assert got == [False] * 9 + [True]                                  # nothing before one full window
    w = a.push(chunk)
    assert w is None                                                    # one window in flight: no second one
    a.busy = False
    assert [a.push(chunk) is not None for _ in range(3)] == [False, True, False]   # then one every 250 ms
    assert len(a.buf) == 16000


@pytest.fixture
def server(monkeypatch):
    """The PetalEdge router alone, the real model process, the face model left out (its loading takes long)."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from avsim.petaledge import api
    monkeypatch.setattr(api.PE.auth, "mode", "enforce")
    monkeypatch.setattr(api.PE.auth, "authorized", ["somebody"])
    real = api.PE.ensure

    async def ensure(kind="face"):
        return True if kind == "face" else await real(kind)
    monkeypatch.setattr(api.PE, "ensure", ensure)
    app = FastAPI()
    app.include_router(api.router)
    with TestClient(app) as c:
        yield c, api.PE
    api.shutdown()


def recv(ws, kind):
    while True:
        m = json.loads(ws.receive_text())
        if m["type"] == kind:
            return m


@have
def test_gesture_and_audio_are_refused_while_locked_and_scored_once_unlocked(server):
    client, PE = server
    golden = read_package(PKG["gesture"]).manifest["landmark_contract"]["golden_cases"]
    with client.websocket_connect("/ws/petaledge") as ws:
        ws.send_text(json.dumps({"type": "hello", "page": "test-page"}))
        while not (s := recv(ws, "state"))["runtime"]["models"]["audio"]["state"] == "ready":
            pass
        assert s["auth"]["locked"] and s["runtime"]["models"]["gesture"]["state"] == "ready"
        assert s["runtime"]["models"]["audio"]["runtime"]["sample_rate"] == 16000
        ws.send_text(json.dumps({"type": "gesture", "id": 1, "window": golden[0]["window"]}))
        assert recv(ws, "gesture") == {"type": "gesture", "id": 1, "error": "locked"}
        ws.send_bytes(b"AUD1" + np.zeros(16000 * 2, "<i2").tobytes())   # 2 s of audio while locked: never scored
        ws.send_text(json.dumps({"type": "lock"}))
        assert json.loads(ws.receive_text())["type"] == "state"         # the reply to "lock" comes first: no audio result

        PE.auth.driver = "somebody"                                     # what a recognized face does (tested in test_petaledge_auth)
        for i, g in enumerate(golden):
            ws.send_text(json.dumps({"type": "gesture", "id": 10 + i, "window": g["window"]}))
            r = recv(ws, "gesture")
            want = max(g["scores"], key=g["scores"].get)
            assert r["id"] == 10 + i and r["predicted_label"] == want and r["prediction_status"] in ("accepted", "uncertain", "unknown")
            assert abs(r["scores"][want] - g["scores"][want]) <= 1e-4 and "model_confidence" in r
        clip = sorted((CLIPS / "stop").glob("*.wav"))[:1] if CLIPS.exists() else []
        pcm = (np.frombuffer(wave.open(str(clip[0])).readframes(16000), "<i2") if clip else np.zeros(16000, "<i2"))
        pcm = np.concatenate([pcm, np.zeros(16000 - len(pcm) + 4000, "<i2")])
        for k in range(0, len(pcm), 1600):                               # 100 ms chunks, as the page sends them
            ws.send_bytes(b"AUD1" + pcm[k:k + 1600].astype("<i2").tobytes())
        r = recv(ws, "audio")
        assert r["label"] in read_package(PKG["audio"]).labels and 0 <= r["confidence"] <= 1
        if clip:
            assert r["label"] == "stop"
    PE.auth.lock("Vehicle locked")
