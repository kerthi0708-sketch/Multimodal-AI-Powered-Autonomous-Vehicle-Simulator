"""Perception on real rendered MetaDrive frames (no stored images, no synthetic boxes)."""
import hashlib
import json

import pytest

from avsim.paths import MODEL_PATH, MODELS_DIR
from avsim.perception.class_map import CLASS_TO_CATEGORY, VEHICLE, VRU, category_of


@pytest.mark.legacy
def test_model_file_matches_card():
    card = json.loads((MODELS_DIR / "model_card.json").read_text())
    assert hashlib.md5(MODEL_PATH.read_bytes()).hexdigest() == card["md5"]


def test_every_model_class_has_a_category():
    card = json.loads((MODELS_DIR / "model_card.json").read_text())
    for name in card["classes"].values():
        assert name in CLASS_TO_CATEGORY
    assert category_of("auto_rickshaw") == VEHICLE   # MetaDrive sedans are often labelled this
    assert category_of("motorcycle") == VRU          # conservative choice
    assert category_of("unknown_thing") == "UNCLASSIFIED"


@pytest.mark.legacy
@pytest.mark.gpu
@pytest.mark.sim
def test_detection_and_tracking_on_live_sim_frames(sim_frames):
    from avsim.perception.perception_engine import OptimizedPerception
    eng = OptimizedPerception(MODEL_PATH)
    eng.warmup(sim_frames[0].shape)
    per_frame = [eng.detect(f) for f in sim_frames]
    n_det = sum(len(o) for o in per_frame)
    assert n_det > 0, "no detections on 20 traffic frames"
    first = per_frame[0][0]
    for key in ("class", "category", "track_id", "confidence", "bbox", "position", "area_ratio"):
        assert key in first
    # ByteTrack must keep at least one ID across consecutive frames
    ids = [{o["track_id"] for o in objs if o["track_id"] is not None} for objs in per_frame]
    persistent = set.intersection(*[s for s in ids[5:15] if s]) if any(ids[5:15]) else set()
    assert persistent, f"no track ID persisted over 10 frames: {ids}"
    # Legacy API still returns an annotated image
    annotated, objs = eng.process_frame(sim_frames[-1], visualize=True)
    assert annotated.shape == sim_frames[-1].shape
    eng.reset_tracker()


@pytest.mark.legacy
@pytest.mark.gpu
def test_gpu_inference_speed(sim_frames):
    import numpy as np
    from avsim.perception.perception_engine import OptimizedPerception
    eng = OptimizedPerception(MODEL_PATH)
    eng.warmup(sim_frames[0].shape, n=10)
    for f in sim_frames:
        eng.detect(f)
    med = float(np.median(eng.stats.latencies_ms[-len(sim_frames):]))
    assert med < 80, f"median GPU detect+track latency {med:.1f} ms"
