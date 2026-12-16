"""YOLO26s + ByteTrack perception engine.

Refactored from legacy/colab_perception_v1/perception/perception_engine.py.
`OptimizedPerception.process_frame(frame, visualize)` keeps the original
signature and object fields (class, track_id, confidence, bbox, position,
area_ratio); new fields: category, frame-level timing, configurable device.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field

import numpy as np
import torch
from ultralytics import YOLO

from avsim.perception.class_map import category_of

# A tuned ByteTrack config (lower thresholds, 50-frame buffer) was measured worse than the
# Ultralytics default (recall 0.393 vs 0.416), so the default is kept.
SIM_TRACKER = "bytetrack.yaml"
SIM_CONF = 0.15  # measured: recall 0.348 -> 0.416 vs 0.25 at unchanged precision 0.95 (Phase 2)


@dataclass
class PerceptionStats:
    frames: int = 0
    last_latency_ms: float = 0.0
    last_inference_ms: float = 0.0
    latencies_ms: list = field(default_factory=list)

    def add(self, latency_ms: float, inference_ms: float) -> None:
        self.frames += 1
        self.last_latency_ms = latency_ms
        self.last_inference_ms = inference_ms
        self.latencies_ms.append(latency_ms)
        if len(self.latencies_ms) > 300:
            del self.latencies_ms[:150]


class OptimizedPerception:

    def __init__(self, model_path, device: str | int | None = None, imgsz: int | None = None,
                 conf: float = 0.25, tracker: str = "bytetrack.yaml"):
        self.model = YOLO(str(model_path))
        if device is None or device == "auto":
            device = 0 if torch.cuda.is_available() else "cpu"
        if device == "cuda":
            device = 0
        self.device = device
        self.on_gpu = device != "cpu"
        self.half = self.on_gpu  # attribute kept for compatibility with the Colab version
        # CPU is ~3x slower at 640; 480 keeps it interactive (see docs/ARCHITECTURE_PROPOSAL.md §4.5).
        self.imgsz = imgsz or (640 if self.on_gpu else 480)
        self.conf = conf
        self.tracker = tracker
        self.names = self.model.names
        self.stats = PerceptionStats()

    @property
    def device_label(self) -> str:
        if self.on_gpu:
            return f"GPU FP16 ({torch.cuda.get_device_name(0)})"
        return "CPU FP32"

    def warmup(self, shape=(540, 960, 3), n: int = 5) -> None:
        dummy = np.zeros(shape, dtype=np.uint8)
        for _ in range(n):
            self.model.predict(dummy, imgsz=self.imgsz, device=self.device,
                               quantize=16 if self.on_gpu else None, verbose=False)

    def reset_tracker(self) -> None:
        """Clear ByteTrack state (call on scenario reset so IDs restart)."""
        predictor = getattr(self.model, "predictor", None)
        if predictor is not None and getattr(predictor, "trackers", None):
            for t in predictor.trackers:
                t.reset()

    def detect(self, frame: np.ndarray) -> list[dict]:
        """Run detection + tracking; return structured objects (no drawing)."""
        _, objects = self.process_frame(frame, visualize=False)
        return objects

    def process_frame(self, frame, visualize=False):
        t0 = time.perf_counter()
        height, width = frame.shape[:2]

        result = self.model.track(
            frame,
            persist=True,
            tracker=self.tracker,
            imgsz=self.imgsz,
            quantize=16 if self.on_gpu else None,
            conf=self.conf,
            device=self.device,
            verbose=False,
        )[0]

        objects = []
        if result.boxes is not None and len(result.boxes):
            boxes = result.boxes.cpu()
            coordinates = boxes.xyxy.numpy()
            classes = boxes.cls.numpy()
            scores = boxes.conf.numpy()
            ids = boxes.id.numpy() if boxes.id is not None else [None] * len(boxes)

            for bbox, cls, score, track_id in zip(coordinates, classes, scores, ids):
                x1, y1, x2, y2 = map(int, bbox)
                center_x = ((x1 + x2) / 2) / width
                position = "LEFT" if center_x < 0.35 else "RIGHT" if center_x > 0.65 else "CENTER"
                raw_class = self.names[int(cls)]
                objects.append({
                    "class": raw_class,
                    "category": category_of(raw_class),
                    "track_id": int(track_id) if track_id is not None else None,
                    "confidence": round(float(score), 3),
                    "bbox": [x1, y1, x2, y2],
                    "position": position,
                    "area_ratio": round(((x2 - x1) * (y2 - y1)) / (width * height), 4),
                })

        annotated = result.plot() if visualize else None
        latency = (time.perf_counter() - t0) * 1000
        self.stats.add(latency, float(result.speed.get("inference", 0.0)))
        return annotated, objects
