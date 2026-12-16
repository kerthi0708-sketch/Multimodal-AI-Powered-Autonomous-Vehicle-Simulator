# Proposal: Three.js Simulation Adapter

**Status:** proposal for approval. No implementation has started.
**Goal:** a realistic street world (asphalt multi-lane roads, intersections, buildings, traffic signals, moving traffic, pedestrians) rendered with Three.js. **The AI analyses the same Three.js frames the user sees**, while the existing perception, tracking, fusion, decision engine, supervisor, gateway and UI are reused. MetaDrive remains the validation environment.

## 1. What the reference (`petalbot-chapter1.html`) contains

The 8.3 MB single file has four parts:
- Three.js (2022 build, MIT, 763 KB)
- an embedded robot-kit GLB (7.1 MB)
- a 346 KB app bundle of 14 concatenated modules
- a small theme stub

| Module | Size | Reuse? | Notes |
|---|---|---|---|
| `car.js` | 18 KB | **Yes** | Procedural car, no model files: lofted body with wheel arches, clear-coat paint, glass, opening door, **full cabin** (seats, dashboard, canvas instrument screens, mirrors, steering wheel with hands), wheels with separate steer/spin groups, head/tail lights. `carParts()` = low-cost batched variant for traffic. **Remove:** "UP SKILY" licence plate |
| `city.js` | 69 KB | **Partly** | Keep: street grid, asphalt + road markings, pavements, buildings with window bays, street furniture, trees, street lights, **traffic signals with phases**, people, sky, skyline, draw-call batching (`Batch`), canvas textures. **Remove:** landmarks (big wheel, flying elephants, desk lamp, mini PetalBot), lesson pavilions/lobbies, branding |
| `world.js` | 59 KB | **Partly** | Keep and adapt: manual driving model (kinematic bicycle), signal-obeying traffic, pedestrian animation (instanced), **driver-seat and chase cameras with smoothing**, automatic quality stepping, engine/city sound. **Remove:** walking mode, lessons/progress, route-to-lesson, details card, cine moments |
| `robot3d`, `tutor`, `codecraft`, `games`, `sims`, `intro`, `app`, course/kit data, GLB | – | **No** | Educational, robot, tutor and branding content |

Facts that shape the design:
- **Traffic keeps left (India)**: the driver sits on the right. Interestingly, this matches the Indian road imagery YOLO26s was trained on. MetaDrive drives on the right.
- The reference has **one lane per direction**, cars circling one block each, and grid-based "on road" tests with crude collisions. The required multi-lane roads, lane graph and proper collisions are **new work**.
- The reference cars are **stylised** (smooth orange bodies). How well YOLO26s detects them is unknown, and this is the biggest risk (§6).

## 2. Architecture: browser-authoritative world, existing backend

```
Browser (Three.js world, 60 FPS)                         Python backend (unchanged core)
 ├─ world: roads/lane graph, buildings, signals,          ├─ ThreeJsAdapter  (NEW, implements the SimEnv interface)
 │   traffic, pedestrians, ego vehicle dynamics            │    · decodes sensor packets, exposes pose/LiDAR/frame/lanes
 ├─ user view: driver seat / chase camera (from PetalBot)  ├─ PerceptionClient → YOLO26s + ByteTrack worker   (reused)
 ├─ AI camera: render target 960×540, same scene,          ├─ SceneFusion (camera + LiDAR)                   (reused)
 │   pose = driver-view camera  ──JPEG──┐                  ├─ DecisionEngine + BaselineController + Supervisor (reused)
 ├─ LiDAR: 720 rays raycast vs colliders ─┤ sensor packet   ├─ Recorder                                       (reused)
 ├─ ego pose, speed, lane id/s, signals ─┘  ~20 Hz ──WS──▶  └─ Gateway (FastAPI/WS)              (+2 message types)
 └─ applies {steer, throttle/brake}  ◀── control + scene + alerts ──┘
```

- **The AI sees what the user sees.** The AI camera is a render target with the same scene and the same pose as the driver-seat view. The browser reads its pixels (`readRenderTargetPixels`), encodes JPEG and sends the frame. No hidden MetaDrive frame is involved.
- **Minimal backend change:**
  1. `SimLoop` takes an environment *adapter* instead of constructing `SimEnv` directly. The current `SimEnv` becomes `MetaDriveAdapter` unchanged.
  2. `ThreeJsAdapter` provides the same methods: `reset`, `step(action)`, `fpv_frame`, `lidar`, `agent` pose and speed, camera calibration, lane geometry.
  3. The gateway gains `sensor` (browser→server) and `control` (server→browser) messages.

  The perception ring buffer, worker, fusion, decision engine, supervisor, recorder and React HUD stay as they are.
- **Lane geometry:** a JS lane graph (polylines per lane, per direction, connected through intersections) exported once per scenario. A Python `PolylineLane` implements the lane methods the controllers use (`position`, `local_coordinates`, `length`, `heading_theta_at`, `width_at`), so `LaneGeometry`, `BaselineController` and the decision engine work unchanged. Labelled `source: simulator_map`, as now.
- **LiDAR:** 720 horizontal rays at about 0.8 m height, ray-box/cylinder intersection against simple colliders (cars, pedestrians, poles, buildings). Same normalised format as now (ray 0 forward, counter-clockwise), so `avsim/fusion` is reused as is.
- **Timing:** the browser runs physics and rendering at 60 FPS and sends a sensor packet about every 50 ms. The backend tick runs per packet and returns a control, which the browser holds until the next one. Expected loop latency is 40–70 ms, the same order as today.
- **Ground truth for evaluation only:** the browser can export exact object boxes for scoring. The existing no-ground-truth-leak rule extends to the adapter.

## 3. Decisions requested

1. **Driving side.** Keep left (India; matches PetalBot and the model's training imagery) or keep right (matches MetaDrive)? The controllers are side-agnostic; this affects lane naming, cut-in direction and scenario design.
2. **Boxes in the 60 FPS driver view.** Detections arrive for a frame about 50 ms old. Options:
   - **(a)** draw them as **3D-anchored brackets** at the fused object positions (no visible lag), with exact raw 2D boxes shown in an "AI camera" picture-in-picture; or
   - **(b)** draw the raw 2D boxes directly, accepting a 1–3 frame lag.
3. **Traffic-signal state for the autopilot.** Options:
   - from the simulator map (V2I-style, labelled as such); or
   - perceived by classifying the colour of YOLO's `traffic_signal` crops (new, less reliable).
4. **Vehicle appearance.** PetalBot's stylised procedural cars, or more realistic glTF car models (CC0) if the detection spike (§5, T0) shows the stylised cars are poorly detected.

## 4. What gets reused and what is new

| Reused unchanged | Reused with a small change | New |
|---|---|---|
| YOLO worker, ByteTrack, class map, fusion, tracking, path, decision engine, supervisor, recorder, React HUD/alerts/minimap, scenarios API, tests | `SimLoop` (accept an adapter), gateway (2 message types), camera calibration (from Three.js fov/pose), `Viewport` (hosts the Three.js canvas) | `web/src/three/` (car, city, lane graph, traffic, pedestrians, signals, cameras, LiDAR, sensor sender), `avsim/sim/adapters/threejs.py`, `PolylineLane`, browser ground-truth export for evaluation |

## 5. Phased plan (each phase validated before the next)

| Phase | Scope | Exit criterion |
|---|---|---|
| **T0 spike (go/no-go)** | Port `car.js` + city core into ES modules; render a static street with parked/moving cars; send AI-camera frames through the existing YOLO worker; score detection against browser ground truth | Recall/precision vs the MetaDrive numbers (0.42 / 0.95). **Decide car models here** |
| T1 world | Multi-lane roads, intersections, lane graph, signals, traffic with lane following + signal obedience, pedestrians with crosswalks, ego dynamics, driver-seat + chase cameras | Manual driving at 60 FPS in browser |
| T2 sensor bridge | AI camera + LiDAR + pose + lanes → `ThreeJsAdapter`; controls back; `PolylineLane` | Autopilot completes a route; all overlays live |
| T3 UI | Three.js canvas in the existing driving screen; HUD, alerts, minimap, recording reused; in-cabin dashboard screens show live speed | UI review with you |
| T4 scenarios | Pedestrian crossing, cut-in, stopped vehicle, red light; evaluation harness in the browser world | Scenario suite collision-free (except documented limits) |

MetaDrive stays selectable at session start ("Validation world") with its current test suite.

## 6. Risks

| Risk | Mitigation |
|---|---|
| YOLO26s detects stylised Three.js cars poorly (sim-to-real gap may be larger than MetaDrive's) | T0 go/no-go; realistic glTF cars; LiDAR channel unchanged |
| Browser GPU load: 60 FPS view + 960×540 AI render + pixel readback on the P4000 | Readback at 15–20 Hz, PetalBot's automatic quality stepping, batched geometry |
| Closed-loop latency over WebSocket | Same order as today (40–70 ms); controls held between packets |
| Reproducibility of a browser world | Seeded traffic/pedestrians; MetaDrive remains the reproducible validation set |
| Left-hand traffic differs from MetaDrive | Side-agnostic lane graph; scenarios defined per world |
