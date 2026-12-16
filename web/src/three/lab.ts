// Vehicle asset lab (evaluation tooling, not part of the game): visual contact sheets and staged AI-camera
// frames with exact visible ground truth for each candidate GLB. Same street, lighting and AI camera as the game.
import * as THREE from "three";
import { Sky } from "three/examples/jsm/objects/Sky.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { makeMaterials, setSeed, rnd } from "./kit";
import { buildWorld, lanes, lanePoint, ROADS, type Lane } from "./street";
import { AICamera, AI_W, AI_H, idColor, decodeId } from "./sensors";
import { bakeVehicle, vehicleGroup, type BakedVehicle } from "./assets";

const TYPE_LEN: Record<string, number> = { sedan: 4.45, hatchback: 3.85, suv: 4.6, taxi: 4.45, truck: 7.2, bus: 11.0, motorcycle: 2.0, auto_rickshaw: 2.7 };

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setSize(AI_W, AI_H); renderer.setPixelRatio(1);
renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 0.85;
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene(); scene.fog = new THREE.Fog(0xcfd9e2, 140, 430);
const sky = new Sky(); sky.scale.setScalar(4000); scene.add(sky);
const sun = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(52), THREE.MathUtils.degToRad(140));
Object.assign(sky.material.uniforms.sunPosition.value, sun); sky.material.uniforms.turbidity.value = 4;
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture; scene.environmentIntensity = 0.55;
scene.add(new THREE.HemisphereLight(0xdfe9f5, 0x5d5a52, 0.9));
const sunLight = new THREE.DirectionalLight(0xfff2df, 2.6); sunLight.castShadow = true; sunLight.shadow.mapSize.set(2048, 2048);
Object.assign(sunLight.shadow.camera, { left: -70, right: 70, top: 70, bottom: -70, near: 10, far: 300 });
sunLight.shadow.bias = -0.0004; scene.add(sunLight); scene.add(sunLight.target);
setSeed(7); makeMaterials(); const world = buildWorld(scene); world.paintSignals(3);
const aiCam = new AICamera(renderer);
const basicId = (c: THREE.Color) => new THREE.MeshBasicMaterial({ color: c, fog: false, toneMapped: false });

interface Cand { id: string; type: string; file: string; title: string; author: string; license: string; tris: number }
let cands: Cand[] = [];
const baked = new Map<string, BakedVehicle>();
const live: THREE.Group[] = [];

async function init() {
  cands = await (await fetch("/assets/vehicle_candidates/candidates.json")).json();
  return cands.map((c, i) => ({ i, id: c.id, type: c.type, title: c.title }));
}
async function bake(i: number) {
  const c = cands[i];
  if (!baked.has(c.id)) baked.set(c.id, await bakeVehicle(c.id, `/assets/vehicle_candidates/${c.file}`, TYPE_LEN[c.type] ?? 4.4));
  return baked.get(c.id)!;
}
function clear() { for (const g of live) scene.remove(g); live.length = 0; }
function setSun(x: number, z: number) { sunLight.position.set(x + sun.x * 120, sun.y * 120, z + sun.z * 120); sunLight.target.position.set(x, 0, z); sunLight.target.updateMatrixWorld(); }
async function toJpeg(px: Uint8Array) { return aiCam.jpeg(px, 0.92).then((b) => new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.readAsDataURL(b); })); }

/** visual inspection: 3/4 view from the model's +x (front if orientation is right) side */
async function sheet(i: number) {
  clear(); const v = await bake(i);
  const g = vehicleGroup(v); g.position.set(-60, 0, -5.25); scene.add(g); live.push(g);
  const D = Math.max(6, v.L * 1.25);
  aiCam.cam.position.set(-60 + D * 0.8, Math.max(1.6, v.H * 0.9), -5.25 + D * 0.75);
  aiCam.cam.lookAt(-60, v.H * 0.45, -5.25); aiCam.cam.updateMatrixWorld(true);
  setSun(-60, -5.25); aiCam.render(scene);
  const jpeg = await toJpeg(await aiCam.read());
  return { jpeg, dims: { L: v.L, W: v.W, H: v.H }, parts: v.parts.length, body: v.bodyIndex };
}

/** staged frame: ego camera in a lane; 1-3 instances of candidate i ahead (rear, front and side views) */
async function capture(i: number, k: number) {
  clear(); setSeed(5000 + k * 31 + i); const v = await bake(i);
  const ego = lanes.filter((l) => l.idx === 1)[Math.floor(rnd() * 12)];
  const near = rnd() < 0.35;
  const centres = ROADS.map((c) => (c - (ego.axis === 0 ? ego.start.x : ego.start.y)) * ego.dir).filter((s) => s > 70 && s < ego.length - 30);
  const s0 = near && centres.length ? centres[0] - 30 - rnd() * 15 : 50 + rnd() * (ego.length - 150);
  const p = lanePoint(ego, s0, 0);
  const car = new THREE.Object3D(); car.position.set(p.x, 0, p.y); car.rotation.y = ego.heading; car.updateMatrixWorld(true);
  aiCam.mount(car); setSun(p.x, p.y);
  const same = lanes.filter((l) => l.axis === ego.axis && l.road === ego.road && l.dir === ego.dir);
  const opp = lanes.filter((l) => l.axis === ego.axis && l.road === ego.road && l.dir !== ego.dir);
  const placed: { id: number; x: number; z: number; dist: number; view: string }[] = [];
  const n = 1 + Math.floor(rnd() * 3);
  for (let j = 0; j < n; j++) {
    let lane: Lane, s: number, view: string; const ahead = 8 + rnd() * 52, r = rnd();
    if (r < 0.45) { lane = same[Math.floor(rnd() * 2)]; s = s0 + ahead; view = "rear"; }
    else if (r < 0.8) { lane = opp[Math.floor(rnd() * 2)]; s = lane.length - (s0 + ahead); view = "front"; }
    else {
      const xs = ROADS.filter((c) => { const d = (c - (ego.axis === 0 ? ego.start.x : ego.start.y)) * ego.dir - s0; return d > 15 && d < 60; });
      if (!xs.length) { lane = same[0]; s = s0 + ahead; view = "rear"; }
      else { const cr = lanes.filter((l) => l.axis !== ego.axis && l.road === xs[0]); lane = cr[Math.floor(rnd() * cr.length)]; s = (ego.road - (lane.axis === 0 ? lane.start.x : lane.start.y)) * lane.dir + (rnd() - 0.5) * 16; view = "side"; }
    }
    const q = lanePoint(lane, s, cands[i].type === "motorcycle" ? 0.6 : 0);
    if (placed.some((o) => Math.hypot(o.x - q.x, o.z - q.y) < v.L + 1.5)) continue;
    const paint = new THREE.Color([0xf2f2f0, 0xb8bcc2, 0x8a8f96, 0x1c1d21, 0x7a1818, 0x23477a][Math.floor(rnd() * 6)]);
    const g = vehicleGroup(v, rnd() < 0.5 ? paint : undefined);
    g.position.set(q.x, 0, q.y); g.rotation.y = lane.heading; scene.add(g); live.push(g);
    placed.push({ id: j, x: q.x, z: q.y, dist: Math.hypot(q.x - p.x, q.y - p.y), view });
  }
  aiCam.render(scene); const jpeg = await toJpeg(await aiCam.read());
  // ID pass
  const saved: [THREE.Mesh, THREE.Material | THREE.Material[]][] = [];
  live.forEach((g, j) => g.traverse((o) => { const me = o as THREE.Mesh; if (me.isMesh) { saved.push([me, me.material]); me.material = basicId(idColor(j)); } }));
  world.group.visible = false; sky.visible = false; const bg = scene.background, fog = scene.fog; scene.background = new THREE.Color(0, 0, 0); scene.fog = null;
  const rt = new THREE.WebGLRenderTarget(AI_W, AI_H), buf = new Uint8Array(AI_W * AI_H * 4);
  renderer.setRenderTarget(rt); renderer.render(scene, aiCam.cam); renderer.setRenderTarget(null); renderer.readRenderTargetPixels(rt, 0, 0, AI_W, AI_H, buf); rt.dispose();
  saved.forEach(([me, m]) => { me.material = m; }); world.group.visible = true; sky.visible = true; scene.background = bg; scene.fog = fog;
  const boxes = new Map<number, number[]>();
  for (let y = 0; y < AI_H; y++) for (let x = 0; x < AI_W; x++) {
    const o = ((AI_H - 1 - y) * AI_W + x) * 4, id = decodeId(buf[o], buf[o + 1], buf[o + 2]); if (id < 0) continue;
    const b = boxes.get(id); if (!b) boxes.set(id, [x, y, x, y, 1]); else { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); b[4]++; }
  }
  const gt = placed.filter((o) => boxes.has(o.id)).map((o) => ({ ...o, box: boxes.get(o.id)!.slice(0, 4), pixels: boxes.get(o.id)![4], type: cands[i].type }));
  return { jpeg, gt };
}

declare global { interface Window { __lab: unknown } }
window.__lab = { init, sheet, capture };
