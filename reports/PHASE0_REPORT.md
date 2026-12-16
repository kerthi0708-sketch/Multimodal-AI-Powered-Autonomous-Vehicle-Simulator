# Phase 0: Environment & Baseline

**Status: PASSED** · 2026-12-16 · Quadro P4000 / driver 516.94 / Windows 11 / Python 3.11.9

## 1. Permanent isolated environment

- `.venv` was created by `uv sync` from `pyproject.toml` + `uv.lock`, using the system Python 3.11.9 as base interpreter. **System Python and GPU driver were not modified.**
- PyTorch is pinned to the `cu118` index through `[tool.uv.sources]`, so `uv sync` cannot silently pull CUDA 12 wheels.
- `python -m avsim.eval.check_env` → **10/10 checks PASS** (`phase0_env_check.json`):
  - Python 3.11
  - all pinned versions match
  - CUDA available; `sm_61` present in the torch build
  - FP16 matmul works
  - model MD5 and 10 classes match the model card
  - MetaDrive offscreen render works; OpenGL renderer is the Quadro P4000 (GL 4.6)
  - camera horizontal FOV is 60°

## 2. Model and perception files

| Item | Location |
|---|---|
| `best.pt` (unchanged, MD5 `db2a178c…`) | `models/best.pt` + `models/model_card.json` |
| Original Colab perception package (verbatim) | `legacy/colab_perception_v1/` |
| Training-run metadata | `legacy/training_run/` (`args.yaml`, `results.csv`) |
| Refactored engine (same `process_frame` API and fields + `category`) | `avsim/perception/perception_engine.py` |
| Raw class → driving category map | `avsim/perception/class_map.py` |

Change: `half=` was replaced by `quantize=16`, because Ultralytics 8.4.239 deprecates `half`. FP16 on GPU and FP32 on CPU are unchanged.

## 3. Controller baseline reconstruction

`avsim/control/baseline.py` is rebuilt from the supplied specification: lookahead steering with gain 1.5 and 0.5/0.5 smoothing, time-headway ACC, curve limit 15 km/h, and AEB stopping distance.

**LiDAR orientation verified empirically:** every LiDAR hit was checked against traffic vehicle poses (ground truth used for verification only).
- 691/691 hits land on a vehicle under "ray 0 = forward, index increasing counter-clockwise".
- Only 164/691 land on a vehicle under the reversed hypothesis; those are objects straight ahead or behind.

The Colab sector `[-10:] + [:11]` is therefore **±15° straight ahead**, as assumed.

| Metric | Colab (MetaDrive 0.4.2.2) | Reproduced @ 10 Hz (0.4.3) | Reproduced @ 25 Hz (app rate) |
|---|---|---|---|
| Destination reached | True | **True** | **True** |
| Collision / out of road | False / False | **False / False** | **False / False** |
| Steps | 356 | **356** | 891 (= 35.64 s; 10 Hz = 35.6 s) |
| Mean lateral error | 0.043 m | **0.0427 m** | 0.0426 m |
| Max lateral error | 0.365 m | **0.3651 m** | 0.3618 m |
| Average speed | 17.32 km/h | **17.37 km/h** | 17.34 km/h |
| Min forward LiDAR | 32.24 m | **32.235 m** | 34.43 m |
| AEB activations | 0 | **0** | 0 |

Reports and traces: `phase0_baseline.json` / `.trace.csv` (10 Hz) and `phase0_baseline_dr2.json` (25 Hz).

The two smoothing filters were specified per Colab step (0.1 s). At 25 Hz their weights are converted (`w^(dt/0.1)`) so the time constant is identical; at 0.1 s they equal the Colab values exactly.

## 4. Concurrent simulation + rendering + inference

Real process layout: the simulation process (MetaDrive offscreen, baseline controller at 25 Hz, paced to wall clock) writes live FPV frames to a shared-memory ring. A separate spawned perception process runs YOLO26s + ByteTrack on them.

| Run (live traffic, seed 42) | Sim FPS | Real-time factor | Perception FPS | Inference median | End-to-end median / p95 | GPU mem (whole GPU) |
|---|---|---|---|---|---|---|
| GPU FP16, 960×540 | **21.6** | 0.86 | **21.3** | 27.0 ms | **28.5 / 51.5 ms** | 3.96 GB* |
| GPU FP16, 960×540, chase cam active | 20.8 | 0.83 | 20.4 | 26.5 ms | 28.1 / 44.6 ms | 4.02 GB* |
| GPU FP16, 1280×720 (quality mode) | 17.4 | 0.70 | 17.0 | 36.2 ms | 37.9 / 51.7 ms | 3.91 GB* |
| CPU FP32 (imgsz 480), 960×540 | 12.3 | 0.49 | 8.6 | 90.6 ms | 126 / 287 ms | – |

\*Includes about 1.4–2.5 GB used by other desktop apps. The app itself uses about 1.5 GB.

### Performance findings and fixes made in Phase 0

1. **MSAA was the largest render cost.** With the simulation alone at 960×540, MSAA 4× gives 22.9 FPS and MSAA off gives **31.6 FPS**. 1280×720 without MSAA reaches 30.9 FPS. GPU utilisation stays at only 10–18%, so rendering is not GPU-bound. Default is now MSAA 0.
2. **`Cull/Draw` render threading** beat the default `Cull` mode under concurrent load in both repeat runs (16.6–18.2 vs 14.1–16.2 FPS). It is now the default.
3. **Shadows (PSSM) are disabled by default.** They save about 2–4 ms and remain configurable.
4. **The chase camera buffer renders only while that view is displayed.**
5. **Perception worker CPU threads are capped at 2**, so PyTorch pre/post-processing does not starve the simulation process.
6. Capping perception at 12–15 Hz did **not** reliably raise simulation FPS, so detection runs on every frame.

## 5. Tests

`python -m pytest` → **22 passed** in 75 s. Every test uses the real simulator and real model; there is no mock data and no stored footage.

| File | Covers |
|---|---|
| `test_controller_units.py` (11) | LiDAR sector indices, time-headway target speed, curve limit, stopping distance, AEB override, throttle clip/smoothing, 25 Hz time-constant equivalence, lookahead on next lane (real MetaDrive lane classes), steering sign/gain, angle wrap |
| `test_baseline.py` (2) | Full Colab baseline at 10 Hz and 25 Hz, plus the LiDAR orientation check |
| `test_perception.py` (4) | Model hash, class→category coverage, detection + ByteTrack ID persistence on **live rendered MetaDrive frames**, GPU latency |
| `test_ipc.py` (2) | Shared-memory ring across processes; overwrite detection |
| `test_concurrency.py` (1) | Simulation + render + inference in separate processes; FPS, latency and collision floors |

## 6. Failures, issues found and limitations

- **Fixed: MetaDrive sets `PYTHONUTF8="on"`.** Python 3.11 rejects that value, so any process spawned after MetaDrive starts crashed (found by `test_ipc`). It is now normalised to `"1"` after every reset (`sanitize_process_env`).
- **Fixed: wrong initial traffic mode.** My first environment wrapper used `traffic_mode="respawn"`, which changed the scene from the Colab baseline. The default is now `"trigger"` (MetaDrive default); scenario presets may override it.
- **Limitation: the simulation runs below 25 FPS with traffic plus concurrent inference** (about 21 FPS, 0.86× real time at 960×540). Phase 1 will use adaptive physics substeps so vehicle dynamics stay real-time even when rendering drops below 25 FPS.
- **Limitation: shared host.** Other workloads ran during all measurements: a pytest run from another project (~0.8 core), Celery/uvicorn dev servers, Chrome, Edge and Teams, giving about 43% background CPU. Results varied up to ±30% between runs. Report floors in tests are set conservatively.
- **Limitation: CPU-only inference** is functional but not smooth (8.6 detections/s, simulation 12 FPS).
- **Version difference: MetaDrive 0.4.3 is used, versus 0.4.2.2 in Colab.** The baseline still reproduces to within 0.3% on every metric.
- **Domain gap** (documented earlier): sedans are often labelled `auto_rickshaw`/`tempo`. The decision logic uses categories, and raw labels are displayed unchanged.

## 7. Files added/changed in Phase 0

```
pyproject.toml, uv.lock, README.md, .gitignore
models/best.pt, models/model_card.json
legacy/colab_perception_v1/** (verbatim copy), legacy/training_run/{args.yaml,results.csv}
avsim/__init__.py, avsim/paths.py
avsim/perception/{__init__,perception_engine,class_map,worker}.py
avsim/control/{__init__,baseline}.py
avsim/sim/{__init__,env,render_setup}.py
avsim/ipc/{__init__,shm_ring}.py
avsim/eval/{__init__,check_env,baseline_runner,concurrency_bench}.py
tests/{conftest,test_controller_units,test_baseline,test_perception,test_ipc,test_concurrency}.py
reports/phase0_*.json, reports/phase0_baseline*.trace.csv, reports/test_*.json, reports/PHASE0_REPORT.md
```
