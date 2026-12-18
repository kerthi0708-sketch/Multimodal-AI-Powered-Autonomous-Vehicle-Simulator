# Three.js simulator: Stages 6 and 7 (pedestrians, junction turns, vehicle command interface, HUD, event log, recording, validation)

Branch `threejs-adapter`. This is a virtual simulation prototype, not a real-world vehicle control system.
The MetaDrive application is unchanged. The one shared file, `avsim/control/supervisor.py`, gained an optional argument whose default keeps the MetaDrive behaviour identical.
No models were retrained. YOLO26s (COCO), ByteTrack, LiDAR fusion, ACC, AEB and the safety supervisor are the same pipeline as in Stages 3–5.

Browser: **http://127.0.0.1:8090/three.html** (start the server with `python -m avsim.server --port 8090`).

## 1. Pedestrian traffic

* **Models:** 8 rigged, animated CC0 Quaternius pedestrian models, listed in `web/public/assets/pedestrians/LICENSES.md`. They are used unmodified, scaled to 1.58–1.85 m, and blend between Walk and Idle animation clips.
* **Count:** 24, 48 or 64 pedestrians for the low, medium or high quality presets; override with `?peds=N`. They walk the footpaths between junction corners.
* **Crossings:** pedestrians use the zebra crossings only in the first 3.5 s of the crossing road's red phase. Crossing speed is at least 1.55 m/s.
* **Physical presence:** pedestrians are real objects in the simulator:
  * the LiDAR ray-caster hits them (0.44 × 0.56 m box);
  * the ego car collides with them (counted as a crash);
  * NPC cars yield to a pedestrian in or next to their lane.
* **Detection uses perception only.** The autopilot sees pedestrians through the YOLO26s "person" class + ByteTrack + LiDAR fusion. It never reads simulator pedestrian positions. Ground truth is used only for scoring in the evaluation log:
  * `pedGap`: bumper gap to a pedestrian in the car's corridor;
  * `pedVis`/`pedDet`: projected ground-truth box vs. raw person detection at IoU ≥ 0.3. This gives an approximate recall and ignores occlusion.
* **Performance fixes made during validation:**
  1. **Frustum culling.** Pedestrian meshes had culling disabled, so every pedestrian within 110 m was skinned and drawn in each render pass. They now use an enlarged bind-pose bounding sphere.
  2. **JPEG encode moved to a Web Worker** (`web/src/three/jpegworker.ts`). With 48 animated pedestrians the main thread had almost no idle time. Chrome's main-thread `convertToBlob` waits for idle time, so the AI-camera encode grew from about 20 ms to 150–700 ms. The AI link fell to 1–5 packets/s, which caused the stalls described in §5. In the same run the encode is now 17–23 ms and the link runs at 8–14 Hz.

## 2. Junction turns (left and right)

Implemented in `avsim/control/turn_planner.py` and integrated in `avsim/server/threejs_bridge.py`. The world drives on the **left**: a left turn is the kerb-side turn, and a right turn crosses oncoming traffic.

* **Request:** a turn is requested by a command (Q/E, HUD buttons, `turn_left`/`turn_right` over the API). The planner picks the first junction that can still be reached comfortably:
  * distance to the junction ≥ v²/4 + 8 m + front overhang;
  * the junction must have a straight exit at ±90°.
* **Route:** the planner builds one continuous lane polyline (`PolyLane`, same API as a map lane):
  1. the current lane;
  2. an optional 25–45 m smoothstep lane change into the correct entry lane (kerb lane for left, inner lane for right). It starts only if the target lane has no perceived object in −12…+20 m; otherwise it waits and is rejected near the junction;
  3. a circular arc: left R = 6.0 m, right R = 9.25 m. Geometry tests check that both arcs clear the kerb corners by more than 1.9 m;
  4. the exit lane.

  The autopilot's lane following, ACC, AEB, signal stop and LiDAR safety net all run unchanged on this route.
* **Signals:** they are still obeyed from the camera prediction, with the stop line remapped onto the route. An unknown signal is handled conservatively and the car stops at the line.
* **Right-turn yield:** the car holds before the arc starts (front bumper 1.5 m before the arc, still straight in its lane) while a *perceived* object:
  * is in the junction box, or
  * is in an oncoming lane within 10.5 m of the junction centre, or
  * has unknown speed within 45 m, or
  * will reach the junction within 6 s.
* **States:** idle → (gap) → approach → turning → done, or rejected / cancelled. A turn is cancelled if the car leaves the route by more than 4 m; it is not cancelled when the driver takes over.
* **Manual mode:** the turn command only sets the indicator, which switches itself off after 20 s.

## 3. Reusable vehicle command interface

The same 14 commands are available from the keyboard, the HUD buttons, `window.__avsim.command(name, args)` in the page, and HTTP. HTTP commands are relayed to the page and run through the same code path. Safety rules always apply:
* the autopilot needs ignition, a fresh AI result and a recognised lane;
* the ignition cannot be switched off while moving;
* AEB has priority over every command;
* driver input overrides the autopilot.

| Command | Args | Key | Effect |
|---|---|---|---|
| `ignition` | `on` (bool, optional = toggle) | I | Engine on/off. Off: autopilot disengages, no drive torque, parking brake. Refused above 1.5 m/s |
| `autopilot` | – | Tab | Engage autopilot |
| `manual` | – | Tab / brake / steer | Disengage to manual |
| `stop` | – | X | Controlled stop: autopilot plans a comfortable in-lane stop and holds; manual mode uses an assisted stop |
| `resume` | – | X / W | Release the controlled stop |
| `set_speed` | `kmh` 10–50 | + / − | ACC set speed |
| `turn_left` / `turn_right` | – | Q / E | Turn at the next reachable junction (autopilot); indicator only (manual) |
| `cancel_turn` | – | Q / E again | Cancel a pending turn |
| `horn` | `duration_s` | H | Horn (WebAudio) |
| `headlights` | `on` | L | Headlights (two spot lights) |
| `camera` | `view` = `driver` \| `chase` \| `next` | C | Camera view |
| `record` | `on` | R | Session recording |
| `status` | – | – | Vehicle and controller state |

HTTP endpoints (server `avsim/server/app.py`):

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/three/commands` | Command list with argument docs |
| POST | `/api/three/command` | Body `{"command": "turn_left", "args": {}}`. Returns `{ok, message, state}`; 409 if no simulator is connected, 504 on timeout |
| GET | `/api/three/state` | Latest controller state (mode, speed, set speed, pose, vehicle, lane, decision, turn, alerts) |
| GET | `/api/three/events?n=100` | Event log |
| POST | `/api/three/recording/start` and `/stop` | Recording control |

The WebSocket packet carries `cmd` (turn, stop) and `vehicle` (ignition, headlights, camera, indicator, horn, recording). Both are whitelisted and validated server-side.

## 4. HUD, event log and recording

* **React HUD** (`web/src/three/hud.tsx`).
  * Left column:
    * vehicle card: mode, speed, gear, blinking indicators, ignition, set speed, camera, lights, horn, REC, controlled stop, turn state;
    * the 12 command buttons;
    * the live event log.
  * Right AI panel: link, perception FPS and latency, object counts, planner state, lead, signal, lane, alerts.
* **Event log:**
  * command results, including rejected commands with their reason;
  * autopilot engage/disengage;
  * turn lifecycle;
  * alert transitions (pedestrian, AEB, signal, lane departure, ...);
  * recording start/stop.

  The backend keeps the last 300 events and appends every event to `recordings/events/three_<stamp>.jsonl`.
* **Recording** (`avsim/recording/recorder.py`, reused): writes to `recordings/<stamp>_three/`:
  * `annotated.mp4`: the live AI-camera frames sent to YOLO, with live boxes and lanes;
  * `telemetry.jsonl`: ego, decision, alerts, scene and lanes per AI step;
  * `events.csv`;
  * `manifest.json`: model file and md5, frame counts, encoder.

  Example: `recordings/20261218_145754_three`, 50.8 s of simulation, 1269 frames, 0 dropped.

## 5. Validation results (headless GPU Edge, Quadro P4000, measured)

The scenario runner is `scripts/threejs_autopilot_eval.py`. Per-scenario logs are in `reports/threejs_stage45/<name>_log.json`, and summaries in `reports/threejs_stage67/scenario_summary.json`. Ground truth is used for scoring only.

| Scenario | Dist m | Max km/h | Collisions | Red crossings | AEB replies | Min gap to vehicle ahead (m) | Min gap to pedestrian (m) | Ped recall* | Turn | Final lane | FPS | YOLO FPS | RTT ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| ped_cross (walks out at 38 m) | 88 | 34 | 0 | 0 | 0 | – | **10.8** | 0.91 | | | 52 | 10.1 | 60 |
| ped_dart (24 m, 1.8 m/s) | 88 | 35 | 0 | 0 | 0 | – | **10.0** | 0.85 | | | 59 | 10.4 | 61 |
| ped_kerb (stands at kerb) | 169 | 38 | 0 | 0 | 0 | – | (never in path) | 0.85 | | | 40 | 5.0 | 65 |
| ped_manual (driver floors it, 52 km/h) | 67 | manual | 0 | 0 | 22 | – | **1.09** | 0.75 | | | 60 | 14.1 | 62 |
| peds (48 ambient pedestrians) | 183 | 39 | 0 | 0 | 0 | – | 25.6 | 0.40 | | | 39 | 7.1 | 70 |
| turn_left | 153 | 38 | 0 | 0 | 0 | – | – | – | approach → turning → done | NS-120-0 | 49 | 7.2 | 70 |
| turn_left_lc (needs lane change) | 176 | 38 | 0 | 0 | 0 | – | – | – | approach → turning → done | NS-120-0 | 34 | 5.8 | 65 |
| turn_right | 183 | 39 | 0 | 0 | 0 | – | – | – | approach → turning → done | NS-120+0 | 55 | 10.4 | 67 |
| turn_left_traffic | 278 | 39 | 0 | 0 | 0 | 6.8 | – | – | approach → turning → done | NS-120-0 | 56 | 10.6 | 75 |
| turn_right_traffic | 182 | 39 | 0 | 0 | 9 (see §6) | 18.8 | – | – | yields (229 replies) → turning → done | NS-120+0 | 58 | 10.0 | 78 |
| straight | 312 | 39 | 0 | 0 | 0 | – | – | – | | | 60 | 11.0 | 62 |
| stopped | 65 | 34 | 0 | 0 | 0 | **6.0** | – | – | | | 58 | 9.5 | 66 |
| traffic | 442 | 39 | 0 | 0 | 0 | 10.1 | – | – | | | 54 | 8.4 | 89 |
| curve | 417 | 39 | 0 | 0 | 0 | – | – | – | | | 48 | 7.5 | 58 |
| curve_traffic | 436 | 38 | 0 | 0 | 0 | 6.1 | – | – | | | 39 | 7.1 | 70 |
| override (brake tap, re-engage, steer tap) | 88 | 38 | 0 | 0 | 0 | – | – | – | | | 38 | 5.7 | 70 |
| stale (4 s AI link stall) | 88 | 34 | 0 | 0 | 0 | – | – | – | | | 29 | 3.2 | 82 |
| manual_aeb (driver floors it at a stopped car) | 68 | manual | 0 | 0 | 13 | **2.76** | – | – | | | 57 | 9.7 | 67 |

\* Approximate per-frame recall of every visible pedestrian, including small and distant ones, without occlusion handling. It is not a benchmark figure.

**Summary.** 18 scenarios: 0 collisions and 0 red-light crossings. All five turn scenarios completed into the correct exit lane. All pedestrian-in-path cases stopped short: the autopilot by about 10 m, the manual-driving AEB assist by about 1 m. The pedestrian standing at the kerb did not cause a stop.

**Lateral lane-offset error** (ground-truth lane) on straights and curves: mean ≤ 0.014 m, max 0.11 m. Turn runs show a max of about 1.7 m. That figure is an artefact of measuring against the nearest map lane inside the junction, not the route.

**Command / HUD / recording test** (`scripts/threejs_command_test.py`, all over HTTP, with traffic and pedestrians): **28/28 checks passed.**
* Ignition off → autopilot refused → ignition on → engage → set 30 km/h → headlights, horn, driver camera → record.
* Ignition off is refused while moving.
* Controlled stop reaches standstill; resume drives on.
* `turn_left` completes (approach → turning → done).
* Chase camera → manual → record off.
* `/state` and `/events` return 29 events; the HUD log has 28 entries.
* MP4 + telemetry + events + manifest were written.

**Concurrent rendering and inference** (median of 12 × 1 s samples while driving with 110 cars, 48 pedestrians, recording and AI all active):

| Metric | Value |
|---|---|
| Browser FPS | 51 |
| Frame CPU | 17 ms |
| AI-camera render | 5.7 ms |
| Readback | 25 ms |
| JPEG encode | 20 ms |
| LiDAR | 4.4 ms |
| YOLO26s | 8.3 FPS, 41 ms inference |
| Backend step | 50 ms |
| Round trip | 88 ms |
| GPU utilisation | 45 % |

FPS varied between 29 and 60 across runs. The machine (4 cores, 8 threads) was also running the user's other applications.

**Unit tests:** `pytest tests/test_threejs_map.py` passes 11/11. These include turn-route geometry (kerb clearance, exit lanes, lane change, round trip) and the right-turn yield to a perceived oncoming vehicle.
**Full suite:** 85 passed, 1 deselected (`tests/test_phase4_scenarios.py::test_scenario_actors_are_physical`, which also fails on a clean checkout of the previous commit). This includes the MetaDrive manual-AEB unit tests, which confirm the unchanged default behaviour.

## 6. Problems found and fixed during validation

1. **AI link starvation** (JPEG encode on the main thread, see §1). This caused three failures:
   * a weaving exit after a left turn (steering held for up to 1 s), ending in a kerb strike;
   * a right turn stalled at the junction by stale perception;
   * a 7 s stall that slowed the car in ped_kerb.

   All three pass after the fix.
2. **Right-turn hold point** was 1 m into the arc. Oncoming trucks passing the yawed car came within about 2.3 m and triggered low-speed AEB. The hold point is now before the arc.
3. **Manual AEB latency.** Under heavy load (4–5 Hz replies) the manual assist fired too late: impact at 9 km/h after braking from 57 km/h. The trigger now adds the measured perception age plus packet interval to the TTC and distance thresholds. Result: a 2.76 m margin from 53 km/h. The default argument (latency 0) keeps the MetaDrive loop unchanged.
4. **Recording command timeout.** The WebSocket loop awaited recorder start-up, so a relayed command's result timed out (HTTP 504). Recording now starts in a background task.
5. **ped_manual scenario** was physically unwinnable at 61 km/h with a 38 m trigger. The pedestrian now starts when the car is 4 s away.

## 7. Remaining limitations

* **Dense traffic:** the known dense-traffic limitation from the MetaDrive phases is unchanged. The new graphics do not resolve it.
* **Detection range:** pedestrian recall is high only in the near field (0.85–0.91 for the crossing pedestrian). Small and distant pedestrians are often missed (whole-scene approximate recall 0.4–0.6). The autopilot slows for a pedestrian near its path (`vru_near_path`, 20 km/h) even when it stands still at the kerb.
* **Low-speed false-positive AEB:** occasional short AEB events at low speed with a large oncoming vehicle passing close, when its fused position overlaps the lane edge. The turn_right_traffic run had one at 12 km/h, 2 s after the start. These are conservative stops, not collisions.
* **Turn scope:**
  * only 4-way, 90° grid junctions with a straight exit;
  * one turn per command;
  * no U-turns and no roundabouts;
  * pedestrians on the zebra being crossed during a turn are handled only by the generic in-path pedestrian logic, not by a dedicated crosswalk yield;
  * the right-turn yield uses perceived objects only, so an oncoming car YOLO misses is not yielded to (LiDAR AEB is the fallback).
* **Signals:** recognition still produces SIGNAL_UNKNOWN at some distances. The car then stops at the line as designed, which costs time but is safe.
* **Manual mode:** has no lane keeping. Manual AEB is a last-moment assist: margins were 1–3 m.
* **Performance:** varies with machine load. The AI link runs at about 8–14 Hz, not the 20 Hz target. Under load the safety margins shrink (see fix 3).
* **Scope:** this is a browser simulation for prototyping. It is not validated for any real vehicle.

PetalEdge multimodal (gesture/voice) integration has **not** been started. The command interface in §3 is the integration point for it.
