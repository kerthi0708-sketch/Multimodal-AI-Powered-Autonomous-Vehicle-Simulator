# Where the runtime code comes from

PetalEdge source: `edge.petalsautomation-dev`, branch `dev_1`, HEAD `be7a6e7` plus its uncommitted changes of 2026-12-18. PetalEdge itself was only read, not changed.

| File here | PetalEdge source | Relation |
|---|---|---|
| `ported/landmark_features.py` | `api/app/motion/landmarks/reference/landmark_features.py` | Unchanged copy (LF). sha256 `befcd754…78cd0`, the hash declared in the hand package |
| `ported/decision.py` | `api/app/motion/landmarks/decision.py` | Unchanged copy (LF). sha256 `2bc2bacf…84083`, the hash declared in the hand package |
| `gesture.py` | `predict_window()` in the package's `inference.py` (read as text) | Same steps; checked with the package's reference cases at every load |
| `face.py` | `BuffaloLRunner` in `api/app/api/v1/endpoints/inference.py` | Same steps. SCRFD decoding and alignment follow insightface 0.7.3 (MIT code) |
| `audio.py` | `DSPProcessor._mfe`, `services/playground/handlers/audio.py` | Same formulas and defaults |
| `packages.py` | Container layout written by `workers/deployment_worker.py` | New reader. Package code is never executed |
