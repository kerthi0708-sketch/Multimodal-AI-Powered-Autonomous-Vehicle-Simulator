# Three.js Adapter: T0 Feasibility Results

**Branch:** `threejs-adapter` · **Date:** 2026-12-16 · **Status:** feasibility complete. The full migration has **not** started; decisions are requested in §5.

## 1. What was built (small working street)

| Component | File | State |
|---|---|---|
| Urban street world, keep-left | `web/src/three/street.ts` | 480 × 480 m grid, 3 + 3 roads with 2 lanes per direction (3.5 m), 9 signalised intersections. Asphalt, dashed lane lines, double-yellow centre lines, edge lines, stop lines, zebra crossings, raised sidewalks with kerbs, street lights, trees, about 200 buildings with real window bays and shop awnings. Signal heads (housing, visors, backplate) on the left kerb + far side, phased cycle with all-red. Lane graph + LiDAR colliders exported |
| Player car (PetalBot design) | `web/src/three/petalCar.ts` | Ported body, cabin, dashboard with live instrument screen, steering wheel + hands, animated steer/spin wheels, door, lights. Branding removed |
| Traffic | `web/src/three/traffic.ts`, `vehicles.ts` | 110 vehicles, IDM car-following, stop at red/amber, yield to the player, no lane changes yet. Instanced rendering with visible instances packed (5 draw calls per type) |
| Vehicle physics (one model for manual + autopilot) | `web/src/three/dynamics.ts` | Kinematic bicycle + steering actuator + grip-limited lateral acceleration + engine/brake/drag; real collisions (vehicles, buildings, kerbs) with no bypass |
| Cameras | `main.ts` | Right-hand-drive seat view and smoothed chase camera (PetalBot logic) |
| Virtual RGB camera | `web/src/three/sensors.ts` | Forward-facing 960 × 540, 60° × 36° (same as the MetaDrive pipeline), windshield mount, same tone mapping/sRGB as the screen, async readback + JPEG. Live preview of the exact frame sent to YOLO |
| Virtual LiDAR | `sensors.ts` | 720 rays (0.5°), 50 m, same normalised format as MetaDrive (ray 0 forward, CCW) |
| Feasibility tooling | `scripts/threejs_feasibility_capture.py`, `avsim/eval/threejs_feasibility.py` | Staged frames with exact visible ground truth from a flat-colour ID pass (**scoring only**) |

Screenshots: `reports/threejs_t0/` (driver view, chase view, PetalBot style, GT check).

## 2. Model × graphics comparison

450 frames (150 per style), same layouts per style. 1,537 eligible vehicles and 1,011 camera-facing traffic signals.

**Criteria:**
- Recall at IoU 0.5; precision at IoU 0.3.
- Vehicles eligible if ≥ 12 px tall, ≤ 70 m and ≥ 45% visible.
- Signals eligible if lamp side faces the camera, ≥ 10 px tall and ≤ 60 m.
- GPU FP16, imgsz 640.

| Model | Style | Precision | Vehicle recall | 0–20 / 20–40 / 40–70 m | Vehicle class accuracy | Category accuracy | Signal recall |
|---|---|---|---|---|---|---|---|
| **best.pt** @0.15 | Procedural "realistic" | 0.67 | **0.20** | 0.43 / 0.20 / 0.09 | 0.37 | 1.00 | 0.006 |
| | PetalBot stylised | 0.78 | 0.64 | 0.93 / 0.77 / 0.39 | 0.68 | 0.84 | 0.006 |
| | CarConcept (high-fidelity glTF) | 0.82 | **0.75** | 0.99 / 0.92 / 0.45 | **0.99** | 1.00 | 0.006 |
| best.pt @0.25 | Procedural / PetalBot / CarConcept | 0.77 / 0.86 / 0.90 | 0.14 / 0.59 / 0.72 | – | 0.35 / 0.70 / 1.00 | – | 0.003–0.006 |
| **Pretrained YOLO26s (COCO)** @0.25 | Procedural "realistic" | 0.94 | **0.32** | 0.28 / 0.36 / 0.31 | 0.73 | 1.00 | 0.67 |
| | PetalBot stylised | 0.98 | 0.95 | 0.98 / 0.98 / 0.91 | 0.83* | 0.91 | 0.70 |
| | CarConcept (high-fidelity glTF) | **0.99** | **0.97** | 1.00 / 0.98 / 0.95 | **1.00** | 1.00 | 0.66 |

\*In the PetalBot style every vehicle uses the same car shape (as in the reference), so "motorcycle" and "auto-rickshaw" ground truth are really cars. Its class accuracy is not meaningful.

**Inference latency** (960 × 540 frame, GPU FP16, P4000):
- best.pt: median 28 ms, p95 55 ms (≈ 35 FPS)
- pretrained YOLO26s: median 21 ms, p95 34 ms (≈ 48 FPS)

**Per-type detail** (procedural style, best.pt / COCO recall):

| Type | best.pt | COCO |
|---|---|---|
| Sedan | 0.32 | 0.41 |
| Hatchback | 0.22 | 0.33 |
| SUV | 0.35 | 0.47 (mostly called "truck") |
| Truck | 0.18 | 0.88 |
| Bus | 0.00 | 0.28 |
| Auto-rickshaw | 0.01 | 0.09 |
| Motorcycle | 0.02 | 0.12 |

### Findings

1. **Geometric fidelity drives detection, not stylisation.** My procedural "realistic" vehicles (extruded profiles, boxy) are the **worst** detected and look boxy. The smooth lofted PetalBot car does far better, and the high-fidelity glTF car is best by a wide margin. **The procedural fleet is rejected.**
2. **PetalBot's traffic style cannot meet the brief.** It is one car shape for every vehicle: no trucks, buses, autos or motorcycles. It is still good for the **player car**, which its own AI camera does not see.
3. **The pretrained COCO YOLO26s generalises much better to rendered frames than the fine-tuned best.pt:**
   - recall 0.97 vs 0.75 on the realistic car, 0.95 vs 0.64 on PetalBot;
   - precision 0.98–0.99;
   - it detects **traffic lights (66–70% recall)**, which best.pt essentially does not on these renders (< 1%);
   - it is 25% faster.

   best.pt's advantage remains its Indian classes (`auto_rickshaw`, `tempo`), and that it was the validated model on MetaDrive.
4. **Camera-based traffic-signal recognition is feasible with the COCO model's `traffic light` boxes.** The separate red/yellow/green state classifier (crop colour analysis) is the next component; ground-truth states are already captured for evaluating it.

## 3. Measured performance (Edge, 1600 × 900 window, "med" quality, P4000)

| Metric | Driver view | Chase view | Target |
|---|---|---|---|
| Browser FPS | **60** (vsync cap) | **60** | 30–60 ✅ |
| CPU time per frame | 3.7 ms | 3.4 ms | – |
| Draw calls / triangles | 128 / 0.72 M | 135 / 0.86 M | – |
| AI frame: render submit | 1.2 ms | 1.0 ms | – |
| AI frame: async GPU→CPU readback | 18.5 ms (non-blocking) | 17.6 ms | – |
| AI frame: JPEG encode (off main thread) | 20 ms, about 100 KB | 19 ms | – |
| LiDAR 720 rays | 3.9 ms per scan at 20 Hz | 4.0 ms | – |
| JS heap | 24–33 MB | – | stable over the short run |
| YOLO inference (offline, same frames) | 21 ms COCO / 28 ms best.pt | – | ≥ 20 FPS ✅ (48 / 35 FPS) |

The first measurement found 7.3 M triangles at 42 FPS, because instanced meshes draw all allocated slots. Packing visible instances fixed it (→ 0.86 M, 60 FPS).

**Not yet measured:**
- browser rendering and YOLO running **concurrently on the same GPU** with the live WebSocket loop (T2);
- long-run memory stability;
- frame cost with 7 types of high-fidelity glTF traffic. CarConcept is 11.8 MB; real assets need LOD + Draco/Meshopt + KTX2 textures.

## 4. Limitations of this prototype

- Not yet connected to the backend: no live detections, fusion or autopilot in the Three.js world (T2).
- Traffic only drives straight through intersections; no lane changes, turns or pedestrians yet.
- Driving feel has been exercised by script only and needs your hands-on test.
- **The dense-traffic limitation documented for MetaDrive is unchanged.** The new graphics do not address it.

## 5. Decisions requested before the full migration

1. **Traffic vehicle models: high-fidelity, legally reusable glTF models** for sedan, hatchback, SUV, truck, bus, auto-rickshaw and motorcycle, optimised with LOD, Meshopt/Draco and KTX2. Realistic CC0/CC-BY models are mainly on Sketchfab, which requires an account to download. Please choose one:
   - **(a)** you download selected CC0/CC-BY models with your account and I optimise and integrate them (licences documented);
   - **(b)** you provide a Sketchfab API token for scripted downloads;
   - **(c)** you approve a paid royalty-free pack.
2. **Detector for the Three.js world.** Options:
   - **(a)** pretrained YOLO26s (COCO) as primary: best recall, traffic lights, faster;
   - **(b)** best.pt as primary;
   - **(c)** both: COCO for vehicles and lights, plus best.pt for auto-rickshaw/tempo semantics. About 50 ms per frame on this GPU, which gives roughly 20 FPS, borderline.

   No retraining in any option. MetaDrive keeps best.pt.
3. **Player car:** keep the PetalBot car (recommended).
