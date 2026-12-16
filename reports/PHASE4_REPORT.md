# Phase 4: Decision Engine, Safety Supervisor & Scenario Validation

**Status: COMPLETE, with a known limitation** (intermittent side-impact collisions in dense traffic, §5) · 2026-12-16

## 1. Delivered

| Component | File | Notes |
|---|---|---|
| Autopilot decision engine | `avsim/control/decision.py` | See §2 |
| Safety supervisor | `avsim/control/supervisor.py` | Alerts in **both modes**; AEB assist in manual mode (imminent collisions only) |
| Loop integration | `avsim/sim/loop.py` | `autopilot_engine`: `fusion` (default whenever perception runs) or `baseline` (Colab controller). Telemetry `decision`, `alerts` |
| Scenario actors (Phase 7 work, used here) | `avsim/sim/scenario_events.py` | Physical MetaDrive pedestrian / stopped car / cut-in car, perceived by camera + LiDAR like any road user |
| Scenario suite | `avsim/eval/autopilot_eval.py` | Full pipeline (sim + YOLO worker + fusion + decisions), **real-time paced**, presets shared with the UI |

## 2. How camera, LiDAR and lane geometry drive the autopilot

- **Lateral:**
  - Lookahead target on simulator lanes.
  - **Pure pursuit** δ = atan(2·L·sin α / Ld) for the normal profile.
  - The Colab law (1.5 × heading error) is kept for the Colab profile, where it reproduces the baseline exactly. The Colab law over-steers by about Ld/5 (≈ 3.5× at 50 km/h); pure pursuit fixed the 40 km/h and curvy-road runs.
- **Longitudinal (ACC):**
  - Colab time-headway law (gap 8 m, 1.5 s).
  - The lead is chosen from **fused, lane/path-aware objects**: YOLO detections ranged by LiDAR, plus LiDAR-only obstacles.
  - **Cut-ins** (moving ≥ 2 m/s, converged track, predicted corridor entry within 1 s, ahead of the front bumper) shape following only.
- **Curve speed:** √(a_lat / κ) from the planned path (a_lat = 2 m/s²); fixed 15 km/h in the Colab profile.
- **Vulnerable road users:**
  - Larger gap (12 m).
  - 20 km/h caution cap within 6 m of the path.
  - **Crossing prediction:** yield when corridor-entry/exit times overlap the ego arrival time ± 2 s.
  - "VRU-like" = camera VRU **or** any object that *moves like a person* (0.5–3 m/s, LiDAR footprint ≤ 1.2 m), because raw labels on synthetic frames are unreliable. A crossing pedestrian was labelled `bicycle`/`animal`/`traffic_signal` before `pedestrian`.
- **Braking:**
  - The Colab stopping-distance AEB rule stays primary.
  - TTC stages: warning < 2.5 s, partial brake < 1.5 s, full brake < 0.9 s; ×1.3 for VRUs.
  - Applied to **in-path hazards only**.
- **Independent LiDAR safety net:** a ±4.5° raw-LiDAR sector can always trigger AEB, and also bounds the ACC target to prevent brake/accelerate chatter.
- **Perception health:** degraded mode (25 km/h cap) when detections are older than 0.3 s; minimal-risk stop beyond 1.5 s.
- **Alerts:**
  - COLLISION_RISK (critical)
  - AEB_ACTIVE (critical)
  - PEDESTRIAN (raw `pedestrian`, ≥ 3 frames)
  - OBSTACLE_AHEAD (stationary LiDAR-only)
  - LANE_DEPARTURE (suppressed by indicator)
  - PERCEPTION_DEGRADED
  - FORWARD_VEHICLE (info)
  - Debounced, held 0.6 s, chimes in the UI.

## 3. Results: full suite, real-time paced (`phase4_autopilot_suite.json`)

| Scenario | Result | End | Mean / max lateral error | Avg speed | Closest in-path object | AEB |
|---|---|---|---|---|---|---|
| `colab_sc_seed42` (Colab profile) | ✅ | arrived | **0.048 / 0.364 m** | 17.5 km/h | 39.4 m | 0 |
| `sc_seed42_40kmh` | ✅ | arrived | 0.042 / 0.348 m | 23.4 km/h | 16.1 m | 2 |
| `dense_traffic` (density 0.3) | ❌ (near-miss criterion) | 120 s, no collision | 0.054 / 0.138 m | 8.5 km/h | **3.96 m** | 2 |
| `curvy_road` | ✅ | arrived | 0.055 / 0.260 m | 23.7 km/h | 7.1 m | 5 |
| `intersection` | ✅ | arrived | 0.072 / 0.337 m | 21.0 km/h | 9.4 m | 3 |
| `highway_cruise` | ✅ | arrived | 0.033 / 0.162 m | 24.4 km/h | 8.9 m | 4 |
| `static_obstacles` (broken-down cars/cones) | ✅ | stopped behind blockage | 0.039 / 0.197 m | 19.9 km/h | 8.0 m | 1 |
| `stopped_vehicle` | ✅ | stopped 8.06 m behind | – | – | 8.06 m | 2 |
| `pedestrian_crossing` | ✅ | arrived, yielded | – | 28.0 km/h | 15.9 m | 0 |
| `cut_in` | ✅ | arrived | – | 21.0 km/h | 9.2 m | 2 |

**The Colab result is reproduced through the full perception pipeline** in real time: arrival, no collision, 0.048 / 0.364 m lateral error, 0 AEB.

Pedestrian scenario repeated **5/5 passes** (`phase7_repeat_runs.json`): pedestrian alert raised, slowed to 9–11 km/h, 15.2–15.7 m separation, no AEB needed.

## 4. Defects found by the scenario suite and fixed

| # | Symptom | Root cause | Fix |
|---|---|---|---|
| 1 | False COLLISION_RISK at 32 m while cruising | Velocity spikes when a track switched between monocular and LiDAR ranging | Restart velocity on source change; ≥ 5 hits for TTC; in-path closing speed ≤ ego + 3 m/s |
| 2 | 68 AEB activations around static obstacles | A parked LiDAR-only obstacle in the **adjacent** lane flagged as a cut-in, and cut-ins fed AEB | Cut-in needs a moving (≥ 2 m/s), converged track with predicted corridor entry; cut-ins feed ACC only; AEB uses in-path hazards |
| 3 | Out of road on the curvy road at 50 km/h; 0.83 m error at 40 km/h | Colab steering law over-steers at long lookahead | Pure pursuit (Colab law kept for the Colab profile) |
| 4 | `ZeroDivisionError` (intermittent) | Perception FPS computed over a zero time span | Guarded |
| 5 | Scripted actors never appeared | Scenario manager ran before the agent manager | Manager priority 100 |
| 6 | Pedestrian frozen / half speed / **lying on the road** | Bullet sleep; `Pedestrian.set_velocity()` teleports the body; body tipped over once driven directly | No deactivation, body velocity each substep, rotation locked |
| 7 | **Collision with a crossing pedestrian** | 240-ray LiDAR (1.5°) misses a 0.7 m pedestrian beyond about 30 m; camera mislabels until about 21 m; VRU logic keyed on labels | **720-ray LiDAR (0.5°)** for the app (Colab baseline keeps 240); motion-based VRU-like detection; crossing prediction |
| 8 | Phantom yield / stop in traffic | A `motorcycle`-labelled car changing lanes at 8 m/s; slow LiDAR-only cars at walking pace | "VRU-like" requires < 4 m/s (unless a pedestrian) and LiDAR footprint ≤ 1.2 m |
| 9 | "Closest approach 2.66 m" | A car **alongside** selected as a cut-in lead | Cut-ins only ahead of the front bumper; metric uses in-path hazards |
| 10 | Perception "stale" in evaluation | Unpaced evaluation ran faster than real time | Suite runs real-time paced like the game |

## 5. Known limitation: dense traffic (density 0.3)

| Run set (after all fixes) | Runs | Collisions | Notes |
|---|---|---|---|
| Suite run (`phase4_autopilot_suite.json`) | 1 | 0 | Closest in-path approach 3.96 m centre-to-rear (≈ 1.8 m bumper gap); fails the ≥ 5 m near-miss criterion |
| Single diagnostic run | 1 | 1 | Context not captured |
| Diagnostic batch (`phase4_dense_traffic_diagnosis.log`) | 5 | 1 | 4 runs collision-free for the full 120 s |
| **Total** | **7** | **2** | Intermittent: perception runs asynchronously, so runs differ |

**Mechanism of the captured collision** (batch run 2, t = 23.8 s; ground truth used for diagnosis only):
- A MetaDrive IDM car in the right adjacent lane was **alongside** the ego, level with its front half (x ≈ 1–3 m, y ≈ −3 m), accelerating from 6 to 11 km/h. It changed lanes into the ego's side while the ego drove at about 20 km/h.
- Perception tracked it the whole time (LiDAR track `L34`). It was flagged as a cut-in about 0.3 s before contact and became `IN_PATH` 2 ticks (about 0.1 s) before contact. Full braking was then commanded, too late to prevent a side impact.
- Cut-ins are only used for following once they are ahead of the front bumper (x > 4 m; fix #9). That rule removes phantom braking for cars alongside, but by design it does not react to a car merging *into the ego's side*. Braking alone cannot always avoid that; it would need a lateral evasive manoeuvre or earlier prediction of adjacent-lane intent.

**Status:**
- Documented as a known limitation. Validation criteria are unchanged, and the dense-traffic scenario is reported as failing.
- All other scenarios ran collision-free.
- Possible future work: side-threat handling (yield or lateral offset for adjacent vehicles with a converged lateral approach at x ∈ [−2, 4] m), and an option to lower traffic aggressiveness in presets.

## 6. Tests

- `tests/test_phase4_logic.py` (10 unit tests): lead selection incl. cut-in scope and alongside exclusion; curvature preview; Colab profile; collision-risk / pedestrian-persistence / lane-departure + indicator / hold; manual AEB assist; motion-based VRU-like rules (walker, mislabelled `traffic_signal`, fast `motorcycle`, slow car-sized LiDAR object, static sign).
- `tests/test_phase4_scenarios.py` (5, full pipeline): Colab, stopped vehicle, pedestrian crossing, cut-in, and actors physically perceived by LiDAR.

## 7. Files

```
added:   avsim/control/decision.py, avsim/control/supervisor.py, avsim/sim/scenario_events.py, avsim/eval/autopilot_eval.py
         tests/test_phase4_logic.py, tests/test_phase4_scenarios.py, reports/phase4_*.json, reports/phase7_repeat_runs.json
changed: avsim/sim/loop.py, avsim/sim/env.py (events, 720-ray LiDAR default), avsim/sim/input.py (indicators),
         avsim/fusion/scene.py (cut-in rules, speed, extent), avsim/fusion/tracking.py (source-change reset),
         avsim/control/baseline.py (angle-based sector, identical at 240 rays), avsim/perception/client.py (FPS guard),
         avsim/config/scenarios.py (presets)
```
