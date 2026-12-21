"""Output handling for landmark (camera) classifiers: probabilities and the "unknown" reject rule.

Two small, pure, numpy-only pieces that the live WebSocket, training and the `.pe` package agree on.
The `.pe` runtime (package.py `_RUNTIME_TEMPLATE`) carries a copy of the same logic because that package
is self-contained; `tests/test_landmark_decision.py` keeps the two equal.

1. `to_probabilities` - a landmark model's TFLite output is already a softmax. Applying softmax a second
   time squashes it (0.9745 -> 0.721 for two classes), so the output is used as is when it already is a
   probability vector. Used for camera models only; sensor Motion, Object Detection and Audio keep
   their own post-processing.

2. The reject rule - a closed-set classifier has to name one of its labels, so a hand shape it never saw
   still comes back as one of them. For a static model, the standardized feature vector it is fed is a
   vector of z-scores against the training data; a shape outside the training takes puts several of
   them far out. Training calibrates the limits on held-out takes and stores them in
   `model_metadata["reject"]`; inference applies the same rule.

   A movement (sequence) model has no per-feature z-scores to look at: its input is one 800-number
   window. It gets a "feature profile" instead (mode "profile"): the mean, spread and one centroid per
   class of its training windows, and a limit on how far a window may sit from the nearest centroid
   (RMS distance in standardized feature space). The limit is the largest distance any training take
   reached when it was left out of the fit, so it describes how far a genuinely new take of a known
   gesture strays, not how well the model fits its own data. Softmax confidence cannot do this job: a
   closed-set model is confident about shapes it never saw.

3. The prediction contract (`decide`) - classification and rejection are separate questions. The model's best
   class (`predicted_label`, `model_confidence`) is always reported as a *candidate*; `prediction_status` says
   how far it can be trusted:

   - `accepted`  the window looks like the candidate class's training windows (class-specific distance
                 limit), the model is confident and leads the runner-up clearly;
   - `uncertain` plausible but not verified: the model is not confident / ambiguous between classes
                 (`low_confidence`, `ambiguous`), the shape matches another class (`class_mismatch`), or the
                 hand is held at an orientation the training takes never covered while its shape still matches
                 the candidate once the in-plane rotation is cancelled (`unfamiliar_orientation`);
   - `unknown`   the window is far from every class, in its own orientation and after cancelling rotation
                 (`feature_distance`, `max_abs_z`, `features_over_3`): the candidate is kept for diagnostics only.

   The orientation check is a second look, never a way to accept: a window outside the raw limit can at best
   become `uncertain`. It applies only to hand movement models (profile rule) and only when the roll angle is
   at least `MIN_ROLL_GAP_DEG` outside what the training windows covered, so a pose that merely differs
   (a fist held upright) is never excused by it.
"""
from __future__ import annotations

import math
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np

REJECT_VERSION = 1
REJECT_MODE = "zscore"

Z_FEATURE_THRESHOLD = 3.0       # |z| above this counts toward `max_features_over_3`
MIN_MAX_ABS_Z = 3.0             # the calibrated limit is never tighter than this
MARGIN = 1.15                   # head-room over what held-out takes reach (real hold takes: 1.7 held-out, 2.55 training)
MIN_MAX_FEATURES_OVER_3 = 2
CONFIDENCE_FLOOR_MIN = 0.5      # the live page's old hard-coded default
CONFIDENCE_FLOOR_MAX = 0.8

# Labels that name "none of the above" for a closed-set model (compared lower-case).
OTHER_LABELS = frozenset({"other", "none", "unknown", "background", "negative", "idle", "noise", "no_gesture", "nothing"})


# ─── Probabilities ───────────────────────────────────────────────────────────

def is_probability_vector(values) -> bool:
    """True when `values` already looks like a softmax output: finite, within [0, 1], summing to ~1.

    The tolerance covers an int8 model, whose dequantized probabilities are on a 1/256 grid.
    """
    a = np.asarray(values, dtype=np.float64).reshape(-1)
    if a.size < 2 or not np.all(np.isfinite(a)):
        return False
    tol = max(0.02, 0.005 * a.size)
    return bool(a.min() >= -tol and a.max() <= 1.0 + tol and abs(float(a.sum()) - 1.0) <= tol)


def to_probabilities(values) -> np.ndarray:
    """Probabilities from a model output: used as is when it already is a probability vector, else softmax.

    "As is" means not softmaxed again; a vector that sums to 1 - 0.4% (an int8 model's 1/256 grid) is
    divided by its sum so the scores add up to 1, which leaves a float model's output unchanged.
    """
    a = np.asarray(values, dtype=np.float32).reshape(-1)
    if is_probability_vector(a):
        p = np.clip(a, 0.0, 1.0)
        total = float(p.sum())
        return (p / total).astype(np.float32) if total > 0 else p
    e = np.exp(a - a.max())
    return (e / e.sum()).astype(np.float32)


# ─── Reject rule ─────────────────────────────────────────────────────────────

def zscore_stats(z) -> Dict[str, Any]:
    """`{"max_abs_z", "features_over_3"}` of one standardized feature vector."""
    a = np.abs(np.asarray(z, dtype=np.float64).reshape(-1))
    if a.size == 0 or not np.all(np.isfinite(a)):
        return {"max_abs_z": float("inf"), "features_over_3": int(a.size)}
    return {"max_abs_z": float(a.max()), "features_over_3": int(np.sum(a > Z_FEATURE_THRESHOLD))}


def _row_stats(X) -> tuple:
    a = np.abs(np.asarray(X, dtype=np.float64).reshape(len(X), -1))
    return a.max(axis=1), (a > Z_FEATURE_THRESHOLD).sum(axis=1)


def calibrate_reject_rule(
    X_calibration,
    *,
    X_training=None,
    confidences: Optional[Sequence[float]] = None,
    source: str = "held_out_takes",
    z_scored: bool = True,
) -> Dict[str, Any]:
    """The reject rule for a static camera model, from windows the model never trained on.

    `X_calibration` - standardized feature rows of held-out takes (validation / testing), or of the
        training windows when there are none (then `source` must say so: it is weaker evidence).
    `X_training`   - the training rows, whose 99th percentile also bounds the limit.
    `confidences`  - top-class probability of the correctly classified calibration windows (inference
        mode); sets the confidence floor. Absent -> the old default floor.
    `z_scored`     - False when the features were not standardized (no z-score rule is stored then).
    """
    rule: Dict[str, Any] = {
        "version": REJECT_VERSION,
        "mode": REJECT_MODE if z_scored else "confidence",
        "z_feature_threshold": Z_FEATURE_THRESHOLD,
        "min_confidence": CONFIDENCE_FLOOR_MIN,
    }
    calibration: Dict[str, Any] = {"source": source, "margin": MARGIN}

    if confidences is not None and len(confidences):
        p05 = float(np.percentile(np.asarray(confidences, dtype=np.float64), 5))
        rule["min_confidence"] = round(float(min(max(0.9 * p05, CONFIDENCE_FLOOR_MIN), CONFIDENCE_FLOOR_MAX)), 3)
        calibration["confidence_p05"] = round(p05, 4)
        calibration["confidence_windows"] = int(len(confidences))

    if z_scored and X_calibration is not None and len(X_calibration):
        zmax, zcount = _row_stats(X_calibration)
        observed = float(zmax.max())
        if X_training is not None and len(X_training):
            tmax, _ = _row_stats(X_training)
            observed = max(observed, float(np.percentile(tmax, 99)))
            calibration["training_max_abs_z"] = round(float(tmax.max()), 3)
        rule["max_abs_z"] = round(max(MIN_MAX_ABS_Z, MARGIN * observed), 3)
        rule["max_features_over_3"] = int(max(MIN_MAX_FEATURES_OVER_3, math.ceil(1.5 * int(zcount.max()))))
        calibration["observed_max_abs_z"] = round(float(zmax.max()), 3)
        calibration["observed_max_features_over_3"] = int(zcount.max())
        calibration["windows"] = int(len(X_calibration))
    elif z_scored:
        rule["mode"] = "confidence"
    rule["calibration"] = calibration
    return rule


PROFILE_VERSION = 1
PROFILE_STD_FLOOR = 1e-6       # a feature that never moves in training must not turn tiny shifts into huge distances


def fit_feature_profile(X, y) -> Dict[str, Any]:
    """Mean, spread and per-class centroids (in standardized units) of training windows `X` with class indices `y`."""
    a = np.asarray(X, dtype=np.float64).reshape(len(X), -1)
    labels = np.asarray(y).reshape(-1).astype(int)
    mean = a.mean(axis=0)
    std = a.std(axis=0) + PROFILE_STD_FLOOR
    z = (a - mean) / std
    classes = sorted(set(labels.tolist()))
    centroids = [z[labels == c].mean(axis=0) for c in classes]
    return {"version": PROFILE_VERSION, "mean": mean, "std": std, "centroids": centroids, "classes": classes}


def profile_class_distances(profile: Dict[str, Any], X) -> np.ndarray:
    """RMS distance of each row of `X` to every class centroid, shape (centroids, rows), in standardized units.

    A row with a non-finite value, or any row when the width does not match the profile, is infinitely far.
    """
    a = np.asarray(X, dtype=np.float64).reshape(len(X), -1)
    mean = np.asarray(profile["mean"], dtype=np.float64)
    std = np.asarray(profile["std"], dtype=np.float64)
    k = len(profile["centroids"])
    if a.shape[1] != mean.shape[0]:
        return np.full((k, len(a)), np.inf)
    z = (a - mean) / std
    d = np.stack([np.sqrt(((z - np.asarray(c, dtype=np.float64)) ** 2).mean(axis=1)) for c in profile["centroids"]])
    d[:, ~np.isfinite(a).all(axis=1)] = np.inf
    d[np.isnan(d)] = np.inf
    return d


def profile_distances(profile: Dict[str, Any], X) -> np.ndarray:
    """RMS distance of each row of `X` to the nearest class centroid, in standardized feature units."""
    return profile_class_distances(profile, X).min(axis=0)


def _profile_classes(profile: Dict[str, Any]) -> List[int]:
    """Class index of every centroid: stored with the profile; an older rule had centroids 0..k-1."""
    classes = profile.get("classes")
    return [int(c) for c in classes] if classes else list(range(len(profile["centroids"])))


def _profile_json(profile: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "version": PROFILE_VERSION,
        "mean": [round(float(v), 6) for v in profile["mean"]],
        "std": [round(float(v), 6) for v in profile["std"]],
        "centroids": [[round(float(v), 5) for v in c] for c in profile["centroids"]],
        "classes": [int(c) for c in profile["classes"]],
    }


def leave_one_take_out_distances(X, y, take_ids) -> np.ndarray:
    """Profile distance of every window to a profile fitted WITHOUT that window's take.

    Needs at least two classes left after removing a take; a take whose removal leaves one class is skipped.
    """
    a = np.asarray(X, dtype=np.float64).reshape(len(X), -1)
    labels = np.asarray(y).reshape(-1).astype(int)
    ids = np.asarray([str(t) for t in take_ids])
    out: List[np.ndarray] = []
    for t in np.unique(ids):
        held = ids == t
        rest = ~held
        if len(set(labels[rest].tolist())) < 2:
            continue
        out.append(profile_distances(fit_feature_profile(a[rest], labels[rest]), a[held]))
    return np.concatenate(out) if out else np.empty(0)


def add_profile_to_rule(
    rule: Dict[str, Any], X_fit, y_fit, take_ids, X_held=None, *, source: str = "leave_one_take_out",
) -> Dict[str, Any]:
    """Give a reject rule the feature-profile check (see the module docstring), in place.

    `take_ids` names the recording each fit window came from. The limit is the largest leave-one-take-out
    distance over the fit takes and, when given, the distance of held-out (validation) windows to the full
    profile. With no usable leave-out distances the rule is returned unchanged (confidence floor only).

    One limit serves every class: a limit per class (each class's own leave-one-take-out maximum) was measured
    on held-out capture sessions and rejected 2% of known Hi windows without rejecting fewer fists.
    """
    d = leave_one_take_out_distances(X_fit, y_fit, take_ids)
    profile = fit_feature_profile(X_fit, y_fit)
    parts = [d]
    held_n = 0
    if X_held is not None and len(X_held):
        held = profile_distances(profile, X_held)
        parts.append(held)
        held_n = int(len(held))
    allv = np.concatenate(parts)
    allv = allv[np.isfinite(allv)]
    if not allv.size:
        return rule
    rule["mode"] = "profile"
    rule["max_distance"] = round(float(allv.max()), 4)
    rule["profile"] = _profile_json(profile)
    cal = dict(rule.get("calibration") or {})
    cal.update({
        "distance_source": source, "distance_windows": int(len(d)), "distance_held_out_windows": held_n,
        "distance_p95": round(float(np.percentile(allv, 95)), 4), "distance_max": round(float(allv.max()), 4),
        "distance_takes": int(len(set(str(t) for t in take_ids))),
    })
    rule["calibration"] = cal
    return rule


def _profile_distance(rule: Dict[str, Any], features) -> float:
    d = profile_distances(rule["profile"], np.asarray(features, dtype=np.float64).reshape(1, -1))
    return float(d[0])


def evaluate_reject(rule: Optional[Dict[str, Any]], z, probabilities) -> Dict[str, Any]:
    """Apply a stored reject rule to one window.

    Returns `{"unknown": bool, "reason": str | None, "max_abs_z": float | None, "features_over_3": int | None}`.
    `reason` is one of `max_abs_z`, `features_over_3`, `feature_distance` (profile rules, which also report
    `feature_distance`) or `low_confidence`. A model with no rule is never unknown.
    """
    out: Dict[str, Any] = {"unknown": False, "reason": None, "max_abs_z": None, "features_over_3": None}
    if not isinstance(rule, dict):
        return out
    if rule.get("mode") == "profile" and isinstance(rule.get("profile"), dict) and rule.get("max_distance") is not None:
        dist = _profile_distance(rule, z)
        out["feature_distance"] = dist if math.isfinite(dist) else None
        if not (dist <= float(rule["max_distance"])):
            out.update(unknown=True, reason="feature_distance")
            return out
    if rule.get("mode") == REJECT_MODE and rule.get("max_abs_z") is not None:
        s = zscore_stats(z)
        out["max_abs_z"] = s["max_abs_z"]
        out["features_over_3"] = s["features_over_3"]
        if s["max_abs_z"] > float(rule["max_abs_z"]):
            out.update(unknown=True, reason="max_abs_z")
            return out
        if rule.get("max_features_over_3") is not None and s["features_over_3"] > int(rule["max_features_over_3"]):
            out.update(unknown=True, reason="features_over_3")
            return out
    floor = rule.get("min_confidence")
    if floor is not None:
        top = float(np.max(np.asarray(probabilities, dtype=np.float64)))
        if top < float(floor):
            out.update(unknown=True, reason="low_confidence")
    return out


# ─── Orientation (in-plane hand roll) ────────────────────────────────────────

ORIENTATION_VERSION = 1
ORIENTATION_ANCHORS = (4, 8, 12, 16)    # channel = landmark id - 1: the four finger-base joints (landmarks 5, 9, 13, 17)
MIN_ROLL_GAP_DEG = 20.0                 # a hand tilted less than this beyond the training range is in a familiar orientation
ROLL_EPSILON = 1e-6


def orientation_layout(params: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """How the feature vector of a hand movement model is laid out, or None when roll does not apply.

    `params` are the (validated) `landmarks` block parameters. Only Hands with `temporal="sequence"` have an
    orientation check: Pose is read in a body frame that stays upright, and a static `mean_std` vector holds
    spreads, which do not rotate like positions.
    """
    p = params or {}
    if p.get("landmark_set", "hands") != "hands" or p.get("temporal") != "sequence":
        return None
    try:
        frames = int(p.get("frames", 20))
    except (TypeError, ValueError):
        return None
    return {
        "version": ORIENTATION_VERSION, "frames": frames, "landmarks": 20,
        "coords": 3 if p.get("use_z") else 2, "blocks": 2 if p.get("include_velocity") else 1,
        "anchors": list(ORIENTATION_ANCHORS),
    }


def _layout_shape(layout: Dict[str, Any], n_features: int) -> Optional[Tuple[int, int, int, int]]:
    """(frames, blocks, landmarks, coords) of `layout`, or None when it does not describe `n_features` numbers."""
    try:
        shape = (int(layout["frames"]), int(layout["blocks"]), int(layout["landmarks"]), int(layout["coords"]))
        anchors = [int(i) for i in layout["anchors"]]
    except (KeyError, TypeError, ValueError):
        return None
    if min(shape) < 1 or shape[3] < 2 or not anchors or min(anchors) < 0 or max(anchors) >= shape[2]:
        return None
    return shape if int(np.prod(shape)) == n_features else None


def to_raw_features(X, normalization: Optional[Dict[str, Any]]) -> np.ndarray:
    """Model inputs back to raw (unstandardized) features: x * std + mean when the model standardizes, else unchanged."""
    a = np.asarray(X, dtype=np.float64)
    if isinstance(normalization, dict) and normalization.get("mode") == "standardize" \
            and normalization.get("mean") is not None and normalization.get("std") is not None:
        mean = np.asarray(normalization["mean"], dtype=np.float64)
        std = np.asarray(normalization["std"], dtype=np.float64)
        if mean.shape == std.shape and mean.shape[-1:] == a.shape[-1:]:
            return a * np.where(std == 0, 1.0, std) + mean
    return a


def roll_angles(raw, layout: Dict[str, Any]) -> np.ndarray:
    """Roll of each window in degrees, clockwise from "fingers up" (image y points down); NaN when undefined.

    The direction wrist -> finger bases, averaged over the window's frames: the hand's own long axis, so it
    turns with the hand and does not depend on which finger is held how. Windows are in the features' frame
    (wrist at the origin, scaled), already mirrored for a left hand.
    """
    a = np.asarray(raw, dtype=np.float64)
    a = a.reshape(len(a), -1) if a.ndim > 1 else a.reshape(1, -1)
    shape = _layout_shape(layout, a.shape[1])
    if shape is None:
        return np.full(len(a), np.nan)
    f, b, l, c = shape
    pos = a.reshape(len(a), f, b, l, c)[:, :, 0, :, :2]
    v = pos[:, :, [int(i) for i in layout["anchors"]], :].mean(axis=(1, 2))
    norm = np.hypot(v[:, 0], v[:, 1])
    with np.errstate(invalid="ignore"):
        angle = np.degrees(np.arctan2(v[:, 0], -v[:, 1]))
    angle[~np.isfinite(a).all(axis=1) | ~(norm > ROLL_EPSILON)] = np.nan
    return angle


def align_roll(raw, layout: Dict[str, Any]) -> np.ndarray:
    """The windows turned so every hand's long axis points up (x and y of positions and velocities; z is left).

    One rotation per window, so a movement inside the window keeps its shape. A window with no defined roll
    comes back as NaN.
    """
    a = np.asarray(raw, dtype=np.float64)
    a = a.reshape(len(a), -1) if a.ndim > 1 else a.reshape(1, -1)
    shape = _layout_shape(layout, a.shape[1])
    if shape is None:
        return np.full_like(a, np.nan)
    f, b, l, c = shape
    t = np.radians(-roll_angles(a, layout))[:, None, None, None]
    r = a.reshape(len(a), f, b, l, c).copy()
    x, y = r[..., 0].copy(), r[..., 1].copy()
    r[..., 0] = np.cos(t) * x - np.sin(t) * y
    r[..., 1] = np.sin(t) * x + np.cos(t) * y
    return r.reshape(len(a), -1)


def roll_gap_deg(roll: float, low: float, high: float) -> float:
    """Degrees by which `roll` lies outside the covered range [low, high] (circular); 0 inside it."""
    if high - low >= 180.0:
        return 0.0
    gap = abs((roll - (low + high) / 2.0 + 180.0) % 360.0 - 180.0) - (high - low) / 2.0
    return float(max(0.0, gap))


def add_orientation_to_rule(
    rule: Dict[str, Any], layout: Optional[Dict[str, Any]], X_fit_raw, y_fit, take_ids, *, X_held_raw=None,
) -> Dict[str, Any]:
    """Give a profile rule the orientation check (module docstring, point 3), in place.

    The roll range is the range the fit windows covered. The aligned profile and its distance limit are
    calibrated exactly like the raw one (each fit take left out in turn, held-out windows added), in the rotated
    space, so the second look is no looser than the first. With nothing to calibrate the rule is returned unchanged.
    """
    if not isinstance(layout, dict) or not isinstance(rule.get("profile"), dict):
        return rule
    raw = np.asarray(X_fit_raw, dtype=np.float64).reshape(len(X_fit_raw), -1)
    if _layout_shape(layout, raw.shape[1]) is None:
        return rule
    rolls = roll_angles(raw, layout)
    ok = np.isfinite(rolls)
    labels = np.asarray(y_fit).reshape(-1).astype(int)[ok]
    ids = np.asarray([str(t) for t in take_ids])[ok]
    if ok.sum() < 2:
        return rule
    aligned = align_roll(raw[ok], layout)
    parts = [leave_one_take_out_distances(aligned, labels, ids)]
    if not parts[0].size:
        return rule
    profile = fit_feature_profile(aligned, labels)
    held_n = 0
    if X_held_raw is not None and len(X_held_raw):
        hraw = np.asarray(X_held_raw, dtype=np.float64).reshape(len(X_held_raw), -1)
        hok = np.isfinite(roll_angles(hraw, layout))
        if hok.any():
            parts.append(profile_distances(profile, align_roll(hraw[hok], layout)))
            held_n = int(hok.sum())
    finite = np.concatenate(parts)
    finite = finite[np.isfinite(finite)]
    if not finite.size:
        return rule
    rule["orientation"] = {
        "version": ORIENTATION_VERSION,
        "layout": dict(layout),
        "roll_range_deg": [round(float(rolls[ok].min()), 2), round(float(rolls[ok].max()), 2)],
        "min_roll_gap_deg": MIN_ROLL_GAP_DEG,
        "max_distance": round(float(finite.max()), 4),
        "profile": _profile_json(profile),
    }
    cal = dict(rule.get("calibration") or {})
    cal.update({
        "orientation_windows": int(ok.sum()), "orientation_held_out_windows": held_n,
        "orientation_distance_max": round(float(finite.max()), 4),
        "orientation_distance_p95": round(float(np.percentile(finite, 95)), 4),
    })
    rule["calibration"] = cal
    return rule


# ─── The prediction contract ─────────────────────────────────────────────────

STATUS_ACCEPTED = "accepted"
STATUS_UNCERTAIN = "uncertain"
STATUS_UNKNOWN = "unknown"

# Why a candidate prediction is not simply accepted, and the status each reason gives.
REASON_STATUS = {
    "feature_distance": STATUS_UNKNOWN,         # far from every class's training windows, even with rotation cancelled
    "max_abs_z": STATUS_UNKNOWN,                # static model: a feature outside the range seen in training
    "features_over_3": STATUS_UNKNOWN,          # static model: too many features at the edge of that range
    "unfamiliar_orientation": STATUS_UNCERTAIN,  # shape matches the candidate once rotation is cancelled
    "class_mismatch": STATUS_UNCERTAIN,         # the shape fits another class better than the one the model named
    "low_confidence": STATUS_UNCERTAIN,         # the model's own score is below the calibrated floor
    "ambiguous": STATUS_UNCERTAIN,              # the runner-up is too close to the winner
}
CANDIDATES_SHOWN = 3
MIN_MARGIN_STATIC = 0.2          # static models: the best class must lead the second by this much (probability points)


def _name(names: Sequence[str], index: int) -> str:
    return names[index] if 0 <= index < len(names) else str(index)


def _orientation_verdict(rule: Dict[str, Any], z, cand: int, names: Sequence[str], normalization, ev: Dict[str, Any]) -> str:
    """`unfamiliar_orientation` / `class_mismatch` (uncertain) when cancelling the hand's roll explains the distance, else `feature_distance`."""
    ori = rule.get("orientation")
    if not (isinstance(ori, dict) and isinstance(ori.get("profile"), dict) and isinstance(ori.get("layout"), dict)):
        return "feature_distance"
    raw = to_raw_features(z, normalization).reshape(1, -1)
    roll = float(roll_angles(raw, ori["layout"])[0])
    if not math.isfinite(roll):
        return "feature_distance"
    low, high = (float(v) for v in ori["roll_range_deg"])
    gap = roll_gap_deg(roll, low, high)
    info: Dict[str, Any] = {"roll_deg": round(roll, 1), "trained_roll_deg": [low, high], "roll_gap_deg": round(gap, 1)}
    ev["orientation"] = info
    if gap < float(ori.get("min_roll_gap_deg", MIN_ROLL_GAP_DEG)):
        return "feature_distance"                       # a familiar orientation: the pose itself differs
    d = profile_class_distances(ori["profile"], align_roll(raw, ori["layout"]))[:, 0]
    if not np.all(np.isfinite(d)):
        return "feature_distance"
    classes = _profile_classes(ori["profile"])
    near = int(np.argmin(d))
    cpos = classes.index(cand) if cand in classes else near
    info.update(
        distance=float(d[cpos]), max_distance=float(ori["max_distance"]), shape_label=_name(names, classes[near]),
        shape_distance=float(d[near]),
    )
    if float(d[cpos]) <= float(ori["max_distance"]):
        return "unfamiliar_orientation"
    if near != cpos and float(d[near]) <= float(ori["max_distance"]):
        return "class_mismatch"
    return "feature_distance"


def _profile_verdict(rule: Dict[str, Any], z, cand: int, names: Sequence[str], normalization, ev: Dict[str, Any]) -> Optional[str]:
    """The reason the window is not a clean example of the candidate class, or None when its shape matches."""
    profile = rule["profile"]
    classes = _profile_classes(profile)
    d = profile_class_distances(profile, np.asarray(z, dtype=np.float64).reshape(1, -1))[:, 0]
    near = int(np.argmin(d))
    cpos = classes.index(cand) if cand in classes else near
    finite = bool(np.all(np.isfinite(d)))
    ev["feature_distance"] = float(d[cpos]) if finite else None
    ev["max_distance"] = float(rule["max_distance"])
    ev["shape_label"] = _name(names, classes[near])
    ev["shape_distance"] = float(d[near]) if finite else None
    if not finite:
        return "feature_distance"
    if float(d[cpos]) <= float(rule["max_distance"]):
        return None
    if near != cpos and float(d[near]) <= float(rule["max_distance"]):
        return "class_mismatch"
    return _orientation_verdict(rule, z, cand, names, normalization, ev)


def _flag(out: Dict[str, Any], reason: str) -> Dict[str, Any]:
    out["reject_reason"] = reason
    out["prediction_status"] = REASON_STATUS[reason]
    out["unknown"] = out["prediction_status"] == STATUS_UNKNOWN
    return out


def decide(
    rule: Optional[Dict[str, Any]], z, probabilities, label_names: Optional[Sequence[str]] = None,
    normalization: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """The prediction contract for one window (module docstring, point 3).

    `z` is the model input, `probabilities` the model's scores in label order, `normalization` the model's
    `{"mode": "standardize", "mean", "std"}` (needed only to undo the standardization for the orientation check).
    The candidate is always the model's best class; the status never changes it. A model with no rule is
    `accepted` on its score alone. Returns

        predicted_label, model_confidence, margin   the candidate and how far it leads the runner-up
        prediction_status                           accepted | uncertain | unknown
        reject_reason                               None, or one of REASON_STATUS
        feature_distance                            distance to the candidate class (profile rules), else None
        unknown                                     status == unknown (kept for older clients)
        candidates                                  the best CANDIDATES_SHOWN classes with their scores
        evidence                                    the numbers behind the status, for display and diagnostics
    """
    p = np.asarray(probabilities, dtype=np.float64).reshape(-1)
    names = [str(n) for n in label_names] if label_names is not None and len(label_names) == p.size else [str(i) for i in range(p.size)]
    order = np.argsort(-p, kind="stable") if p.size else np.empty(0, dtype=int)
    out: Dict[str, Any] = {
        "predicted_label": names[int(order[0])] if p.size else None,
        "model_confidence": float(p[order[0]]) if p.size else None,
        "margin": float(p[order[0]] - p[order[1]]) if p.size > 1 else None,
        "prediction_status": STATUS_ACCEPTED,
        "reject_reason": None,
        "feature_distance": None,
        "unknown": False,
        "candidates": [{"label": names[int(i)], "score": float(p[i])} for i in order[:CANDIDATES_SHOWN]],
        "evidence": {},
    }
    if not isinstance(rule, dict) or not p.size:
        return out
    ev: Dict[str, Any] = out["evidence"]
    cand = int(order[0])

    mode = rule.get("mode")
    if mode == "profile" and isinstance(rule.get("profile"), dict) and rule.get("max_distance") is not None:
        reason = _profile_verdict(rule, z, cand, names, normalization, ev)
        out["feature_distance"] = ev.get("feature_distance")
        if reason:
            return _flag(out, reason)
    elif mode == REJECT_MODE and rule.get("max_abs_z") is not None:
        s = zscore_stats(z)
        ev["max_abs_z"], ev["features_over_3"] = s["max_abs_z"], s["features_over_3"]
        if s["max_abs_z"] > float(rule["max_abs_z"]):
            return _flag(out, "max_abs_z")
        if rule.get("max_features_over_3") is not None and s["features_over_3"] > int(rule["max_features_over_3"]):
            return _flag(out, "features_over_3")

    floor = rule.get("min_confidence")
    if floor is not None:
        ev["min_confidence"] = float(floor)
        if out["model_confidence"] < float(floor):
            return _flag(out, "low_confidence")
    margin = rule.get("min_margin")
    if margin is not None and out["margin"] is not None:
        ev["min_margin"] = float(margin)
        if out["margin"] < float(margin):
            return _flag(out, "ambiguous")
    return out


# ─── Training-time label warnings ────────────────────────────────────────────

def label_set_warnings(label_names: Iterable[str], temporal: str = "static") -> List[str]:
    """Plain-language warnings about a static model's label set (empty for a sequence model).

    A closed-set model has no way to say "none of these": with fewer than three labels, or no
    `other` / `none` label, a hand shape it never saw is still named as one of its labels.
    """
    if temporal != "static":
        return []
    names = [str(n) for n in label_names]
    warnings: List[str] = []
    has_other = any(n.strip().lower() in OTHER_LABELS for n in names)
    if len(names) < 3:
        warnings.append(
            f"This static model has {len(names)} label(s). With fewer than 3 labels almost any hand shape "
            "is named as one of them. Record varied hand shapes you do NOT want recognised (relaxed hand, "
            "other gestures) under an `other` label."
        )
    if not has_other:
        warnings.append(
            "No `other` / `none` label. Without one the model can only answer with one of its trained "
            "labels. Record varied non-target hand shapes and label them `other`."
        )
    return warnings
