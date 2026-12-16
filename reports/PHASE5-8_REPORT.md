# Phases 5–8: Gateway, Game UI, Scenarios, Recording: Functional Validation

**Status: functional and validated end to end** · 2026-12-16 · URL **http://127.0.0.1:8090** (port 8000 is used by another app on this PC)

## Results

| Area | Validation | Result |
|---|---|---|
| FastAPI + WebSocket (Phase 5) | `tests/test_phase5_gateway.py`: real server, simulator, perception and WebSocket client | **PASS.** 21.7 FPS to the client, 100% frame↔state pairing (boxes drawn on exactly their frame), state→client latency 14 ms median / 21 ms p95, 62 KB JPEG per frame; manual driving through WebSocket input; chase view + AI picture-in-picture (`phase5_gateway.json`) |
| Live browser game (Phase 6) | `scripts/ui_smoke.py` in headless Microsoft Edge against the live simulator | **PASS, 0 console errors.** Start screen with 10 scenarios → loading → driving view; autopilot via Tab; YOLO boxes with class/conf/ID/range/LEAD; lane carpet + path corridor; alerts; minimap; perception card (GPU FP16, 21–24 det/s); pause menu; chase view; manual driving; end-of-drive screen. Screenshots: `phase6_ui/` |
| Mode switching | Browser check: Tab before/after pause, brake override | **PASS** after fixing bug #2 below |
| Scenarios (Phase 7) | Presets served by `/api/scenarios`, selectable in the UI; scripted actors validated in Phase 4 | **PASS** |
| Recording (Phase 8) | R key in the browser → `recordings/<id>/` | **PASS.** H.264 MP4 decodes at 25 fps (198 frames / 7.9 s sim), 124 telemetry lines with fused objects, `events.csv` (mode changes, alerts), `manifest.json`; 0 dropped; encoder libx264 (NVENC unavailable on driver 516.94). Frame: `phase8_recording_frame.png` |

## Blocking / integration bugs found and fixed

1. **The simulation process could not start perception** ("daemonic processes are not allowed to have children"). It is now a non-daemon process, plus a parent-PID watchdog so it exits if the gateway dies.
2. **Pause/resume race:** server state echoes overwrote the local pause flag, so a second Esc re-paused the simulation silently and mode toggles appeared ignored. Pause is now owned by the client.
3. **Emergency braking during normal following above ~30 km/h:** the Colab stopping-distance rule used ego speed, which places the ACC following gap inside the AEB envelope. The normal profile now uses **closing speed** when known (ego speed otherwise); the Colab profile is unchanged. Re-checked on 4 scenarios (all pass); 40 km/h following AEB 2 → 0; stopped-vehicle and cut-in still brake.
4. "LEAD" tag overlapping detection labels; favicon 404s.
5. Default port moved 8000 → 8090 (8000 is occupied by another local application).

## Known limitations (unchanged)

- Dense traffic (density 0.3): intermittent side-impact collisions from cars merging alongside (2 in 7 runs). See PHASE4_REPORT.md §5.
- Display frame rate is 20–24 FPS in light traffic and 10–15 FPS in dense traffic on this 4-core CPU; physics stays real-time.
- Detection overlays are recorded only in the driver view; chase-view recordings show the chase camera without boxes.
- MetaDrive scenery (grass hills, no buildings or signals) is basic. This is the subject of the proposed Three.js adapter.
