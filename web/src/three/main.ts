// Three.js street simulator: player car (PetalBot design), GLB traffic fleet, lane graph, virtual RGB camera
// + LiDAR, performance HUD, and the evaluation capture API (scripts/threejs_*). Keep-left Indian traffic.
import * as THREE from "three";
import { Sky } from "three/examples/jsm/objects/Sky.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { makeMaterials, setSeed, rnd } from "./kit";
import { buildCar } from "./petalCar";
import { buildWorld, lanes, laneAt, lanePoint, signals, signalState, ROADS, type Lane } from "./street";
import { Traffic, pickType, PAINTS } from "./traffic";
import { GlbFleet } from "./fleet";
import { EgoDynamics, type Action } from "./dynamics";
import { AICamera, Lidar, EGO_LAYER, idColor, decodeId, AI_W, AI_H } from "./sensors";
import { Mirrors, drawCluster, drawCentre, type DashState } from "./cockpit";

// ---------------- quality presets ----------------
const Q = new URLSearchParams(location.search);
const QUALITY = (Q.get("q") || "med") as "low" | "med" | "high";
const PRESET = { low: { pr: 0.75, shadow: 0, aa: false, traffic: 70 }, med: { pr: 1, shadow: 2048, aa: true, traffic: 110 },
  high: { pr: Math.min(devicePixelRatio, 1.5), shadow: 4096, aa: true, traffic: 150 } }[QUALITY];

export const renderer = new THREE.WebGLRenderer({ antialias: PRESET.aa, powerPreference: "high-performance" });
renderer.setPixelRatio(PRESET.pr);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.85;
renderer.shadowMap.enabled = PRESET.shadow > 0; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;   // shadow map rendered once per frame, reused by the AI camera and mirrors
document.body.prepend(renderer.domElement);

export const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0xcfd9e2, 140, 430);
const sky = new Sky(); sky.scale.setScalar(4000); scene.add(sky);
const sun = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - 38), THREE.MathUtils.degToRad(140));
Object.assign(sky.material.uniforms.sunPosition.value, sun);
sky.material.uniforms.turbidity.value = 4; sky.material.uniforms.rayleigh.value = 1.1;
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.55;
scene.add(new THREE.HemisphereLight(0xdfe9f5, 0x5d5a52, 0.9));
const sunLight = new THREE.DirectionalLight(0xfff2df, 2.6);
sunLight.position.copy(sun).multiplyScalar(120); sunLight.castShadow = PRESET.shadow > 0;
if (PRESET.shadow) {
  sunLight.shadow.mapSize.set(PRESET.shadow, PRESET.shadow);
  Object.assign(sunLight.shadow.camera, { left: -70, right: 70, top: 70, bottom: -70, near: 10, far: 300 });
  sunLight.shadow.bias = -0.0004; sunLight.shadow.normalBias = 0.03;
  sunLight.shadow.camera.layers.enable(EGO_LAYER);
}
scene.add(sunLight); scene.add(sunLight.target);

setSeed(7); makeMaterials();
const world = buildWorld(scene);
for (let i = 0; i < world.signalHeads.count; i++) world.signalHeads.setColorAt(i, new THREE.Color(1, 1, 1));
const loading = document.getElementById("msg")!; loading.textContent = "Loading vehicles…"; loading.style.display = "block"; loading.style.color = "#e8ecf1";
const fleet = await GlbFleet.load(scene, 40);
loading.style.display = "none"; loading.style.color = "";
setSeed(11);
export const traffic = new Traffic(fleet, PRESET.traffic);

// ---------------- player car (PetalBot design) ----------------
export const car = buildCar(0x9e1b1b);
car.g.traverse((o) => o.layers.set(EGO_LAYER));
scene.add(car.g);
const mirrors = new Mirrors(car);   // after the layer pass: mirror cameras see layer 0 (world + traffic)
export const ego = new EgoDynamics();
const START = lanes.find((l) => l.axis === 0 && l.road === 0 && l.dir === 1 && l.idx === 1)!;
function spawn(lane: Lane, s: number) {
  const p = lanePoint(lane, s); ego.reset(p.x, p.y, lane.heading);
  for (const c of traffic.cars) if (c.lane === lane && Math.abs(c.s - s) < 30) c.s = (s + 60 + rnd() * 40) % lane.length;
}
spawn(START, 40);

export const cam = new THREE.PerspectiveCamera(66, innerWidth / innerHeight, 0.06, 1200);
cam.layers.enable(EGO_LAYER);
addEventListener("resize", () => { renderer.setSize(innerWidth, innerHeight); cam.aspect = innerWidth / innerHeight; cam.updateProjectionMatrix(); });

export const aiCam = new AICamera(renderer);
export const lidar = new Lidar();

// ---------------- input (game-style ramps, same feel as the MetaDrive UI) ----------------
export const keys: Record<string, boolean> = {};
let view: "fpv" | "chase" = "fpv", paused = false;
addEventListener("keydown", (e) => {
  keys[e.code] = true;
  if (e.code === "KeyC") view = view === "fpv" ? "chase" : "fpv";
  if (e.code === "KeyP") paused = !paused;
  if (e.code === "Backspace") { spawn(START, 40); msg(""); }
  if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab"].includes(e.code)) e.preventDefault();
});
addEventListener("keyup", (e) => { keys[e.code] = false; });
const drv = { thr: 0, brk: 0, st: 0 };
export function manualAction(dt: number): Action {
  const up = keys.KeyW || keys.ArrowUp, dn = keys.KeyS || keys.ArrowDown, l = keys.KeyA || keys.ArrowLeft, r = keys.KeyD || keys.ArrowRight;
  const appr = (v: number, t: number, rate: number) => (v < t ? Math.min(t, v + rate * dt) : Math.max(t, v - rate * dt));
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
export const perf = { frames: 0, t0: performance.now(), fps: 0, frameMs: [] as number[], ai: [] as number[], read: [] as number[],
  enc: [] as number[], lidar: [] as number[], mirror: [] as number[], jpegKB: 0, calls: 0, tris: 0 };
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

// AI frame pipeline (20 Hz): render -> async readback -> JPEG. A consumer (backend link) can take the frames.
let aiBusy = false, lastAi = 0, lastPreview = 0;
export const aiHooks: { onFrame: ((blob: Blob, meta: { t: number; seq: number }) => void) | null } = { onFrame: null };
let aiSeq = 0;
async function aiTick(now: number) {
  if (aiBusy || now - lastAi < 50) return;
  lastAi = now; aiBusy = true;
  aiCam.mount(car.g); aiCam.render(scene); perf.ai.push(aiCam.lastMs);
  try {
    const px = await aiCam.read(); perf.read.push(aiCam.lastReadMs);
    const t0 = performance.now(); const blob = await aiCam.jpeg(px); perf.enc.push(performance.now() - t0); perf.jpegKB = blob.size / 1024;
    aiSeq++;
    if (aiHooks.onFrame) aiHooks.onFrame(blob, { t: simT, seq: aiSeq });
    else if (now - lastPreview > 200) { lastPreview = now; const bmp = await createImageBitmap(blob); aiCtx.drawImage(bmp, 0, 0, 384, 216); bmp.close(); }
  } finally { aiBusy = false; }
  for (const k of ["ai", "read", "enc"] as const) if (perf[k].length > 200) perf[k].splice(0, 100);
}

// ---------------- main loop ----------------
export let simT = 0;
let last = performance.now(), lastLidar = 0, lastDash = 0, crashed = false, odo = 0;
export const control: { source: (dt: number) => Action; mode: () => "MANUAL" | "AUTOPILOT"; accSetKmh: number | null;
  alert: string | null; alertLevel: 0 | 1 | 2; aiStatus: string } =
  { source: manualAction, mode: () => (control.source === manualAction ? "MANUAL" : "AUTOPILOT"), accSetKmh: null, alert: null, alertLevel: 0, aiStatus: "AI camera 20 Hz · LiDAR 720 rays" };
let lastAction: Action = { steer: 0, throttleBrake: 0 };
function frame(now: number) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  const tf = performance.now();
  if (!paused && !capturing) {
    simT += dt;
    traffic.step(dt, simT, { x: ego.x, z: ego.z, L: ego.L });
    if (!crashed) {
      lastAction = control.source(dt);
      const hit = ego.step(dt, lastAction, traffic.boxes()); odo += ego.v * dt;
      if (hit && hit.kind === "vehicle" && hit.speed > 0.5) { crashed = true; msg("COLLISION"); setTimeout(() => { crashed = false; msg(""); }, 2500); }
    }
    world.paintSignals(simT);
  }
  car.g.position.set(ego.x, 0, ego.z); car.g.rotation.y = ego.h;
  car.tilt.rotation.set(ego.roll, 0, ego.pitch);
  for (const w of car.wheels) { if (w.steer) w.steer.rotation.y = ego.steer; w.spin.rotation.z = -ego.wheelSpin; }
  car.wheel.rotation.x = -(ego.steer / ego.maxSteer) * 2.4;
  car.hands.visible = view === "fpv";
  if (now - lastDash > 200) {
    lastDash = now;
    const ds: DashState = { kmh: ego.v * 3.6, gear: ego.v > 0.2 || lastAction.throttleBrake > 0 ? "D" : "P", mode: control.mode(), accSetKmh: control.accSetKmh,
      throttle: Math.max(0, lastAction.throttleBrake), brake: Math.max(0, -lastAction.throttleBrake), alert: crashed ? "COLLISION" : control.alert,
      alertLevel: crashed ? 2 : control.alertLevel, odoKm: 1240 + odo / 1000, steerDeg: ego.steer * 57.3, aiStatus: control.aiStatus };
    drawCluster(car.cluster.canvas, ds); car.cluster.tex.needsUpdate = true;
    drawCentre(car.centre.canvas, ego, ds); car.centre.tex.needsUpdate = true;
  }
  sunLight.position.set(ego.x + sun.x * 120, sun.y * 120, ego.z + sun.z * 120); sunLight.target.position.set(ego.x, 0, ego.z);
  setCam(dt);
  if (freeCam) { cam.position.copy(freeCam.p); cam.lookAt(freeCam.t); if (cam.fov !== 50) { cam.fov = 50; cam.near = 0.2; cam.updateProjectionMatrix(); } }
  traffic.sync(freeCam ? freeCam.t : cam.position);
  if (!capturing) {
    renderer.shadowMap.needsUpdate = true;
    renderer.render(scene, cam);
    perf.calls = renderer.info.render.calls; perf.tris = renderer.info.render.triangles;
    if (view === "fpv" && !freeCam) { mirrors.update(renderer, scene); perf.mirror.push(mirrors.lastMs); if (perf.mirror.length > 200) perf.mirror.splice(0, 100); }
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
      `AV Sim · Three.js street (quality: ${QUALITY})`,
      `FPS ${perf.fps.toFixed(0)}   frame CPU ${med(perf.frameMs).toFixed(1)} ms   draw calls ${perf.calls}   tris ${(perf.tris / 1000).toFixed(0)}k`,
      `AI camera 960x540 @20Hz: render ${med(perf.ai).toFixed(1)} ms · readback ${med(perf.read).toFixed(1)} ms · JPEG ${med(perf.enc).toFixed(1)} ms (${perf.jpegKB.toFixed(0)} KB)`,
      `LiDAR 720 rays @20Hz: ${med(perf.lidar).toFixed(2)} ms   mirrors ${med(perf.mirror).toFixed(1)} ms/frame   JS heap ${mem ? (mem.usedJSHeapSize / 2 ** 20).toFixed(0) + " MB" : "n/a"}`,
      `speed ${(ego.v * 3.6).toFixed(0)} km/h   steer ${(ego.steer * 57.3).toFixed(1)} deg   lane ${lane ? lane.id : "-"}   traffic ${traffic.cars.length}`,
      `W/S/A/D drive · Space brake · C camera · Backspace restart · P pause`,
    ].join("\n");
  }
}
requestAnimationFrame(frame);

// =====================================================================================================
// Evaluation capture (scoring only): staged layouts with the real traffic fleet, AI frame + exact visible GT.
// =====================================================================================================
let capturing = false;
interface Placed { id: number; type: string; x: number; z: number; h: number; L: number; W: number; H: number }
const idRT = new THREE.WebGLRenderTarget(AI_W, AI_H, { type: THREE.UnsignedByteType });
const idBuf = new Uint8Array(AI_W * AI_H * 4);
const basicId = new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false, toneMapped: false });

function stage(seed: number) {
  setSeed(1000 + seed);
  for (const c of traffic.cars) c.visible = false;
  const egoLane = lanes[Math.floor(rnd() * lanes.length)];
  const nearX = rnd() < 0.4;
  const centres = ROADS.map((c) => (c - (egoLane.axis === 0 ? egoLane.start.x : egoLane.start.y)) * egoLane.dir).filter((s) => s > 60 && s < egoLane.length - 20);
  const s0 = nearX && centres.length ? centres[Math.floor(rnd() * centres.length)] - 28 - rnd() * 22 : 40 + rnd() * (egoLane.length - 120);
  const p = lanePoint(egoLane, s0, (rnd() - 0.5) * 0.6);
  ego.reset(p.x, p.y, egoLane.heading + (rnd() - 0.5) * 0.06);
  car.g.position.set(ego.x, 0, ego.z); car.g.rotation.y = ego.h;
  const placed: Placed[] = [];
  const sameDir = lanes.filter((l) => l.axis === egoLane.axis && l.road === egoLane.road && l.dir === egoLane.dir);
  const oncoming = lanes.filter((l) => l.axis === egoLane.axis && l.road === egoLane.road && l.dir !== egoLane.dir);
  const used = new Set<number>();
  const nVeh = 3 + Math.floor(rnd() * 5);
  for (let k = 0; k < nVeh; k++) {
    const r = rnd(); let lane: Lane, s: number; const ahead = 7 + rnd() * 58;
    if (r < 0.55) { lane = sameDir[Math.floor(rnd() * sameDir.length)]; s = s0 + ahead; }
    else if (r < 0.85) { lane = oncoming[Math.floor(rnd() * oncoming.length)]; s = lane.length - (s0 + ahead); }
    else {
      const xs = ROADS.filter((c) => { const d = (c - (egoLane.axis === 0 ? egoLane.start.x : egoLane.start.y)) * egoLane.dir - s0; return d > 15 && d < 70; });
      if (!xs.length) { lane = sameDir[0]; s = s0 + ahead; }
      else { const cross = lanes.filter((l) => l.axis !== egoLane.axis && l.road === xs[0]); lane = cross[Math.floor(rnd() * cross.length)]; s = (egoLane.road - (lane.axis === 0 ? lane.start.x : lane.start.y)) * lane.dir + (rnd() - 0.5) * 30; }
    }
    if (s < 5 || s > lane.length - 5) continue;
    const type = pickType();
    const c = traffic.cars.find((x) => x.type === type && !used.has(x.id)); if (!c) continue;
    const q = lanePoint(lane, s, type === "motorcycle" || type === "auto_rickshaw" ? 0.6 : (rnd() - 0.5) * 0.3);
    if (placed.some((o) => Math.hypot(o.x - q.x, o.z - q.y) < (o.L + c.L) / 2 + 1.5) || Math.hypot(q.x - ego.x, q.y - ego.z) < 6) continue;
    used.add(c.id); c.visible = true; c.x = q.x; c.z = q.y; c.h = lane.heading;
    const pal = PAINTS[type] || PAINTS.sedan; c.paint.setHex(pal[Math.floor(rnd() * pal.length)]);
    placed.push({ id: c.id, type, x: q.x, z: q.y, h: lane.heading, L: c.L, W: c.W, H: c.model.v.H });
  }
  traffic.sync(new THREE.Vector3(ego.x, 0, ego.z), 1e9);
  const t = rnd() * 60; world.paintSignals(t);
  return { placed, signalTime: t };
}

function idPass() {
  const savedBg = scene.background, savedFog = scene.fog;
  world.group.visible = false; sky.visible = false; scene.background = new THREE.Color(0, 0, 0); scene.fog = null;
  const restore: (() => void)[] = [];
  for (const im of fleet.meshes) {
    const m0 = im.material; im.material = basicId; restore.push(() => { im.material = m0; });
    const colors = im.instanceColor!.array.slice(); restore.push(() => { im.instanceColor!.array.set(colors); im.instanceColor!.needsUpdate = true; });
  }
  for (const c of traffic.cars) { if (c.inst < 0) continue; const col = idColor(c.id); for (const im of c.model.meshes) im.setColorAt(c.inst, col); }
  for (const im of fleet.meshes) im.instanceColor!.needsUpdate = true;
  const heads = world.signalHeads, lamps = world.signalLamps, hParent = heads.parent!, hm = heads.material, lm = lamps.material;
  scene.add(heads); scene.add(lamps); heads.material = basicId; lamps.material = basicId;
  const hc = heads.instanceColor!.array.slice(), lc = lamps.instanceColor!.array.slice();
  signals.forEach((_, n) => { const c = idColor(20000 + n); heads.setColorAt(n, c); for (const k of [0, 1, 2]) lamps.setColorAt(n * 3 + k, c); });
  heads.instanceColor!.needsUpdate = true; lamps.instanceColor!.needsUpdate = true;
  renderer.setRenderTarget(idRT); renderer.render(scene, aiCam.cam); renderer.setRenderTarget(null);
  renderer.readRenderTargetPixels(idRT, 0, 0, AI_W, AI_H, idBuf);
  restore.forEach((f) => f());
  heads.material = hm; lamps.material = lm; heads.instanceColor!.array.set(hc); lamps.instanceColor!.array.set(lc);
  heads.instanceColor!.needsUpdate = true; lamps.instanceColor!.needsUpdate = true; hParent.add(heads); hParent.add(lamps);
  world.group.visible = true; sky.visible = true; scene.background = savedBg; scene.fog = savedFog;
  const boxes = new Map<number, number[]>();
  for (let y = 0; y < AI_H; y++) for (let x = 0; x < AI_W; x++) {
    const o = ((AI_H - 1 - y) * AI_W + x) * 4, id = decodeId(idBuf[o], idBuf[o + 1], idBuf[o + 2]);
    if (id < 0) continue;
    const b = boxes.get(id); if (!b) boxes.set(id, [x, y, x, y, 1]); else { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); b[4]++; }
  }
  return boxes;
}

function fullBox(p: Placed): number[] | null {
  const pts: THREE.Vector3[] = [], f = [Math.cos(p.h), -Math.sin(p.h)], l = [f[1], -f[0]];
  for (const a of [-1, 1]) for (const b of [-1, 1]) for (const y of [0, p.H]) pts.push(new THREE.Vector3(p.x + f[0] * a * p.L / 2 + l[0] * b * p.W / 2, y, p.z + f[1] * a * p.L / 2 + l[1] * b * p.W / 2));
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const v of pts) { const q = v.project(aiCam.cam); if (q.z > 1) return null; const u = ((q.x + 1) / 2) * AI_W, w = ((1 - q.y) / 2) * AI_H; x0 = Math.min(x0, u); y0 = Math.min(y0, w); x1 = Math.max(x1, u); y1 = Math.max(y1, w); }
  return [x0, y0, x1, y1];
}

async function captureFrame(seed: number) {
  capturing = true;
  const { placed, signalTime } = stage(seed);
  car.g.updateMatrixWorld(true); aiCam.mount(car.g);
  sunLight.position.set(ego.x + sun.x * 120, sun.y * 120, ego.z + sun.z * 120); sunLight.target.position.set(ego.x, 0, ego.z); sunLight.target.updateMatrixWorld();
  renderer.shadowMap.needsUpdate = true; aiCam.render(scene);
  const blob = await aiCam.jpeg(await aiCam.read(), 0.92);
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
    const facing = Math.sin(s.ry) * (ego.x - s.x) + Math.cos(s.ry) * (ego.z - s.z) > 0;
    gt.push({ id: 20000 + n, kind: "signal", type: "traffic_signal", box: b.slice(0, 4), pixels: b[4], dist: Math.hypot(s.x - ego.x, s.z - ego.z), facing,
      state: ["red", "yellow", "green"][signalState(s.i, s.j, s.axis, signalTime)] });
  });
  capturing = false;
  return { jpeg, gt, meta: { seed, ego: { x: ego.x, z: ego.z, h: ego.h } } };
}

export function stats() {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return { fps: perf.fps, frameCpuMs: med(perf.frameMs), drawCalls: perf.calls, triangles: perf.tris,
    aiRenderMs: med(perf.ai), aiReadbackMs: med(perf.read), aiJpegMs: med(perf.enc), jpegKB: perf.jpegKB,
    lidarMs: med(perf.lidar), mirrorMs: med(perf.mirror), heapMB: mem ? mem.usedJSHeapSize / 2 ** 20 : null, quality: QUALITY,
    speedKmh: ego.v * 3.6, trafficCount: traffic.cars.length, gpuTextures: renderer.info.memory.textures,
    gpuGeometries: renderer.info.memory.geometries };
}
function resetTraffic() { for (const c of traffic.cars) c.visible = true; spawn(START, 40); freeCam = null; paused = false; }

// Debug showroom (asset review only): parks one instance of each fleet model in a row and frames it with a free camera.
let freeCam: { p: THREE.Vector3; t: THREE.Vector3 } | null = null;
function showroom(first: number, n: number, angle = 0.6) {
  paused = true;
  for (const c of traffic.cars) c.visible = false;
  const models = fleet.models.slice(first, first + n);
  const p0 = lanePoint(START, 120, 0), z = p0.y; let x = p0.x;
  const keys: string[] = [];
  for (const m of models) {
    const c = traffic.cars.find((q) => q.model === m); if (!c) continue;
    x += c.L / 2; c.visible = true; c.x = x; c.z = z; c.h = 0; x += c.L / 2 + 2.5; keys.push(m.key);
    const pal = PAINTS[c.type] || PAINTS.sedan; c.paint.setHex(pal[0]);
  }
  const cx = (p0.x + x) / 2, span = x - p0.x, d = span * 0.75 + 6;
  ego.reset(p0.x - 40, z, 0);
  freeCam = { p: new THREE.Vector3(cx + Math.cos(angle) * d * Math.sign(angle) * 0.6, 2.2 + d * 0.12, z + Math.abs(Math.sin(angle)) * d), t: new THREE.Vector3(cx, 0.9, z) };
  traffic.sync(freeCam.p, 1e9);
  return keys;
}

declare global { interface Window { __avsim: unknown } }
window.__avsim = { captureFrame, stats, resetTraffic, keys, showroom, modelCount: () => fleet.models.length,
  freeView: (p: number[] | null, tg?: number[]) => { freeCam = p ? { p: new THREE.Vector3(p[0], p[1], p[2]), t: new THREE.Vector3(tg![0], tg![1], tg![2]) } : null; }, setView: (v: "fpv" | "chase") => { view = v; },
  teleport: (laneId: string, s: number) => { const l = lanes.find((x) => x.id === laneId); if (l) spawn(l, s); }, lanes: () => lanes.map((l) => l.id) };
