"""Buffalo-L face recognition from a PetalEdge face package. Same steps as PetalEdge's BuffaloLRunner:
SCRFD detection -> 5-point alignment to 112x112 -> recognizer with the enrolled identities' cosine head.

The SCRFD decoding and alignment follow insightface 0.7.3 (MIT code), the version PetalEdge runs, without needing the
insightface package (it has no Windows wheel). tests/petaledge_parity.py compares the two on real photos."""
from __future__ import annotations

import time

import cv2
import numpy as np

DET_SIZE = 640                          # PetalEdge BUFFALO_L_DET_SIZE
SCRFD_SCORE, SCRFD_NMS = 0.5, 0.4       # insightface SCRFD defaults, which PetalEdge keeps
STRIDES, ANCHORS = (8, 16, 32), 2
ARC_DST = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]], np.float64)


def similarity_matrix(src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """2x3 least-squares similarity transform (Umeyama), as skimage.transform.SimilarityTransform.estimate."""
    src, dst = np.asarray(src, np.float64), np.asarray(dst, np.float64)
    ms, md = src.mean(0), dst.mean(0)
    s, d = src - ms, dst - md
    u, sv, vt = np.linalg.svd(d.T @ s / len(src))
    sign = np.array([1.0, np.sign(np.linalg.det(u) * np.linalg.det(vt)) or 1.0])
    rot = u @ np.diag(sign) @ vt
    scale = (sv * sign).sum() / s.var(0).sum()
    return np.hstack([scale * rot, (md - scale * rot @ ms)[:, None]])


def _nms(d: np.ndarray, thr: float) -> list[int]:
    x1, y1, x2, y2, sc = d.T
    area, order, keep = (x2 - x1 + 1) * (y2 - y1 + 1), sc.argsort()[::-1], []
    while order.size:
        i, rest = order[0], order[1:]
        keep.append(int(i))
        w = np.maximum(0, np.minimum(x2[i], x2[rest]) - np.maximum(x1[i], x1[rest]) + 1)
        h = np.maximum(0, np.minimum(y2[i], y2[rest]) - np.maximum(y1[i], y1[rest]) + 1)
        order = rest[w * h / (area[i] + area[rest] - w * h) <= thr]
    return keep


class FaceModel:
    def __init__(self, pkg, threads: int = 2):
        import onnxruntime as ort
        o = ort.SessionOptions()
        o.intra_op_num_threads, o.inter_op_num_threads = threads, 1
        mk = lambda name: ort.InferenceSession(pkg.models.pop(name), sess_options=o, providers=["CPUExecutionProvider"])
        self.det, self.rec = mk("detector"), mk("recognizer")
        self.labels = pkg.labels
        th = pkg.manifest.get("thresholds") or {}
        self.det_min = float(th.get("detection_score_min", 0.4))
        self.match_min = float(th.get("biometric_similarity_match", 0.3))
        if len(self.det.get_outputs()) != 9:
            raise ValueError("face detector does not have the SCRFD box + landmark outputs")
        n = self.embed_scores(np.zeros((112, 112, 3), np.uint8)).size
        if n != len(self.labels):
            raise ValueError(f"recognizer scores {n} identities but the manifest lists {len(self.labels)}")
        self.centers = {}
        for s in STRIDES:
            g = DET_SIZE // s
            c = np.stack(np.mgrid[:g, :g][::-1], -1).astype(np.float32).reshape(-1, 2) * s
            self.centers[s] = np.repeat(c, ANCHORS, 0)

    def info(self) -> dict:
        return {"detection_min": self.det_min, "match_min": self.match_min}

    def detect(self, img: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        h, w = img.shape[:2]
        if h > w:
            nh, nw = DET_SIZE, int(DET_SIZE / (h / w))
        else:
            nw, nh = DET_SIZE, int(DET_SIZE * (h / w))
        scale = nh / h
        canvas = np.zeros((DET_SIZE, DET_SIZE, 3), np.uint8)
        canvas[:nh, :nw] = cv2.resize(img, (nw, nh))
        blob = cv2.dnn.blobFromImage(canvas, 1 / 128.0, (DET_SIZE, DET_SIZE), (127.5,) * 3, swapRB=True)
        outs = self.det.run(None, {self.det.get_inputs()[0].name: blob})
        boxes, kps = [], []
        for i, s in enumerate(STRIDES):
            sc, bb, kp = (o[0] if o.ndim == 3 else o for o in (outs[i], outs[i + 3], outs[i + 6]))
            k = np.where(sc.reshape(-1) >= SCRFD_SCORE)[0]
            c, bb = self.centers[s][k], bb[k] * s
            boxes.append(np.hstack([c - bb[:, :2], c + bb[:, 2:], sc.reshape(-1, 1)[k]]))
            kps.append(c[:, None] + kp[k].reshape(-1, 5, 2) * s)
        d, p = np.vstack(boxes).astype(np.float32), np.vstack(kps)
        d[:, :4] /= scale
        order = d[:, 4].argsort()[::-1]
        d, p = d[order], p[order] / scale
        keep = _nms(d, SCRFD_NMS) if len(d) else []
        return d[keep], p[keep]

    def embed_scores(self, face_bgr: np.ndarray) -> np.ndarray:
        blob = cv2.dnn.blobFromImage(face_bgr, 1 / 127.5, (112, 112), (127.5,) * 3, swapRB=True)
        return np.asarray(self.rec.run(None, {self.rec.get_inputs()[0].name: blob})[0]).reshape(-1)

    def run(self, img: np.ndarray) -> dict:
        """Every detected face, largest first. `label` is None below the package's match threshold (unknown face);
        `best`/`similarity` still say which identity was closest, for display and calibration."""
        t0 = time.perf_counter()
        h, w = img.shape[:2]
        boxes, kps = self.detect(img)
        t1, faces = time.perf_counter(), []
        for b, k in zip(boxes, kps):
            if b[4] < self.det_min:
                continue
            crop = cv2.warpAffine(img, similarity_matrix(k, ARC_DST), (112, 112), borderValue=0.0)
            sims = self.embed_scores(crop)
            top = np.argsort(-sims)[:2]
            sim, second = float(sims[top[0]]), float(sims[top[1]]) if len(top) > 1 else -1.0
            faces.append({"label": self.labels[top[0]] if sim >= self.match_min else None, "best": self.labels[top[0]],
                          "similarity": round(sim, 4), "margin": round(sim - second, 4), "det": round(float(b[4]), 4),
                          "box": [round(float(np.clip(v, 0, 1)), 4) for v in (b[0] / w, b[1] / h, b[2] / w, b[3] / h)],
                          "eye_px": round(float(np.hypot(*(k[1] - k[0]))), 1)})
        faces.sort(key=lambda f: -(f["box"][2] - f["box"][0]) * (f["box"][3] - f["box"][1]))
        return {"faces": faces, "detect_ms": round((t1 - t0) * 1000, 1), "ms": round((time.perf_counter() - t0) * 1000, 1)}

    def run_jpeg(self, jpeg: bytes) -> dict:
        img = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            raise ValueError("the webcam frame is not a readable image")
        return self.run(img)

    def check(self) -> dict:
        r = self.run(np.zeros((480, 640, 3), np.uint8))
        return {"ok": not r["faces"], "checks": [f"{len(self.labels)} identities match the recognizer head", "no face reported on an empty image"]}
