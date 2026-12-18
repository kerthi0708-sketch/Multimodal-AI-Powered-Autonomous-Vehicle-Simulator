// Three.js street simulator: player car (PetalBot design), GLB traffic fleet, lane graph, virtual RGB camera
// + LiDAR, link to the existing AI stack (YOLO26s + ByteTrack, fusion, decision engine, supervisor),
// manual / autopilot driving with one physics model, performance HUD, and the evaluation capture API
// (scripts/threejs_*). Keep-left Indian traffic.
import * as THREE from "three";
import { Sky } from "three/examples/jsm/objects/Sky.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { makeMaterials, setSeed, rnd } from "./kit";
import { buildCar } from "./petalCar";
import { buildWorld, lanes, allLanes, laneAt, lanePoint, laneLocal, laneHeading, signals, signalState, stopLines, mapJson, ROADS, type Lane } from "./street";
import { Traffic, pickType, PAINTS } from "./traffic";
import { GlbFleet } from "./fleet";
import { EgoDynamics, type Action } from "./dynamics";
import { AICamera, Lidar, EGO_LAYER, idColor, decodeId, AI_W, AI_H, AI_HFOV, AI_VFOV } from "./sensors";
import { AILink, drawAIWindow, drawOverlay, drawRadarObjects, SIG_COL, type AIReply } from "./ailink";
import { WB } from "./petalCar";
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
  const p = lanePoint(lane, s); ego.reset(p.x, p.y, laneHeading(lane, s));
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
const INPUT = Q.get("input") !== "0";            // ?input=0: ignore the keyboard (automated tests in a visible window)
addEventListener("blur", () => { for (const k in keys) keys[k] = false; });     // no stuck keys after Alt-Tab
addEventListener("keydown", (e) => {
  if (!INPUT) return;
  keys[e.code] = true;
  if (e.code === "KeyC") view = view === "fpv" ? "chase" : "fpv";
  if (e.code === "KeyP") paused = !paused;
  if (e.code === "Backspace") { disengage("restart"); spawn(START, 40); link?.reset(); msg(""); }
  if (e.code === "Tab" && !e.repeat) { if (apEngaged) disengage("driver"); else engage(); }
  if ((e.code === "Equal" || e.code === "NumpadAdd") && !e.repeat) { setKmh = Math.min(50, setKmh + 5); toast(`Set speed ${setKmh} km/h`); }
  if ((e.code === "Minus" || e.code === "NumpadSubtract") && !e.repeat) { setKmh = Math.max(10, setKmh - 5); toast(`Set speed ${setKmh} km/h`); }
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
const msgEl = document.getElementById("msg")!, panel = document.getElementById("panel")!, banner = document.getElementById("banner")!, toastEl = document.getElementById("toast")!;
const overlay = document.getElementById("overlay") as HTMLCanvasElement, ovCtx = overlay.getContext("2d")!;
const fitOverlay = () => { overlay.width = innerWidth; overlay.height = innerHeight; }; fitOverlay(); addEventListener("resize", fitOverlay);
function msg(t: string) { msgEl.textContent = t; msgEl.style.display = t ? "block" : "none"; }
let toastT = 0;
function toast(t: string) { toastEl.textContent = t; toastEl.style.display = "block"; toastT = performance.now(); }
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
  drawRadarObjects(radar, link?.latest ?? null);
}

// AI frame pipeline (20 Hz): render the AI camera, scan the LiDAR and snapshot the ego pose at the SAME instant,
// then async readback -> JPEG -> sensor packet to the AI stack (one packet in flight).
let aiBusy = false, lastAi = 0, lastPreview = 0, aiPaused = false;   // aiPaused: test hook simulating a perception / link stall
let aiSeq = 0;
const AI_URL = Q.get("ai") === "0" ? null : Q.get("ai") || (location.port === "8090" ? `ws://${location.host}/ws/three` : "ws://127.0.0.1:8090/ws/three");
export const link = AI_URL ? new AILink(AI_URL, () => ({ map: mapJson(), model: Q.get("model") === "best" ? "best" : "coco", set_kmh: setKmh,
  camera: { width: AI_W, height: AI_H, hfov_deg: AI_HFOV, vfov_deg: AI_VFOV, height_m: 1.32, forward_m: 0.45 },
  vehicle: { max_steer_deg: (ego.maxSteer * 180) / Math.PI, wheelbase_m: WB } })) : null;
async function aiTick(now: number) {
  if (aiBusy || now - lastAi < 50) return;
  lastAi = now; aiBusy = true;
  aiCam.mount(car.g); aiCam.render(scene); perf.ai.push(aiCam.lastMs);
  const pose = { x: ego.x, z: ego.z, h: ego.h, v: ego.v, steer: ego.steer }, t = simT, camWorld = aiCam.cam.matrixWorld.clone();
  lidar.scan(ego.x, ego.z, ego.h, traffic.boxes()); perf.lidar.push(lidar.lastMs); drawRadar();
  const cloud = Array.from(lidar.cloud, (v) => Math.round(v * 1e4) / 1e4);
  const mode = control.mode(), act = { ...lastAction }, d = { ...drv };
  try {
    const px = await aiCam.read(); perf.read.push(aiCam.lastReadMs);
    const t0 = performance.now(); const blob = await aiCam.jpeg(px); perf.enc.push(performance.now() - t0); perf.jpegKB = blob.size / 1024;
    aiSeq++;
    if (link?.ready && !aiPaused) {
      const [buf, bmp] = await Promise.all([blob.arrayBuffer(), createImageBitmap(blob)]);
      link.send({ seq: aiSeq, t, pose, lidar: cloud, mode, set_kmh: setKmh,
        driver: { throttle: d.thr, brake: d.brk, steer: d.st, steer_cmd: act.steer, tb_cmd: act.throttleBrake } }, buf, camWorld, bmp);
    } else if (now - lastPreview > 200) { lastPreview = now; const bmp = await createImageBitmap(blob); aiCtx.drawImage(bmp, 0, 0, AI_W, AI_H); bmp.close(); }
  } finally { aiBusy = false; }
  for (const k of ["ai", "read", "enc", "lidar"] as const) if (perf[k].length > 200) perf[k].splice(0, 100);
}

// ---------------- driving modes: MANUAL / AUTOPILOT (same physics; autopilot = decision engine output) ----------------
let apEngaged = false, setKmh = 40, apNote = "", aebAssist = false;
const SHORT: Record<string, string> = { COLLISION_RISK: "BRAKE!", AEB_ACTIVE: "AEB", RED_LIGHT: "RED LIGHT!", PEDESTRIAN: "PEDESTRIAN",
  OBSTACLE_AHEAD: "OBSTACLE", LANE_DEPARTURE: "LANE DEPART", PERCEPTION_DEGRADED: "AI DEGRADED", SIGNAL_UNKNOWN: "SIGNAL ?",
  SIGNAL_RED: "RED SIGNAL", SIGNAL_YELLOW: "AMBER", FORWARD_VEHICLE: "VEHICLE AHEAD", AI_LINK: "AI LINK LOST" };
function engage() {
  const r = link?.latest;
  if (!link?.ready) { toast(link ? "Autopilot unavailable: AI backend not ready" : "Autopilot unavailable: AI link disabled (?ai=0)"); return; }
  if (!r || link.age() > 500) { toast("Autopilot unavailable: no recent perception result"); return; }
  if (!r.can_engage || !r.lane_ok) { toast("Autopilot unavailable: not in a mapped lane"); return; }
  apEngaged = true; apNote = ""; toast("AUTOPILOT ENGAGED"); evalEvent("engage", "driver");
}
function disengage(reason: string) {
  if (!apEngaged) return;
  apEngaged = false; drv.st = lastAction.steer; drv.thr = Math.max(lastAction.throttleBrake, 0);       // bumpless hand-back
  toast(reason === "driver" ? "Autopilot disengaged" : `Autopilot disengaged (${reason})`); evalEvent("disengage", reason);
}
function autoAction(dt: number): Action {
  const man = manualAction(dt);
  if (keys.KeyS || keys.ArrowDown || keys.Space) { disengage("brake override"); return man; }
  if (keys.KeyA || keys.KeyD || keys.ArrowLeft || keys.ArrowRight) { disengage("steering override"); return man; }
  const r = link?.latest, age = link ? link.age() : Infinity;
  let a: Action;
  // Stale perception: never brake later than the last PERCEIVED stop point (signal stop line or lead vehicle,
  // minus the distance driven since that result) would require. Brake force: decel = 9 m/s^2 * |throttleBrake|.
  const need = () => { const d = staleStopDistance(); return d === null ? 0 : (ego.v * ego.v) / (2 * Math.max(d, 0.3)) / 9.0; };
  if (!r?.action || age > 1000) { a = { steer: lastAction.steer, throttleBrake: -Math.min(1, Math.max(0.3, need())) }; apNote = "AI LINK LOST · MINIMAL-RISK STOP"; }
  else {
    a = { ...r.action }; apNote = "";
    if (age > 300) {
      a.throttleBrake = Math.min(a.throttleBrake, 0); apNote = "AI result stale · no acceleration";
      const n = need(); if (n > 0.1) a.throttleBrake = Math.min(a.throttleBrake, -Math.min(1, n));
    }
  }
  const aeb = !!(r?.decision as { aeb?: boolean } | null)?.aeb;
  if ((keys.KeyW || keys.ArrowUp) && man.throttleBrake > a.throttleBrake && !aeb) a.throttleBrake = man.throttleBrake;   // accelerator override
  return a;
}
let replySeen: unknown = null, replyOdo = 0;
/** Remaining distance (m) to the nearest stop point in the last AI result, or null. */
function staleStopDistance(): number | null {
  const r = link?.latest; if (!r) return null;
  const ds: number[] = [];
  if (r.signal?.active && r.signal.decision === "STOP" && r.signal.distance_m != null) ds.push(r.signal.distance_m - 1.0);
  const lead = r.objects.find((o) => o.id === r.lead_id);
  if (lead?.range_m != null) ds.push(lead.range_m - 6.0);
  return ds.length ? Math.min(...ds) - (odo - replyOdo) : null;
}
let aebHold = false;
function manualWithAssist(dt: number): Action {
  const a = manualAction(dt);
  const req = !!(link?.latest?.manual_aeb && link.age() < 300);
  // AEB assist overrides the driver (imminent collision only). After an AEB stop the brake is held until the
  // driver lifts off the accelerator, so a pedal still pressed from before cannot creep the car into the obstacle.
  if (req) aebHold = true;
  else if (aebHold && a.throttleBrake <= 0) aebHold = false;
  aebAssist = req || aebHold;
  if (aebAssist) a.throttleBrake = -1;
  return a;
}

// ---------------- main loop ----------------
export let simT = 0;
let last = performance.now(), lastDash = 0, crashed = false, odo = 0;
export const control: { source: (dt: number) => Action; mode: () => "MANUAL" | "AUTOPILOT"; accSetKmh: number | null;
  alert: string | null; alertLevel: 0 | 1 | 2; aiStatus: string } =
  { source: (dt) => (apEngaged ? autoAction(dt) : manualWithAssist(dt)), mode: () => (apEngaged ? "AUTOPILOT" : "MANUAL"), accSetKmh: null, alert: null, alertLevel: 0, aiStatus: "AI camera 20 Hz · LiDAR 720 rays" };
let lastAction: Action = { steer: 0, throttleBrake: 0 };
function frame(now: number) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  const tf = performance.now();
  if (!paused && !capturing) {
    simT += dt;
    traffic.step(dt, simT, { x: ego.x, z: ego.z, L: ego.L });
    if (link?.latest !== replySeen) { replySeen = link?.latest; replyOdo = odo - ego.v * 0.07; }   // pose ~ capture time
    if (!crashed) {
      lastAction = control.source(dt);
      const hit = ego.step(dt, lastAction, traffic.boxes()); odo += ego.v * dt;
      if (hit && hit.speed > 0.5) evalEvent("collision", `${hit.kind}${hit.id != null ? " " + hit.id : ""} at ${(hit.speed * 3.6).toFixed(1)} km/h`);
      if (hit && hit.kind === "vehicle" && hit.speed > 0.5) { crashed = true; disengage("collision"); msg("COLLISION"); setTimeout(() => { crashed = false; msg(""); }, 2500); }
      evalTrack();
    }
    world.paintSignals(simT);
  }
  car.g.position.set(ego.x, 0, ego.z); car.g.rotation.y = ego.h;
  car.tilt.rotation.set(ego.roll, 0, ego.pitch);
  for (const w of car.wheels) { if (w.steer) w.steer.rotation.y = ego.steer; w.spin.rotation.z = -ego.wheelSpin; }
  car.wheel.rotation.x = -(ego.steer / ego.maxSteer) * 2.4;
  car.hands.visible = view === "fpv";
  if (now - lastDash > 200) {
    lastDash = now; updateAIState();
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
    const r = link?.latest ?? null;
    if (!freeCam) drawOverlay(ovCtx, cam, r, link?.rec(r?.det_seq), simT, { autopilot: apEngaged, stale: !!link && link.age() > 300 });
    else ovCtx.clearRect(0, 0, overlay.width, overlay.height);
  }
  if (toastEl.style.display === "block" && now - toastT > 2200) toastEl.style.display = "none";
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
      `AI link ${link ? link.state : "off"}: sent ${link?.sent ?? 0} · replies ${link?.recv ?? 0} · skipped ${link?.dropped ?? 0} · round trip ${med(link?.rtt ?? []).toFixed(0)} ms`,
      `W/S/A/D drive · Space brake · Tab autopilot · +/- set speed · C camera · Backspace restart · P pause`,
    ].join("\n");
  }
}
requestAnimationFrame(frame);

// ---------------- AI state -> cockpit, panel, banner ----------------
if (link) {
  link.onReply = (r, rec) => {
    drawAIWindow(aiCtx, r, rec);
    if (apEngaged && !r.can_engage) disengage("lane not recognised");
    evalReply(r);
  };
  link.connect();
}
const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
function updateAIState() {
  const r = link?.latest ?? null, age = link ? link.age() : Infinity, stale = age > 300;
  const alerts = r && !stale ? [...r.alerts] : [];
  if (link && apEngaged && stale) alerts.unshift({ code: "AI_LINK", level: age > 1000 ? "critical" : "warning", text: apNote || "AI result stale" });
  if (aebAssist) alerts.unshift({ code: "AEB_ACTIVE", level: "critical", text: "Emergency braking (AEB assist)" });
  const top = alerts.find((a) => a.level !== "info") ?? null;
  control.alert = top ? SHORT[top.code] ?? top.code : null; control.alertLevel = top ? (top.level === "critical" ? 2 : 1) : 0;
  control.accSetKmh = apEngaged ? setKmh : null;
  const p = r?.perception;
  control.aiStatus = !link ? "AI link off" : link.state !== "ready" ? `AI ${link.state}…` : `YOLO ${p?.fps ?? 0} FPS · ${p?.inference_ms ?? "-"} ms · LiDAR 720`;
  const crit = alerts.find((a) => a.level === "critical");
  banner.style.display = crit ? "block" : "none";
  if (crit) { banner.textContent = crit.text.toUpperCase(); banner.style.background = "rgba(255,59,48,.92)"; banner.style.color = "#fff"; }
  const dcs = (r?.decision ?? {}) as Record<string, number | string | boolean | null>;
  const sig = r?.signal, lead = r?.objects.find((o) => o.id === r.lead_id);
  const lvlCol = { critical: "rgba(255,59,48,.85)", warning: "rgba(245,166,35,.85)", info: "rgba(61,214,245,.22)" };
  panel.innerHTML = [
    `<div class="mode" style="color:${apEngaged ? "#3dd6f5" : "#e8ecf1"}">${apEngaged ? "AUTOPILOT" : "MANUAL"}</div>`,
    `<div><span class="k">AI link</span> ${link ? esc(link.state) : "off"}${link?.state === "ready" ? ` · ${esc(String(link.info.model_file ?? ""))} · ${esc(String(link.info.device ?? ""))}` : link?.error ? " · " + esc(link.error) : ""}</div>`,
    r ? `<div><span class="k">Perception</span> ${p?.fps ?? 0} FPS · infer ${p?.inference_ms ?? "-"} ms · age ${r.perception_age_s != null ? (r.perception_age_s * 1000).toFixed(0) : "-"} ms · RTT ${med(link!.rtt).toFixed(0)} ms</div>` : "",
    r ? `<div><span class="k">Objects</span> ${r.objects.filter((o) => o.source !== "lidar").length} camera/fused · ${r.objects.filter((o) => o.source === "lidar").length} LiDAR-only</div>` : "",
    apEngaged && r?.decision ? `<div><span class="k">Planner</span> ${esc(String(dcs.state))} · ${esc(String(dcs.reason))} · target ${Number(dcs.target_kmh).toFixed(0)} km/h · set ${setKmh}</div>` : `<div><span class="k">Set speed</span> ${setKmh} km/h (Tab to engage)</div>`,
    lead ? `<div><span class="k">Lead</span> ${esc(lead.class ?? "LiDAR obstacle")} ${lead.range_m?.toFixed(1)} m${lead.ttc_s != null ? ` · TTC ${lead.ttc_s.toFixed(1)} s` : ""}${lead.speed_mps != null ? ` · ${(lead.speed_mps * 3.6).toFixed(0)} km/h` : ""}</div>` : "",
    sig?.active ? `<div><span class="k">Signal</span> <b style="color:${SIG_COL[sig.state ?? "unknown"]}">${esc((sig.state ?? "?").toUpperCase())}</b> (camera) · ${sig.distance_m?.toFixed(0)} m · ${esc(sig.decision)}${sig.reason ? " · " + esc(sig.reason) : ""}</div>` : "",
    r?.lane ? `<div><span class="k">Lane</span> ${esc(String(r.lane.lane_id))} · offset ${Number(r.lane.lateral_offset_m).toFixed(2)} m${r.lane.is_curve ? " · curve" : ""}</div>` : "",
    ...alerts.slice(0, 4).map((a) => `<div class="al" style="background:${lvlCol[a.level]}">${esc(a.text)}</div>`),
  ].join("");
}

// ---------------- evaluation log (SCORING ONLY: ground truth below never reaches the AI stack) ----------------
interface EvalRow { t: number; x: number; z: number; h: number; v: number; mode: string; steer: number; tb: number; off: number | null; laneId: string | null;
  gap: number | null; gapId: number | null; state: string | null; reason: string | null; target: number | null; lead: number | null; sig: string | null; sigGt: string | null;
  sigD: number | null; alerts: string[]; age: number | null; rtt: number | null; leadObj: string | null }
let evalRows: EvalRow[] = [], evalEvents: { t: number; kind: string; detail: string }[] = [];
let prevLane: { lane: Lane; s: number } | null = null;
function evalEvent(kind: string, detail: string) { evalEvents.push({ t: simT, kind, detail }); }
/** ground-truth signal state of the stop line the ego crosses (red-light violations) */
function evalTrack() {
  const l = laneAt(ego.x, ego.z, ego.h); if (!l) { prevLane = null; return; }
  const s = laneLocal(l, ego.x, ego.z).s + ego.L / 2;
  if (prevLane && prevLane.lane === l) for (const st of stopLines(l)) if (prevLane.s < st.s && s >= st.s) {
    const gt = ["red", "yellow", "green"][signalState(st.i, st.j, l.axis, simT)];
    evalEvent("stop_line", `${gt} at ${(ego.v * 3.6).toFixed(1)} km/h`);
  }
  prevLane = { lane: l, s };
}
function evalReply(r: AIReply) {
  const l = laneAt(ego.x, ego.z, ego.h), off = l ? laneLocal(l, ego.x, ego.z).offLeft : null;
  let gap: number | null = null, gapId: number | null = null;              // bumper gap to the nearest vehicle ahead in the ego lane (GT)
  if (l) {
    const se = laneLocal(l, ego.x, ego.z).s;
    for (const c of traffic.cars) {
      if (!c.visible) continue;
      const q = laneLocal(l, c.x, c.z);
      if (Math.abs(q.offLeft) > 1.6 || q.s < se) continue;
      const g = q.s - se - (ego.L + c.L) / 2; if (gap === null || g < gap) { gap = g; gapId = c.id; }
    }
  }
  let sigGt: string | null = null;
  if (r.signal?.active && l) {
    const se = laneLocal(l, ego.x, ego.z).s, st = stopLines(l).filter((q) => q.s - se > -3).sort((a, b) => a.s - b.s)[0];
    if (st) sigGt = ["red", "yellow", "green"][signalState(st.i, st.j, l.axis, simT)];
  }
  const d = (r.decision ?? {}) as Record<string, number | string | null>;
  evalRows.push({ t: simT, x: ego.x, z: ego.z, h: ego.h, v: ego.v, mode: control.mode(), steer: lastAction.steer, tb: lastAction.throttleBrake, off, laneId: l?.id ?? null,
    gap, gapId, state: (d.state as string) ?? null, reason: (d.reason as string) ?? null, target: (d.target_kmh as number) ?? null, lead: (d.lead_range_m as number) ?? null,
    sig: r.signal?.active ? r.signal.state : null, sigGt, sigD: r.signal?.distance_m ?? null, alerts: r.alerts.map((a) => a.code), age: r.perception_age_s,
    rtt: link?.rtt.length ? link.rtt[link.rtt.length - 1] : null,
    leadObj: (() => { const o = r.objects.find((q) => q.id === r.lead_id); return o ? `${o.source}:${o.class ?? "-"}:${o.zone} x=${o.x} y=${o.y} conf=${o.confidence}` : null; })() });
}
function evalLog(clear = true) { const out = { rows: evalRows, events: evalEvents }; if (clear) { evalRows = []; evalEvents = []; } return out; }

// ---------------- test scenarios (staged starting conditions; every vehicle still moves by the same rules) ----------------
function scenario(name: string, autopilot = true) {
  disengage("scenario"); freeCam = null; paused = false; crashed = false; msg("");
  for (const c of traffic.cars) { c.visible = true; c.parked = false; }
  const hideAll = () => { for (const c of traffic.cars) c.visible = false; };
  const L = (id: string) => allLanes.find((l) => l.id === id)!;
  let lane = START, s = 40;
  if (name === "straight") { hideAll(); lane = L("EW0+1"); s = 135; }
  else if (name === "stopped") {
    hideAll(); lane = L("EW0+1"); s = 135;
    const c = traffic.cars.find((q) => q.type === "sedan" || q.type === "hatchback")!;
    c.visible = true; c.parked = true; c.lane = lane; c.s = s + 75; c.v = 0; c.offLeft = 0;
    const p = lanePoint(lane, c.s); c.x = p.x; c.z = p.y; c.h = lane.heading;
  } else if (name === "curve") { hideAll(); lane = L("EW0+1"); s = 425; }
  else if (name === "curve_traffic") { lane = L("EW0+1"); s = 425; }
  else if (name === "traffic") { lane = START; s = 40; }
  else if (name === "manual") { lane = START; s = 40; autopilot = false; }
  spawn(lane, s); traffic.sync(cam.position, 1e9);
  link?.reset(); evalRows = []; evalEvents = []; prevLane = null;
  if (autopilot) { const t0 = performance.now(); const tryEngage = () => { if (link?.latest && link.age() < 300 && link.latest.can_engage) engage(); else if (performance.now() - t0 < 8000) setTimeout(tryEngage, 100); }; setTimeout(tryEngage, 400); }
  return { lane: lane.id, s };
}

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
    const dd = Math.hypot(ego.x - s.x, ego.z - s.z), facingCos = (Math.sin(s.ry) * (ego.x - s.x) + Math.cos(s.ry) * (ego.z - s.z)) / dd;
    gt.push({ id: 20000 + n, kind: "signal", type: "traffic_signal", box: b.slice(0, 4), pixels: b[4], dist: dd, facing: facingCos > 0, facing_cos: facingCos,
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
window.__avsim = { captureFrame, stats, resetTraffic, keys, showroom, modelCount: () => fleet.models.length, scenario, evalLog,
  ai: () => ({ state: link?.state ?? "off", info: link?.info ?? {}, error: link?.error ?? "", latest: link?.latest ?? null, autopilot: apEngaged, setKmh, sent: link?.sent ?? 0, recv: link?.recv ?? 0, dropped: link?.dropped ?? 0, rtt: med(link?.rtt ?? []) }),
  engage, disengage: () => disengage("driver"), setSpeed: (k: number) => { setKmh = k; }, aiPause: (on: boolean) => { aiPaused = on; },
  freeView: (p: number[] | null, tg?: number[]) => { freeCam = p ? { p: new THREE.Vector3(p[0], p[1], p[2]), t: new THREE.Vector3(tg![0], tg![1], tg![2]) } : null; }, setView: (v: "fpv" | "chase") => { view = v; },
  teleport: (laneId: string, s: number) => { const l = lanes.find((x) => x.id === laneId); if (l) spawn(l, s); }, lanes: () => lanes.map((l) => l.id) };
