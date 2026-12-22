# Project context (for AI agents and new developers)

AI autonomous-driving **simulator**. Virtual only; no parameter is validated for a real vehicle. The working branch is `av-simulator-final`. [README.md](README.md) is the user guide.

There are two front ends on one Python gateway:

| | **Three.js simulator (the final product)** | MetaDrive view (legacy) |
|---|---|---|
| URL | `/three.html` | `/` |
| World and physics | in the browser (`web/src/three/`) | in Python (`avsim/sim/`) |
| Detector | pretrained `models/yolo26s_coco.pt` | `models/best.pt` (not in Git) |
| Socket | `/ws/three` | `/ws` |

Develop against the Three.js simulator unless asked otherwise.

## Run and test

Windows 10/11 64-bit, Git, internet. NVIDIA GPU recommended.

```powershell
.\start_simulator.bat            # install what is missing, build web, serve :8091/three.html
.\start_simulator.bat --setup    # set up only
.venv\Scripts\python -m pytest tests/test_threejs_model.py tests/test_threejs_map.py tests/test_recovery.py tests/test_recovery_junction.py tests/test_side_lane.py tests/test_petaledge_auth.py tests/test_petaledge_phase2.py
```

- `AVSIM_PORT` changes the port. After web changes rebuild (`cd web; npm run build`): the server serves `web/dist`.
- Two environments: `.venv` (simulator, from `uv.lock`, Python 3.11, torch cu118) and `.venv-petaledge` (CPU model process, `petaledge_runtime/requirements.txt`). Keep them separate: their numpy versions differ.
- Tests marked `legacy` need `best.pt` and skip without it. The full suite takes about 8 minutes and rewrites some files in `reports/`; run it only when needed.

## Architecture (Three.js path)

```
browser (web/src/three)                        server (avsim/server)
world, traffic, pedestrians, ego physics  --> /ws/three: JPEG AI-camera frame + LiDAR + pose (20 Hz, one in flight)
                                               threejs_bridge.ThreeJsAISession.step()
                                                 perception worker process (YOLO26s + ByteTrack, shared-memory frames)
                                                 -> SceneFusion -> signal / turn / route / recovery planners
                                                 -> DecisionEngine or manual AEB -> SafetySupervisor alerts
apply action, draw HUD                    <-- action, objects, alerts, path, status

browser (web/src/petaledge)                    avsim/petaledge            petaledge_runtime (own process)
webcam, MediaPipe hands, microphone       --> /ws/petaledge         -->   JSON lines on stdin/stdout: face, gesture, audio
```

## Implementation logic

- **Sensors only.** Packets are whitelisted (`PACKET_KEYS`, `POSE_KEYS`, ...), so no simulator ground truth about other actors reaches the AI. The one map-like input is the lane graph sent at connect (`avsim/sim/threejs_map.py`). Keep this (`tests/test_no_ground_truth_leak.py`).
- **Perception** (`avsim/perception/`): only the worker imports torch. Latest frame wins; the bridge waits at most 75 ms for the current frame. `class_map.py` maps raw classes to driving categories. Traffic-light colour is a separate classifier (`signal_state.py`); unknown is treated as stop.
- **Fusion** (`avsim/fusion/`): LiDAR clusters + camera boxes through a pinhole model; zones relative to the predicted path; TTC. The bridge demotes camera-only near objects that LiDAR does not confirm.
- **Decision** (`avsim/control/decision.py`): pure-pursuit steering, time-headway speed, stopping-distance and TTC braking, larger margins for vulnerable road users, an independent raw-LiDAR safety net, degraded / minimal-risk modes when perception is stale.
- **Planners** (`avsim/control/`): `route_follower.py` (navigation on the v2 city map), `turn_planner.py` (turns on older maps), `recovery.py` (get back into a lane), `signal_planner.py`, `supervisor.py` (alerts, manual AEB).
- **One command interface.** Keyboard, HUD, HTTP (`POST /api/three/command`), gestures and voice all go through `command()` in `web/src/three/main.ts`. The command list is `VEHICLE_COMMANDS` in `threejs_bridge.py`. Add new controls there so safety rules and logging apply.
- **Driver authentication** (`avsim/petaledge/auth.py`): pure lock logic (3 matching frames of 5). `config.load()` sets the mode to `off` when there is no face model, unless `AVSIM_PETALEDGE_AUTH` (`enforce` / `test` / `off`) is set. While locked, only stopping and view commands work.

## Completed features

Indian-style city (keep-left) with signals, stop / give-way junctions and roundabouts; traffic and pedestrians; day/night; sports-car cockpit with 7-speed drivetrain, mirrors and displays; manual and autopilot driving; lane recovery; reverse with rear braking; navigation by place search or map click; hand gestures (ON = autopilot, OFF = emergency brake); voice commands; optional face unlock; event log and session recording; HTTPS option for LAN demos (`python -m avsim.server --ssl-cert ... --ssl-key ...`).

## AI models

| Model | File | In Git | Notes |
|---|---|---|---|
| YOLO26s, COCO | `models/yolo26s_coco.pt` | yes | default detector, unmodified Ultralytics weights (AGPL-3.0) |
| YOLO26s fine-tuned | `models/best.pt` | **no** | legacy view and optional `?model=best`; falls back to COCO if absent |
| Hand gesture (TFLite) | `models/petaledge/gesture.pe` | yes | labels ON, OFF; fed by MediaPipe landmarks |
| Keyword audio (TFLite) | `models/petaledge/audio.pe` | yes | backward, on, noise, left, off, forward, stop, right, happy |
| Face (InsightFace Buffalo-L) | `models/petaledge/face.pxe` | **never** | holds enrolled people's face data; non-commercial model licence |
| MediaPipe 0.10.35 | `web/public/mediapipe/` | yes | checksummed; `.gitattributes` stops line-ending changes |

Label-to-action mappings and thresholds are in `config/petaledge.json`. Machine-specific overrides (authorized drivers) are in `config/petaledge.local.json`, which Git ignores.

## Important files

| File | Role |
|---|---|
| `start_simulator.bat`, `scripts/check_files.py` | setup, file check, launch |
| `avsim/server/app.py` | FastAPI routes and sockets |
| `avsim/server/threejs_bridge.py` | Three.js AI pipeline |
| `web/src/three/main.ts` | simulator loop, sensors, commands |
| `web/src/three/city/layout.ts`, `network.ts` | city map as data, lane graph |
| `web/src/three/traffic.ts`, `peds.ts`, `dynamics.ts` | traffic, pedestrians, ego physics |
| `web/src/three/nav/` | route planning and navigation UI (the backend follows the route) |
| `web/src/petaledge/controller.ts` | gesture / voice label to vehicle command |
| `web/src/petaledge/ported/`, `petaledge_runtime/ported/` | copied from PetalEdge, see `PROVENANCE.md`; do not edit |
| `THIRD_PARTY.md` | licences of bundled files |

`docs/` and `reports/` are dated records; where they disagree with the code, the code is right.

## Rules to keep

- Never commit `face.pxe`, `config/petaledge.local.json`, certificates or recordings. The GitHub repository is public.
- No machine-specific paths; resolve from the project root (`avsim/paths.py`).
- Do not make `best.pt` required, and do not retrain or replace YOLO26s without approval.

## Known limitations

- Windows only (batch scripts; the PetalEdge interpreter path is `Scripts/python.exe`).
- Automatic installation of uv and Node.js in the startup script is untested.
- Gestures were verified with reference landmark data and a simulated camera, not a real hand. Through the browser, only the voice word "stop" was verified.
- Voice movement commands can false-trigger; for simulator use.
- Camera detection of distant vehicles drops at night.
- The LiDAR safety net approximates tight turns as an arc and can stall the autopilot near inside corners.
- Pedestrians walk only the original central grid.
- Navigation ETA is optimistic. After an emergency brake, autopilot must be re-engaged.
- `npm run build` can fail with `No matching HTML proxy module` if the terminal path has a lowercase drive letter (`c:`).
