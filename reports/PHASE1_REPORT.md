# Phase 1: Simulation Core

**Status: PASSED, with one exit criterion partly met (render FPS, see §4)** · 2026-12-16

## 1. Delivered

| Component | File | Notes |
|---|---|---|
| Real-time loop | `avsim/sim/loop.py` (`SimLoop`, `Pacer`) | Fixed 0.02 s physics substeps; the pacer picks 2–4 substeps per rendered frame from the measured lag, so **vehicle dynamics stay real-time while render FPS floats**. Lag beyond 0.25 s is dropped (slow motion) instead of causing a catch-up spiral. Pause/resume uses `resync()` |
| Modes | `SimLoop.set_mode/toggle_autopilot` | Manual ⇄ autopilot. **Bumpless**: controller filters are initialised from the current commands. **Driver override**: brake or steering input disengages autopilot and logs an event; the accelerator can override autopilot throttle (not during AEB) |
| Driver input model | `avsim/sim/input.py` | Game-style ramps: throttle 1.6/s, brake 3/s, handbrake instant. Steering is rate-limited, speed-sensitive (authority 100% → 30% at 110 km/h) and self-centring. Brake beats throttle. Gamepad axes with deadzone |
| Lane geometry API | `avsim/sim/lanes.py` (`LaneGeometry`) | Labelled `source: "simulator_map"`. Lane index/count, left-positive offset, width, boundary distances, heading error, curvature, boundary polylines across segment joins, `lane_of_point()`, ego↔world transforms. **Exposes road layout only, never other road users** |
| Environment | `avsim/sim/env.py` | Variable substeps per step; collision/out-of-road end conditions configurable; `max_steering_deg` for the HUD |
| Telemetry | `SimLoop.telemetry()` | JSON-serialisable, live values only: frame id, sim time, FPS, real-time factor, mode, ego speed/steer (cmd + deg)/throttle/brake, driver inputs, lane state, LiDAR front/min, autopilot target/AEB, route completion, events |
| Native debug viewer | `scripts/debug_viewer.py` | pygame window, keyboard driving, Tab autopilot, C camera, R restart, P pause. A developer tool, not the product UI |

## 2. Conventions verified empirically

The lane API and all later phases depend on these:
- **MetaDrive lane lateral > 0 = RIGHT** of the lane centre, for both `StraightLane` and `CircularLane`. Reference lane 0 is the **leftmost** lane.
- **Positive steer turns left:** steer +0.5 for 0.6 s gives heading +0.122 rad, counter-clockwise.
- The lane API therefore exposes `offset_left = -lateral`. The ego frame is x forward, y left.

## 3. Test results

`pytest tests/test_phase1_*.py` → **16 passed**. The full suite is 38 tests (22 Phase 0 + 16 Phase 1).

| Test | Result |
|---|---|
| Input model (7 unit tests) | Ramps, brake priority, handbrake, steering rate/limit/self-centring, gamepad deadzone, override detection |
| Lanes (4) | SC map: 3 lanes, ego index 1, offset < 0.05 m, width 3.5 m; boundaries contiguous; left boundary at y = +1.75 m in the ego frame; `lane_of_point` classifies left/right/same lane correctly |
| Manual drive through the real loop | Full throttle 4 s → > 25 km/h; short left steer → heading increases and lane offset moves left; progressive brake removes > 15 km/h in 1 s and reaches a stop |
| Camera views | FPV and chase frames are live and differ; the chase buffer is active only while selected |
| Bumpless engage + brake override | Steering jump on engage < 0.25; brake key disengages autopilot with a logged event |
| Autopilot with **random 2–4 substeps** (variable dt), traffic 0.2, SC seed 42 | **Arrived**, no collision; mean lateral error < 0.06 m, max < 0.45 m |
| Real-time pacing, map `SCrCX`, traffic 0.2, rendering on | **Real-time factor 0.974**, render **20.9 FPS**, 0.27 s total dropped over 12 s (`phase1_realtime.json`) |
| Debug viewer smoke test (200 frames, autopilot) | Runs; RTF 1.00; 15.3 FPS (pygame conversion overhead); screenshot `phase1_debug_viewer.png` |

## 4. Failures, issues and limitations

- **Exit criterion "≥ 24 FPS" is only partly met.** Real-time dynamics are met (RTF 0.97–1.00), but rendering with traffic density 0.2 averages about 21 FPS on this shared host (31.6 FPS was measured earlier with less background load). Traffic vehicle draw calls are the cost; the GPU is only 10–18% busy. Further levers for Phase 9:
  - lower default traffic density
  - flattening vehicle model scene graphs
  - a 20 Hz control rate option
- **Test bug found and fixed.** The first manual-drive test steered left for 0.5 s at 38 km/h, which ended the episode (off road); later ticks then returned frozen telemetry, and it looked like weak braking. The test now asserts the episode is still running. Measured braking is strong: the handbrake takes about 1 s from 38 km/h to 0.
- **Debug viewer runs at about 15 FPS** because of pygame surface conversion. It is a developer tool only.
- **No reverse gear** (MetaDrive `enable_reverse` is off). Recovery from a stop facing a wall needs a restart.

## 5. Files added/changed in Phase 1

```
added:   avsim/sim/loop.py, avsim/sim/input.py, avsim/sim/lanes.py, scripts/debug_viewer.py
         tests/test_phase1_input.py, tests/test_phase1_lanes.py, tests/test_phase1_loop.py
         reports/phase1_realtime.json, reports/phase1_debug_viewer.png, reports/PHASE1_REPORT.md
changed: avsim/sim/env.py (variable substeps, end conditions, max_steering_deg)
         avsim/control/baseline.py (set_dt for variable control period; reset() with bumpless initial state)
```
