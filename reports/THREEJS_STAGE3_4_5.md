# Three.js Adapter: Stages 3–5 (Detection Evaluation, Live AI Perception, Autopilot)

**Branch:** `threejs-adapter` · **Date:** 2026-12-18 · **Status:** autopilot functional in the browser. The MetaDrive application on `main` is unchanged.

**Run it:** `.venv\Scripts\python -m avsim.server --port 8090`, then open **http://127.0.0.1:8090/three.html**. Press **Tab** to engage AUTOPILOT once the AI panel says *ready* (about 40 s for the first model load).

| Key | Action |
|---|---|
| W / S / A / D (or arrows) | Throttle / brake / steer (manual). In autopilot: S, Space, A or D disengages; W is an accelerator override (ignored during AEB) |
| Space | Brake |
| Tab | MANUAL ⇄ AUTOPILOT (engages only with a fresh AI result and a recognised lane) |
| + / − | ACC set speed 10–50 km/h (default 40) |
| C | Driver / chase camera |
| Backspace | Disengage, respawn, reset the AI session |
| P | Pause |

**URL options:**
- `?model=best`: use best.pt instead of COCO YOLO26s.
- `?ai=0`: no AI link.
- `?input=0`: ignore the keyboard (automated tests).
- `?q=low|med|high`: graphics quality.

---

## 1. Stage 3: detection evaluation (no retraining)

### Setup

- 200 frames rendered by the actual Three.js AI camera (960 × 540, 60° HFOV) on the stage-2 street.
- Ground truth comes from a flat-colour ID pass and is used **for scoring only**.
- Recall at IoU 0.5, precision at IoU 0.3.
- Vehicles are eligible if ≥ 12 px tall, ≤ 70 m away and ≥ 45 % visible.
- Signals are eligible if the lamp side faces the camera, the head is ≥ 10 px tall and ≤ 60 m away.
- GPU FP16, imgsz 640.
- Script: `scripts/threejs_feasibility_capture.py` + `avsim/eval/threejs_stage3_detection.py`.
- Results: `reports/threejs_stage3_detection.json`.

### Model comparison

"Signal recall (facing ≤ 45°)" counts only signal heads whose lamp face points within 45° of the camera.

| Model | conf | Precision | Vehicle recall | 0–20 / 20–40 / 40–70 m | Category accuracy | Signal recall | Signal recall (facing ≤ 45°) | Median latency |
|---|---|---|---|---|---|---|---|---|
| **YOLO26s COCO (default)** | **0.15** | 0.901 | **0.830** | 0.96 / 0.87 / 0.74 | 0.986 | **0.755** | **0.966** | 23 ms |
| YOLO26s COCO | 0.25 | 0.942 | 0.785 | 0.93 / 0.83 / 0.68 | 0.990 | 0.684 | 0.916 | 31 ms |
| best.pt (fine-tuned) | 0.15 | 0.773 | 0.316 | 0.67 / 0.36 / 0.12 | 0.995 | 0.002 | 0.004 | 21 ms |

### Per-type recall (COCO @ 0.15)

| Type | Recall |
|---|---|
| sedan | 0.965 |
| hatchback | 1.000 |
| SUV | 0.926 |
| pickup | 0.974 |
| truck | 0.933 |
| bus | 0.875 (class label correct 43 %; often "truck") |
| motorcycle | **0.517** |
| auto-rickshaw | **0.543** (labelled car, truck or bus) |

### Decision

COCO YOLO26s at conf 0.15 is the default. best.pt detects almost no signals and only about a third of the vehicles on this rendered street, so it remains available only through `?model=best`. Neither model was retrained.

### Signal-state classifier

The classifier (`avsim/perception/signal_state.py`) is separate from YOLO. It is an HSV lit-lamp count with a lamp-position prior. During stage 4 it was changed to count only the **central 50 % of the box width**. Before that, an ochre building façade behind a head was counted as a lit amber lamp, so a red head was read as yellow and a green one held the car at a green light.

Results on exact ground-truth boxes:

| Heads | Before (n) | Now | Red / yellow / green recall now | Unsafe "green" errors (before → now) |
|---|---|---|---|---|
| Facing within 45° | 0.916 (237) | **0.958** | 1.00 / 1.00 / 0.89 | 0 → 0 |
| All heads | 0.583 | 0.532 | — | 17 → 8 |

On all heads, most errors are now "unknown", which is handled conservatively. The remaining unsafe errors are oblique or overlapping heads; the planner ignores heads that do not belong to the ego approach.

---

## 2. Stages 4–5: live perception and autopilot

### Pipeline (one 20 Hz AI tick)

1. **Browser (`web/src/three/main.ts`, `sensors.ts`, `ailink.ts`):**
   - At one instant it renders the AI camera frame, scans the 720-ray LiDAR and snapshots the pose.
   - It reads back the frame, encodes it as JPEG and sends `[len][json][jpeg]` over `/ws/three`.
   - One packet is in flight at a time.
   - Vehicle physics are shared by manual and autopilot (`dynamics.ts`).
2. **Backend (`avsim/server/threejs_bridge.py`):**
   - **Perception:** decodes the frame and runs YOLO26s + ByteTrack in the existing perception worker (`PerceptionClient`). It waits up to 75 ms for the detections of *this* frame (frame-synchronised).
   - **Map:** `ThreeMap` (`avsim/sim/threejs_map.py`) is a MetaDrive-API replica of the Three.js lane graph, including the curved segments. It feeds the existing `LaneGeometry`.
   - **Fusion:** the existing `SceneFusion` runs on camera boxes plus the LiDAR scan. The LiDAR is restricted to the mapped carriageway (an HD-map ROI); the raw scan still feeds the safety net.
     - Traffic lights and signs are kept out of obstacle fusion; they go to the signal planner.
     - A "person" overlapping a two-wheeler, or lying inside a vehicle box, is treated as a rider or occupant.
   - **Sensor cross-check:** a camera-only object closer than 30 m with no LiDAR return near its monocular position is shown as unconfirmed ("~range (no LiDAR)", dashed) and is not used for ACC or AEB. A box cut off by the image edge is placed by its uncut edge, so a vehicle alongside is not put in the ego path.
   - **Signals:** `SignalPlanner` (`avsim/control/signal_planner.py`):
     - The map gives only the stop-line position and where this approach's heads stand. The **state comes from the camera**.
     - Red or yellow → stop if able; unknown → treated as not-green; green needs 3 of the last 4 frames.
   - **Control:** the existing `DecisionEngine` (lane following with pure pursuit, ACC, AEB, stop constraints). Three.js-only, opt-in parameters:
     - kinematic ACC cap;
     - path-aware LiDAR safety net for curves;
     - stop-profile lag allowance.
   - **Alerts:** the existing `SafetySupervisor` plus signal alerts.
   - **Manual mode:** the planner is not used. A kinematic path rollout is checked for **manual AEB assist**.
   - The reply carries the action, objects, alerts, signal, lane and timing.
3. **Browser display:**
   - **Overlay boxes:** anchored in 3D at the AI-camera pose of capture and re-projected every frame, so they do not lag behind the scene. Each label shows class, confidence, track ID, range, TTC and LEAD. Boxes are coloured by zone.
   - **AI camera window:** shows the **exact frame sent to YOLO** with its **raw** predictions.
   - **Other displays:** radar view, and path ribbon (cyan in autopilot, white in manual).
   - **Cockpit:** speedometer, steering wheel, power gauge, driving mode, ACC set speed and alert banner. All are driven by the actual vehicle and controller state.

### Safety behaviour

| Condition | Response |
|---|---|
| AI result > 300 ms old | No acceleration. Braking if needed for the last *perceived* stop line or lead vehicle, minus the distance driven since |
| AI result > 1 s old or link lost | Minimal-risk stop (≥ 3 m/s², more if the last perceived stop point needs it) |
| Brake or steering input during autopilot | Immediate disengage to MANUAL |
| Accelerator during autopilot | Override, except during AEB |
| Imminent collision in MANUAL | AEB assist brakes, then holds the car until the driver lifts off the accelerator |
| Collision | Disengage + banner |
| Detection and alerts | Active in both modes |

### Validation

- Script: `scripts/threejs_autopilot_eval.py`.
- Edge in new-headless mode, **GPU-rendered** (ANGLE D3D11, Quadro P4000), at 51–60 FPS. A covered or minimised headed window drops to about 1 FPS, which invalidated earlier runs. `--headed` shows the window.
- Ground truth (gaps, signal state, stop-line crossings) is logged **for scoring only**.
- Logs: `reports/threejs_stage45/*_log.json`. Final numbers: `results_final.jsonl`. Screenshots in the same folder.

| Scenario | Sim s | Distance | Mean / max km/h | Max lane offset | Min gap to vehicle ahead | Collisions | Stop-line crossings | AEB | Signal state agreement |
|---|---|---|---|---|---|---|---|---|---|
| Straight road, signals, no traffic | 42.6 | 295 m | 24.7 / 38.8 | 0.00 m | — | 0 | 2 × green | 0 | 0.93 |
| Stopped vehicle 75 m ahead | 37.1 | 65 m | 6.4 / 33.7 | 0.00 m | **6.05 m** (smooth ACC stop) | 0 | — | 0 | 0.99 |
| Moving traffic (110 vehicles) | 93.3 | 581 m | 22.5 / 38.6 | 0.09 m | 26.1 m | 0 | 3 × green | 0 | 0.97 |
| Curved circuit (R 60 m), no traffic | 62.8 | 574 m | 32.7 / 38.8 | 0.08 m | — | 0 | 2 × green, 1 × yellow at 38.8 km/h (could not stop comfortably) | 0 | 0.74 |
| Curved circuit with traffic | 62.7 | 450 m | 26.5 / 38.8 | 0.11 m | 27.1 m | 0 | 1 × green | 0 | 0.76 |
| Stale perception (AI paused 4 s) | 27.7 | 185 m | 25.2 / 38.7 | 0.00 m | — | 0 | 1 × green (after resuming) | 0 | 0.86 |
| Override (brake tap, re-engage, steer tap) | 32.6 | 198 m | 27.8 / 38.5 | — | — | 1 kerb (manual, see below) | 1 × green | 0 | 0.91 |
| Manual driver holding W toward the stopped car | 22.2 | 65 m | 53 km/h peak | — | **5.66 m** (AEB assist) | 0 | — | AEB assist | 0.92 |

Red-light crossings were 0 in every scenario.

**Notes:**
- **Override run:** the brake tap disengaged, Tab re-engaged, and the steering tap disengaged. After the steering tap the scripted "driver" gave no further input, and in MANUAL the car drifted into the kerb at 37 km/h. LANE_DEPARTURE alerts fired, but there is no manual lane-keeping assist (by design: the driver is in control).
- **Stale run:** before the watchdog fix, the fixed −0.3 brake overshot a line perceived 31 m ahead and crossed on red at 3.4 km/h. With the fix it stopped before the line.
- **Signal agreement:** this is per reply, camera state vs ground truth on the approach. Most disagreement is safe: red read as yellow, green read as unknown or yellow, and 1–2 frames of lag at transitions. Over the final runs, 7 of about 2,350 samples were "green" while ground truth was not. All 7 were ground-truth yellow, 1–2 consecutive samples at a green→yellow change, and none led to a red crossing.

### Performance (final runs)

| Item | Value |
|---|---|
| Browser | 51–60 FPS, frame CPU about 9 ms |
| AI-frame readback | 16–22 ms |
| JPEG encode | 22–58 ms |
| LiDAR scan | 3–6 ms |
| YOLO throughput | 8.6–15 FPS (inference 33–52 ms on the shared GPU while the browser renders) |
| Round trip | median 49–63 ms, p95 72–102 ms |
| Fusion + decision | about 3 ms (two hot loops vectorised, identical results; map ROI) |

---

## 3. Remaining limitations

1. **YOLO runs at 9–15 FPS, not 20.** The GPU is shared with the WebGL renderer. The tick sends at 20 Hz and skips frames while one is in flight.
2. **Two-wheelers and auto-rickshaws** are detected at about 52–54 % overall, and poorly beyond 20 m. A motorcycle whose rider is detected as "person" raises PEDESTRIAN alerts and the cautious VRU response; from behind the sensors cannot tell the two apart.
3. **Signal transitions** are perceived 1–2 frames late. Oblique and overlapping heads are often "unknown"; the planner stops for unknown, which is conservative and costs some progress.
4. **The autopilot follows its lane and the circuit only.** It makes no lane changes or turns at intersections, and does not route.
5. **No pedestrians** in the Three.js traffic yet, so pedestrian AEB is not exercised here (it was in MetaDrive).
6. **The LiDAR ROI assumes an HD map** (static road layout). Objects off the carriageway are ignored by fusion; the raw-scan safety net still covers the path.
7. **Monocular range** for camera-only objects is approximate. Objects without LiDAR support within 30 m are not acted on (but are displayed).
8. **Manual mode has no lane-keeping assist.**
9. **Pre-existing test failure:** `tests/test_phase4_scenarios.py::test_scenario_actors_are_physical` also fails on a clean HEAD worktree (MetaDrive LiDAR; unrelated to this work).
10. **The dense-traffic limitation of the MetaDrive version is unchanged.** These graphics do not resolve it.
11. **Virtual simulation prototype only.** Not a real-world vehicle control system.

## 4. Files

| Area | Files |
|---|---|
| Browser | `web/src/three/main.ts` (AI tick, modes, watchdog, overrides, cockpit/alerts, scenarios, eval log); `web/src/three/ailink.ts` (new: WebSocket link, overlay, AI window, radar); `web/src/three/street.ts` (curved circuit, lane graph, map export); `web/src/three/traffic.ts` (lane successors, curves); `web/three.html` |
| Backend (new) | `avsim/server/threejs_bridge.py`; `avsim/sim/threejs_map.py`; `avsim/control/signal_planner.py`; `avsim/perception/signal_state.py`; `avsim/eval/threejs_stage3_detection.py` |
| Backend (changed) | `avsim/server/app.py` (`/ws/three`); `avsim/control/decision.py` (opt-in parameters, defaults keep MetaDrive behaviour); `avsim/fusion/path.py` and `avsim/fusion/tracking.py` (vectorised, same results); `avsim/perception/class_map.py` (COCO bus/train/person/traffic light/stop sign) |
| Tests and tools | `tests/test_threejs_map.py` (9 tests); `scripts/threejs_autopilot_eval.py`; `scripts/threejs_feasibility_capture.py` |
