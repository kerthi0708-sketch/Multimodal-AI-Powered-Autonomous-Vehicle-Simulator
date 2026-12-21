"""Reference normalizer for PetalEdge landmark models (schema v1).

Step 3 of the chain a `.pe` landmark package needs before its model (the package is NOT standalone):

  1. MediaPipe landmarks      - you run it (version and model asset: manifest "landmark_contract")
  2. Frame rules and grid     - you build a (T, C) window at 30 Hz in the contract's channel order
  3. THIS FILE                - `landmark_features(window, block_params)` -> the model's raw features
  4. Standardization          - `standardize(features, mean, std)` with manifest "feature_normalization"
  5. Model + softmax          - the package's model.tflite and inference.py

`block_params` is `landmark_contract["block_params"]`. `window` is a float array of shape (T, C): rows in
time order, columns in `landmark_contract["channels"]` order (Hands 64, Pose 132). The manifest's golden
cases show an input window with the features and scores to expect.

This file is the same computation the PetalEdge server runs for training, Model Testing and live
classification (`app/motion/landmarks/features.py`); a repository test keeps the two equal. It needs only
numpy and has no import from the application, so copy it as is. Do not edit it: a change here would
silently disagree with the trained model.
"""
from __future__ import annotations

from typing import Any, Dict, List, Tuple

import numpy as np

SCHEMA_VERSION = 1
N_CHANNELS = {"hands": 64, "pose": 132}

SCALE_EPSILON = 1e-6          # a frame whose normalization scale is below this has no usable shape
MIN_VISIBILITY = 0.5          # Pose: below this a landmark is treated as occluded

TEMPORALS = ("static", "sequence")
STATIC_STATS = ("mean", "mean_std")
POSE_SUBSETS = ("full", "body", "upper_body")
HANDS_SUBSETS = ("all",)
FRAMES_MIN, FRAMES_MAX = 5, 60
SCALE_MODES = ("frame", "window")
# `scale_mode="window"` and `root_motion`: one body size per window, this percentile over the measurable
# frames of the largest of torso length, shoulder width x factor and hip width x factor. The widths stand
# in when the torso points at the camera and looks almost zero long (a wide body can win without that).
WINDOW_SCALE_PERCENTILE = 90
SHOULDER_WIDTH_FACTOR = 1.4
HIP_WIDTH_FACTOR = 2.0

DEFAULTS: Dict[str, Any] = {
    "landmark_set": "hands",
    "schema_version": 1,
    "subset": None,                 # resolved per set: Hands "all", Pose "body"
    "use_z": False,
    "temporal": "static",
    "static_stats": "mean",
    "frames": 20,
    "include_velocity": False,
    "include_visibility": True,     # Pose only
    "mirror_left": True,            # Hands only
    "normalize_features": "enabled",
}


def validate_params(params: Dict[str, Any] | None) -> Dict[str, Any]:
    """`params` with defaults filled in; raises ValueError naming the bad value."""
    p = dict(DEFAULTS)
    p.update({k: v for k, v in (params or {}).items() if v is not None})
    ls = p["landmark_set"]
    if ls not in N_CHANNELS:
        raise ValueError(f"Unknown landmark_set {ls!r}; expected one of {list(N_CHANNELS)}.")
    if p["schema_version"] != SCHEMA_VERSION:
        raise ValueError(f"Unsupported schema_version {p['schema_version']!r}; this file implements {SCHEMA_VERSION}.")
    if p["subset"] is None:
        p["subset"] = "all" if ls == "hands" else "body"
    allowed = HANDS_SUBSETS if ls == "hands" else POSE_SUBSETS
    if p["subset"] not in allowed:
        raise ValueError(f"subset {p['subset']!r} is not valid for {ls!r}; expected one of {list(allowed)}.")
    if p["temporal"] not in TEMPORALS:
        raise ValueError(f"temporal must be one of {list(TEMPORALS)}, got {p['temporal']!r}.")
    if p["static_stats"] not in STATIC_STATS:
        raise ValueError(f"static_stats must be one of {list(STATIC_STATS)}, got {p['static_stats']!r}.")
    for flag in ("use_z", "include_velocity", "include_visibility", "mirror_left"):
        if not isinstance(p[flag], bool):
            raise ValueError(f"{flag} must be true or false, got {p[flag]!r}.")
    frames = p["frames"]
    if isinstance(frames, bool) or not isinstance(frames, int) or not FRAMES_MIN <= frames <= FRAMES_MAX:
        raise ValueError(f"frames must be an integer from {FRAMES_MIN} to {FRAMES_MAX}, got {frames!r}.")
    # Opt-in Pose settings. They are kept only when set to something other than the default, so params saved
    # before they existed (and the contracts of models trained with those) stay exactly as they were.
    scale_mode = p.pop("scale_mode", "frame")
    root_motion = p.pop("root_motion", False)
    if scale_mode not in SCALE_MODES:
        raise ValueError(f"scale_mode must be one of {list(SCALE_MODES)}, got {scale_mode!r}.")
    if not isinstance(root_motion, bool):
        raise ValueError(f"root_motion must be true or false, got {root_motion!r}.")
    if ls == "pose":
        if scale_mode != "frame":
            p["scale_mode"] = scale_mode
        if root_motion:
            p["root_motion"] = True
    return p


def _subset_indices(landmark_set: str, subset: str) -> List[int]:
    if landmark_set == "hands":
        return list(range(1, 21))                       # the wrist is the origin, always 0 after translation
    if subset == "full":
        return list(range(33))
    if subset == "body":
        return [0] + list(range(11, 33))
    return [0] + list(range(11, 25))                    # upper_body


def _coords(p: Dict[str, Any]) -> int:
    return 3 if p["use_z"] else 2


def _has_root_motion(p: Dict[str, Any]) -> bool:
    """Root motion is a time series, so a static (averaged) model never carries it."""
    return bool(p.get("root_motion")) and p["temporal"] == "sequence"


def _window_body_size(pts: np.ndarray, measurable: np.ndarray, subset: str) -> float:
    """One body size for the whole window (see WINDOW_SCALE_PERCENTILE)."""
    if not measurable.any():
        return 1.0
    shoulders = np.linalg.norm(pts[:, 11, :2] - pts[:, 12, :2], axis=1)
    if subset == "upper_body":                          # the hips may be out of the picture
        size = shoulders
    else:
        torso = np.linalg.norm(pts[:, [11, 12], :2].mean(axis=1) - pts[:, [23, 24], :2].mean(axis=1), axis=1)
        hips = np.linalg.norm(pts[:, 23, :2] - pts[:, 24, :2], axis=1)
        size = np.maximum.reduce([torso, SHOULDER_WIDTH_FACTOR * shoulders, HIP_WIDTH_FACTOR * hips])
    return max(float(np.percentile(size[measurable], WINDOW_SCALE_PERCENTILE)), SCALE_EPSILON)


def _normalize_hands(w: np.ndarray, p: Dict[str, Any]) -> Tuple[np.ndarray, np.ndarray]:
    T = w.shape[0]
    pts = w[:, :63].reshape(T, 21, 3)
    side_col = w[:, 63]
    finite = np.isfinite(w).all(axis=1)
    pts = np.where(finite[:, None, None], pts, 0.0)
    origin = pts[:, 0:1, :]
    rel = pts - origin
    scale = np.linalg.norm(rel[:, 9, :2], axis=1)                    # wrist -> middle-finger MCP, x/y only
    measurable = finite & (scale >= SCALE_EPSILON)
    safe = np.where(measurable, scale, 1.0)
    rel = rel / safe[:, None, None]

    if p["mirror_left"] and measurable.any():
        # Majority vote over the measurable frames of the window; a tie counts as right (no mirroring).
        side = 1 if float(np.mean(side_col[measurable])) >= 0.5 else 0
        if side == 0:
            rel = rel.copy()
            rel[:, :, 0] = -rel[:, :, 0]

    idx = _subset_indices("hands", p["subset"])
    out = rel[:, idx, :_coords(p)].reshape(T, -1)
    out = np.where(measurable[:, None], out, 0.0)
    return out, measurable


def _normalize_pose(w: np.ndarray, p: Dict[str, Any]) -> Tuple[np.ndarray, np.ndarray]:
    T = w.shape[0]
    arr = w.reshape(T, 33, 4)
    finite = np.isfinite(w).all(axis=1)
    arr = np.where(finite[:, None, None], arr, 0.0)
    pts = arr[:, :, :3]
    vis = arr[:, :, 3]

    if p["subset"] == "upper_body":
        origin_ids, scale_ids = (11, 12), (11, 12)
    else:
        origin_ids, scale_ids = (23, 24), (11, 12, 23, 24)
    origin = pts[:, list(origin_ids), :].mean(axis=1, keepdims=True)
    if p["subset"] == "upper_body":
        scale = np.linalg.norm(pts[:, 11, :2] - pts[:, 12, :2], axis=1)
    else:
        mid_sh = pts[:, [11, 12], :2].mean(axis=1)
        mid_hip = pts[:, [23, 24], :2].mean(axis=1)
        scale = np.linalg.norm(mid_sh - mid_hip, axis=1)
    anchors_visible = (vis[:, list(scale_ids)] >= MIN_VISIBILITY).all(axis=1)
    measurable = finite & anchors_visible & (scale >= SCALE_EPSILON)
    window_scale = p.get("scale_mode") == "window"
    root = _has_root_motion(p)
    body = _window_body_size(pts, measurable, p["subset"]) if window_scale or root else 1.0
    safe = np.where(measurable, body if window_scale else scale, 1.0)

    rel = (pts - origin) / safe[:, None, None]
    visible = vis >= MIN_VISIBILITY
    rel = np.where(visible[:, :, None], rel, 0.0)                    # occluded joints contribute zeros, never NaN

    idx = _subset_indices("pose", p["subset"])
    parts = [rel[:, idx, :_coords(p)]]
    if p["include_visibility"]:
        parts.append(np.clip(vis[:, idx], 0.0, 1.0)[:, :, None])
    out = np.concatenate(parts, axis=2).reshape(T, -1)
    if root:
        # How far the body's centre has moved since the window's first measurable frame, in body sizes.
        centre = origin[:, 0, :2]
        out = np.concatenate([out, (centre - centre[int(np.argmax(measurable))]) / body], axis=1)
    out = np.where(measurable[:, None], out, 0.0)
    return out, measurable


def _resample_rows(frames: np.ndarray, measurable: np.ndarray, n_out: int) -> np.ndarray:
    """Linear resample to `n_out` rows over the measurable frames' original positions (edges held)."""
    T = frames.shape[0]
    pos = np.nonzero(measurable)[0].astype(np.float64)
    target = np.linspace(0.0, max(T - 1, 0), n_out)
    out = np.empty((n_out, frames.shape[1]), dtype=np.float64)
    for j in range(frames.shape[1]):
        out[:, j] = np.interp(target, pos, frames[measurable, j])
    return out


def landmark_features(window, params: Dict[str, Any] | None = None) -> np.ndarray:
    """Model features (float32, flat) for one window `(T, C)`; ValueError for bad params or a bad window."""
    p = validate_params(params)
    ls = p["landmark_set"]
    w = np.asarray(window, dtype=np.float64)
    if w.ndim != 2 or w.shape[1] != N_CHANNELS[ls]:
        raise ValueError(f"landmarks({ls}) expects a window of shape (T, {N_CHANNELS[ls]}), got {tuple(w.shape)}.")
    if w.shape[0] < 1:
        raise ValueError("landmarks: the window has no frames.")

    per_frame, measurable = _normalize_hands(w, p) if ls == "hands" else _normalize_pose(w, p)
    if not measurable.any():
        raise ValueError("landmarks: no measurable frame in this window")

    good = per_frame[measurable]
    if p["temporal"] == "static":
        out = good.mean(axis=0)
        if p["static_stats"] == "mean_std":
            out = np.concatenate([out, good.std(axis=0)])
        return out.astype(np.float32)

    seq = _resample_rows(per_frame, measurable, p["frames"])
    if p["include_velocity"]:
        vel = np.zeros_like(seq)
        vel[1:] = seq[1:] - seq[:-1]
        seq = np.concatenate([seq, vel], axis=1)
    return seq.reshape(-1).astype(np.float32)


def standardize(features, mean, std) -> np.ndarray:
    """`(x - mean) / std`, with a zero std treated as 1 (manifest `feature_normalization`, mode "standardize")."""
    x = np.asarray(features, dtype=np.float32).reshape(-1)
    m = np.asarray(mean, dtype=np.float32)
    s = np.asarray(std, dtype=np.float32)
    return (x - m) / np.where(s == 0, 1.0, s)
