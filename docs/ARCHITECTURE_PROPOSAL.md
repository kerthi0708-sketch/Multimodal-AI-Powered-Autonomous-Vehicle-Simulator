# AI Autonomous Driving Simulator: Analysis & Architecture Proposal

**Status:** Analysis complete. Awaiting architecture approval before implementation.
**Date:** 2026-12-16
**Scope:** Virtual simulation prototype only. Not a real-world vehicle control system.

Every number in this document was **measured on this machine** using the actual MetaDrive simulator and the actual `best.pt` model. The scripts and sample frames are in [docs/feasibility/](feasibility/).

---

## 1. Executive summary

| Question | Answer |
|---|---|
| Native MetaDrive window or browser UI? | **Browser UI (React) + FastAPI/WebSocket, with MetaDrive rendering offscreen.** On this machine offscreen rendering runs about 2× faster than MetaDrive's native window (24–27 FPS vs 10–16 FPS), and frame readback drops from 30–70 ms to 2.5 ms. |
| Can the GPU run simulation + YOLO together? | **Yes.** Measured concurrently: simulation at 27 FPS (960×540 camera, real-time) and YOLO26s FP16 + ByteTrack at 28.5 FPS. Total VRAM used: 1.8 GB of 8 GB. |
| PyTorch/CUDA on driver 516.94 (CUDA 11.7)? | **Works with `torch 2.7.1+cu118`** (verified: `cuda.is_available() == True`, sm_61 included). CUDA 12.x wheels will **not** run on this driver. |
| Python version | **3.11** (installed). MetaDrive 0.4.3 requires Python < 3.12. |
| Existing Python 3.10 environment | **Broken; do not use.** It has CPU-only torch, two conflicting OpenCV packages and a NumPy ABI error. Use a new isolated venv. |
| Can the existing model be reused? | **Yes, without retraining.** Box localisation on MetaDrive frames is good, but **class labels suffer a domain gap**: sedans/SUVs are labelled `auto_rickshaw`/`tempo`. This is handled in the architecture (§6.3). |
| What survives from Colab? | Only the **perception layer** (model + `perception_engine.py`). **None of the MetaDrive, LiDAR, ACC, AEB, lane-following or integrated-controller code is in the backups**, so it must be reconstructed (§3.2). |

---

## 2. Inventory of available assets

### 2.1 Files inspected

| Source | Contents | Notes |
|---|---|---|
| `Downloads/best.pt` | YOLO26s weights, 20.3 MB | MD5 `db2a178c…` is **identical** to `AutonomousVehicle_Perception_V1.zip/models/best.pt` |
| `AutonomousVehicle_Perception_V1.zip` | `perception/perception_engine.py`, `test_video.py`, `requirements.txt`, `evaluation/*.json`, `models/best.pt` | Perception-only package (video-based) |
| `YOLO26_Full_Training_Backup.zip` (688 MB) | Full training run: `args.yaml`, `results.csv`, plots, `best.pt`, `last.pt`, `epoch{0..30}.pt` | Final training run |
| `Downloads/YOLO26_Training_Backup(.zip)` | Earlier short run (`best.pt` 20.32 MB, different hash) | Superseded; ignore |
| `Desktop/SK/AutonomousVehicle` | Empty before this analysis | Target project folder |

### 2.2 Trained model facts (from checkpoint and `results.csv`)

- **Architecture:** YOLO26s, Ultralytics **8.4.239**, fine-tuned from `yolo26s.pt`
- **Dataset:** `IndianRoads_Clean` (IDD-style), 640 px, batch 16, AMP
- **Classes (10):** `car, motorcycle, pedestrian, auto_rickshaw, truck, bicycle, tempo, animal, traffic_signal, traffic_sign`
- **Training:** 50 epochs planned, early-stopped at epoch 31 (patience 15). The best epoch was **16**, with **mAP50 = 0.634 and mAP50-95 = 0.262** (validation). The peak mAP50 was 0.649 at epoch 19.
- **Previous benchmark (Colab, Tesla T4, FP16):** 14.95 FPS pipeline, 42 ms mean latency on dashcam video (with `result.plot()` drawing).

### 2.3 Existing source code review

`perception_engine.py` (`OptimizedPerception`):
- ✅ Reusable core: `YOLO.track(persist=True, tracker="bytetrack.yaml")`, automatic GPU/CPU selection, FP16 on GPU, structured output (class, track_id, confidence, bbox).
- ⚠️ To refactor:
  - `result.plot()` costs CPU time; overlays should be drawn in the UI or recorder instead.
  - The `LEFT/CENTER/RIGHT` position uses image thirds, which is not lane-aware. It will be replaced by lane/path assignment.
  - Hard-coded `conf`/`imgsz`.
  - No tracker reset on scenario reset, no warm-up, no timing.
- ⚠️ `half=` now triggers a deprecation warning in Ultralytics 8.4.239. It still works, but the code should move to the new argument.

`test_video.py`: keep it as a **perception regression test** on real dashcam video.

---

## 3. Component reuse matrix

### 3.1 Reuse as-is or with light refactoring

| Component | Action |
|---|---|
| `best.pt` (YOLO26s) | Reuse unchanged; copy to `models/` with hash recorded in a model card |
| `OptimizedPerception` | Refactor into a perception worker (structured output, configurable thresholds, warm-up, tracker reset, timing) |
| ByteTrack config | Reuse the Ultralytics `bytetrack.yaml`; tune `track_buffer` for 25 Hz |
| `test_video.py` | Keep as a real-video regression test |
| Evaluation JSONs, training plots | Keep as baseline documentation |

### 3.2 Missing Colab components to reconstruct

These were described as working in Colab, but **no source exists in any backup or on this machine**:

| Missing component | Reconstruction approach | Acceptance criterion |
|---|---|---|
| MetaDrive environment + RGB camera setup | Rewrite for the offscreen, persistent-camera pipeline (§5.4) | 25 Hz at 960×540 |
| LiDAR distance measurement | MetaDrive `Lidar` sensor; use **beam ranges only**, never its ground-truth object references | Range error vs ground truth < 0.5 m |
| Adaptive Cruise Control | Constant-time-gap policy + speed-limit and curvature speed caps | Stable following, no oscillation |
| Emergency braking | TTC-staged AEB (warning → partial → full brake) using fused tracks | 0 collisions in AEB scenarios |
| Automatic steering / lane following | Stanley or PID on cross-track and heading error with speed-scheduled gains | **Mean lateral error ≤ 0.05 m, max ≤ 0.4 m** (Colab: 0.043 / 0.365 m) |
| Integrated AD controller + evaluation script | Decision engine state machine (§6.5) + automated scenario test harness | **Destination reached, 0 collisions, with traffic** |

> **If the Colab notebooks (`.ipynb`) still exist in Google Drive, please download them.** Reusing the tuned controller gains will be faster and more faithful than re-deriving them. If not, the components above will be rebuilt and re-validated against the Colab metrics.

### 3.3 New components

Simulation server process · shared-memory frame transport · perception worker · camera model · camera–LiDAR fusion · track filter with TTC · lane/path assignment · decision engine · safety supervisor (alerts) · input handling (keyboard/gamepad) · scenario manager (pedestrians, cut-ins, obstacles) · configuration system · FastAPI gateway + WebSocket protocol · React game UI · recorder · evaluation harness · launcher scripts · tests.

---

## 4. Dependency & hardware compatibility report

### 4.1 Hardware (measured)

| Item | Value | Implication |
|---|---|---|
| CPU | Intel Xeon W-2123, 4 cores / 8 threads, 3.6 GHz | CPU is the tightest resource: physics, IDM traffic, JPEG encoding and YOLO pre/post-processing share 4 cores |
| RAM | 15.7 GB | Sufficient (estimated app footprint about 4–5 GB) |
| GPU | Quadro P4000, 8 GB, **Pascal sm_61** | Supported by the cu118 PyTorch build |
| Driver | **516.94** (max CUDA 11.7), OpenGL 4.6 | Restricts PyTorch to CUDA 11.x wheels |
| Panda3D GL renderer | `Quadro P4000/PCIe/SSE2`, NVIDIA GL 4.6 | Rendering runs on the GPU (verified) |
| OS | Windows 11 Pro | `spawn` multiprocessing; Panda3D and torch are each imported in only one process |

### 4.2 Python environments found

| Interpreter | State | Use? |
|---|---|---|
| 3.10.11 | torch **2.3.0+cpu**, torchaudio 2.7.1+cu118 (mismatched), ultralytics 8.4.90, **opencv-contrib 4.8 and opencv-headless 4.9 both installed**; `import cv2` fails with *numpy.core.multiarray failed to import* | ❌ Broken |
| 3.11.9 | Clean (fastapi, uvicorn, numpy only) | ✅ **Base for project venv** |
| 3.12 (uv) / 3.14.3 | Present | ❌ MetaDrive requires < 3.12 |
| Node 24.13.1 / npm 11.8.0 / uv 0.13.8 / git 2.53 | Present | ✅ Front-end and env tooling are available |

### 4.3 Verified package set (isolated test venv, Python 3.11.9)

| Package | Version | Status |
|---|---|---|
| torch / torchvision | **2.7.1+cu118 / 0.22.1+cu118** | ✅ CUDA available on driver 516.94; arch list includes `sm_61` |
| ultralytics | **8.4.239** (matches checkpoint) | ✅ Loads `best.pt`, `track()` with ByteTrack works |
| lap | 0.5.14 | ✅ ByteTrack dependency |
| metadrive-simulator | **0.4.3** (latest; Python < 3.12) | ✅ Offscreen and onscreen rendering, LiDAR, IDM traffic, chase cam |
| panda3d / panda3d-gltf / simplepbr | 1.10.13 / 0.13 / 0.13.1 | ✅ Pinned by MetaDrive |
| gymnasium | 1.4.0 | ✅ |
| numpy | 2.4.6 | ✅ Worked in all tests. ⚠️ MetaDrive 0.4.3 was developed against NumPy 1.x, so untested code paths are a risk. Phase 0 runs a wider smoke test, with fallback to `numpy 1.26.4` |
| opencv-python | 5.1.0.95 | ✅ |
| fastapi / uvicorn / websockets | to be installed (latest) | Already working on 3.11 system install |
| MetaDrive assets | 168 MB, auto-downloaded once | ✅ Present in test venv |

### 4.4 CUDA compatibility notes

- **`cu118` is the right choice for the current driver.** 2.7.1 is the last PyTorch release published with cu118 wheels. It relies on CUDA minor-version compatibility, which worked in testing.
- CUDA 12.x wheels (`cu121`+) require driver ≥ 527.41 on Windows and will **not** run now.
- Recent PyTorch **CUDA 12.8+ builds no longer include Pascal (sm_6x) kernels**. If the driver is ever upgraded, use a `cu126` build, not `cu128`/`cu129`.
- **Optional, not required:** updating the NVIDIA driver to the R580 branch (the last branch with full Pascal support) would allow `cu126` builds. Not needed for this project.
- TensorRT is not recommended (limited Pascal benefit, extra complexity). For CPU-only machines, ONNX Runtime/OpenVINO export is an **optional** later optimisation.

### 4.5 Performance measurements (this machine)

**YOLO26s + ByteTrack (`track()`; median wall time; the GPU is also driving the desktop):**

| Device | Precision | imgsz | Inference | Wall time | FPS |
|---|---|---|---|---|---|
| GPU | FP16 | 640 | 20.8 ms | 24.7 ms | **40** |
| GPU | FP32 | 640 | 44.4 ms | 51.7 ms | 19 |
| CPU | FP32 | 640 | 172 ms | 284 ms | 3.5 |
| CPU | FP32 | 480 | 121 ms | 126 ms | 7.9 |
| **GPU FP16, concurrent with simulation** | FP16 | 640 | – | – | **28.5** |

VRAM: about 220 MB for the model (FP16). First calls are slow while GPU clocks ramp up, so warm-up is required.

**MetaDrive rendering (map `SCS`, traffic density 0.15, control step 0.04 s = 25 Hz):**

| Configuration | Steps/s | Real-time factor | Readback |
|---|---|---|---|
| Physics only (no rendering) | 57 | 2.3× | – |
| Native window 1280×720, default MSAA 16× | 9.8–10.9 | 0.39–0.44× | – |
| Native window, MSAA off | 15.9 | 0.64× | – |
| Native window + 640×360 camera grab | 6–11 | 0.24–0.42× | **30–70 ms** (stalls) |
| MetaDrive default `perceive()` grab (offscreen) | 15 | 0.60× | renders an **extra full frame** per grab |
| **Offscreen, persistent ego camera 960×540** | **24–27** | **≈1.0×** | **2.5 ms** |
| Offscreen, 2 cameras 960×540 (driver + chase) | 21 | 0.82× | – |
| **Offscreen 960×540 + YOLO concurrently** | **27** (sim) / **28.5** (YOLO) | ≈1.0× | – |

Key technical findings:
1. MetaDrive's `camera.perceive(new_parent_node=…)` runs `taskMgr.step()`, which **renders a full extra frame on every grab**. Mounting the camera once with `track()` and reading the buffer after the normal frame removes this cost.
2. MetaDrive enables **16× MSAA** in its PBR pipeline plus 8× window multisampling, which is very costly on Pascal. Use 0–4×.
3. Reading pixels back from an onscreen window stalls on this GPU/driver. Offscreen buffers do not.

### 4.6 Domain-gap finding (model on MetaDrive frames)

On real MetaDrive frames the model localises vehicles correctly, but **class labels are wrong**: MetaDrive sedans and SUVs were labelled `auto_rickshaw` (0.48–0.66), `tempo` (0.53) and `motorcycle` (0.36). See `feasibility/sim_frame_yolo_detections.png`. The cause is the domain shift from real Indian road photos to synthetic rendering, with MetaDrive's vehicle models absent from the training data.

Handling without retraining (§6.3):
- Raw model output (class, confidence, ID) is **shown unchanged** on the overlay, as required.
- For decisions, raw classes are mapped to functional categories (`VEHICLE`, `VRU`, `TRAFFIC_CONTROL`). A misclassified car is still a vehicle, so the decision engine is unaffected.
- **LiDAR redundancy:** obstacles in the path that LiDAR sees but the camera misses are treated as "unclassified obstacles". This also covers cones and barriers, which are not model classes.
- Phase 2 **quantifies** detection recall and precision on MetaDrive by projecting simulator ground-truth boxes into the camera. This is for evaluation only; ground truth never feeds the controller.
- **Optional later (requires your approval):** fine-tune on auto-labelled MetaDrive frames. Not part of this plan, since retraining is out of scope.

---

## 5. Architecture

### 5.1 Decision: browser UI with offscreen simulation

| Criterion | Native MetaDrive window | **Browser (React + FastAPI/WS)** |
|---|---|---|
| Measured frame rate | 10–16 FPS | **24–27 FPS** |
| Camera readback for YOLO | 30–70 ms stalls | **2.5 ms** |
| Premium HUD (gauges, steering wheel, alerts, minimap) | Panda3D DirectGUI; laborious and limited | SVG/Canvas/CSS; full design freedom |
| Detection overlay quality | Drawn into texture at camera resolution | Drawn as a vector overlay synced by `frame_id`; crisp at any size |
| Keyboard/gamepad | Panda3D events (window focus required) | DOM keyboard + **Gamepad API** |
| Added latency | – | about 8–12 ms (JPEG encode, localhost WS, decode) |
| Recording | Screen capture | Server-side composited MP4 + telemetry |

A **native debug viewer** (OpenCV window on the same frame stream) will exist for development and headless troubleshooting. It is not the product UI.

### 5.2 Process model

```
 ┌──────────────────────────── Browser (React + TypeScript) ───────────────────────────┐
 │  Viewport <canvas> (JPEG frames) · overlay layer (boxes/path) · HUD (SVG) · minimap │
 │  Keyboard / Gamepad ──► input @60 Hz         ◄── frames (binary) + state (JSON)     │
 └──────────────────────────────────────────────▲──────────────────┬──────────────────┘
                                                │ WebSocket        │ REST (scenarios,
                                                │ (localhost)      │ config, recordings)
 ┌──────────────────────── P0: Gateway (FastAPI + uvicorn) ───────┴──────────────────┐
 │  session control · JPEG encode (turbo) · WS fan-out · spawns/monitors P1–P3       │
 └───────▲────────────────────────────▲──────────────────────────────▲───────────────┘
         │ control/telemetry queue    │ detections queue             │ frames+state
 ┌───────┴──────────────────────┐ ┌───┴───────────────────────┐ ┌────┴──────────────────┐
 │ P1: Simulation (CPU + GL)    │ │ P2: Perception (GPU/CPU)  │ │ P3: Recorder (on      │
 │ MetaDrive offscreen 25 Hz    │ │ YOLO26s FP16 + ByteTrack  │ │ demand)               │
 │ cameras (FPV, chase)         │ │ class → category mapping  │ │ annotated MP4 + raw   │
 │ LiDAR · lane geometry        │ │ latency/frame_id stamps   │ │ telemetry.jsonl       │
 │ fusion · decision engine     │ └───▲───────────────────────┘ │ events.csv · manifest │
 │ safety supervisor · input    │     │                         └────▲──────────────────┘
 └──────────┬───────────────────┘     │                              │
            └──► Shared-memory ring buffer (4 × 960×540×3 frames) ───┘
```

- **P1 Simulation** owns everything that must be synchronous with physics: ego state, LiDAR, lane geometry, fusion, decision engine and safety supervisor. It consumes the **latest** perception result, stamped with `frame_id`.
- **P2 Perception** is the only process that imports torch. It reads frames from shared memory and returns detections. GPU FP16 by default; CPU fallback at imgsz 480.
- **P0 Gateway** encodes and streams frames and is the only process with network I/O.
- **P3 Recorder** is spawned only while recording, so it costs nothing otherwise.
- Shared memory (`multiprocessing.shared_memory`) avoids pickling 1.5 MB frames. Small messages use `multiprocessing` queues.

### 5.3 Timing and synchronisation

- **Control rate:** 25 Hz (`physics_world_step_size` 0.02 s × `decision_repeat` 2). The loop is paced to wall-clock time. If a frame overruns, the simulation slows rather than skipping physics, and the HUD shows the real-time factor.
- **Perception latency:** the frame is captured at *t*; its detections arrive at about *t* + 35–45 ms, usually before the next control step. The decision engine uses the newest result and compensates for its age with the track filter's prediction.
- **Staleness guard:** if perception results are older than 200 ms, autopilot enters a degraded mode (LiDAR-only, reduced speed) and warns the driver. After 1 s it performs a minimal-risk stop.
- **The AEB path uses synchronous LiDAR**, so emergency braking never waits for the camera.

### 5.4 Simulation layer (P1)

- `MetaDriveEnv` subclass with a **state-only observation** (prevents MetaDrive's image pipeline from rendering extra frames). Cameras are read directly.
- **Cameras:**
  - FPV driver camera, 960×540, mounted once with `track()`, feeding both perception and the first-person view.
  - Chase camera, rendered **only** while third-person view is active.
- Render settings: MSAA 0–4× (patched from MetaDrive's 16×), no logo, no MetaDrive interface panels.
- **LiDAR:** 240 beams, 50 m. Only ranges and bearings are used.
- **Lane geometry:** MetaDrive map lanes (current and adjacent reference lanes, width, curvature, lateral offset). This is treated as an *HD-map + localisation* input, which is legitimate for a simulator, and is shown as such in the UI.
- **Actions:** MetaDrive `[steer, throttle_brake] ∈ [-1, 1]²`. The HUD shows accelerator (`max(a, 0)`) and brake (`max(-a, 0)`) separately.

### 5.5 Configuration and scenarios

Pydantic settings + YAML presets:
- **Roads:** procedural block strings (`S` straight, `C` curve, `X` intersection, `O` roundabout, `T` T-junction, `r/R` ramps) or random N blocks; lanes per road; lane width; seed.
- **Traffic:** density 0–0.5, mode (respawn/trigger/hybrid), accident probability (static broken-down cars and cones).
- **Speed limits:** global and per-scenario, shown as a road-sign on the HUD and used by ACC.
- **Scenario presets:** Highway cruise · Stop-and-go traffic · Cut-in · Pedestrian crossing (custom manager using MetaDrive's `Pedestrian` object) · Static obstacle in lane · Curvy mountain road · Free drive.
- Fixed seeds for reproducibility; every recording stores its full configuration.

---

## 6. Perception, fusion and decision engine

### 6.1 Perception worker (P2)

`YOLO.track(persist=True, tracker=bytetrack)` on the FPV frame. Each detection carries `{frame_id, track_id, raw_class, confidence, bbox, category}`. The tracker resets on scenario reset. Per-frame latency and FPS are reported to the HUD.

### 6.2 Camera model

The camera's intrinsics come from the Panda3D lens (FOV, resolution) and its extrinsics from the mount pose. This allows:
- **Pixel → bearing** (for LiDAR association)
- **Ground-plane back-projection** of a box's bottom-centre into ego coordinates (monocular range)
- **World → pixel** projection of lane lines and the planned path, for the "path carpet" overlay on the live camera view

### 6.3 Class → category mapping

| Category | Model classes | Use |
|---|---|---|
| `VEHICLE` | car, truck, auto_rickshaw, tempo | ACC lead selection, FCW |
| `VRU` | pedestrian, bicycle, motorcycle, animal | Larger safety margins, pedestrian alert |
| `TRAFFIC_CONTROL` | traffic_signal, traffic_sign | Displayed; future use |
| `UNCLASSIFIED` | LiDAR cluster with no matched detection | Treated as a hazard when in path |

`motorcycle` is placed in `VRU` on purpose: the safer interpretation wins when the model is uncertain.

### 6.4 Camera–LiDAR fusion and path assignment

1. **Association:** for each detection, compute its bearing interval from the box's horizontal extent. Select LiDAR beams inside that interval and take a robust minimum (10th percentile) as the **LiDAR range**.
2. **Gating:** accept the LiDAR range if it agrees with the monocular ground-plane estimate (within ±30% or 3 m). Otherwise use the monocular estimate and mark it low-confidence.
3. **Track filter:** a per-`track_id` constant-velocity Kalman filter on (longitudinal, lateral) gives **range rate and TTC**.
4. **LiDAR-only clusters:** clusters inside the driving corridor with no camera match become `UNCLASSIFIED` obstacles.
5. **Lane/path assignment:** convert each fused object to lane coordinates (s, d) using the map lanes and assign it to:
   - `IN_PATH`: inside the predicted-path corridor (half vehicle width + 0.3 m margin) → red
   - `EGO_LANE`: in the ego lane but outside the corridor → amber
   - `ADJACENT_L` / `ADJACENT_R` → cyan
   - `OTHER` → grey

   The **predicted path** is the planned reference path in autopilot, or a kinematic bicycle-model rollout of the current steering and speed over 3 s in manual mode. A **cut-in flag** is raised when an adjacent object's lateral velocity points into the ego corridor.

### 6.5 Decision engine (autopilot)

```
           ┌──────── driver brake / steer override ────────┐
           ▼                                               │
 MANUAL ──(engage)──► AP_CRUISE ◄──► AP_FOLLOW ──► AP_STOP_HOLD
   ▲                     │  ▲            │
   │                     ▼  │            ▼
   └──(disengage)──── AP_DEGRADED     AEB_ACTIVE ──(clear)──► previous state
                     (stale perception → minimal-risk stop)
```

- **Lateral:** Stanley/PID lane-centre tracking, speed-scheduled gains, steering rate limit.
- **Longitudinal (ACC):**
  - Target speed = min(set speed, speed limit, curvature limit √(a_lat,max / κ)).
  - Following: gap = d₀ + T·v (T selectable 1.0/1.5/2.0 s), PI control on gap and relative speed.
- **AEB:** TTC-staged response on `IN_PATH` objects:
  - FCW warning at TTC < 2.5 s
  - 40% brake at TTC < 1.6 s
  - full brake at TTC < 0.9 s or range < 4 m
  - VRU thresholds are about 30% more conservative.
- **Driver override:** any brake key disengages autopilot. Steering input above a threshold disengages lateral control. Switching is **bumpless** (controller integrators are initialised from the current state).
- **Safety supervisor (both modes):** FCW, pedestrian warning, collision-risk and lane-departure warning (suppressed while indicator keys Q/E are active). AEB is optional in manual mode (setting: *Driver-assist AEB: on/off*).

### 6.6 What ground truth may and may not be used for

| Allowed | Not allowed |
|---|---|
| Evaluation metrics (collisions, lateral error, detection recall/precision, range error) | Feeding object positions or classes to the controller |
| Map/lane geometry (HD-map assumption) | Drawing boxes the model did not produce |
| Ego state (speed, pose: localisation assumption) | Synthesised telemetry |

An optional *validation layer* (ground-truth boxes as thin outlines) may be toggled for debugging only. It is clearly labelled and off by default.

---

## 7. UI design plan

### 7.1 Principles

- The **live viewport is full-bleed**; HUD elements float at the edges on dark translucent "glass" panels.
- **Every pixel in the viewport is real simulator output**; every box comes from live YOLO; every gauge reads live vehicle state. The app has no mock data path, and the UI is developed against the live backend.
- Minimal clutter: alerts appear only when relevant. A HUD density toggle (`H`) switches between full, minimal and off.

### 7.2 Driving screen layout (16:9)

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ ● AUTOPILOT  ACTIVE        ┌─────────────────────────────────┐    YOLO26s · GPU FP16 │
│ Highway Cruise · 03:42     │ ⚠  PEDESTRIAN AHEAD  ·  18 m    │    28 FPS · 36 ms     │
│ RT 1.00×                   └─────────────────────────────────┘    ● REC 01:12        │
│                                                                                      │
│                    ┌──────────────┐                                  ┌─────────┐     │
│                    │ car 0.82 #14 │  ← red: IN PATH, 23 m, TTC 4.1s  │ minimap │     │
│                    └──────────────┘                                  │  lanes  │     │
│      ┌──────────────┐                     ┌────────────┐             │ objects │     │
│      │ auto 0.66 #9 │ ← cyan: adjacent    │ ped 0.71 #3│ ← amber     │ LiDAR   │     │
│      └──────────────┘                     └────────────┘             └─────────┘     │
│               ░░░░░░░ predicted path / lane carpet (projected) ░░░░░░░               │
│                                                                                      │
│   ╭──────╮                      ╭───────────────╮                     ▮▮   ▮▮        │
│   │  ⊕   │  -4.2°            ╭──┤    72 km/h    ├──╮  [60]  ▮▮▮ gap    ▮▮   ▮▮        │
│   │ wheel│                   │  │   set  80     │  │ limit  🚗 23 m    ACC  BRK        │
│   ╰──────╯                   ╰──┴───────────────┴──╯                  32%   0%        │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

| Zone | Element |
|---|---|
| Top-left | Mode badge (MANUAL / AUTOPILOT: STANDBY · ACTIVE · OVERRIDE · DEGRADED · AEB), scenario, sim clock, real-time factor |
| Top-centre | Alert stack by priority: **COLLISION RISK** (red, pulsing, chime) › **PEDESTRIAN AHEAD** › **FORWARD VEHICLE** (gap, TTC) › **LANE DEPARTURE** (side arrow) |
| Top-right | Perception status (model, device, FPS, latency, active tracks), REC indicator |
| Viewport | Boxes coloured by path assignment, labelled `class conf #id`, with range/TTC for in-path objects; projected lane carpet and predicted path (blue = autopilot plan, white = manual rollout) |
| Right edge | Bird's-eye minimap: lanes from the map, **fused** objects coloured by assignment, faint LiDAR returns |
| Bottom-left | Steering wheel graphic rotating with the **actual** steering command, with the angle in degrees |
| Bottom-centre | Speedometer (arc + digital), set speed, speed-limit sign, ACC gap bars, lead-vehicle distance |
| Bottom-right | Accelerator (green) and brake (red) bars showing the commanded values |
| Third-person view | Chase camera as the main view; **AI camera picture-in-picture** (FPV with boxes) in the top-right |

### 7.3 Game flow screens

1. **Start screen:** scenario cards; road, traffic density, speed limit, seed, camera, inference device, record toggle; "START DRIVE".
2. **Driving screen** (above).
3. **Pause menu (`Esc`):** resume, restart scenario, change settings (applied on restart), controls help, end drive.
4. **Drive summary:** distance, duration, autopilot share, alerts, min TTC, max lateral error, collisions, link to recording.
5. **Recordings library:** play back the MP4s and download telemetry.

### 7.4 Controls

| Key | Action | Key | Action |
|---|---|---|---|
| `W` / `↑` | Throttle (ramped) | `Tab` | Engage/disengage autopilot |
| `S` / `↓` | Brake (also overrides autopilot) | `+` / `-` | Autopilot set speed |
| `A` `D` / `←` `→` | Steer (rate-limited, self-centring) | `G` | ACC time-gap setting |
| `Space` | Full brake | `C` | Cycle camera (FPV / chase / hood) |
| `Q` / `E` | Left / right indicator | `R` | Start/stop recording |
| `H` | HUD density | `Esc` | Pause menu |
| `Backspace` | Restart scenario | `F1` | Help overlay |

Gamepad support (Gamepad API): analogue steering and pedals.

### 7.5 Visual language

- **Colours:**
  - background `#0B0D10`; glass panels `rgba(14,17,22,0.62)` with backdrop blur
  - text `#E8ECF1` / secondary `#8A94A3`
  - autopilot accent `#3DD6F5`; OK/throttle `#3BD17A`; warning `#FFB020`; critical/brake `#FF3B3B`
- **Typography:** *Inter* (UI, tabular figures) + *Barlow Condensed* (large numerals: speed, distances).
- **Motion:** 150–200 ms transitions; gauges interpolate at display refresh rate between 25 Hz updates; critical alerts pulse at 2 Hz.
- **Technology:**
  - React 19 + TypeScript + Vite; Zustand state.
  - Video through `createImageBitmap` onto `<canvas>`.
  - Overlay canvas redrawn **per `frame_id`**, so boxes never drift from the image.
  - Gauges update through refs/`requestAnimationFrame` instead of React re-renders.

### 7.6 WebSocket protocol (summary)

| Direction | Message |
|---|---|
| Server → client (binary) | `[header: frame_id, sim_time, view] + JPEG` |
| Server → client (JSON, per frame) | `state`: ego telemetry, controls, mode, detections, fused tracks with assignment/range/TTC, alerts, perception stats, path polyline (image + BEV) |
| Server → client (on reset) | `scene`: lane polylines for the minimap, scenario metadata, speed limits |
| Client → server | `input` (axes and buttons, 60 Hz or on change) · `cmd` (engage, camera, set speed, gap, record, restart, pause) |
| REST | `GET /api/scenarios` · `POST /api/session` · `GET /api/recordings` · `GET /api/recordings/{id}/…` · `GET /api/health` |

---

## 8. Recording

Each session is saved to `recordings/<timestamp>_<scenario>/`:

| File | Content |
|---|---|
| `annotated.mp4` | Real simulator frames + YOLO boxes, IDs, confidence, path colouring + compact telemetry strip (speed, pedals, steering, mode, alerts) |
| `raw.mp4` (optional) | Camera frames without overlays |
| `telemetry.jsonl` | One line per control step: time, frame_id, mode/state, speed, accel, brake, steer, lateral error, ACC target, lead gap/TTC, alerts, detections + fused tracks |
| `events.csv` | Mode changes, overrides, AEB activations, alerts, collisions |
| `manifest.json` | Full configuration, seed, model hash, package versions, machine info, summary metrics |

Encoding runs in the recorder process using ffmpeg (`imageio-ffmpeg`). **P4000 NVENC (`h264_nvenc`)** is preferred to keep the 4-core CPU free, with fallback to `libx264 ultrafast`. NVENC support with driver 516.94 will be verified in Phase 8.

---

## 9. Proposed project structure

```
AutonomousVehicle/
├─ pyproject.toml, uv.lock          # pinned, verified versions (§4.3)
├─ models/best.pt, model_card.json
├─ avsim/
│  ├─ config/        settings.py, scenarios/*.yaml
│  ├─ sim/           env.py, cameras.py, lidar.py, lanes.py, scenario_managers.py, input.py, loop.py
│  ├─ perception/    perception_engine.py (refactored), class_map.py, worker.py
│  ├─ fusion/        camera_model.py, lidar_assoc.py, track_filter.py, path_assignment.py
│  ├─ control/       lateral.py, acc.py, aeb.py, decision_engine.py, supervisor.py
│  ├─ ipc/           shm_ring.py, messages.py
│  ├─ server/        app.py, ws.py, session.py, encoder.py
│  ├─ recording/     recorder.py, overlay.py
│  └─ eval/          scenario_runner.py, gt_detection_eval.py, benchmarks.py
├─ web/              Vite + React + TS (screens/, hud/, viewport/, protocol/)
├─ scripts/          check_env.py, dev.ps1, run.bat, debug_viewer.py
├─ tests/            unit (fusion, controllers, protocol) + scenario regression
└─ docs/             this proposal, feasibility/
```

---

## 10. Phased implementation roadmap

Each phase ends with a demonstrable, measured result.

| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Environment & baseline** | Project skeleton; `uv` venv on Python 3.11 with verified pins; model card; `check_env.py` (CUDA, GL renderer, MetaDrive offscreen, model inference); wider MetaDrive smoke test under NumPy 2 | `check_env.py` passes; benchmarks reproduce §4.5 |
| **1. Simulation core** | Env wrapper, 25 Hz paced loop, persistent FPV + chase cameras, MSAA patch, LiDAR, lane geometry API, keyboard input via native debug viewer | Manual driving at ≥ 24 FPS, 960×540, real time |
| **2. Perception worker** | Shared-memory ring, YOLO + ByteTrack worker, class mapping, latency stamps, GPU/CPU switch; **domain-gap evaluation** against simulator ground truth | ≥ 20 FPS concurrent with sim (GPU), CPU mode functional; recall/precision report |
| **3. Fusion & scene understanding** | Camera model, LiDAR–box association, monocular fallback, Kalman tracks/TTC, LiDAR-only obstacles, lane/path assignment, cut-in flag | Range error < 0.5 m (LiDAR-matched); assignment accuracy reported; unit tests |
| **4. Controllers & decision engine** | Reconstruct lateral control, ACC, AEB, integrated state machine, overrides, degraded mode, supervisor alerts | **Reproduce Colab result:** destination reached, 0 collisions with traffic, mean lateral error ≤ 0.05 m, max ≤ 0.4 m; scenario suite passes |
| **5. Gateway & protocol** | FastAPI app, WS streaming (binary frames + JSON state), input channel, session REST, process supervision | Browser receives ≥ 24 FPS; end-to-end latency (render → display) < 100 ms measured |
| **6. Game UI** | Start screen, driving view, HUD components, overlays, minimap, PiP, pause menu, summary, keyboard + gamepad | UI review with you; 60 fps HUD rendering in Chrome/Edge |
| **7. Scenarios & configuration** | Presets, pedestrian-crossing and cut-in managers, obstacles, speed limits, seeds | Each preset runs; AEB/pedestrian scenarios collision-free under autopilot |
| **8. Recording** | Recorder process, NVENC/x264, telemetry/events/manifest, recordings library in UI | Recording does not drop sim below 22 FPS; files play and parse |
| **9. Hardening & packaging** | Performance tuning, CPU-only profile, error recovery (worker restart), logging, docs, one-click `run.bat` | Clean start from fresh clone; 30-minute soak test without leaks |

Suggested review points: after Phase 1 (driving feel), Phase 4 (autopilot validation), and Phase 6 (UI).

---

## 11. Risks and mitigations

| Risk | Likelihood / impact | Mitigation |
|---|---|---|
| Domain gap: wrong classes, unknown recall on synthetic frames | High / Medium | Category mapping, LiDAR redundancy, measured in Phase 2; optional fine-tune only with your approval |
| 25 Hz budget is tight (render about 20 ms + physics/traffic about 17 ms) on 4 cores | Medium / Medium | MSAA ≤ 4×, chase camera only when used, 800×450 fallback, lower traffic in CPU profile, real-time factor shown honestly |
| CPU-only inference is slow (3.5–8 FPS) | Certain on CPU / Medium | imgsz 480, inference on every 2nd–3rd frame with tracker prediction, optional ONNX/OpenVINO |
| MetaDrive 0.4.3 + NumPy 2.x untested paths | Low–Medium / Medium | Phase 0 smoke tests; fallback pin `numpy==1.26.4` |
| Old driver (516.94) limits CUDA to 11.x | Low / Low | cu118 verified; optional R580 driver upgrade → cu126 |
| Panda3D under Windows `spawn` multiprocessing | Low / Medium | Panda3D imported only inside P1; validated in Phase 1 |
| Controller tuning differs from the lost Colab code | Medium / Medium | Recover notebooks if possible; otherwise automated tuning against the Phase 4 acceptance metrics |
| GPU shared with desktop apps (Teams, browsers) adds jitter | Medium / Low | Warm-up, median-based metrics, latency compensation in tracks |

---

## 12. Decisions requested

1. **Approve the browser-based architecture** (React + FastAPI/WebSocket, offscreen MetaDrive, separate simulation/perception/recorder processes).
2. **Colab notebooks:** can you export the MetaDrive/controller notebooks from Google Drive? If not, I will reconstruct them as described in §3.2.
3. **Domain gap:** accept "show raw classes, decide on categories + LiDAR" for now? (Synthetic-data fine-tuning stays out of scope unless you request it.)
4. **Driver upgrade:** keep driver 516.94 (recommended; verified) or upgrade to R580?
5. **Target resolution:** 960×540 FPV render (verified 24–27 FPS) as the default, with a 1280×720 "quality" option that trades frame rate?
