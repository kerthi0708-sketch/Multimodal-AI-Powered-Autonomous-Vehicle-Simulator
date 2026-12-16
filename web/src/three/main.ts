// Three.js street prototype (T0): player car, moving traffic, lane graph, virtual RGB camera + LiDAR,
// performance HUD, and the feasibility capture API used by scripts/threejs_feasibility.py.
import * as THREE from "three";
import { Sky } from "three/examples/jsm/objects/Sky.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/examples/jsm/utils/SkeletonUtils.js";
import { makeMaterials, setSeed, rnd } from "./kit";
import { buildCar, WB } from "./petalCar";
import { buildWorld, lanes, laneAt, lanePoint, signals, ROADS, EXT, type Lane } from "./street";
import { Traffic, pickType, type Style } from "./traffic";
import { EgoDynamics, type Action } from "./dynamics";
import { AICamera, Lidar, EGO_LAYER, idColor, decodeId, AI_W, AI_H } from "./sensors";
import { SPEC, type VType } from "./vehicles";

// ---------------- quality presets ----------------
const Q = new URLSearchParams(location.search);
const QUALITY = (Q.get("q") || "med") as "low" | "med" | "high";
const PRESET = { low: { pr: 0.75, shadow: 0, aa: false, traffic: 70 }, med: { pr: 1, shadow: 2048, aa: true, traffic: 110 },
  high: { pr: Math.min(devicePixelRatio, 1.5), shadow: 4096, aa: true, traffic: 150 } }[QUALITY];

const renderer = new THREE.WebGLRenderer({ antialias: PRESET.aa, powerPreference: "high-performance" });
renderer.setPixelRatio(PRESET.pr);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.85;
renderer.shadowMap.enabled = PRESET.shadow > 0; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0xcfd9e2, 140, 430);
const sky = new Sky(); sky.scale.setScalar(4000); scene.add(sky);
const sun = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - 38), THREE.MathUtils.degToRad(140));
Object.assign(sky.material.uniforms.sunPosition.value, sun);
sky.material.uniforms.turbidity.value = 4; sky.material.uniforms.rayleigh.value = 1.1;
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.55;
scene.add(new THREE.HemisphereLight(0xdfe9f5, 0x5d5a52, 0.9));
const sunLight = new THREE.DirectionalLight(0xfff2df, 2.6);
sunLight.position.copy(sun).multiplyScalar(120); sunLight.castShadow = PRESET.shadow > 0;
if (PRESET.shadow) {
  sunLight.shadow.mapSize.set(PRESET.shadow, PRESET.shadow);
  const sc = sunLight.shadow.camera; sc.left = -70; sc.right = 70; sc.top = 70; sc.bottom = -70; sc.near = 10; sc.far = 300;
  sunLight.shadow.bias = -0.0004; sunLight.shadow.normalBias = 0.03;
  sunLight.shadow.camera.layers.enable(EGO_LAYER);
}
scene.add(sunLight); scene.add(sunLight.target);

setSeed(7); makeMaterials();
const world = buildWorld(scene);
for (let i = 0; i < world.signalHeads.count; i++) world.signalHeads.setColorAt(i, new THREE.Color(1, 1, 1));
const traffic = new Traffic(scene, PRESET.traffic);

// ---------------- player car (PetalBot design) ----------------
const car = buildCar(0x9e1b1b);
car.g.traverse((o) => o.layers.set(EGO_LAYER));
scene.add(car.g);
const ego = new EgoDynamics();
const START = lanes.find((l) => l.axis === 0 && l.road === 0 && l.dir === 1 && l.idx === 1)!;
function spawn(lane: Lane, s: number) {
  const p = lanePoint(lane, s); ego.reset(p.x, p.y, lane.heading);
  for (const c of traffic.cars) if (c.lane === lane && Math.abs(c.s - s) < 30) c.s = (s + 60 + rnd() * 40) % lane.length;
}
spawn(START, 40);

const cam = new THREE.PerspectiveCamera(66, innerWidth / innerHeight, 0.06, 1200);
cam.layers.enable(EGO_LAYER);
addEventListener("resize", () => { renderer.setSize(innerWidth, innerHeight); cam.aspect = innerWidth / innerHeight; cam.updateProjectionMatrix(); });

const aiCam = new AICamera(renderer);
const lidar = new Lidar();

// ---------------- input (game-style ramps, same feel as the MetaDrive UI) ----------------
const keys: Record<string, boolean> = {};
let view: "fpv" | "chase" = "fpv", paused = false;
addEventListener("keydown", (e) => {
  keys[e.code] = true;
  if (e.code === "KeyC") view = view === "fpv" ? "chase" : "fpv";
  if (e.code === "KeyV") traffic.setStyle(traffic.style === "real" ? "petal" : "real");
  if (e.code === "KeyP") paused = !paused;
  if (e.code === "Backspace") { spawn(START, 40); msg(""); }
  if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.code)) e.preventDefault();
});
addEventListener("keyup", (e) => { keys[e.code] = false; });
const drv = { thr: 0, brk: 0, st: 0 };
function manualAction(dt: number): Action {
  const up = keys.KeyW || keys.ArrowUp, dn = keys.KeyS || keys.ArrowDown, l = keys.KeyA || keys.ArrowLeft, r = keys.KeyD || keys.ArrowRight;
  const appr = (v: number, t: number, rate: number) => v < t ? Math.min(t, v + rate * dt) : Math.max(t, v - rate * dt);
  drv.thr = appr(drv.thr, up ? 1 : 0, up ? 1.6 : 4); drv.brk = appr(drv.brk, dn ? 1 : 0, dn ? 3 : 6);
  if (keys.Space) drv.brk = 1;
  const kmh = ego.v * 3.6, lim = 1 - Math.min(kmh / 110, 1) * 0.7, dir = (l ? 1 : 0) - (r ? 1 : 0);
  if (dir) drv.st = appr(drv.st, dir * lim, Math.max(2.2 / (1 + kmh / 40), drv.st * dir < 0 ? 3.5 : 0));
  else drv.st = appr(drv.st, 0, 3.5);
  return { steer: drv.st, throttleBrake: drv.brk > 0.02 ? -drv.brk : drv.thr };
}

// ---------------- cameras (PetalBot driver-seat + chase smoothing) ----------------
const cp = new THREE.Vector3(), ct = new THREE.Vector3(); let snap = true;
function setCam(dt: number) {
  if (view === "fpv") {
    car.g.updateMatrixWorld(true);
    const eye = new THREE.Vector3(-0.2, 1.21, 0.37).applyMatrix4(car.tilt.matrixWorld);   // right-hand drive seat
    const y = ego.h + ego.steer * 0.35, pt = -0.08;
    cam.position.copy(eye); cam.lookAt(eye.x + Math.cos(y) * Math.cos(pt), eye.y + Math.sin(pt), eye.z - Math.sin(y) * Math.cos(pt));
    if (cam.fov !== 66) { cam.fov = 66; cam.near = 0.06; cam.updateProjectionMatrix(); }
    snap = true;
  } else {
    const D = 6.3 + ego.v * 0.06, e = 0.3;
    const want = new THREE.Vector3(ego.x - Math.cos(ego.h) * D * Math.cos(e), 1 + Math.sin(e) * D, ego.z + Math.sin(ego.h) * D * Math.cos(e));
    const at = new THREE.Vector3(ego.x + Math.cos(ego.h) * 1.2, 1.05, ego.z - Math.sin(ego.h) * 1.2);
    cp.lerp(want, snap ? 1 : 1 - Math.exp(-5 * dt)); ct.lerp(at, snap ? 1 : 1 - Math.exp(-12 * dt)); snap = false;
    cam.position.copy(cp); cam.lookAt(ct);
    if (cam.fov !== 58) { cam.fov = 58; cam.near = 0.25; cam.updateProjectionMatrix(); }
  }
}

// ---------------- HUD, AI preview, radar ----------------
const hud = document.getElementById("hud")!, aiCanvas = document.getElementById("ai") as HTMLCanvasElement;
const aiCtx = aiCanvas.getContext("2d")!, radar = (document.getElementById("radar") as HTMLCanvasElement).getContext("2d")!;
const msgEl = document.getElementById("msg")!;
function msg(t: string) { msgEl.textContent = t; msgEl.style.display = t ? "block" : "none"; }
const perf = { frames: 0, t0: performance.now(), fps: 0, frameMs: [] as number[], ai: [] as number[], read: [] as number[], enc: [] as number[], lidar: [] as number[], jpegKB: 0, calls: 0, tris: 0 };
const med = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
function drawRadar() {
  radar.clearRect(0, 0, 200, 200); radar.fillStyle = "#3dd6f5";
  const n = lidar.n;
  for (let i = 0; i < n; i++) {
    const d = lidar.cloud[i]; if (d >= 0.999) continue;
    const a = (i * 2 * Math.PI) / n, r = d * 90;
    radar.fillRect(100 - Math.sin(a) * r - 1, 100 - Math.cos(a) * r - 1, 2, 2);
  }
  radar.fillStyle = "#e8ecf1"; radar.fillRect(97, 96, 6, 9);
}

// AI frame pipeline (20 Hz): render -> async readback -> JPEG. stream=true measures the full per-frame cost
let aiBusy = false, lastAi = 0, lastPreview = 0;
const STREAM = Q.get("stream") !== "0";
async function aiTick(now: number) {
  if (aiBusy || now - lastAi < 50) return;
  lastAi = now; aiBusy = true;
  aiCam.mount(car.g); aiCam.render(scene); perf.ai.push(aiCam.lastMs);
  try {
    if (STREAM || now - lastPreview > 250) {
      const px = await aiCam.read(); perf.read.push(aiCam.lastReadMs);
      const t0 = performance.now(); const blob = await aiCam.jpeg(px); perf.enc.push(performance.now() - t0); perf.jpegKB = blob.size / 1024;
      if (now - lastPreview > 200) { lastPreview = now; const bmp = await createImageBitmap(blob); aiCtx.drawImage(bmp, 0, 0, 384, 216); bmp.close(); }
    }
  } finally { aiBusy = false; }
  for (const k of ["ai", "read", "enc"] as const) if (perf[k].length > 200) perf[k].splice(0, 100);
}

// ---------------- main loop ----------------
let simT = 0, last = performance.now(), lastLidar = 0, lastDash = 0, crashed = false;
function frame(now: number) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  const tf = performance.now();
  if (!paused && !capturing) {
    simT += dt;
    traffic.step(dt, simT, { x: ego.x, z: ego.z, L: ego.L });
    if (!crashed) {
      const hit = ego.step(dt, manualAction(dt), traffic.boxes());
      if (hit && hit.kind === "vehicle" && hit.speed > 0.5) { crashed = true; msg("COLLISION"); setTimeout(() => { crashed = false; msg(""); }, 2500); }
    }
    world.paintSignals(simT);
  }
  // car visuals
  car.g.position.set(ego.x, 0, ego.z); car.g.rotation.y = ego.h;
  car.tilt.rotation.set(ego.roll, 0, ego.pitch);
  for (const w of car.wheels) { if (w.steer) w.steer.rotation.y = ego.steer; w.spin.rotation.z = -ego.wheelSpin; }
  car.wheel.rotation.x = -(ego.steer / ego.maxSteer) * 2.4;
  car.hands.visible = view === "fpv";
  if (now - lastDash > 200) { lastDash = now; car.dash(ego.v * 3.6, ego.v > 0.2 ? "D" : "P"); }
  // shadow camera follows the car
  sunLight.position.set(ego.x + sun.x * 120, sun.y * 120, ego.z + sun.z * 120); sunLight.target.position.set(ego.x, 0, ego.z);
  setCam(dt);
  traffic.sync(cam.position);
  if (!capturing) {
    renderer.render(scene, cam);
    perf.calls = renderer.info.render.calls; perf.tris = renderer.info.render.triangles;
    void aiTick(now);
    if (now - lastLidar > 50) { lastLidar = now; lidar.scan(ego.x, ego.z, ego.h, traffic.boxes()); perf.lidar.push(lidar.lastMs); drawRadar(); if (perf.lidar.length > 200) perf.lidar.splice(0, 100); }
  }
  perf.frameMs.push(performance.now() - tf); if (perf.frameMs.length > 300) perf.frameMs.splice(0, 150);
  perf.frames++;
  if (now - perf.t0 > 1000) {
    perf.fps = (perf.frames * 1000) / (now - perf.t0); perf.frames = 0; perf.t0 = now;
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    const lane = laneAt(ego.x, ego.z, ego.h);
    hud.textContent = [
      `AV Sim · Three.js street prototype (quality: ${QUALITY})`,
      `FPS ${perf.fps.toFixed(0)}   frame CPU ${med(perf.frameMs).toFixed(1)} ms   draw calls ${perf.calls}   tris ${(perf.tris / 1000).toFixed(0)}k`,
      `AI camera 960x540 @20Hz: render ${med(perf.ai).toFixed(1)} ms · readback ${med(perf.read).toFixed(1)} ms · JPEG ${med(perf.enc).toFixed(1)} ms (${perf.jpegKB.toFixed(0)} KB)`,
      `LiDAR 720 rays @20Hz: ${med(perf.lidar).toFixed(2)} ms   JS heap ${mem ? (mem.usedJSHeapSize / 2 ** 20).toFixed(0) + " MB" : "n/a"}`,
      `speed ${(ego.v * 3.6).toFixed(0)} km/h   steer ${(ego.steer * 57.3).toFixed(1)} deg   lane ${lane ? lane.id : "-"}   traffic ${traffic.cars.length} (${traffic.style})`,
      `W/S/A/D drive · Space brake · C camera · V vehicle style · Backspace restart · P pause`,
    ].join("\n");
  }
}
requestAnimationFrame(frame);

// =====================================================================================================
// Feasibility capture (evaluation only): staged layouts, the AI frame and exact visible 2D ground truth.
// =====================================================================================================
let capturing = false;
let concept: THREE.Object3D | null = null; const conceptPool: THREE.Object3D[] = [];
async function loadConcept() {
  if (concept) return;
  const g = await new GLTFLoader().loadAsync("/assets/models/CarConcept/CarConcept.glb");
  const root = g.scene; const bb = new THREE.Box3().setFromObject(root), size = bb.getSize(new THREE.Vector3());
  const along = size.x >= size.z ? "x" : "z";
  const holder = new THREE.Group(), s = 4.4 / Math.max(size.x, size.z);
  root.scale.setScalar(s);
  const c = bb.getCenter(new THREE.Vector3()).multiplyScalar(s);
  root.position.set(-c.x, -bb.min.y * s, -c.z);
  const inner = new THREE.Group(); inner.add(root);
  if (along === "z") inner.rotation.y = Math.PI / 2;       // model length along z -> align to +x forward
  holder.add(inner); concept = holder;
  holder.traverse((o) => { o.castShadow = true; o.receiveShadow = true; });
}
function conceptAt(i: number) {
  while (conceptPool.length <= i) { const c = SkeletonUtils.clone(concept!); scene.add(c); conceptPool.push(c); }
  return conceptPool[i];
}

interface Placed { id: number; kind: "vehicle" | "signal"; type: string; x: number; z: number; h: number; L: number; W: number; H: number }
const idRT = new THREE.WebGLRenderTarget(AI_W, AI_H, { type: THREE.UnsignedByteType });
const idBuf = new Uint8Array(AI_W * AI_H * 4);
const basicId = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false, toneMapped: false });

function stage(style: Style | "concept", seed: number) {
  setSeed(1000 + seed);
  for (const c of traffic.cars) c.visible = false;
  // ego pose: random road/direction/lane; 40% just before an intersection
  const egoLane = lanes[Math.floor(rnd() * lanes.length)];
  const nearX = rnd() < 0.4;
  const centres = ROADS.map((c) => (c - (egoLane.axis === 0 ? egoLane.start.x : egoLane.start.y)) * egoLane.dir).filter((s) => s > 60 && s < egoLane.length - 20);
  const s0 = nearX && centres.length ? centres[Math.floor(rnd() * centres.length)] - 28 - rnd() * 22 : 40 + rnd() * (egoLane.length - 120);
  const p = lanePoint(egoLane, s0, (rnd() - 0.5) * 0.6);
  ego.reset(p.x, p.y, egoLane.heading + (rnd() - 0.5) * 0.06);
  car.g.position.set(ego.x, 0, ego.z); car.g.rotation.y = ego.h;
  // vehicles ahead: same direction, oncoming, and crossing traffic near intersections
  const placed: Placed[] = [];
  const nVeh = 3 + Math.floor(rnd() * 5);
  const sameDir = lanes.filter((l) => l.axis === egoLane.axis && l.road === egoLane.road && l.dir === egoLane.dir);
  const oncoming = lanes.filter((l) => l.axis === egoLane.axis && l.road === egoLane.road && l.dir !== egoLane.dir);
  const pool = new Map<string, number[]>();
  for (const c of traffic.cars) { if (!pool.has(c.type)) pool.set(c.type, []); pool.get(c.type)!.push(c.id); }
  let conceptN = 0;
  for (let k = 0; k < nVeh; k++) {
    const r = rnd();
    let lane: Lane, s: number;
    const ahead = 7 + rnd() * 58;
    if (r < 0.55) { lane = sameDir[Math.floor(rnd() * sameDir.length)]; s = s0 + ahead; }
    else if (r < 0.85) { lane = oncoming[Math.floor(rnd() * oncoming.length)]; s = lane.length - (s0 + ahead); }
    else {
      const xs = ROADS.filter((c) => { const d = (c - (egoLane.axis === 0 ? egoLane.start.x : egoLane.start.y)) * egoLane.dir - s0; return d > 15 && d < 70; });
      if (!xs.length) { lane = sameDir[0]; s = s0 + ahead; }
      else {
        const cx = xs[0], cross = lanes.filter((l) => l.axis !== egoLane.axis && l.road === cx);
        lane = cross[Math.floor(rnd() * cross.length)];
        const egoRoadC = egoLane.road, cs = (egoRoadC - (lane.axis === 0 ? lane.start.x : lane.start.y)) * lane.dir;
        s = cs + (rnd() - 0.5) * 30;
      }
    }
    if (s < 5 || s > lane.length - 5) continue;
    let type: VType = pickType();
    if (style === "concept") type = "sedan";
    const S = SPEC[type];
    const q = lanePoint(lane, s, type === "motorcycle" ? 0.6 : (rnd() - 0.5) * 0.3);
    if (placed.some((o) => Math.hypot(o.x - q.x, o.z - q.y) < (o.L + S.L) / 2 + 1.5)) continue;
    if (Math.hypot(q.x - ego.x, q.y - ego.z) < 6) continue;
    const h = lane.heading;
    if (style === "concept") {
      const m = conceptAt(conceptN++); m.position.set(q.x, 0, q.y); m.rotation.y = h; m.visible = true;
      placed.push({ id: 5000 + conceptN - 1, kind: "vehicle", type: "concept_car", x: q.x, z: q.y, h, L: 4.4, W: 1.9, H: 1.3 });
    } else {
      const ids = pool.get(type) || []; const cid = ids.shift(); if (cid === undefined) continue;
      const c = traffic.cars[cid]; c.visible = true; c.x = q.x; c.z = q.y; c.h = h;
      c.paint.setHex(SPEC[type] && [0xf2f2f0, 0xb8bcc2, 0x8a8f96, 0x1c1d21, 0x7a1818, 0x23477a, 0xd8d2c4][Math.floor(rnd() * 7)]);
      if (type === "auto_rickshaw") c.paint.setHex(rnd() < 0.5 ? 0x2f6e2f : 0xe3b51c);
      if (type === "bus") c.paint.setHex([0xb8322a, 0x1f5fa8, 0xe8e6e0][Math.floor(rnd() * 3)]);
      placed.push({ id: c.id, kind: "vehicle", type, x: q.x, z: q.y, h, L: S.L, W: S.W, H: S.H });
    }
  }
  for (let i = conceptN; i < conceptPool.length; i++) conceptPool[i].visible = false;
  traffic.setStyle(style === "concept" ? "real" : style);
  traffic.sync(new THREE.Vector3(ego.x, 0, ego.z), 1e9);
  const t = rnd() * 60; world.paintSignals(t);
  return { placed, signalTime: t };
}

function idPass() {
  // flat id colours on vehicles + signal heads only; everything else hidden
  const savedVis = world.group.visible, savedBg = scene.background, savedFog = scene.fog, savedSky = sky.visible;
  world.group.visible = false; sky.visible = false; scene.background = new THREE.Color(0, 0, 0); scene.fog = null;
  const restore: (() => void)[] = [];
  const allIm = [...traffic.fleet.meshes, ...traffic.petal];
  const real = traffic.style === "real";
  for (const im of allIm) {
    const m0 = im.material; im.material = basicId; restore.push(() => { im.material = m0; });
    const colors = im.instanceColor!.array.slice(); restore.push(() => { im.instanceColor!.array.set(colors); im.instanceColor!.needsUpdate = true; });
  }
  // map car id -> instance slot per style
  for (const c of traffic.cars) {
    if (c.inst < 0) continue;
    const col = idColor(c.id);
    if (real) for (const im of traffic.fleet.byType[c.type]) im.setColorAt(c.inst, col);
    else for (const im of traffic.petal) im.setColorAt(c.inst, col);
  }
  for (const im of allIm) im.instanceColor!.needsUpdate = true;
  // signal heads (instanced, in the world group) are re-parented temporarily
  const heads = world.signalHeads, lamps = world.signalLamps;
  const hParent = heads.parent!, hm = heads.material, lm = lamps.material;
  scene.add(heads); scene.add(lamps); heads.material = basicId; lamps.material = basicId;
  const hc = heads.instanceColor!.array.slice(), lc = lamps.instanceColor!.array.slice();
  signals.forEach((_, n) => { const c = idColor(20000 + n); heads.setColorAt(n, c); for (const k of [0, 1, 2]) lamps.setColorAt(n * 3 + k, c); });
  heads.instanceColor!.needsUpdate = true; lamps.instanceColor!.needsUpdate = true;
  // concept clones
  conceptPool.forEach((m, i) => m.traverse((o) => {
    const me = o as THREE.Mesh; if (!me.isMesh) return; const m0 = me.material;
    me.material = new THREE.MeshBasicMaterial({ color: idColor(5000 + i), fog: false, toneMapped: false });
    restore.push(() => { me.material = m0; });
  }));
  renderer.setRenderTarget(idRT); renderer.render(scene, aiCam.cam); renderer.setRenderTarget(null);
  renderer.readRenderTargetPixels(idRT, 0, 0, AI_W, AI_H, idBuf);
  // restore
  restore.forEach((f) => f());
  heads.material = hm; lamps.material = lm; heads.instanceColor!.array.set(hc); lamps.instanceColor!.array.set(lc);
  heads.instanceColor!.needsUpdate = true; lamps.instanceColor!.needsUpdate = true; hParent.add(heads); hParent.add(lamps);
  world.group.visible = savedVis; sky.visible = savedSky; scene.background = savedBg; scene.fog = savedFog;
  // visible boxes per id (flip y: GL rows are bottom-up)
  const boxes = new Map<number, number[]>();
  for (let y = 0; y < AI_H; y++) for (let x = 0; x < AI_W; x++) {
    const o = ((AI_H - 1 - y) * AI_W + x) * 4, id = decodeId(idBuf[o], idBuf[o + 1], idBuf[o + 2]);
    if (id < 0) continue;
    const b = boxes.get(id); if (!b) boxes.set(id, [x, y, x, y, 1]); else { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); b[4]++; }
  }
  return boxes;
}

function fullBox(p: Placed): number[] | null {
  // projected box of the object's oriented 3D bounds (to estimate occlusion / truncation)
  const pts: THREE.Vector3[] = [], f = [Math.cos(p.h), -Math.sin(p.h)], l = [f[1], -f[0]];
  for (const a of [-1, 1]) for (const b of [-1, 1]) for (const y of [0, p.H]) pts.push(new THREE.Vector3(p.x + f[0] * a * p.L / 2 + l[0] * b * p.W / 2, y, p.z + f[1] * a * p.L / 2 + l[1] * b * p.W / 2));
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const v of pts) { const q = v.project(aiCam.cam); if (q.z > 1) return null; const u = (q.x + 1) / 2 * AI_W, w = (1 - q.y) / 2 * AI_H; x0 = Math.min(x0, u); y0 = Math.min(y0, w); x1 = Math.max(x1, u); y1 = Math.max(y1, w); }
  return [x0, y0, x1, y1];
}

async function captureFrame(style: Style | "concept", seed: number) {
  capturing = true;
  if (style === "concept") await loadConcept(); else conceptPool.forEach((m) => (m.visible = false));
  const { placed, signalTime } = stage(style, seed);
  car.g.updateMatrixWorld(true); aiCam.mount(car.g);
  sunLight.position.set(ego.x + sun.x * 120, sun.y * 120, ego.z + sun.z * 120); sunLight.target.position.set(ego.x, 0, ego.z); sunLight.target.updateMatrixWorld();
  aiCam.render(scene);
  const px = await aiCam.read(); const blob = await aiCam.jpeg(px, 0.92);
  const jpeg = await new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.readAsDataURL(blob); });
  const boxes = idPass();
  const gt: Record<string, unknown>[] = [];
  for (const p of placed) {
    const b = boxes.get(p.id); if (!b) continue;
    const fb = fullBox(p); let vis = 1;
    if (fb) { const fa = (fb[2] - fb[0]) * (fb[3] - fb[1]); vis = fa > 0 ? ((b[2] - b[0]) * (b[3] - b[1])) / fa : 1; }
    gt.push({ id: p.id, kind: "vehicle", type: p.type, box: b.slice(0, 4), pixels: b[4], dist: Math.hypot(p.x - ego.x, p.z - ego.z), visible_ratio: Math.min(1, vis) });
  }
  signals.forEach((s, n) => {
    const b = boxes.get(20000 + n); if (!b) return;
    const dist = Math.hypot(s.x - ego.x, s.z - ego.z);
    const facing = Math.sin(s.ry) * (ego.x - s.x) + Math.cos(s.ry) * (ego.z - s.z) > 0;   // lamp side towards the camera
    gt.push({ id: 20000 + n, kind: "signal", type: "traffic_signal", box: b.slice(0, 4), pixels: b[4], dist, facing,
      state: ["red", "yellow", "green"][signalStateFor(s, signalTime)] });
  });
  capturing = false;
  return { jpeg, gt, meta: { style, seed, ego: { x: ego.x, z: ego.z, h: ego.h } } };
}
import { signalState } from "./street";
function signalStateFor(s: { i: number; j: number; axis: 0 | 1 }, t: number) { return signalState(s.i, s.j, s.axis, t); }

function stats() {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return { fps: perf.fps, frameCpuMs: med(perf.frameMs), drawCalls: perf.calls, triangles: perf.tris,
    aiRenderMs: med(perf.ai), aiReadbackMs: med(perf.read), aiJpegMs: med(perf.enc), jpegKB: perf.jpegKB,
    lidarMs: med(perf.lidar), heapMB: mem ? mem.usedJSHeapSize / 2 ** 20 : null, quality: QUALITY,
    speedKmh: ego.v * 3.6, trafficCount: traffic.cars.length, style: traffic.style, gpuTextures: renderer.info.memory.textures,
    gpuGeometries: renderer.info.memory.geometries };
}
function resetTraffic() { setSeed(7); for (const c of traffic.cars) c.visible = true; conceptPool.forEach((m) => (m.visible = false)); spawn(START, 40); }

declare global { interface Window { __avsim: unknown } }
window.__avsim = { captureFrame, stats, resetTraffic, setStyle: (s: Style) => traffic.setStyle(s), keys,
  setView: (v: "fpv" | "chase") => { view = v; }, WB, extent: EXT };
