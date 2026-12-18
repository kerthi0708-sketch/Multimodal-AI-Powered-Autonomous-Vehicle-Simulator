# Three.js simulator: autopilot lane recovery, reverse gear and clean driver view

Branch `threejs-adapter`. This is a virtual simulation prototype, not a real-world vehicle control system. MetaDrive is unchanged, and PetalEdge integration has not started.

## 1. Autopilot lane recovery

Before this change, autopilot refused to engage outside a mapped lane ("Autopilot unavailable: not in a mapped lane"). It now engages whenever ignition is on and the vehicle is controllable. If the car is off-lane, angled more than 0.6 rad or facing the wrong way, the backend runs a recovery planner (`avsim/control/recovery.py`) before normal lane following resumes.

- **Goals.** Points 7–25 m ahead on any nearby lane, in that lane's direction of travel, outside junction boxes.
- **Path search.** The planner tries, in this order:
  1. A forward Bezier merge.
  2. A reverse arc of up to 12 m, then a merge.
  3. One K-turn step that reduces the remaining heading and offset error. This step repeats, up to 14 times.

  Every candidate path is checked against:
  - the road surface (no kerb strikes);
  - live LiDAR returns along the swept vehicle footprint;
  - the predicted motion of the perceived (fused) tracks;
  - a rule that the path must not enter a junction the car is not already in.
- **Execution.** The vehicle is driven through the same physics as manual driving. Pure-pursuit steering runs at 2.2 m/s forward and 1.2 m/s in reverse. Gear changes happen only at standstill. Every tick, the swept path just ahead (or behind) is re-checked against LiDAR, and the car stops and re-plans if anything is too close. The car does not teleport, and collision detection is never bypassed.
- **Completion.** When the car is in a lane (lateral error < 0.55 m, heading error < 0.18 rad), normal autopilot takes over.
- **Failure.** If no safe path exists, the car holds at standstill. The `RECOVERY_FAILED` warning shows the reason, for example "no safe recovery path (blocked by obstacles or kerbs)". The planner retries every 2 s.

The HUD shows "LANE RECOVERY · state · reason". The event log records `RECOVERY_REVERSE`, `RECOVERY_FORWARD`, `RECOVERY_DONE` and `RECOVERY_FAILED`.

## 2. Reverse gear

- **Gears.** P, R, N and D are part of the vehicle state (`web/src/three/dynamics.ts`). A gear can be changed only below 0.3 m/s.
- **Reverse driving.** Reverse uses signed speed and the same bicycle model and steering, with a top speed of about 13 km/h. P applies a holding brake. N gives no drive.
- **Keyboard.** F = D, V = R, N = N, B = P. W accelerates in the selected direction; S brakes.
- **Command interface.** There is a new `gear` command, so the interface now has 15 commands. Its argument is `"P" | "R" | "N" | "D"`. The command is refused while the car is moving or under autopilot, and also refused without ignition, except for P.
  - HTTP: `POST /api/three/command {"cmd":"gear","value":"R"}`.
  - Browser console: `avsim.command("gear","R")`.
- **Dashboard.** The cluster PRND indicator and the HUD gear show the actual vehicle gear; R is shown in amber.
- **Autopilot.** During recovery, autopilot requests R or D. It brakes to a stop before every shift.
- **Rear obstacle detection.** The backend `_rear_check` uses the LiDAR returns in a corridor behind the bumper.
  - `REAR_OBSTACLE` warning when the clearance is under 3 m.
  - `REAR_AEB` when backing and the clearance is under the stopping distance plus margin. This brakes in manual reverse and during autopilot recovery.
  - The rear check is LiDAR-only, because there is no rear camera.

## 3. Clean driver view

- The main view no longer shows bounding boxes, track IDs, confidence scores, distance labels or the lane/path overlay.
- Detection boxes are drawn only in the top-right AI camera preview.
- Perception, tracking, fusion, ACC, AEB and the supervisor all keep running in the background, unchanged.
- The view keeps the driver warnings: AEB and rear-AEB banners, the alert strip, speed, gear, the autopilot state and the toasts.
- The debug text panel is hidden by default. F2 toggles it, and `?debug=1` shows it from the start.
- `?overlay=1` restores the old main-view overlay for debugging.

## Validation (measured)

**Offline tests.**
- `tests/test_recovery.py` runs a closed-loop kinematic car with synthetic LiDAR, box collisions and kerbs. It covers:
  - four bad starting poses (angled, wrong way, perpendicular, diagonal near the kerb);
  - reversing away from a car in front;
  - a boxed-in car that fails safely with a reason;
  - a recovery path that never enters a junction.
- `tests/test_recovery.py` and `tests/test_threejs_map.py`: 18 passed.
- Full suite: `pytest -q --deselect tests/test_phase4_scenarios.py::test_scenario_actors_are_physical` → 92 passed, 1 deselected (a pre-existing failure). Time: 13 min 25 s.
- Planning takes 8–224 ms and runs only at standstill.

**Browser scenarios.** These ran in headless Edge on the GPU, with live YOLO26s, ByteTrack and LiDAR, through `scripts/threejs_autopilot_eval.py`. Every row had 0 collisions and 0 red-light crossings. The numbers are in `reports/threejs_stage8/scenario_summary.json`.

| Scenario | Start | Outcome |
|---|---|---|
| rec_angle | 2.6 m off-centre, −36° | forward merge, recovered in 1.5 s → EW0+0 |
| rec_wrongway | facing wrong way, junction 15 m ahead | reverse then forward, 18.5 s → EW0+1 |
| rec_perp | across the road (90°) | forward, 4.6 s → EW0+1 |
| rec_junction | inside the junction box, angled | forward, 4.0 s → NS-120-0 |
| rec_blocked | angled, nose 0.7 m from a parked car | reverse then forward, 8.5 s → EW0+0 |
| rec_boxed | wrong way, parked cars ahead, behind and alongside | **held at 0 km/h**: "no safe recovery path (blocked by obstacles or kerbs)" |
| rec_wrongway_traffic | wrong way with live traffic | three "obstacle behind" stops and re-plans, recovered in 36.7 s → EW0-0 |
| reverse_manual | manual R, full throttle at a parked car 14 m behind | rear AEB stopped the car 0.57–0.66 m away from about 11 km/h |

**Regression.** Every scenario had 0 collisions and 0 red-light crossings.

| Scenario | Result |
|---|---|
| stopped | 6.01 m gap |
| traffic | 241 m driven |
| manual_aeb | 4.29 m gap |
| ped_cross | 10.85 m minimum gap to the pedestrian |
| straight | 359 m |
| curve | 332 m |
| override | OK |
| turn_right_traffic | turn completed |

**Command test** (`scripts/threejs_command_test.py`).
- 32/32 checks passed, including gear R, N and D at standstill and gear R refused under autopilot.
- Measured during the test: 49.6 FPS rendering, YOLO at 7.7 FPS, 78 ms round trip, 45 % GPU.

Screenshots are in `reports/threejs_stage8/`:

| File | Shows |
|---|---|
| `driver_view_clean_ped_cross.png` | clean cockpit; detections only in the preview |
| `chase_view_clean.png` | clean chase view |
| `reverse_rear_aeb.png` | manual reverse stopped by rear AEB; cluster shows R |
| `recovery_blocked_done.png` | car back in lane after reversing |

## Limitations

- **Junctions.** Recovery does not read traffic signals, so recovery paths never enter a junction the car is not already in. A car facing the wrong way next to a junction reverses a long way first (18–37 s).
- **Traffic.** Waiting for traffic relies on perceived tracks, so an object that perception misses is caught only by the per-tick LiDAR swept-path stop. In traffic, recovery can take several stop-and-re-plan cycles.
- **Lane choice.** When the car faces the wrong way, recovery may choose the nearest lane in the car's current direction (the opposite carriageway) rather than turning around.
- **Planning pauses.** Each re-plan holds the car at standstill for 0.1–0.3 s.
- **Rear sensing.** The rear check is LiDAR-only; there is no rear camera.
- **Dense traffic.** The known dense-traffic limitation from the earlier stages remains. These changes do not address it.
