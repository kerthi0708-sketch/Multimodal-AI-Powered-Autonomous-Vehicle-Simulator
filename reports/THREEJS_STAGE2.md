# Three.js adapter — Stage 2: street and cockpit graphics

Branch `threejs-adapter`. Demo: `http://127.0.0.1:8090/three.html` (after `cd web && npm run build`).
Screenshots: `reports/threejs_stage2/` (script `scripts/threejs_stage2_shots.py`).

## Street (`web/src/three/street.ts`, `kit.ts`)
- **Buildings:** seven facade styles: Indian apartment, painted plaster, flat, brick, arched, office glass, ribbon-window.
  - Windows and floors stay at real size (UVs in metres).
  - Indian plaster colours.
  - 2–5 storeys typical, occasional towers.
  - Gaps between plots, occasional setback with a compound wall and gate.
- **Ground-floor shops:** every frontage is split into ~5 m shop units drawn from a 20-cell shopfront atlas.
  - Shopfront types: signboard, shutter, open shelves or glass front.
  - Shop names are generic; no real brands.
  - Each frontage has a concrete sunshade or a fabric awning.
- **Upper floors:** apartment and plaster buildings get 3D floor ledges. Apartments also get balconies with parapets.
- **Roofs:** black water tanks, stair rooms and roof plant.
- **Road surface:**
  - asphalt with anti-tiling (macro variation in the shader) and patch repairs;
  - lighter junction boxes;
  - tyre-wear paths, oil drips at stop lines and manhole covers.
- **Markings:** worn paint texture, straight-ahead lane arrows before stop lines, zebra crossings, double yellow centre line.
- **Footpaths and kerbs:**
  - paver-block footpaths with metric UVs, so the texture is no longer stretched along footpaths;
  - corner squares;
  - kerbs painted black/yellow for 16 m either side of each junction;
  - black/yellow bollards (also LiDAR/collision colliders).
- **Street furniture:**
  - layered foliage trees with bark, branches and tree pits;
  - bus shelters (colliders);
  - redesigned street lights.

## Cockpit (`web/src/three/petalCar.ts`, `cockpit.ts`)
- **Mirrors:** the interior rear-view mirror and both wing mirrors are render-to-texture cameras.
  - They show the world and traffic only, horizontally flipped.
  - Each frame renders one mirror: rear ≈30 Hz, wings ≈15 Hz each.
  - They render in the cockpit view only.
- **Instrument cluster** (canvas, 5 Hz):
  - speedometer dial with needle and large digital speed;
  - power/regen gauge;
  - PRND selector;
  - MANUAL/AUTOPILOT mode and ACC set-speed field;
  - alert banner (collision now; AEB/hazard alerts are hooked for stage 5);
  - odometer, clock and battery bar.
- **Centre display:** heading-up map built from the simulator's road layout and building footprints, with a compass, the driving mode and an AI-status line.
- **Interior:**
  - grain texture on plastics, fabric seats with lighter inserts, satin trim line;
  - centre air vents and hazard switch;
  - leather steering wheel with airbag hub, three spokes and switch pads;
  - wheel lowered so the cluster is visible through it.
- **Renderer:** the shadow map is rendered once per frame and reused by the AI camera and the mirrors. Previously each extra render redrew it.

The mirrors and displays use only data a driver would have (own speed, mode, map). They are not part of perception, and the AI camera still renders layer 0 only.

## Measured (medium quality, 1600×900, headed Edge, Quadro P4000)
| Condition | FPS | Frame CPU | Draw calls | Triangles | Mirrors | AI readback / JPEG |
|---|---|---|---|---|---|---|
| Cockpit view, warmed up (5 samples) | 59–60 | 6.1–6.5 ms | 295 | 1.24–1.38 M | 1.4 ms | 12.5–14.7 / 17.4–19.7 ms |
| Chase view | 60 | 5.9–6.4 ms | 303 | 1.13–1.42 M | – | 12.4–12.9 / 18.7–19.3 ms |
| Street free camera | 58–60 | 4.3–5.5 ms | 252 | 1.36–1.94 M | – | 11.8–12.8 / 14.4–18.7 ms |

- **Compared with stage 1 (cockpit, warmed up):** frame CPU 4.4–5.3 → 6.1–6.5 ms; triangles 1.15–1.19 M → 1.24–1.38 M.
- **Page load:** 3–4.3 s, including the GLB fleet and canvas textures. JS heap 40–65 MB. No console errors.

## Measurement caveats
- Some samples read **1 FPS** with ~1 s JPEG encoding. The browser window was covered by another window, and Chromium throttles animation to about 1 Hz when that happens. Those samples are excluded above.
- In the last capture, another local project's Next.js dev server and Chrome kept the 4-core CPU at 85–100%. That run measured 46 FPS / 10 ms frame CPU in the street view. The table uses the earlier runs, taken with the normal 20–40% background load.

## Limitations
- Buildings are textured boxes with 3D ledges, balconies and sunshades. There are no interiors or detailed cornices, and the city still repeats at a large scale.
- Wing mirrors don't show the ego car's own body.
- Mirror cameras are fixed; the driver can't adjust them.
- Detection on the new street (shopfronts, clutter) has not been evaluated yet; that is stage 3.
- The MetaDrive dense-traffic collision limitation is unchanged. These graphics don't address it.
