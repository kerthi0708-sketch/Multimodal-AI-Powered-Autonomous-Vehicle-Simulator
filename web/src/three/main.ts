// Three.js street simulator: player car (PetalBot design), GLB traffic fleet, lane graph, virtual RGB camera
// + LiDAR, link to the existing AI stack (YOLO26s + ByteTrack, fusion, decision engine, supervisor),
// manual / autopilot driving with one physics model, performance HUD, and the evaluation capture API
// (scripts/threejs_*). Keep-left Indian traffic.
import * as THREE from "three";
import { Sky } from "three/examples/jsm/objects/Sky.js";
import { makeMaterials, setSeed, rnd, M, NIGHT_MATS, WIND } from "./kit";
import { DayNight, VehicleGlow } from "./daynight";
import { SpatialAudio } from "./audio";
import { Weather, ContactShadows, VehicleSpray } from "./weather";
import { PostPipeline } from "./post";
import { buildCar } from "./petalCar";
import { buildWorld, lanes, allLanes, laneAt, lanePoint, laneLocal, laneHeading, signals, signalState, stopLines, mapJson, ROADS, onRoad, inIntersection, type Lane } from "./street";
import { Traffic, pickType, PAINTS, type ChaosLevel } from "./traffic";
import { GlbFleet, VehicleExtras } from "./fleet";
import { gearbox } from "./gearbox";
import { EgoDynamics, obbOverlap, type Action, type Gear } from "./dynamics";
import { AICamera, Lidar, EGO_LAYER, idColor, decodeId, AI_W, AI_H, AI_HFOV, AI_VFOV } from "./sensors";
import { AILink, drawAIWindow, drawOverlay, drawRadarObjects, type AIReply } from "./ailink";
import { WB } from "./petalCar";
import { Mirrors, drawCluster, drawCentre, type DashState } from "./cockpit";
import { Pedestrians } from "./peds";
import { StreetLife } from "./street_life";
import { mountHud, type HudEvent } from "./hud";
import { nav, useNav } from "./nav/nav";
import { mountNav, mountTime } from "./nav/NavUI";
import { PLACES } from "./city/layout";

// ---------------- quality presets ----------------
const Q = new URLSearchParams(location.search);
const QUALITY = (Q.get("q") || "med") as "low" | "med" | "high";
const PRESET = {
  low: { pr: Math.min(devicePixelRatio || 1, 0.75), shadow: 0, aa: false, traffic: 110, peds: 24 },
  med: { pr: Math.min(devicePixelRatio || 1, 1.0), shadow: 2048, aa: true, traffic: 180, peds: 44 },
  high: { pr: Math.min(devicePixelRatio || 1, 1.5), shadow: 4096, aa: true, traffic: 240, peds: 64 },
}[QUALITY];

const TM_MAP = { aces: THREE.ACESFilmicToneMapping, agx: THREE.AgXToneMapping, neutral: THREE.NeutralToneMapping } as const;
type TMName = keyof typeof TM_MAP;
const TM_Q = (Q.get("tm") || "agx").toLowerCase() as TMName;

export const renderer = new THREE.WebGLRenderer({ antialias: PRESET.aa, powerPreference: "high-performance" });
renderer.setPixelRatio(PRESET.pr);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = TM_MAP[TM_Q] ?? THREE.AgXToneMapping;
renderer.toneMappingExposure = 0.92;
renderer.shadowMap.enabled = PRESET.shadow > 0; renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.shadowMap.autoUpdate = false;   // shadow map rendered once per frame, reused by the AI camera and mirrors
document.body.prepend(renderer.domElement);

export const scene = new THREE.Scene();
const fog = new THREE.Fog(0xcfd9e2, 140, 430); scene.fog = fog;
const sky = new Sky(); sky.scale.setScalar(4000); scene.add(sky);
const sun = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - 38), THREE.MathUtils.degToRad(140));
Object.assign(sky.material.uniforms.sunPosition.value, sun);
sky.material.uniforms.turbidity.value = 4; sky.material.uniforms.rayleigh.value = 1.1;
scene.environmentIntensity = 0.55;   // live outdoor sky PMREM is assigned by DayNight
const hemi = new THREE.HemisphereLight(0xdfe9f5, 0x5d5a52, 0.9); scene.add(hemi);
const sunLight = new THREE.DirectionalLight(0xfff2df, 2.6);
sunLight.position.copy(sun).multiplyScalar(120); sunLight.castShadow = PRESET.shadow > 0;
if (PRESET.shadow) {
  sunLight.shadow.mapSize.set(PRESET.shadow, PRESET.shadow);
  Object.assign(sunLight.shadow.camera, { left: -58, right: 58, top: 58, bottom: -58, near: 10, far: 260 });
  sunLight.shadow.bias = -0.00035; sunLight.shadow.normalBias = 0.025;
  sunLight.shadow.camera.layers.enable(EGO_LAYER);
}
scene.add(sunLight); scene.add(sunLight.target);

setSeed(7); makeMaterials();
const world = buildWorld(scene);
for (let i = 0; i < world.signalHeads.count; i++) world.signalHeads.setColorAt(i, new THREE.Color(1, 1, 1));
// day / night from the local clock (?time=21.5 or the time control for a fixed hour)
export const dayNight = new DayNight({ scene, renderer, sky, sunLight, hemi, fog, lampMat: M.lamp as THREE.MeshBasicMaterial, poolMat: M.pool as THREE.MeshBasicMaterial,
  windowMats: NIGHT_MATS.windows, signMats: NIGHT_MATS.signs, lamps: world.lamps }, QUALITY === "low" ? 2 : 4);
const loading = document.getElementById("msg")!; loading.textContent = "Loading vehicles…"; loading.style.display = "block"; loading.style.color = "#e8ecf1";
const fleet = await GlbFleet.load(scene, 80, QUALITY);
loading.style.display = "none"; loading.style.color = "";
setSeed(11);
const CHAOS_Q = (Q.get("chaos") || "normal") as ChaosLevel;
export const traffic = new Traffic(fleet, PRESET.traffic, CHAOS_Q === "calm" || CHAOS_Q === "chaotic" ? CHAOS_Q : "normal");
const glow = new VehicleGlow(scene, PRESET.traffic);
const vehExtras = new VehicleExtras(scene, PRESET.traffic);
const contactShadows = new ContactShadows(scene, PRESET.traffic);
const spray = new VehicleSpray(scene);
const sAudio = new SpatialAudio(Q.get("mute") === "1");
traffic.onHorn = (e) => sAudio.playHorn(e, ego.x, ego.z, ego.h);
loading.textContent = "Loading pedestrians…"; loading.style.display = "block"; loading.style.color = "#e8ecf1";
setSeed(13);
export const peds = await Pedestrians.load(scene, Number(Q.get("peds") ?? PRESET.peds));
setSeed(17);
export const streetLife = new StreetLife(scene, QUALITY);
loading.style.display = "none"; loading.style.color = "";
/** everything physical the LiDAR / collisions see besides buildings: vehicles + pedestrians + animals + cyclists */
const obstacles = () => [...traffic.boxes(), ...peds.boxes(), ...streetLife.boxes()];

// ---------------- player car (PetalBot design) ----------------
export const car = buildCar(0x9e1b1b);
car.g.traverse((o) => o.layers.set(EGO_LAYER));
scene.add(car.g);
const weather = new Weather(scene, car.tilt, Q.get("rain") === "1");
const mirrors = new Mirrors(car);
const beams = [-0.6, 0.6].map((zz) => {
  const l = new THREE.SpotLight(0xfff1d6, 0, 70, 0.42, 0.55, 1.2); l.position.set(1.95, 0.66, zz);
  const tg = new THREE.Object3D(); tg.position.set(22, -0.6, zz * 1.5); car.tilt.add(l); car.tilt.add(tg); l.target = tg; return l;
});   // after the layer pass: mirror cameras see layer 0 (world + traffic)
export const ego = new EgoDynamics();
const START = lanes.find((l) => l.axis === 0 && l.road === 0 && l.dir === 1 && l.idx === 1)!;
function spawn(lane: Lane, s: number) {
  const p = lanePoint(lane, s); ego.reset(p.x, p.y, laneHeading(lane, s));
  for (const c of traffic.cars) if (c.lane === lane && Math.abs(c.s - s) < 30) c.s = (s + 60 + rnd() * 40) % lane.length;
}
spawn(START, 40);

export const cam = new THREE.PerspectiveCamera(66, innerWidth / innerHeight, 0.06, 1200);
cam.layers.enable(EGO_LAYER);
const post = new PostPipeline(renderer, scene, cam, QUALITY, innerWidth, innerHeight, Q.get("post") === "1");
addEventListener("resize", () => { renderer.setSize(innerWidth, innerHeight); post.setSize(innerWidth, innerHeight); cam.aspect = innerWidth / innerHeight; cam.updateProjectionMatrix(); });
addEventListener("pointerdown", () => sAudio.unlock(), { passive: true });

export const aiCam = new AICamera(renderer);
export const lidar = new Lidar();

// ---------------- input (game-style ramps, same feel as the MetaDrive UI) ----------------
export const keys: Record<string, boolean> = {};
let view: "fpv" | "chase" = "fpv", paused = false;
const INPUT = Q.get("input") !== "0";            // ?input=0: ignore the keyboard (automated tests in a visible window)
addEventListener("blur", () => { for (const k in keys) keys[k] = false; });     // no stuck keys after Alt-Tab
addEventListener("keydown", (e) => {
  if (!INPUT) return;
  sAudio.unlock();
  keys[e.code] = true;
  if (e.code === "KeyM" && !e.repeat) { sAudio.setMuted(!sAudio.muted); toast(sAudio.muted ? "Audio muted" : "Audio on"); }
  if (e.code === "KeyC" && !e.repeat) command("camera", {}, "keyboard");
  if (e.code === "KeyI" && !e.repeat) command("ignition", {}, "keyboard");
  if (e.code === "KeyH" && !e.repeat) command("horn", {}, "keyboard");
  if (e.code === "KeyL" && !e.repeat) command("headlights", {}, "keyboard");
  if (e.code === "KeyQ" && !e.repeat) command(veh.indicator === "left" ? "cancel_turn" : "turn_left", {}, "keyboard");
  if (e.code === "KeyE" && !e.repeat) command(veh.indicator === "right" ? "cancel_turn" : "turn_right", {}, "keyboard");
  if (e.code === "KeyX" && !e.repeat) command(veh.stopReq ? "resume" : "stop", {}, "keyboard");
  if (e.code === "KeyR" && !e.repeat) command("record", {}, "keyboard");
  const gearKey: Record<string, Gear> = { KeyF: "D", KeyV: "R", KeyN: "N", KeyB: "P" };
  if (gearKey[e.code] && !e.repeat) command("gear", { position: gearKey[e.code] }, "keyboard");
  if (e.code === "F2") { e.preventDefault(); debugHud = !debugHud; hud.style.display = debugHud ? "block" : "none"; }
  if (e.code === "KeyP") paused = !paused;
  if (e.code === "Backspace") { disengage("restart"); spawn(START, 40); link?.reset(); msg(""); }
  if (e.code === "Tab" && !e.repeat) command(apEngaged ? "manual" : "autopilot", {}, "keyboard");
  if ((e.code === "Equal" || e.code === "NumpadAdd") && !e.repeat) command("set_speed", { kmh: setKmh + 5 }, "keyboard");
  if ((e.code === "Minus" || e.code === "NumpadSubtract") && !e.repeat) command("set_speed", { kmh: setKmh - 5 }, "keyboard");
  if (["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab"].includes(e.code)) e.preventDefault();
});
addEventListener("keyup", (e) => { keys[e.code] = false; });
const drv = { thr: 0, brk: 0, st: 0 };
export function manualAction(dt: number): Action {
  const up = keys.KeyW || keys.ArrowUp, dn = keys.KeyS || keys.ArrowDown, l = keys.KeyA || keys.ArrowLeft, r = keys.KeyD || keys.ArrowRight;
  const appr = (v: number, t: number, rate: number) => (v < t ? Math.min(t, v + rate * dt) : Math.max(t, v - rate * dt));
  drv.thr = appr(drv.thr, up && veh.ignition ? 1 : 0, up ? 3.5 : 6); drv.brk = appr(drv.brk, dn ? 1 : 0, dn ? 3.5 : 6);   // sharp throttle response
  if (keys.Space) drv.brk = 1;
  const kmh = Math.abs(ego.v) * 3.6, lim = 1 - Math.min(kmh / 110, 1) * 0.7, dir = (l ? 1 : 0) - (r ? 1 : 0);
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
    const D = 6.3 + Math.abs(ego.v) * 0.06, e = 0.3;
    const want = new THREE.Vector3(ego.x - Math.cos(ego.h) * D * Math.cos(e), 1 + Math.sin(e) * D, ego.z + Math.sin(ego.h) * D * Math.cos(e));
    const at = new THREE.Vector3(ego.x + Math.cos(ego.h) * 1.2, 1.05, ego.z - Math.sin(ego.h) * 1.2);
    cp.lerp(want, snap ? 1 : 1 - Math.exp(-5 * dt)); ct.lerp(at, snap ? 1 : 1 - Math.exp(-12 * dt)); snap = false;
    cam.position.copy(cp); cam.lookAt(ct);
    if (cam.fov !== 58) { cam.fov = 58; cam.near = 0.25; cam.updateProjectionMatrix(); }
  }
}

// ---------------- HUD, AI preview, radar ----------------
// Driver view is kept clean: detections are drawn only in the AI-camera preview; the engineering read-out is
// hidden unless F2 / ?debug=1.
let debugHud = Q.get("debug") === "1";
const hud = document.getElementById("hud")!, aiCanvas = document.getElementById("ai") as HTMLCanvasElement;
const aiCtx = aiCanvas.getContext("2d")!, radar = (document.getElementById("radar") as HTMLCanvasElement).getContext("2d")!;
const msgEl = document.getElementById("msg")!, banner = document.getElementById("banner")!, toastEl = document.getElementById("toast")!;
const overlay = document.getElementById("overlay") as HTMLCanvasElement, ovCtx = overlay.getContext("2d")!;
const fitOverlay = () => { overlay.width = innerWidth; overlay.height = innerHeight; }; fitOverlay(); addEventListener("resize", fitOverlay);
hud.style.display = debugHud ? "block" : "none";
const MAIN_VIEW_OVERLAY = Q.get("overlay") === "1";   // engineering option: boxes / path in the main view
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
const AI_URL = Q.get("ai") === "0" ? null : Q.get("ai") || (location.port !== "5173" ? `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/three` : "ws://127.0.0.1:8090/ws/three");
export const link = AI_URL ? new AILink(AI_URL, () => ({ map: mapJson(), model: Q.get("model") === "best" ? "best" : "coco", set_kmh: setKmh,
  camera: { width: AI_W, height: AI_H, hfov_deg: AI_HFOV, vfov_deg: AI_VFOV, height_m: 1.32, forward_m: 0.45 },
  vehicle: { max_steer_deg: (ego.maxSteer * 180) / Math.PI, wheelbase_m: WB } })) : null;
async function aiTick(now: number) {
  if (aiBusy || now - lastAi < 50) return;
  lastAi = now; aiBusy = true;
  aiCam.mount(car.g); aiCam.render(scene); perf.ai.push(aiCam.lastMs);
  const pose = { x: ego.x, z: ego.z, h: ego.h, v: ego.v, steer: ego.steer }, t = simT, camWorld = aiCam.cam.matrixWorld.clone(), odoCap = odo;
  lidar.scan(ego.x, ego.z, ego.h, obstacles()); perf.lidar.push(lidar.lastMs); drawRadar();
  const cloud = Array.from(lidar.cloud, (v) => Math.round(v * 1e4) / 1e4);
  const mode = control.mode(), act = { ...lastAction }, d = { ...drv };
  try {
    const px = await aiCam.read(); perf.read.push(aiCam.lastReadMs);
    const t0 = performance.now(); const blob = await aiCam.jpeg(px); perf.enc.push(performance.now() - t0); perf.jpegKB = blob.size / 1024;
    aiSeq++;
    capOdo.set(aiSeq, odoCap); capOdo.delete(aiSeq - 40);        // odometer when this packet's LiDAR scan was taken
    if (link?.ready && !aiPaused) {
      const [buf, bmp] = await Promise.all([blob.arrayBuffer(), createImageBitmap(blob)]);
      link.send({ seq: aiSeq, t, pose, lidar: cloud, mode, set_kmh: setKmh,
        driver: { throttle: d.thr, brake: d.brk, steer: d.st, steer_cmd: act.steer, tb_cmd: act.throttleBrake,
          indicator_left: veh.indicator === "left", indicator_right: veh.indicator === "right" },
        cmd: { turn: apEngaged ? veh.turnReq : null, stop: apEngaged && veh.stopReq, route: apEngaged ? nav.packetRoute() : null },
        vehicle: { ignition: veh.ignition, headlights: veh.headlights, camera: view === "fpv" ? "driver" : "chase", indicator: veh.indicator,
          horn: veh.horn, recording: veh.recording, gear: ego.gear } }, buf, camWorld, bmp);
    } else if (now - lastPreview > 200) { lastPreview = now; const bmp = await createImageBitmap(blob); aiCtx.drawImage(bmp, 0, 0, AI_W, AI_H); bmp.close(); }
  } finally { aiBusy = false; }
  for (const k of ["ai", "read", "enc", "lidar"] as const) if (perf[k].length > 200) perf[k].splice(0, 100);
}

// ---------------- driving modes: MANUAL / AUTOPILOT (same physics; autopilot = decision engine output) ----------------
let apEngaged = false, setKmh = 40, apNote = "", aebAssist = false;
const SHORT: Record<string, string> = { COLLISION_RISK: "BRAKE!", AEB_ACTIVE: "AEB", RED_LIGHT: "RED LIGHT!", PEDESTRIAN: "PEDESTRIAN",
  OBSTACLE_AHEAD: "OBSTACLE", LANE_DEPARTURE: "LANE DEPART", PERCEPTION_DEGRADED: "AI DEGRADED", SIGNAL_UNKNOWN: "SIGNAL ?",
  SIGNAL_RED: "RED SIGNAL", SIGNAL_YELLOW: "AMBER", FORWARD_VEHICLE: "VEHICLE AHEAD", AI_LINK: "AI LINK LOST",
  REAR_AEB: "REAR BRAKE!", REAR_OBSTACLE: "OBSTACLE BEHIND", RECOVERY_FAILED: "CANNOT RECOVER" };
function engage(): string | null {
  const r = link?.latest;
  if (!veh.ignition) { toast("Autopilot unavailable: ignition off"); return "ignition off"; }
  if (!link?.ready) { toast(link ? "Autopilot unavailable: AI backend not ready" : "Autopilot unavailable: AI link disabled (?ai=0)"); return "AI backend not ready"; }
  if (!r || link.age() > 500) { toast("Autopilot unavailable: no recent perception result"); return "no recent perception result"; }
  if (!r.can_engage) { toast("Autopilot unavailable: outside the mapped road network"); return "outside the mapped road network"; }
  if (ego.gear === "P" || ego.gear === "N") { if (Math.abs(ego.v) < 0.3) ego.shift("D"); }
  const rec = !r.lane_ok || !!r.recovery?.active;
  apEngaged = true; apNote = ""; veh.stopReq = false; veh.emergency = false; veh.creep = null; toast(rec ? "AUTOPILOT ENGAGED · returning to a lane" : "AUTOPILOT ENGAGED");
  evalEvent("engage", "driver"); logEvent("info", "AUTOPILOT", rec ? "Autopilot engaged: lane recovery" : "Autopilot engaged");
  return null;
}
function disengage(reason: string) {
  if (!apEngaged) return;
  apEngaged = false; drv.st = lastAction.steer; drv.thr = Math.max(lastAction.throttleBrake, 0);       // bumpless hand-back
  if (veh.turnReq) { veh.turnReq = null; veh.indicator = null; nav.endDriverTurn({ x: ego.x, z: ego.z, h: ego.h, v: ego.v }, simT); }
  toast(reason === "driver" ? "Autopilot disengaged" : `Autopilot disengaged (${reason})`); evalEvent("disengage", reason);
  logEvent(reason === "driver" || reason === "command" ? "info" : "warning", "MANUAL", `Autopilot disengaged (${reason})`);
}

// ---------------- vehicle state + reusable command interface (keyboard, HUD buttons, window.__avsim.command,
// POST /api/three/command relayed over the AI link). Every path goes through command(): one set of rules. ----------------
export const veh = { ignition: true, headlights: false, indicator: null as null | "left" | "right", horn: false,
  turnReq: null as null | "left" | "right", stopReq: false, recording: false, manualStop: false, indicatorT: 0,
  /** stop {mode:"emergency"}: full braking, then held; released only by resume / autopilot activation (or a fresh accelerator press in manual) */
  emergency: false,
  /** drive {direction}: manual low-speed move in the selected gear (R or D) over a set distance, with the AEB assist */
  creep: null as null | { dir: 1 | -1; start: number; dist: number } };
let blinkTimer: ReturnType<typeof setTimeout> | null = null;
let autoLights = false, lightsOverride = false;           // automatic headlights at night (a driver's choice wins until daylight)
let highBeam = false, flashTimer: ReturnType<typeof setTimeout> | null = null;
function applyLights() {
  const on = veh.headlights || highBeam;
  for (const b of beams) { b.intensity = highBeam ? 170 : on ? 60 : 0; b.distance = highBeam ? 140 : 70; b.angle = highBeam ? 0.5 : 0.42; b.target.position.y = highBeam ? 0.2 : -0.6; }
  const k = highBeam ? 4.2 : on ? 3 : 1.5;
  car.head.color.setRGB(k, k * (on ? 0.93 : 0.9), k * (on ? 0.8 : 0.73));
}
function setHeadlights(on: boolean) { veh.headlights = on; applyLights(); }
const events: HudEvent[] = [];
function logEvent(level: "info" | "warning" | "critical", code: string, text: string, sendToBackend = true) {
  events.unshift({ t: simT, level, code, text }); if (events.length > 60) events.length = 60;
  if (sendToBackend) link?.sendText({ type: "event", t: Math.round(simT * 100) / 100, level, code, text });
}
let audio: AudioContext | null = null;
function hornSound(seconds: number) {
  try {
    audio ??= new AudioContext(); void audio.resume();
    const g = audio.createGain(); g.gain.value = 0.0; g.connect(audio.destination);
    const t0 = audio.currentTime; g.gain.setTargetAtTime(0.16, t0, 0.01); g.gain.setTargetAtTime(0, t0 + seconds, 0.03);
    for (const f of [415, 494]) { const o = audio.createOscillator(); o.type = "sawtooth"; o.frequency.value = f; o.connect(g); o.start(t0); o.stop(t0 + seconds + 0.2); }
  } catch { /* no audio device (headless) */ }
}
export function vehicleStatus() {
  const r = link?.latest;
  return { ignition: veh.ignition, mode: control.mode(), speed_kmh: Math.round(Math.abs(ego.v) * 36) / 10, gear: ego.gear, set_kmh: setKmh, camera: view === "fpv" ? "driver" : "chase",
    recovery: r?.recovery ?? null,
    headlights: veh.headlights, indicator: veh.indicator, turn: r?.turn ?? null, turn_request: veh.turnReq, controlled_stop: veh.stopReq,
    recording: veh.recording, ai_link: link?.state ?? "off", emergency_brake: veh.emergency, drive: veh.creep ? (veh.creep.dir < 0 ? "reverse" : "forward") : null, alerts: (r?.alerts ?? []).map((a) => a.code) };
}
type CmdResult = { ok: boolean; message: string };
/** Set by the driver-authentication layer (src/petaledge): returns why a command is refused, or null. */
export const commandGate: { refuse: (name: string, args: Record<string, unknown>) => string | null } = { refuse: () => null };
export function command(name: string, args: Record<string, unknown> = {}, source = "api"): CmdResult {
  const ok = (message: string): CmdResult => { logEvent("info", `CMD_${name.toUpperCase()}`, `${message} (${source})`); return { ok: true, message }; };
  const no = (message: string): CmdResult => { toast(message); logEvent("warning", `CMD_${name.toUpperCase()}`, `Rejected: ${message} (${source})`); return { ok: false, message }; };
  const onArg = (cur: boolean) => (typeof args.on === "boolean" ? args.on : !cur);
  const refused = commandGate.refuse(name, args);
  if (refused) return no(refused);
  switch (name) {
    case "ignition": {
      const on = onArg(veh.ignition);
      if (!on && Math.abs(ego.v) > 1.5) return no("Ignition off refused while moving (stop first)");
      if (!on) { disengage("ignition off"); veh.stopReq = false; veh.emergency = false; veh.creep = null; ego.shift("P"); }
      veh.ignition = on; toast(on ? "Ignition ON" : "Ignition OFF"); return ok(on ? "ignition on" : "ignition off");
    }
    case "autopilot": { if (apEngaged) return ok("autopilot already engaged"); const why = engage(); return why ? no(`Autopilot unavailable: ${why}`) : ok("autopilot engaged"); }
    case "manual": { if (!apEngaged) return ok("already manual"); disengage("command"); return ok("manual mode"); }
    case "stop": {
      veh.creep = null;
      if (args.mode === "emergency") {
        veh.emergency = true; veh.stopReq = true; veh.manualStop = !apEngaged; emLifted = false; toast("EMERGENCY BRAKING");
        logEvent("critical", "EMERGENCY_BRAKE", `Emergency braking (${source})`); return ok("emergency braking, then hold");
      }
      veh.stopReq = true; veh.manualStop = !apEngaged; toast("Controlled stop"); return ok(apEngaged ? "controlled stop planned by the autopilot" : "assisted stop (manual)");
    }
    case "resume": { veh.stopReq = false; veh.manualStop = false; veh.emergency = false; toast("Resume"); return ok("resumed"); }
    case "drive": {
      const dir = args.direction === "reverse" ? -1 : args.direction === "forward" ? 1 : 0;
      if (!dir) return no("drive needs direction forward or reverse");
      if (apEngaged) return no("The autopilot is driving (disengage first)");
      if (!veh.ignition) return no("Ignition off");
      if (veh.emergency) return no("Emergency brake is holding (resume first)");
      if (ego.gear !== (dir < 0 ? "R" : "D")) return no(`Select gear ${dir < 0 ? "R" : "D"} first`);
      if (ego.v * dir < -0.3) return no("Stop the car before changing direction");
      const dist = Math.max(1, Math.min(15, Number(args.distance_m ?? 6) || 6));
      veh.stopReq = false; veh.manualStop = false; veh.creep = { dir, start: odo, dist };
      toast(`${dir < 0 ? "Reversing" : "Moving forward"} slowly (${dist.toFixed(0)} m)`); return ok(`${dir < 0 ? "reverse" : "forward"} ${dist.toFixed(1)} m at walking pace`);
    }
    case "set_speed": {
      const k = Number(args.kmh); if (!Number.isFinite(k)) return no("set_speed needs kmh");
      setKmh = Math.max(10, Math.min(50, Math.round(k))); toast(`Set speed ${setKmh} km/h`); return ok(`set speed ${setKmh} km/h`);
    }
    case "turn_left": case "turn_right": {
      const dir = name === "turn_left" ? "left" : "right";
      veh.indicator = dir; veh.indicatorT = simT;
      if (!apEngaged) { toast(`Indicator ${dir}`); return ok(`indicator ${dir} (manual: driver steers)`); }
      const over = nav.beginDriverTurn();
      veh.turnReq = dir; toast(`Autopilot: ${dir} turn at the next junction${over ? " (route will be recalculated)" : ""}`);
      return ok(`${dir} turn requested${over ? " (navigation reroutes after the turn)" : ""}`);
    }
    case "gear": {
      const g = String(args.position ?? args.gear ?? "").toUpperCase() as Gear;
      if (!["P", "R", "N", "D"].includes(g)) return no("gear position must be P, R, N or D");
      if (apEngaged) return no("The autopilot selects the gear (disengage first)");
      if (!veh.ignition && g !== "P") return no("Ignition off");
      if (g === ego.gear) return ok(`gear ${g}`);
      if (!ego.shift(g)) return no("Stop the car before changing gear");
      veh.creep = null; toast(`Gear ${g}`); return ok(`gear ${g}`);
    }
    case "navigate": {
      // destination by name (place / area / road) or map point {x, z}; the route is planned from the car's lane
      let x = Number(args.x), z = Number(args.z), name = args.name != null ? String(args.name) : undefined;
      if (!Number.isFinite(x) || !Number.isFinite(z)) {
        const q = String(args.to ?? "").trim().toLowerCase();
        const hit = PLACES.find((p) => p.name.toLowerCase() === q) ?? PLACES.find((p) => p.name.toLowerCase().includes(q));
        if (!q || !hit) return no(`Unknown destination "${String(args.to ?? "")}"`);
        x = hit.x; z = hit.z; name = hit.name;
      }
      const why = nav.setDestination(x, z, name, { x: ego.x, z: ego.z, h: ego.h, v: ego.v });
      if (why) return no(`Navigation: ${why}`);
      const st = useNav.getState(); toast(`Route to ${st.dest?.name}: ${(st.route!.length / 1000).toFixed(1)} km`);
      return ok(`route to ${st.dest?.name}: ${Math.round(st.route!.length)} m, ${Math.round(st.route!.eta_s / 60)} min, ${st.route!.legs.length} legs`);
    }
    case "cancel_navigation": { const had = useNav.getState().phase !== "idle"; nav.cancel(); if (had) toast("Navigation cancelled"); return ok(had ? "navigation cancelled" : "no active navigation"); }
    case "cancel_turn": { veh.turnReq = null; veh.indicator = null; nav.endDriverTurn({ x: ego.x, z: ego.z, h: ego.h, v: ego.v }, simT); toast("Turn cancelled"); return ok("turn cancelled"); }
    case "horn": {
      const sec = Math.min(3, Math.max(0.1, Number(args.duration_s ?? 0.6)));
      veh.horn = true; hornSound(sec); setTimeout(() => { veh.horn = false; }, sec * 1000); return ok(`horn ${sec.toFixed(1)} s`);
    }
    case "headlights": {
      if (args.flash != null) {                    // flash the high beam n times (low beam state untouched), then back to before
        const n = Math.round(Number(args.flash));
        if (!(n >= 1 && n <= 10)) return no("flash must be 1 to 10");
        if (flashTimer) return no("High beam is already flashing");
        const before = highBeam; let k = 0;
        const step = () => {
          k += 1; highBeam = k % 2 === 1 ? !before : before; applyLights();
          if (k < 2 * n) flashTimer = setTimeout(step, k % 2 === 1 ? 220 : 260);
          else { flashTimer = null; logEvent("info", "HIGH_BEAM_FLASHED", `High beam flashed ${n} times, headlights back ${veh.headlights ? "on" : "off"}`); }
        };
        step(); return ok(`high beam flashes ${n} times`);
      }
      if (args.blink != null) {                    // blink n times, then back to the state before
        const n = Math.round(Number(args.blink));
        if (!(n >= 1 && n <= 10)) return no("blink must be 1 to 10");
        if (blinkTimer) return no("Headlights are already blinking");
        const before = veh.headlights; let k = 0;
        const step = () => {
          k += 1; setHeadlights(k % 2 === 1 ? !before : before);
          if (k < 2 * n) blinkTimer = setTimeout(step, 300);
          else { blinkTimer = null; logEvent("info", "HEADLIGHTS_BLINKED", `Headlights blinked ${n} times, back ${before ? "on" : "off"}`); }
        };
        step(); return ok(`headlights blink ${n} times`);
      }
      if (blinkTimer) { clearTimeout(blinkTimer); blinkTimer = null; }
      setHeadlights(onArg(veh.headlights)); lightsOverride = true; autoLights = false;
      return ok(veh.headlights ? "headlights on" : "headlights off");
    }
    case "camera": {
      const v = String(args.view ?? "next");
      view = v === "driver" ? "fpv" : v === "chase" ? "chase" : view === "fpv" ? "chase" : "fpv";
      return ok(`camera ${view === "fpv" ? "driver" : "chase"}`);
    }
    case "record": {
      if (!link?.ready) return no("Recording needs the AI backend");
      const on = onArg(veh.recording); link.sendText({ type: "record", on }); veh.recording = on;
      toast(on ? "Recording started" : "Recording stopped"); return ok(on ? "recording started" : "recording stopped");
    }
    case "status": return { ok: true, message: JSON.stringify(vehicleStatus()) };
    default: return no(`Unknown command ${name}`);
  }
}
function autoAction(dt: number): Action {
  const man = manualAction(dt);
  if (!veh.ignition) { disengage("ignition off"); return man; }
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
  const aeb = !!(r?.decision as { aeb?: boolean } | null)?.aeb, recovering = !!r?.recovery?.active;
  // accelerator override: only for normal forward lane driving (never during a recovery manoeuvre or in reverse)
  if ((keys.KeyW || keys.ArrowUp) && man.throttleBrake > a.throttleBrake && !aeb && !recovering && ego.gear === "D") a.throttleBrake = man.throttleBrake;
  // gear requested by the autopilot (D, or R during a recovery manoeuvre): brake to a standstill, then shift
  if (rearBrakeLocal()) a.throttleBrake = -1;              // recovery reversing: same rear safety net
  const want: Gear = r?.action?.gear ?? "D";
  if (want !== ego.gear && r?.action && age <= 1000) {
    a.throttleBrake = Math.min(a.throttleBrake, -0.6);
    if (Math.abs(ego.v) < 0.3 && ego.shift(want)) logEvent("info", "GEAR", `Gear ${want} (autopilot)`);
  }
  if (veh.emergency) a.throttleBrake = -1;            // emergency brake: full braking, then held until resume / activation
  return a;
}
let replySeen: unknown = null, replyOdo = 0;
const capOdo = new Map<number, number>();
/** Remaining distance (m) to the nearest stop point in the last AI result, or null. */
function staleStopDistance(): number | null {
  const r = link?.latest; if (!r) return null;
  const ds: number[] = [];
  if (r.signal?.active && r.signal.decision === "STOP" && r.signal.distance_m != null) ds.push(r.signal.distance_m - 1.0);
  const lead = r.objects.find((o) => o.id === r.lead_id);
  if (lead?.range_m != null) ds.push(lead.range_m - 6.0);
  return ds.length ? Math.min(...ds) - (odo - replyOdo) : null;
}
/** Rear AEB at frame rate: the last LiDAR rear clearance minus the distance reversed since that scan was taken
 * (own odometry), against the stopping distance at 5 m/s^2 plus 0.45 m. Covers the link round trip, which the
 * backend's per-packet check cannot see under load. */
function rearBrakeLocal(): boolean {
  const r = link?.latest;
  if (ego.gear !== "R" || ego.v > -0.15 || r?.rear?.clear_m == null || !link || link.age() > 1000) return false;
  const back = -ego.v, clearNow = r.rear.clear_m - (odo - replyOdo);
  return clearNow < (back * back) / 10 + 0.45 + back * 0.05;
}
let aebHold = false, emLifted = false;
const CREEP_MS = 1.4;                                  // drive command: walking pace (5 km/h)
function manualWithAssist(dt: number): Action {
  const a = manualAction(dt);
  const pedal = keys.KeyW || keys.ArrowUp;
  if (veh.creep) {
    const c = veh.creep, driver = pedal || keys.KeyS || keys.ArrowDown || keys.Space || keys.KeyA || keys.KeyD || keys.ArrowLeft || keys.ArrowRight;
    if (driver || ego.gear !== (c.dir < 0 ? "R" : "D") || !veh.ignition || veh.emergency || veh.stopReq) veh.creep = null;
    else if (odo - c.start >= c.dist) {
      veh.creep = null; veh.stopReq = true; veh.manualStop = true;
      logEvent("info", "DRIVE_DONE", `Slow ${c.dir < 0 ? "reverse" : "forward"} move done (${c.dist.toFixed(0)} m), holding`);
    } else {
      const v = Math.abs(ego.v);
      a.throttleBrake = v < CREEP_MS ? Math.min(0.35, 0.12 + (CREEP_MS - v) * 0.25) : -Math.min(0.4, (v - CREEP_MS) * 0.5);
    }
  }
  const fresh = !!link && link.age() < 300;
  const front = !!(link?.latest?.manual_aeb && fresh && ego.gear === "D");
  const rear = (!!(link?.latest?.rear?.brake && fresh) || rearBrakeLocal()) && ego.gear === "R";   // LiDAR rear-obstacle braking while reversing
  const req = front || rear;
  // AEB assist overrides the driver (imminent collision only). After an AEB stop the brake is held until the
  // driver lifts off the accelerator, so a pedal still pressed from before cannot creep the car into the obstacle.
  if (req) aebHold = true;
  else if (aebHold && a.throttleBrake <= 0) aebHold = false;
  aebAssist = req || aebHold;
  if (aebAssist) a.throttleBrake = -1;
  if (req && veh.creep) { veh.creep = null; veh.stopReq = true; veh.manualStop = true; logEvent("warning", "DRIVE_STOPPED", "Slow move stopped: obstacle"); }
  // emergency brake in MANUAL: full braking and hold; only a fresh accelerator press (lifted first) hands control back
  if (veh.emergency) {
    if (!pedal) emLifted = true;
    else if (emLifted) { veh.emergency = false; veh.stopReq = false; veh.manualStop = false; logEvent("info", "EMERGENCY_RELEASED", "Emergency brake released by the driver"); }
    if (veh.emergency) a.throttleBrake = -1;
  }
  // commanded controlled stop in MANUAL: 2.25 m/s^2 assisted stop, then hold; the accelerator releases it
  if (veh.stopReq && veh.manualStop) {
    if (keys.KeyW || keys.ArrowUp) { veh.stopReq = false; veh.manualStop = false; logEvent("info", "STOP_RELEASED", "Controlled stop released by the driver"); }
    else a.throttleBrake = Math.min(a.throttleBrake, Math.abs(ego.v) > 0.2 ? -0.25 : -0.6);
  }
  if (!veh.ignition) a.throttleBrake = Math.min(a.throttleBrake, Math.abs(ego.v) > 0.2 ? 0 : -0.6);     // engine off: no drive, parking brake
  return a;
}

// ---------------- main loop ----------------
export let simT = 0;
let ovDirty = true;
let last = performance.now(), lastDash = 0, crashed = false, odo = 0;
let struckBy = new Set<number>();
export const control: { source: (dt: number) => Action; mode: () => "MANUAL" | "AUTOPILOT"; accSetKmh: number | null;
  alert: string | null; alertLevel: 0 | 1 | 2; aiStatus: string } =
  { source: (dt) => (apEngaged ? autoAction(dt) : manualWithAssist(dt)), mode: () => (apEngaged ? "AUTOPILOT" : "MANUAL"), accSetKmh: null, alert: null, alertLevel: 0, aiStatus: "AI camera 20 Hz · LiDAR 720 rays" };
let lastAction: Action = { steer: 0, throttleBrake: 0 };
const vrusBuf: { x: number; z: number }[] = [];
function frame(now: number) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, (now - last) / 1000); last = now;
  const tf = performance.now();
  if (!paused && !capturing) {
    simT += dt;
    traffic.setHour(dayNight.hour);
    traffic.setCameraForward(Math.cos(ego.h), -Math.sin(ego.h));
    peds.step(dt, simT, ego, freeCam ? freeCam.t : cam.position);
    streetLife.step(dt, freeCam ? freeCam.t : cam.position);
    vrusBuf.length = 0;
    for (let i = 0; i < peds.peds.length; i++) if (peds.peds[i].active) vrusBuf.push(peds.peds[i]);
    for (let i = 0; i < streetLife.animals.length; i++) if (streetLife.animals[i].active) vrusBuf.push(streetLife.animals[i]);
    for (let i = 0; i < streetLife.cyclists.length; i++) if (streetLife.cyclists[i].active) vrusBuf.push(streetLife.cyclists[i]);
    traffic.step(dt, simT, { x: ego.x, z: ego.z, h: ego.h, L: ego.L, W: ego.W, v: ego.v }, vrusBuf);
    nav.tick({ x: ego.x, z: ego.z, h: ego.h, v: ego.v }, dt, simT, apEngaged);
    // a traffic vehicle driving into the (possibly stationary) player's car is a collision too
    const struck = new Set<number>();
    for (const c of traffic.cars) {
      if (!c.visible || Math.abs(c.x - ego.x) > 12 || Math.abs(c.z - ego.z) > 12) continue;
      if (!obbOverlap(ego.x, ego.z, ego.h, ego.L / 2, ego.W / 2, c.x, c.z, c.h, c.L / 2, c.W / 2)) continue;
      struck.add(c.id);
      if (!struckBy.has(c.id) && c.v > 0.5) {
        evalEvent("collision", `struck by vehicle ${c.id} at ${(c.v * 3.6).toFixed(1)} km/h`);
        logEvent("critical", "COLLISION", `Struck by a ${c.type.replace("_", " ")} at ${(c.v * 3.6).toFixed(1)} km/h`);
        if (apEngaged) disengage("collision");
      }
    }
    struckBy = struck;
    if (link?.latest !== replySeen) {                    // odometer at the reply's capture time (one round trip ago)
      replySeen = link?.latest; const rt = link?.rtt.length ? link.rtt[link.rtt.length - 1] / 1000 : 0.07;
      replyOdo = capOdo.get(link?.latest?.seq ?? -1) ?? odo - Math.abs(ego.v) * Math.min(rt, 0.6);
    }
    if (!crashed) {
      lastAction = control.source(dt);
      gearbox.step(dt, ego.v, Math.max(0, lastAction.throttleBrake), Math.max(0, -lastAction.throttleBrake), ego.gear, veh.ignition);
      const hit = ego.step(dt, lastAction, obstacles()); odo += Math.abs(ego.v) * dt;
      if (hit && hit.speed > 0.5) {
        evalEvent("collision", `${hit.kind}${hit.id != null ? " " + hit.id : ""} at ${(hit.speed * 3.6).toFixed(1)} km/h`);
        const o = hit.kind === "vehicle" && hit.id != null ? traffic.cars.find((q) => q.id === hit.id) : undefined;
        const rel = o ? Math.abs(Math.atan2(Math.sin(o.h - ego.h), Math.cos(o.h - ego.h))) : 0;
        const how = !o ? "" : ` (${o.type.replace("_", " ")} ${rel < 0.5 ? "ahead, same direction" : rel > 2.6 ? "oncoming" : "crossing"}, ${(o.v * 3.6).toFixed(0)} km/h, lane ${o.lane?.id ?? "?"}; autopilot ${apEngaged ? "on" : "off"})`;
        logEvent("critical", "COLLISION", `Collision with ${hit.kind} at ${(hit.speed * 3.6).toFixed(1)} km/h${how}`);
      }
      if (hit && (hit.kind === "vehicle" || hit.kind === "pedestrian") && hit.speed > 0.5) { crashed = true; disengage("collision"); msg("COLLISION"); setTimeout(() => { crashed = false; msg(""); }, 2500); }
      if (veh.indicator && !apEngaged && !veh.turnReq && simT - veh.indicatorT > 20) veh.indicator = null;     // manual indicator self-cancel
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
    const ds: DashState = { kmh: Math.abs(ego.v) * 3.6, gear: ego.gear, mode: control.mode(), accSetKmh: control.accSetKmh,
      throttle: Math.max(0, lastAction.throttleBrake), brake: Math.max(0, -lastAction.throttleBrake), alert: crashed ? "COLLISION" : control.alert,
      alertLevel: crashed ? 2 : control.alertLevel, odoKm: 1240 + odo / 1000, steerDeg: ego.steer * 57.3, aiStatus: control.aiStatus };
    drawCluster(car.cluster.canvas, ds); car.cluster.tex.needsUpdate = true;
    drawCentre(car.centre.canvas, ego, ds, useNav.getState()); car.centre.tex.needsUpdate = true;
  }
  WIND.uTime.value = simT;
  dayNight.update(dt, ego.x, ego.z, weather.wetness); sun.copy(dayNight.sun);
  aiCam.syncToneMapping();
  weather.update(dt, freeCam ? freeCam.t : cam.position, view === "fpv" && !freeCam);
  traffic.wetness = weather.wetness;
  spray.update(dt, traffic.cars, freeCam ? freeCam.t.x : cam.position.x, freeCam ? freeCam.t.z : cam.position.z, weather.wetness);
  sAudio.update(ego.v, veh.ignition, dayNight.night, weather.wetness);
  glow.update(traffic.cars, ego.x, ego.z, dayNight.night);
  contactShadows.update(traffic.cars, freeCam ? freeCam.t.x : cam.position.x, freeCam ? freeCam.t.z : cam.position.z, dayNight.night, vrusBuf);
  vehExtras.update(traffic.cars, freeCam ? freeCam.t.x : cam.position.x, freeCam ? freeCam.t.z : cam.position.z, simT);
  if (dayNight.night > 0.55 && !veh.headlights && !lightsOverride && veh.ignition) { setHeadlights(true); autoLights = true; logEvent("info", "AUTO_HEADLIGHTS", "Headlights on automatically (night)"); }
  else if (dayNight.night < 0.3) { if (autoLights && veh.headlights) { setHeadlights(false); logEvent("info", "AUTO_HEADLIGHTS", "Headlights off automatically (daylight)"); } autoLights = false; lightsOverride = false; }
  car.tail.color.setRGB(0.56 + 1.6 * dayNight.night, 0.06 + 0.1 * dayNight.night, 0.06 + 0.08 * dayNight.night);
  sunLight.position.set(ego.x + sun.x * 120, sun.y * 120, ego.z + sun.z * 120); sunLight.target.position.set(ego.x, 0, ego.z);
  setCam(dt);
  if (freeCam) { cam.position.copy(freeCam.p); cam.lookAt(freeCam.t); if (cam.fov !== 50) { cam.fov = 50; cam.near = 0.2; cam.updateProjectionMatrix(); } }
  traffic.sync(freeCam ? freeCam.t : cam.position);
  world.update(cam.position.x, cam.position.z);
  if (!capturing) {
    renderer.shadowMap.needsUpdate = true;
    if (!post.render(dayNight.night, weather.wetness)) renderer.render(scene, cam);
    perf.calls = renderer.info.render.calls; perf.tris = renderer.info.render.triangles;
    if (view === "fpv" && !freeCam) { mirrors.update(renderer, scene); perf.mirror.push(mirrors.lastMs); if (perf.mirror.length > 200) perf.mirror.splice(0, 100); }
    void aiTick(now);
    const r = link?.latest ?? null;
    if (!freeCam && MAIN_VIEW_OVERLAY) drawOverlay(ovCtx, cam, r, link?.rec(r?.det_seq), simT, { autopilot: apEngaged, stale: !!link && link.age() > 300 });
    else if (ovDirty) { ovCtx.clearRect(0, 0, overlay.width, overlay.height); ovDirty = false; }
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
      `speed ${(ego.v * 3.6).toFixed(0)} km/h (${ego.gear})   steer ${(ego.steer * 57.3).toFixed(1)} deg   lane ${lane ? lane.id : "-"}   traffic ${traffic.cars.length}`,
      `AI link ${link ? link.state : "off"}: sent ${link?.sent ?? 0} · replies ${link?.recv ?? 0} · skipped ${link?.dropped ?? 0} · round trip ${med(link?.rtt ?? []).toFixed(0)} ms`,
      `W/S/A/D drive · Space brake · F/V/N/B gear D/R/N/P · Tab autopilot · Q/E turn · X stop/resume · +/- set speed · I ignition · H horn · L lights · C camera · R record · P pause · F2 debug`,
    ].join("\n");
  }
}
requestAnimationFrame(frame);

// ---------------- AI state -> cockpit, panel, banner ----------------
if (link) {
  let alertSeen = new Set<string>(), turnSeen = "", recSeen = "";
  link.onReply = (r, rec) => {
    drawAIWindow(aiCtx, r, rec);
    if (apEngaged && !r.can_engage) disengage("lane not recognised");
    const ts = r.turn;
    if (ts && veh.turnReq && ts.direction === veh.turnReq && ["done", "rejected", "cancelled"].includes(ts.state)) {
      if (ts.state !== "done") toast(`Turn ${ts.state}: ${ts.reason}`);
      veh.turnReq = null; veh.indicator = null; nav.endDriverTurn({ x: ego.x, z: ego.z, h: ego.h, v: ego.v }, simT);
    }
    const tk = ts ? `${ts.state}|${ts.reason}` : "";
    if (ts && tk !== turnSeen && ts.state !== "idle") logEvent(ts.state === "rejected" ? "warning" : "info", `TURN_${ts.state.toUpperCase()}`, `${ts.direction} turn ${ts.state}${ts.reason ? ": " + ts.reason : ""}`, false);
    turnSeen = tk;
    const rc = r.recovery, rk = rc?.active ? `${rc.state}|${rc.reason}` : "";
    if (rk && rk !== recSeen) logEvent(rc!.state === "failed" || rc!.state === "waiting" ? "warning" : "info", `RECOVERY_${rc!.state.toUpperCase()}`,
      `Lane recovery: ${rc!.reason || rc!.state}`, false);
    if (!rk && recSeen && apEngaged) logEvent("info", "RECOVERY_DONE", "Lane recovery complete: autopilot following the lane", false);
    recSeen = rk;
    const now = new Set(r.alerts.filter((a) => a.level !== "info").map((a) => a.code));
    for (const a of r.alerts) if (a.level !== "info" && !alertSeen.has(a.code)) logEvent(a.level, a.code, a.text, false);
    alertSeen = now;
    nav.backendReply(r.nav);
    evalReply(r);
  };
  link.onMessage = (m) => {
    if (m.type === "command") {
      const res = command(String(m.command), (m.args as Record<string, unknown>) ?? {}, String(m.source ?? "api"));
      link.sendText({ type: "command_result", id: m.id, ok: res.ok, message: res.message, state: vehicleStatus() });
    } else if (m.type === "recording") {
      veh.recording = !!m.on && !!(m.status as Record<string, unknown> | null)?.active;
      const st = m.status as Record<string, unknown> | null;
      if (!m.on && st && st.id) logEvent("info", "RECORDING_SAVED", `Saved recordings/${st.id} (${st.video_frames_written} frames)`, false);
    }
  };
  link.connect();
}
function updateAIState() {
  const r = link?.latest ?? null, age = link ? link.age() : Infinity, stale = age > 300;
  const alerts = r && !stale ? [...r.alerts] : [];
  if (link && apEngaged && stale) alerts.unshift({ code: "AI_LINK", level: age > 1000 ? "critical" : "warning", text: apNote || "AI result stale" });
  if (aebAssist) alerts.unshift(ego.gear === "R" ? { code: "REAR_AEB", level: "critical", text: "Rear emergency braking: obstacle behind" }
    : { code: "AEB_ACTIVE", level: "critical", text: "Emergency braking (AEB assist)" });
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
  const cam = r ? r.objects.filter((o) => o.source !== "lidar") : [];
  hudUpdate({
    mode: control.mode(), ignition: veh.ignition, speedKmh: Math.abs(ego.v) * 3.6, setKmh, gear: ego.gear, recovery: r?.recovery ?? null,
    headlights: veh.headlights, indicator: veh.indicator, horn: veh.horn, camera: view === "fpv" ? "driver" : "chase",
    recording: r?.recording ?? { active: veh.recording }, controlledStop: veh.stopReq, turn: r?.turn ?? null, turnReq: veh.turnReq,
    ai: { link: link ? link.state : "off", detail: link?.state === "ready" ? `${String(link.info.model_file ?? "")} · ${String(link.info.device ?? "")}` : link?.error ?? "",
      fps: p?.fps ?? 0, inferMs: p?.inference_ms ?? null, ageMs: r?.perception_age_s != null ? Math.round(r.perception_age_s * 1000) : null,
      rttMs: med(link?.rtt ?? []), camera: cam.length, lidarOnly: r ? r.objects.length - cam.length : 0,
      persons: cam.filter((o) => o.class === "person").length, vehicles: cam.filter((o) => o.category === "VEHICLE").length },
    planner: apEngaged && r?.decision ? { state: String(dcs.state), reason: String(dcs.reason), targetKmh: Number(dcs.target_kmh) } : null,
    lead: lead ? `${lead.class ?? "LiDAR obstacle"} ${lead.range_m?.toFixed(1)} m${lead.ttc_s != null ? ` · TTC ${lead.ttc_s.toFixed(1)} s` : ""}${lead.speed_mps != null ? ` · ${(lead.speed_mps * 3.6).toFixed(0)} km/h` : ""}` : null,
    signal: sig?.active ? { state: sig.state ?? "unknown", distance: sig.distance_m ?? 0, decision: sig.decision, reason: sig.reason ?? "" } : null,
    lane: r?.lane ? `${String(r.lane.lane_id)} · offset ${Number(r.lane.lateral_offset_m).toFixed(2)} m${r.lane.is_curve ? " · curve" : ""}` : null,
    alerts, events, simT,
  });
}
const hudUpdate = mountHud(document.getElementById("hudroot")!, command);
mountNav(() => ({ x: ego.x, z: ego.z, h: ego.h, v: ego.v }), () => control.mode(), command);
mountTime({
  get: () => ({ hour: dayNight.hour, mode: dayNight.mode, night: dayNight.night, chaos: traffic.chaos, rain: weather.enabled, mute: sAudio.muted }),
  setManual: (h) => dayNight.setManual(h),
  setAuto: () => dayNight.setAuto(),
  setChaos: (c) => { traffic.setChaos(c); peds.jaywalkRate = c === "calm" ? 0.002 : c === "chaotic" ? 0.025 : 0.008; },
  setRain: (on) => weather.setRain(on),
  setMute: (m) => { sAudio.unlock(); sAudio.setMuted(m); },
});
// arrival under autopilot: the route (and its destination stop) ends, so hold the car with a controlled stop
nav.onArrive(() => { if (apEngaged) command("stop", {}, "navigation"); logEvent("info", "NAV_ARRIVED", useNav.getState().msg); });

// ---------------- evaluation log (SCORING ONLY: ground truth below never reaches the AI stack) ----------------
interface EvalRow { t: number; x: number; z: number; h: number; v: number; mode: string; steer: number; tb: number; off: number | null; laneId: string | null;
  gap: number | null; gapId: number | null; state: string | null; reason: string | null; target: number | null; lead: number | null; sig: string | null; sigGt: string | null;
  sigD: number | null; alerts: string[]; age: number | null; rtt: number | null; leadObj: string | null;
  pedGap: number | null; pedVis: number; pedDet: number; turn: string | null; cstop: boolean; ind: string | null;
  gear: string; rec: string | null; recWhy: string | null; rearClear: number | null }
// approximate pedestrian detection recall (scoring only): GT pedestrians within 40 m projected into the analysed frame
const projCam = new THREE.PerspectiveCamera();
function pedRecall(r: AIReply): [number, number] {
  const rec = link?.rec(r.det_seq); if (!rec) return [0, 0];
  projCam.projectionMatrix.copy(aiCam.cam.projectionMatrix); projCam.projectionMatrixInverse.copy(aiCam.cam.projectionMatrixInverse);
  projCam.matrixWorld.copy(rec.camWorld); projCam.matrixWorldInverse.copy(rec.camWorld).invert();
  const persons = r.raw.filter((d) => d.class === "person").map((d) => d.bbox);
  let vis = 0, hit = 0;
  for (const p of peds.peds) {
    if (!p.active || Math.hypot(p.x - rec.pose.x, p.z - rec.pose.z) > 40) continue;
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, behind = false;
    for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) for (const y of [0, 1.7]) {
      const q = new THREE.Vector3(p.x + dx, y, p.z + dz).project(projCam); if (q.z > 1) behind = true;
      const u = ((q.x + 1) / 2) * AI_W, w = ((1 - q.y) / 2) * AI_H; x0 = Math.min(x0, u); y0 = Math.min(y0, w); x1 = Math.max(x1, u); y1 = Math.max(y1, w);
    }
    if (behind || x0 < 0 || x1 > AI_W || y0 < 0 || y1 > AI_H || y1 - y0 < 20) continue;
    vis++;
    const iou = (b: number[]) => { const ix = Math.max(0, Math.min(x1, b[2]) - Math.max(x0, b[0])), iy = Math.max(0, Math.min(y1, b[3]) - Math.max(y0, b[1]));
      const i = ix * iy; return i / ((x1 - x0) * (y1 - y0) + (b[2] - b[0]) * (b[3] - b[1]) - i); };
    if (persons.some((b) => iou(b) >= 0.3)) hit++;
  }
  return [vis, hit];
}
let evalRows: EvalRow[] = [], evalEvents: { t: number; kind: string; detail: string }[] = [];
let prevLane: { lane: Lane; s: number } | null = null;
function evalEvent(kind: string, detail: string) { evalEvents.push({ t: simT, kind, detail }); }
/** ground-truth signal state of the stop line the ego crosses (red-light violations) */
function evalTrack() {
  const l = laneAt(ego.x, ego.z, ego.h); if (!l) { prevLane = null; return; }
  const s = laneLocal(l, ego.x, ego.z).s + ego.L / 2;
  if (prevLane && prevLane.lane === l) for (const st of stopLines(l)) if (prevLane.s < st.s && s >= st.s) {
    const gt = ["red", "yellow", "green"][signalState(st.jn, l.axis, simT)];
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
    if (st) sigGt = ["red", "yellow", "green"][signalState(st.jn, l.axis, simT)];
  }
  const d = (r.decision ?? {}) as Record<string, number | string | null>;
  evalRows.push({ t: simT, x: ego.x, z: ego.z, h: ego.h, v: ego.v, mode: control.mode(), steer: lastAction.steer, tb: lastAction.throttleBrake, off, laneId: l?.id ?? null,
    gap, gapId, state: (d.state as string) ?? null, reason: (d.reason as string) ?? null, target: (d.target_kmh as number) ?? null, lead: (d.lead_range_m as number) ?? null,
    sig: r.signal?.active ? r.signal.state : null, sigGt, sigD: r.signal?.distance_m ?? null, alerts: r.alerts.map((a) => a.code), age: r.perception_age_s,
    rtt: link?.rtt.length ? link.rtt[link.rtt.length - 1] : null,
    leadObj: (() => { const o = r.objects.find((q) => q.id === r.lead_id); return o ? `${o.source}:${o.class ?? "-"}:${o.zone} x=${o.x} y=${o.y} conf=${o.confidence}` : null; })(),
    pedGap: (() => {       // GT bumper gap to the nearest pedestrian inside the car's corridor ahead (|lateral| < 1.6 m)
      let g: number | null = null; const fx = Math.cos(ego.h), fz = -Math.sin(ego.h);
      for (const p of peds.peds) { if (!p.active) continue; const dx = p.x - ego.x, dz = p.z - ego.z, a = dx * fx + dz * fz, lat = Math.abs(-dx * fz + dz * fx);
        if (a > 0 && lat < 1.6) { const q = a - ego.L / 2 - 0.25; if (g === null || q < g) g = q; } }
      return g; })(),
    ...(() => { const [v, h] = pedRecall(r); return { pedVis: v, pedDet: h }; })(),
    turn: r.turn ? `${r.turn.direction ?? ""}:${r.turn.state}${r.turn.yielding ? ":yield" : ""}` : null, cstop: veh.stopReq, ind: veh.indicator,
    gear: ego.gear, rec: r.recovery?.active ? r.recovery.state : null, recWhy: r.recovery?.active ? r.recovery.reason : null, rearClear: r.rear?.clear_m ?? null });
}
function evalLog(clear = true) { const out = { rows: evalRows, events: evalEvents }; if (clear) { evalRows = []; evalEvents = []; } return out; }

// ---------------- test scenarios (staged starting conditions; every vehicle still moves by the same rules) ----------------
function scenario(name: string, autopilot = true) {
  disengage("scenario"); freeCam = null; paused = false; crashed = false; msg("");
  traffic.scenarioActive = !["traffic", "curve_traffic", "manual", "turn_right_traffic", "turn_left_traffic"].includes(name);
  peds.scenarioActive = traffic.scenarioActive;
  streetLife.setAll(!traffic.scenarioActive);
  for (const c of traffic.cars) { c.visible = true; c.parked = false; c.kerbParked = false; c.wrongWay = false; c.hazard = false; c.breakdownT = 0; c.kerbStopT = 0; c.suddenBrakeT = 0; }
  peds.setAll(true);
  Object.assign(veh, { ignition: true, turnReq: null, indicator: null, stopReq: false, manualStop: false });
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
  else if (["ped_cross", "ped_dart", "ped_manual", "ped_kerb"].includes(name)) {
    // one pedestrian on the near-side (left) footpath 70 m ahead; crosses all four lanes when the car is `trig` m away
    hideAll(); peds.setAll(false); lane = L("EW0+1"); s = 135;
    const px = lanePoint(lane, s + 70).x, trig = name === "ped_dart" ? 24 : 38;
    peds.script(0, { x0: px, z0: name === "ped_kerb" ? -8.1 : -9.5, dx: 0, dz: 1, dist: name === "ped_kerb" ? 0 : 19, speed: name === "ped_dart" ? 1.8 : 1.4,
      // manual: the driver may be much faster than the autopilot, so the walk starts 4 s before arrival (physically avoidable)
      trigger: (e) => name !== "ped_kerb" && px - e.x < (name === "ped_manual" ? Math.max(trig, Math.abs(ego.v) * 4) : trig) });
    if (name === "ped_manual") autopilot = false;
  }
  else if (name === "peds") { hideAll(); lane = START; s = 40; }
  else if (name === "turn_left") { hideAll(); lane = L("EW0+1"); s = 40; }
  else if (name === "turn_left_lc") { hideAll(); lane = L("EW0+0"); s = 40; }
  else if (name === "turn_right") { hideAll(); lane = L("EW0+0"); s = 40; }
  else if (name === "turn_right_traffic") { lane = L("EW0+0"); s = 40; }
  else if (name === "turn_left_traffic") { lane = L("EW0+1"); s = 40; }
  // lane-recovery / reverse scenarios: the car starts in a bad pose (set once, before engagement; the recovery
  // itself is driven through the normal vehicle physics). Parked cars are real obstacles for LiDAR + collisions.
  let pose: [number, number, number] | null = null;
  const parks: [string, number, number][] = [];
  const park = (id: string, ps: number, off = 0) => { parks.push([id, ps, off]); };
  const placeParked = (id: string, ps: number, off: number) => {
    const c = traffic.cars.find((q) => !q.visible && (q.type === "sedan" || q.type === "hatchback" || q.type === "suv"))!;
    c.visible = true; c.parked = true; c.lane = L(id); c.s = ps; c.v = 0; c.offLeft = off;
    const p = lanePoint(c.lane, ps, off); c.x = p.x; c.z = p.y; c.h = laneHeading(c.lane, ps);
  };
  const P = (id: string, ps: number, off = 0) => lanePoint(L(id), ps, off);
  if (name.startsWith("rec_") || name.startsWith("reverse")) {
    if (!name.endsWith("_traffic") && !name.startsWith("rec_stress")) hideAll();
    lane = L("EW0+1"); s = 135;
    const p0 = P("EW0+1", 135);                                   // eastbound kerb lane, z = -5.25
    if (name === "rec_angle") pose = [p0.x, p0.y + 2.6, -0.62];                       // straddling the lane line, 35 deg off
    else if (name === "rec_wrongway" || name === "rec_wrongway_traffic") pose = [p0.x, p0.y, Math.PI];   // facing the oncoming direction
    else if (name === "rec_perp") pose = [p0.x, 0, Math.PI / 2];                     // across the centre line, facing north
    else if (name === "rec_junction") pose = [-117, -3.5, 2.4];                      // stranded inside the junction box at x = -120
    else if (name === "rec_blocked") { pose = [p0.x, p0.y + 0.8, 0.8]; park("EW0+1", 135 + 5.0, 0.4); }   // 46 deg, nose ~0.7 m from a parked car
    else if (name === "rec_boxed") {                                                 // wrong way, boxed in front / behind / beside
      pose = [p0.x, p0.y, Math.PI]; park("EW0+1", 135 + 4.6); park("EW0+1", 135 - 4.6); park("EW0+0", 135);
    } else if (name === "reverse_manual") { autopilot = false; park("EW0+1", 135 - 14); }   // reverse towards a parked car
  }
  // randomised recovery stress test in live traffic: rec_stress<N> = a seeded bad pose (wrong way, across the road,
  // angled, straddling lanes) somewhere on the grid between junctions, with the normal traffic fleet running
  let clearAround: [number, number] | null = null;
  const stress = /^rec_stress(\d+)$/.exec(name);
  if (stress) {
    setSeed(700 + Number(stress[1]));
    for (let tries = 0; tries < 200; tries++) {
      const ln = lanes[Math.floor(rnd() * lanes.length)], ls = 20 + rnd() * (ln.length - 40);
      const p = lanePoint(ln, ls, (rnd() - 0.5) * 4.5);
      const kinds = [Math.PI, Math.PI / 2, -Math.PI / 2, 0.75, -0.75, 2.3, -2.3, Math.PI + 0.4];
      const hh = ln.heading + kinds[Math.floor(rnd() * kinds.length)] + (rnd() - 0.5) * 0.3;
      const fx = Math.cos(hh), fz = -Math.sin(hh);
      const ok = [[1, 1], [1, -1], [-1, 1], [-1, -1]].every(([a, b]) => {
        const cx = p.x + fx * a * 2.12 + fz * b * 0.89, cz = p.y + fz * a * 2.12 - fx * b * 0.89;
        return onRoad(cx, cz) && !inIntersection(cx, cz, 4);
      }) && Math.hypot(p.x, p.y) < 175;
      if (!ok) continue;
      lane = ln; s = ls; pose = [p.x, p.y, hh]; clearAround = [p.x, p.y]; break;
    }
  }
  spawn(lane, s); traffic.sync(cam.position, 1e9);
  if (clearAround) for (const c of traffic.cars) {       // the start itself is collision-free: move cars off the pose
    if (Math.hypot(c.x - clearAround[0], c.z - clearAround[1]) < 12) c.s = (c.s + 45) % c.lane.length;
  }
  struckBy = new Set();
  for (const [id, ps, off] of parks) placeParked(id, ps, off);        // after spawn(): it clears cars near the ego
  if (pose) { ego.reset(pose[0], pose[1], pose[2]); car.g.position.set(ego.x, 0, ego.z); car.g.rotation.y = ego.h; }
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
      state: ["red", "yellow", "green"][signalState(s.jn, s.axis, signalTime)] });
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
    gpuGeometries: renderer.info.memory.geometries, post: post.timings, exposure: aiCam.exposureCheck() };
}
function resetTraffic() { traffic.scenarioActive = false; peds.scenarioActive = false; streetLife.setAll(true); for (const c of traffic.cars) { c.visible = true; c.parked = !!c.kerbParked; } spawn(START, 40); freeCam = null; paused = false; }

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
  trafficStats: (d = 100) => traffic.statsNear(d), setChaos: (l: ChaosLevel) => { traffic.setChaos(l); return traffic.chaos; },
  checkOverlaps: (pad = -0.05) => traffic.countOverlaps(pad),
  setRain: (on: boolean) => { weather.setRain(on); return weather.enabled; },
  setMute: (m: boolean) => { sAudio.setMuted(m); return sAudio.muted; },
  exposureCheck: () => aiCam.exposureCheck(),
  postTimings: () => post.timings,
  setToneMapping: (m: TMName) => { if (TM_MAP[m] !== undefined) { renderer.toneMapping = TM_MAP[m]; aiCam.syncToneMapping(); } return aiCam.exposureCheck(); },
  command: (name: string, args?: Record<string, unknown>) => command(name, args ?? {}, "test"), status: vehicleStatus, events: () => events.slice(),
  pedCount: () => peds.peds.filter((p) => p.active).length,
  ai: () => ({ state: link?.state ?? "off", info: link?.info ?? {}, error: link?.error ?? "", latest: link?.latest ?? null, autopilot: apEngaged, setKmh, sent: link?.sent ?? 0, recv: link?.recv ?? 0, dropped: link?.dropped ?? 0, rtt: med(link?.rtt ?? []) }),
  engage, disengage: () => disengage("driver"), setSpeed: (k: number) => { setKmh = k; }, aiPause: (on: boolean) => { aiPaused = on; },
  freeView: (p: number[] | null, tg?: number[]) => { freeCam = p ? { p: new THREE.Vector3(p[0], p[1], p[2]), t: new THREE.Vector3(tg![0], tg![1], tg![2]) } : null; }, setView: (v: "fpv" | "chase") => { view = v; },
  time: (h?: number | null) => { if (h == null) dayNight.setAuto(); else dayNight.setManual(h, true); return { hour: dayNight.hour, mode: dayNight.mode }; },
  aerial: (on: boolean) => { world.setFar(on ? 1e5 : 470); scene.fog = on ? null : fog; },
  teleport: (laneId: string, s: number) => { const l = lanes.find((x) => x.id === laneId); if (l) spawn(l, s); }, lanes: () => lanes.map((l) => l.id) };
