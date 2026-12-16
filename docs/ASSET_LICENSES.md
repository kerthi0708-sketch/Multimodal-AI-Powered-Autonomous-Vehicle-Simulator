# Third-party assets and licences (branch `threejs-adapter`)

| Asset | Where used | Licence | Attribution / notes |
|---|---|---|---|
| three.js r187 (`three` npm package) | `web/src/three/*` | MIT | © 2010–2025 three.js authors |
| three.js example modules (Sky, RoomEnvironment, GLTFLoader, SkeletonUtils) | `web/src/three/main.ts` | MIT | Shipped with the `three` package |
| PetalBot reference code (`car.js`, parts of `city.js`/`world.js`) | `web/src/three/petalCar.ts`, `kit.ts`, camera logic in `main.ts` | Supplied by the project owner as the reference implementation | Ported and adapted: branding removed ("UP SKILY" plate → generic plate), no robots, tutors, lessons or landmarks |
| **Car Concept** glTF model | `web/public/assets/models/CarConcept/` (feasibility test reference only) | **CC-BY-4.0** | "Car Concept" © The Khronos Group Inc., from the Khronos glTF-Sample-Assets repository, derived from a public-domain (CC0) model by Unity Fan. Licence and readme stored next to the file. Khronos logos and trademarks are excluded |
| Procedural vehicles (sedan, hatchback, SUV, truck, bus, auto-rickshaw, motorcycle) | `web/src/three/vehicles.ts` | Project code | Authored in this project; no third-party geometry |
| YOLO26s pretrained COCO weights (`models/yolo26s_coco.pt`, MD5 `372e5c34064f37eb45dd7ef5cbbe60aa`) | `avsim/eval/threejs_feasibility.py` | **AGPL-3.0** (Ultralytics) | Same licence family as the `ultralytics` package and the fine-tuned `best.pt` (derived from `yolo26s.pt`). Not committed to git |
| Inter, Barlow Condensed fonts (`@fontsource`) | `web/` UI | SIL Open Font License 1.1 | – |

Rejected candidates:
- **three.js "Ferrari 458" example model:** no licence stated in the three.js repository.
- **Khronos "ToyCar":** CC0, but a toy (fails the realism requirement).

**Rule for new assets:** before a model is added, store its licence text and source URL next to it and add a row here. Only CC0, CC-BY or explicitly royalty-free licences that permit redistribution are accepted.
