# Where the page's landmark code comes from

PetalEdge source: `edge.petalsautomation-dev`, branch `dev_1`, HEAD `be7a6e7` (these files have no uncommitted changes there). PetalEdge itself was only read.

| File here | PetalEdge source | sha256 (LF) | Relation |
|---|---|---|---|
| `registry.ts` | `app/src/lib/landmarks/registry.ts` | `9c46c785f3db7c05…` | Unchanged copy |
| `framePipeline.ts` | `app/src/lib/landmarks/framePipeline.ts` | `c32b624fba4ff781…` | Unchanged copy |
| `liveFeed.ts` | `app/src/lib/landmarks/liveFeed.ts` | `7b93b69acee26d36…` | Unchanged copy |
| `liveDecision.ts` | `app/src/lib/landmarks/liveDecision.ts` | `ecc54259225edb12…` | Unchanged copy |
| `landmarker.ts` | `app/src/lib/landmarks/landmarker.ts` | `3cbd01cd14e77bf6…` | Unchanged copy |
| `motionWindow.ts` | `app/src/hooks/useMotionWindowCutter.ts` | | The `MotionWindowAccumulator` class unchanged; the React hook left out |
| `cctv/detector.ts` | `app/src/lib/landmarks/cctv/detector.ts` | | Only the `PersonDetector` type `landmarker.ts` imports |

MediaPipe 0.10.35 and `hand_landmarker.task` are copied by `scripts/petaledge_assets.py` from PetalEdge's `app/public/mediapipe/0.10.35`, checked against its SHA256SUMS (Apache-2.0).
