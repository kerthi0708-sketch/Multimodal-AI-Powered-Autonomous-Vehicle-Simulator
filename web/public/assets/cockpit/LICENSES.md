# Cockpit assets: sources and licences

Everything in this folder is CC0 1.0 (public domain dedication): free for commercial use, no attribution required. Nothing was purchased.

| File | Source | Licence |
|---|---|---|
| `driver_hands.glb` (mesh, skeleton, weights) | MakeHuman base mesh, default rig and "male young" target, github.com/makehumancommunity/makehuman | CC0 1.0 |
| `driver_hands.glb` (skin textures) | MakeHuman system assets: `young_asian_male` and `young_african_male` skins, blended and re-cut for the hands and wrists | CC0 1.0 |
| `leather_*.jpg` | ambientCG Leather037 | CC0 1.0 |
| `suede_*.jpg` | ambientCG Leather039 | CC0 1.0 |
| `cloth_*.jpg` | ambientCG Fabric083 | CC0 1.0 |
| `carpet_*.jpg` | ambientCG Carpet016 | CC0 1.0 |
| `brushed_*.jpg` | ambientCG Metal009 | CC0 1.0 |
| `carbon_*.jpg` | ambientCG Fabric004 | CC0 1.0 |
| `cabin_ao.bin` | generated from this project's own cabin geometry (`cockpit-lab.html`, `lab.bake()`) | project |

Generated in code, not from assets: dashboard, seats, steering wheel, instruments, engine sound.

- Rebuild the hands with `scripts/build_driver_hands.py`.
- Rebuild `cabin_ao.bin` after any change to the cabin geometry: its length must equal the number of baked vertices. If it does not match, the cabin still works, without baked shading.
