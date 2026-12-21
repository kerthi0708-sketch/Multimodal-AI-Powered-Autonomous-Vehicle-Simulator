"""Hand-landmark gesture model: landmark window -> PetalEdge features -> TFLite -> PetalEdge accept/reject rule.
MediaPipe runs in the browser (Phase 2); this module starts from a landmark window (T, channels)."""
from __future__ import annotations

import time

import numpy as np

from .ported import decision, landmark_features as lm
from .tflite_model import TFLiteModel, probabilities


class GestureModel:
    def __init__(self, pkg, threads: int = 1):
        self.c = pkg.manifest["landmark_contract"]
        self.norm = pkg.manifest.get("feature_normalization")
        self.params, self.labels = lm.validate_params(self.c["block_params"]), pkg.labels
        self.m = TFLiteModel(pkg.models.pop("tflite"), threads)
        if self.m.n_out != len(self.labels):
            raise ValueError(f"model has {self.m.n_out} outputs but {len(self.labels)} labels")

    def info(self) -> dict:
        c = self.c
        return {"channels": c["channels"], "resample_hz": c.get("resample_hz"), "window": c.get("window"), "gap_policy": c.get("gap_policy"),
                "mediapipe_version": c.get("mediapipe_version"), "model_asset": c.get("model_asset"), "validity": c.get("validity"),
                "set": c.get("set"), "schema_version": c.get("schema_version"), "temporal": c.get("temporal"),
                "reject": {k: (c.get("reject") or {}).get(k) for k in ("min_confidence", "min_margin")}}

    def features(self, window) -> np.ndarray:
        w = np.asarray(window, np.float64)
        if w.ndim != 2 or w.shape[1] != len(self.c["channels"]):
            raise ValueError(f"expected a landmark window (T, {len(self.c['channels'])}), got {w.shape}")
        return lm.landmark_features(w, self.params)

    def run(self, window) -> dict:
        t0 = time.perf_counter()
        f = self.features(window)
        x = lm.standardize(f, self.norm["mean"], self.norm["std"]) if self.norm else f.astype(np.float32)
        p = probabilities(self.m.run(x))
        d = decision.decide(self.c.get("reject"), x, p, self.labels, self.norm)
        # PetalEdge's own result keys (predicted_label, model_confidence, prediction_status, reject_reason) are kept, so the
        # page's copy of PetalEdge's liveDecision.readWindowPrediction reads them unchanged
        return {"label": d["predicted_label"], "confidence": round(d["model_confidence"], 4), "status": d["prediction_status"],
                "reason": d["reject_reason"], "predicted_label": d["predicted_label"], "model_confidence": d["model_confidence"],
                "prediction_status": d["prediction_status"], "reject_reason": d["reject_reason"],
                "scores": {n: float(v) for n, v in zip(self.labels, p)}, "ms": round((time.perf_counter() - t0) * 1000, 2)}

    def check(self) -> dict:
        """PetalEdge's own reference cases from the package: features within 1e-5 and scores within 1e-4."""
        ok, checks = True, []
        for i, g in enumerate(self.c.get("golden_cases") or []):
            fe = float(np.max(np.abs(self.features(g["window"]) - np.asarray(g["features"]))))
            s = self.run(g["window"])["scores"]
            se = max(abs(s[k] - v) for k, v in g["scores"].items())
            good = fe <= 1e-5 and se <= 1e-4
            ok &= good
            checks.append(f"reference case {i + 1}: {'pass' if good else 'FAIL'} (feature error {fe:.1e}, score error {se:.1e})")
        return {"ok": ok and bool(checks), "checks": checks or ["package holds no reference cases"]}
