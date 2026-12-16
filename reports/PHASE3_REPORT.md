# Phase 3: Fusion & Scene Understanding

**Status: PASSED** · 2026-12-16

## 1. Delivered

| Component | File | Notes |
|---|---|---|
| Camera model | `avsim/fusion/camera_model.py` | Pinhole model calibrated from the mounted camera: 60° × 36° FOV, fx = fy = 831.4, height 2.03 m, 0.8 m ahead of origin. Uses the **live camera pitch** (ego body pitch, an ego-only IMU-like input): mean −0.37°, up to −0.75° under acceleration. Projection, ground back-projection, column bearings |
| LiDAR geometry | `avsim/fusion/lidar.py` | Beam ranges → ego points (ray 0 forward, counter-clockwise) → clusters (angular + spatial adjacency, 0/360° wrap). Beam ranges only |
| Tracks | `avsim/fusion/tracking.py` | World-frame alpha-beta filters keyed by ByteTrack ID (`C<id>`) or nearest-neighbour LiDAR track (`L<n>`). Relative velocity, closing speed, TTC |
| Predicted path | `avsim/fusion/path.py` | Autopilot: ego lane centreline ahead (crosses segment joins). Manual: kinematic bicycle rollout of the current steering. Signed point-to-path distance |
| Scene fusion | `avsim/fusion/scene.py` | Monocular range from box bottom; LiDAR association by bearing interval + range gate (±max(3 m, 30%)); **unclaimed LiDAR clusters → `UNCLASSIFIED` obstacles**; zones `IN_PATH` > `EGO_LANE` > `ADJACENT_LEFT/RIGHT` > `OTHER`; cut-in flag; lead object |
| Loop integration | `avsim/sim/loop.py` | Sensing moved to the **start of the tick**: LiDAR, lane, camera pitch and the detections of the frame rendered at that same pose all describe one instant. Telemetry `scene`; `overlay_geometry()` gives lane boundaries + path in image pixels (camera overlay) and ego metres (minimap), labelled `simulator_map` |
| Fusion evaluation | `avsim/eval/fusion_eval.py` | Range/lateral/lane accuracy per source, ego-lane hazard coverage, lead accuracy, relative speed (ground truth used for scoring only) |

## 2. Results (live frames; 3 maps; traffic 0.3; `phase3_fusion_eval.json`)

Camera model vs Panda3D's own lens projection, over 97 ground points (5–60 m): **max error 0.086 px**; back-projection error 1.4 cm at 45 m. Before modelling pitch, the error was 4.4 px (4.7 m at range).

| Metric | Fused (camera + LiDAR) | Camera only (monocular) | LiDAR only |
|---|---|---|---|
| Range error, MAE / p90 | **0.19 / 0.30 m** (n = 1375) | 3.15 / 5.97 m (n = 100) | 1.75 / 3.92 m (n = 1774) |
| Lane assignment accuracy | **97.9%** | 93.0% | 86.7% |

| System-level metric | Value |
|---|---|
| Ego-lane hazards ≤ 50 m detected: **camera alone** | 71.8% (n = 1150 object-frames) |
| Ego-lane hazards ≤ 50 m detected: **fused system** | **89.7%** |
| Lead vehicle identified correctly | 80.7% of frames; range error **0.12 m** MAE |
| Relative speed error (alpha-beta tracks) | MAE 1.0–1.6 m/s, p90 3.3–4.8 m/s |

Tracker gains compared on 2 maps (relative-speed MAE): α 0.5 / β 0.15 → 0.98 m/s; 0.4 / 0.06 → 1.01 m/s; 0.3 / 0.03 → 1.10 m/s. **The defaults were kept.**

**Interpretation:**
- Where LiDAR confirms a camera detection, ranging is accurate to about 0.2 m, so YOLO contributes class and track identity while LiDAR provides range.
- The independent LiDAR channel lifts ego-lane hazard coverage from 72% to 90%, covering vehicles the sim-to-real-gapped model misses.
- Relative speed is noisy (position references switch between near face and monocular estimates). Phase 4 therefore keeps the Colab distance-based AEB rule, which needs no velocity, as the primary braking trigger. TTC drives warnings and a secondary brake stage.

## 3. Tests (Phase 3 additions: 14; suite total 57)

| Test | Result |
|---|---|
| Geometry units (11) | Square pixels; project↔back-project round trip with pitch (1e-6 m); horizon/behind handling; bearing sign; LiDAR ray 0 forward / ray 60 = +90° left; wrap-around clustering; path station/sign incl. extension; rollout bends left for +steer |
| Camera model vs renderer (live) | Max error < 0.5 px over > 20 vehicle ground points |
| Live fusion + overlay | Sources include `fused` and `lidar`; zones include `IN_PATH` and adjacent; lead found in > 50/250 ticks; overlay path and ego-lane boundaries straddle the image centre; telemetry JSON-serialisable; manual path bends with steering |
| Fusion accuracy regression | Fused range MAE < 0.5 m, lane accuracy > 0.9, fused coverage > camera coverage, lead range MAE < 0.5 m |

## 4. Issues and limitations

- **Found and fixed: camera pitch.** The first camera model assumed zero pitch and was off by 4.4 px; the camera is pitched by suspension. It now uses the live pitch.
- **Detections are one frame old relative to LiDAR** when the worker has not returned yet. Sensing at tick start aligns them in the common case (median age 1 frame = the frame rendered at the current pose).
- **Relative speed noise** (about 1 m/s MAE). Not used as the primary AEB trigger.
- **LiDAR-only lateral accuracy** is limited by 1.5° beam spacing (about 1.3 m at 50 m). Lane assignment accuracy is 86.7% for LiDAR-only objects.
- **No pedestrians on procedural maps by default.** Fusion of `VRU`s is exercised in the Phase 7 pedestrian-crossing scenario.

## 5. Files added/changed

```
added:   avsim/fusion/{__init__,camera_model,lidar,tracking,path,scene}.py, avsim/eval/fusion_eval.py
         tests/test_phase3_geometry.py, tests/test_phase3_fusion_live.py
         reports/phase3_fusion_eval.json, reports/PHASE3_REPORT.md
changed: avsim/sim/loop.py (sense+fuse at tick start, scene telemetry, overlay_geometry)
```
