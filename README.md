# AV Sim: AI Autonomous Driving Simulator

A game-like driving simulator built on **MetaDrive**. You drive manually or engage **autopilot** while a live AI perception stack (pretrained **YOLO26s + ByteTrack**, camera–LiDAR fusion) runs on the simulated camera feed.

> **Virtual simulation prototype only.** Not a real-world vehicle control system. All controller parameters are simulation values and have not been validated for real driving.

- Architecture and decisions: [docs/ARCHITECTURE_PROPOSAL.md](docs/ARCHITECTURE_PROPOSAL.md)
- Phase reports: [reports/](reports/)

## Quick start

Windows 10/11 64-bit, with [Git](https://git-scm.com) and an internet connection:

```powershell
git clone https://github.com/kerthi0708-sketch/Multimodal-AI-Powered-Autonomous-Vehicle-Simulator.git
cd Multimodal-AI-Powered-Autonomous-Vehicle-Simulator
.\start_simulator.bat
```

That is all. The script installs uv and Node.js if they are missing, creates the Python environments, downloads the simulator assets, builds the web page, starts the simulator and opens http://127.0.0.1:8091/three.html. The first run downloads several GB and can take a long time; later runs are quick. After `git pull`, run the same script again. To use another port: `$env:AVSIM_PORT = "8095"`.

An NVIDIA GPU is recommended. Without one the simulator runs, but slowly (see [Hardware requirements](#hardware-requirements)).

### Face unlock, gestures and voice

- **Face unlock is optional.** No face model is included, because it holds people's face data. Without one the car starts unlocked. To turn face unlock on, save your own PetalEdge face export as `models/petaledge/face.pxe` (never commit it).
- **Hand gestures and voice** work out of the box (`models/petaledge/gesture.pe` and `audio.pe` are included). Allow camera and microphone access in the browser. Gestures: ON engages autopilot, OFF is an emergency brake. Voice words: forward, backward, left, right, stop, on, off, happy (blinks the headlights).

### MetaDrive view

The simulator above uses pretrained YOLO26s (`models/yolo26s_coco.pt`). The older MetaDrive view (`scripts\run.bat`, or http://127.0.0.1:8091/) is legacy: it needs the fine-tuned `models/best.pt`, which is not included. Its tests are marked `legacy` and are skipped without that file.

Pick a scenario, press **START DRIVE**, then drive. The first start takes about 20–40 s while the perception model loads.

| Key | Action | Key | Action |
|---|---|---|---|
| W / ↑ | Accelerate | Tab | Engage / disengage autopilot |
| S / ↓ | Brake (also disengages autopilot) | + / − | Autopilot set speed |
| A D / ← → | Steer (steering input disengages autopilot) | G | Following gap 1.0 / 1.5 / 2.0 s |
| Space | Full brake | C | Driver camera / chase camera (+ AI picture-in-picture) |
| Q / E | Indicators (suppress lane-departure warning) | R | Start / stop recording |
| Esc | Pause menu | Backspace | Restart scenario |
| H | HUD density | M | Mute alert chimes |
| F1 | Controls help | | |

Gamepad (Gamepad API): left stick steers, RT/LT throttle/brake, A toggles autopilot.

Recordings are saved to `recordings/<timestamp>_<scenario>/` (`annotated.mp4`, `telemetry.jsonl`, `events.csv`, `manifest.json`) and listed at `GET /api/recordings`.

### What you see

- **Live viewport:** the real MetaDrive camera frame.
  - Lane boundaries, ego-lane carpet and predicted-path corridor (cyan = autopilot plan, white = manual steering rollout). Lane geometry is **from the simulator map** and labelled as such.
  - YOLO26s boxes with raw class, confidence and ByteTrack ID, coloured by zone: **red = in path**, amber = ego lane, cyan = adjacent lane, grey = other.
  - Range and TTC; `cam+LiDAR` marks fused objects. LiDAR-only obstacles appear as diamonds on the road.
- **HUD:** speedometer with set speed and speed-limit sign, steering wheel (actual steering command), accelerator/brake bars (actual commands), autopilot state, alert stack (collision risk, AEB, pedestrian, obstacle, lane departure, forward vehicle), perception status, and a bird's-eye minimap of fused objects and LiDAR returns.

## Hardware requirements

| | Minimum (tested) | Notes |
|---|---|---|
| GPU | NVIDIA Pascal (sm_61) or newer, ≥ 4 GB VRAM; tested on Quadro P4000 8 GB | OpenGL 4.x for MetaDrive rendering; CUDA for inference. About 1.5 GB VRAM used by the app |
| NVIDIA driver | ≥ 452 (CUDA 11.x minor-version compatibility); tested on **516.94** | Do **not** install cu12x PyTorch wheels on drivers < 527 |
| CPU | 4 cores; tested on Xeon W-2123 (4C/8T) | The CPU is the main bottleneck. Close heavy background apps for best frame rate |
| RAM | 8 GB free; tested with 16 GB | Simulation about 2.3 GB, perception about 1.6 GB |
| OS | Windows 10/11 64-bit (tested on Windows 11 Pro) | Linux should work but is untested |
| Disk | About 6 GB | venv (PyTorch CUDA is about 4 GB) + MetaDrive assets 168 MB |

**CPU-only inference is supported** but is slow: about 8 detections/s, and the simulation drops to about 12 FPS. See `reports/phase0_concurrency_cpu_960.json`.

## Setup details

`start_simulator.bat` does all of the setup (`--setup` sets up without starting). Everything Python installs into `.venv` and `.venv-petaledge`; the system Python is not changed. To check GPU, OpenGL and model integrity:

```powershell
.venv\Scripts\python -m avsim.eval.check_env
```

Pinned versions (verified, see `pyproject.toml` / `uv.lock`): Python 3.11.9 · torch 2.7.1+cu118 · torchvision 0.22.1+cu118 · ultralytics 8.4.239 · metadrive-simulator 0.4.3 · panda3d 1.10.13 · numpy 2.4.6 · opencv-python 5.1.0.95 · fastapi 0.128.1 · uvicorn 0.40.0.

## Validation commands

```powershell
.venv\Scripts\python -m pytest                                   # full test suite (about 1.5 min)
.venv\Scripts\python -m avsim.eval.baseline_runner                # Colab controller baseline @10 Hz
.venv\Scripts\python -m avsim.eval.baseline_runner --decision-repeat 2   # same @25 Hz (app rate)
.venv\Scripts\python -m avsim.eval.concurrency_bench --duration 30       # sim + render + YOLO (GPU)
.venv\Scripts\python -m avsim.eval.concurrency_bench --device cpu        # CPU-only inference
.venv\Scripts\python -m avsim.eval.concurrency_bench --quality quality   # 1280x720 mode
```

## Project layout

```
avsim/
  sim/            env.py (MetaDrive offscreen + cameras + LiDAR), loop.py (real-time loop, modes, telemetry),
                  input.py (keyboard/gamepad model), lanes.py (simulator lane geometry API),
                  scenario_events.py (scripted pedestrians / cut-ins / stopped cars), render_*.py (performance)
  perception/     perception_engine.py (Colab engine, refactored), worker.py (GPU/CPU process), client.py, class_map.py
  fusion/         camera_model.py, lidar.py, tracking.py, path.py, scene.py (camera+LiDAR fusion, zones, TTC)
  control/        baseline.py (reconstructed Colab controller), decision.py (autopilot), supervisor.py (alerts, AEB assist)
  server/         app.py (FastAPI + WebSocket gateway), session.py, sim_process.py
  recording/      recorder.py (MP4 + telemetry + events + manifest), overlay.py
  config/         scenarios.py (presets)
  ipc/            shm_ring.py (shared-memory frames)
  eval/           check_env, baseline_runner, concurrency_bench, detection_eval, fusion_eval, autopilot_eval,
                  gt_projection (ground truth for SCORING ONLY)
web/              React + TypeScript game UI (Vite)
scripts/          run.bat, debug_viewer.py, ui_smoke.py
models/           yolo26s_coco.pt; best.pt (optional, legacy) + model_card.json
legacy/           original Colab perception package + training metadata (read-only reference)
tests/            pytest suite: real simulator, real model, no mock data
reports/          phase reports + generated evaluation JSON
docs/             architecture proposal, feasibility evidence
```
