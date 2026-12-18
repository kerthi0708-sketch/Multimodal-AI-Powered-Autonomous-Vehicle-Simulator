"""Session recorder: real simulator frames + AI overlays + driving telemetry.

Runs as a thread in the gateway (fed by the broadcast tap). ffmpeg (imageio-ffmpeg's
bundled binary) does the encoding in its own process: h264_nvenc when the driver
supports it, otherwise libx264 ultrafast.

Output folder recordings/<timestamp>_<preset>/
  annotated.mp4    camera frames with lanes, path, boxes, labels + telemetry strip
  telemetry.jsonl  one line per received state (ego, lane, decision, alerts, fused objects)
  events.csv       mode changes, overrides, alerts, AEB, end of drive
  manifest.json    session config, model hash, versions, encoder, counts
Video time follows simulation time (constant 25 fps; frames repeated/skipped as needed).
"""
from __future__ import annotations

import csv
import hashlib
import json
import platform
import queue
import subprocess
import threading
import time
from datetime import datetime
from importlib import metadata
from pathlib import Path

import numpy as np

from avsim.paths import MODEL_PATH, RECORDINGS_DIR
from avsim.recording.overlay import annotate

VIDEO_FPS = 25
_ENCODER_CACHE: str | None = None


def ffmpeg_exe() -> str:
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


def pick_encoder() -> str:
    """Prefer NVENC (keeps the 4-core CPU free); fall back to libx264. Probed once."""
    global _ENCODER_CACHE
    if _ENCODER_CACHE:
        return _ENCODER_CACHE
    exe = ffmpeg_exe()
    probe = [exe, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=256x144:d=0.2",
             "-c:v", "h264_nvenc", "-f", "null", "-"]
    try:
        ok = subprocess.run(probe, capture_output=True, timeout=20).returncode == 0
    except Exception:
        ok = False
    _ENCODER_CACHE = "h264_nvenc" if ok else "libx264"
    return _ENCODER_CACHE


class Recorder:
    def __init__(self, session: dict | None, root: Path = RECORDINGS_DIR):
        preset = (session or {}).get("preset", "drive")
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        self.id = f"{stamp}_{preset}"
        self.dir = root / self.id
        self.dir.mkdir(parents=True, exist_ok=True)
        self.session = session
        self.q: queue.Queue = queue.Queue(maxsize=8)
        self.active = True
        self.started_wall = time.time()
        self.frames_in = self.frames_written = self.dropped = 0
        self.first_sim_t: float | None = None
        self.last_sim_t: float | None = None
        self.encoder = pick_encoder()
        self._events_seen: set = set()
        self._proc = None
        self._thread = threading.Thread(target=self._run, name="recorder", daemon=True)
        self._thread.start()

    # ---------------------------------------------------------------- feed (gateway thread)
    def tap(self, state: dict, frame: np.ndarray) -> None:
        if not self.active:
            return
        try:
            self.q.put_nowait((state, frame.copy()))
            self.frames_in += 1
        except queue.Full:
            self.dropped += 1

    def status(self) -> dict:
        return {"active": self.active, "id": self.id,
                "elapsed_s": round((self.last_sim_t or 0) - (self.first_sim_t or 0), 1)}

    def stop(self) -> dict:
        self.active = False
        self.q.put(None)
        self._thread.join(timeout=60)
        return self.manifest()

    # ---------------------------------------------------------------- worker
    def _open_video(self, w: int, h: int):
        codec = ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "23"] if self.encoder == "h264_nvenc" else \
                ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "23"]
        cmd = [ffmpeg_exe(), "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24",
               "-s", f"{w}x{h}", "-r", str(VIDEO_FPS), "-i", "-", *codec, "-pix_fmt", "yuv420p",
               "-movflags", "+faststart", str(self.dir / "annotated.mp4")]
        self._proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)

    def _run(self):
        tel = open(self.dir / "telemetry.jsonl", "w", encoding="utf-8")
        ev_f = open(self.dir / "events.csv", "w", newline="", encoding="utf-8")
        ev = csv.writer(ev_f)
        ev.writerow(["sim_time_s", "level", "code", "text"])
        next_slot = None
        try:
            while True:
                item = self.q.get()
                if item is None:
                    break
                state, frame = item
                t = float(state.get("sim_time", 0.0))
                if self.first_sim_t is None:
                    self.first_sim_t = t
                    next_slot = t
                self.last_sim_t = t
                img = annotate(frame, state)
                if self._proc is None:
                    self._open_video(img.shape[1], img.shape[0])
                # write the frame for every 1/25 s slot it covers (sim-time-accurate playback)
                n = 0
                while next_slot <= t + 1e-6:
                    n += 1
                    next_slot += 1.0 / VIDEO_FPS
                if self.frames_written == 0:
                    n = max(n, 1)
                for _ in range(n):
                    self._proc.stdin.write(img.tobytes())
                    self.frames_written += 1
                tel.write(json.dumps(_compact(state), default=_np_default) + "\n")
                for e in state.get("events", []):
                    key = (e["t"], e["code"])
                    if key not in self._events_seen:
                        self._events_seen.add(key)
                        ev.writerow([e["t"], e["level"], e["code"], e["text"]])
        finally:
            tel.close()
            ev_f.close()
            if self._proc is not None:
                self._proc.stdin.close()
                self._proc.wait(timeout=60)
            (self.dir / "manifest.json").write_text(json.dumps(self.manifest(), indent=2, default=_np_default))

    def manifest(self) -> dict:
        sess = self.session or {}
        model_path = Path(sess["model_path"]) if sess.get("model_path") else MODEL_PATH
        try:
            md5 = hashlib.md5(model_path.read_bytes()).hexdigest()
        except OSError:
            md5 = None
        versions = {}
        for pkg in ("metadrive-simulator", "ultralytics", "torch"):
            try:
                versions[pkg] = metadata.version(pkg)
            except metadata.PackageNotFoundError:
                pass
        return {
            "id": self.id, "session": self.session, "started": datetime.fromtimestamp(self.started_wall).isoformat(),
            "duration_sim_s": round((self.last_sim_t or 0) - (self.first_sim_t or 0), 2),
            "states_received": self.frames_in, "video_frames_written": self.frames_written,
            "dropped_by_recorder": self.dropped, "video_fps": VIDEO_FPS, "encoder": self.encoder,
            "model": {"file": model_path.name, "md5": md5}, "versions": versions,
            "machine": {"python": platform.python_version(), "os": platform.platform()},
            "files": ["annotated.mp4", "telemetry.jsonl", "events.csv", "manifest.json"],
            "note": sess.get("note", "Virtual simulation recording. Frames are live MetaDrive renders; boxes are live YOLO26s output."),
        }


def _np_default(o):
    if isinstance(o, np.generic):
        return o.item()
    if isinstance(o, np.ndarray):
        return o.tolist()
    raise TypeError(type(o))


def _compact(s: dict) -> dict:
    scene = s.get("scene") or {}
    return {
        "sim_time": s.get("sim_time"), "frame_id": s.get("display_frame_id"), "mode": s.get("mode"),
        "status": s.get("status"), "ego": s.get("ego"), "lane": s.get("lane"), "lidar": s.get("lidar"),
        "decision": s.get("decision"), "alerts": [a["code"] for a in s.get("alerts", [])],
        "perception": {k: v for k, v in (s.get("perception") or {}).items() if k != "objects"},
        "objects": [{k: o.get(k) for k in ("id", "source", "class", "confidence", "category", "track_id", "bbox",
                                           "x", "y", "range_m", "closing_mps", "ttc_s", "zone", "cut_in")}
                    for o in scene.get("objects", [])],
        "lead_id": scene.get("lead_id"),
    }


def list_recordings(root: Path = RECORDINGS_DIR) -> list[dict]:
    out = []
    if not root.exists():
        return out
    for d in sorted(root.iterdir(), reverse=True):
        mf = d / "manifest.json"
        if mf.exists():
            m = json.loads(mf.read_text())
            out.append({"id": d.name, "duration_sim_s": m.get("duration_sim_s"), "frames": m.get("video_frames_written"),
                        "encoder": m.get("encoder"), "preset": (m.get("session") or {}).get("preset"),
                        "size_mb": round(sum(f.stat().st_size for f in d.iterdir()) / 2**20, 1)})
    return out
