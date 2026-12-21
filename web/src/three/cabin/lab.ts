// Cockpit lab (development only, cockpit-lab.html): the car alone under the game's lighting. Used to review the cabin,
// step the animations deterministically and bake the per-vertex ambient visibility (assets/cockpit/cabin_ao.bin).
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { buildCar } from "../petalCar";
import { drawCentre, drawCluster, type DashState } from "../cockpit";
import { Cabin } from "./index";
import { START_BTN } from "./layout";

const r = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true }); r.setSize(innerWidth, innerHeight); document.body.append(r.domElement);
r.toneMapping = THREE.ACESFilmicToneMapping; r.toneMappingExposure = 0.85; r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFShadowMap;
const s = new THREE.Scene(); s.background = new THREE.Color(0xa9c3dc); s.environment = new THREE.PMREMGenerator(r).fromScene(new RoomEnvironment(), 0.04).texture; s.environmentIntensity = 0.55;
s.add(new THREE.HemisphereLight(0xdfe9f5, 0x5d5a52, 0.9));
const sun = new THREE.DirectionalLight(0xfff2df, 2.6); sun.position.setFromSphericalCoords(120, THREE.MathUtils.degToRad(52), THREE.MathUtils.degToRad(140)); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -70, right: 70, top: 70, bottom: -70, near: 10, far: 300 }); sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.03; s.add(sun);
const road = new THREE.Mesh(new THREE.PlaneGeometry(400, 400).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x4a4c50, roughness: 0.95 })); road.receiveShadow = true; s.add(road);
const car = buildCar(0x9e1b1b); s.add(car.g);
const cab = Cabin.active!; cab.manual = true;
const st = { ignition: false, speed_kmh: 0, gear: "P", headlights: false, indicator: null as null | "left" | "right" }; cab.status = () => st;
const ds: DashState = { kmh: 0, gear: "P", mode: "MANUAL", accSetKmh: null, throttle: 0, brake: 0, alert: null, alertLevel: 0, odoKm: 1240.4, steerDeg: 0, aiStatus: "YOLO 20 FPS" };
const cam = new THREE.PerspectiveCamera(66, innerWidth / innerHeight, 0.04, 600); cam.layers.enableAll();
while (!cab.arms.ready) await new Promise((q) => setTimeout(q, 50)); await new Promise((q) => setTimeout(q, 1500)); cab.prepare(r);
const run = (sec: number, f?: (t: number) => void) => { for (let t = 0; t < sec; t += 1 / 60) { f?.(t); cab.step(1 / 60); } };
const shoot = (p?: number[], t?: number[], fov = 66) => {
  ds.kmh = st.speed_kmh; ds.gear = st.gear; drawCluster(car.cluster.canvas, ds); drawCentre(car.centre.canvas, { x: 0, z: 0, h: 0 }, ds); car.centre.tex.needsUpdate = true; cab.step(1 / 60); cab.step(0.05);
  cam.fov = fov; cam.updateProjectionMatrix(); const e = p ?? [-0.2, 1.21, 0.37], a = t ?? [0.8, 1.21 - 0.0802, 0.37]; cam.position.set(e[0], e[1], e[2]); cam.lookAt(a[0], a[1], a[2]); r.render(s, cam); };

/** sky visibility per vertex: orthographic depth images of the cabin from many directions, cosine weighted */
async function bake(dirs = 160) {
  const list = cab.bakeList(), hide: THREE.Object3D[] = [road, cab.hands], restore: (() => void)[] = []; car.setDoor(0); cab.wheel.rotation.x = 0;
  s.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && ((m as unknown as THREE.InstancedMesh).isInstancedMesh || (m.material as THREE.Material).transparent)) hide.push(m); });
  hide.forEach((o) => { const v = o.visible; o.visible = false; restore.push(() => { o.visible = v; }); }); s.updateMatrixWorld(true);
  const N = 1024, B = 1.75, c0 = new THREE.Vector3(-0.2, 0.9, 0), rt = new THREE.WebGLRenderTarget(N, N, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const dm = new THREE.ShaderMaterial({ side: THREE.DoubleSide, vertexShader: "varying float d; void main(){ vec4 p=modelViewMatrix*vec4(position,1.); d=-p.z; gl_Position=projectionMatrix*p; }", fragmentShader: "varying float d; void main(){ gl_FragColor=vec4(d,0.,0.,1.); }" });
  const oc = new THREE.OrthographicCamera(-B, B, B, -B, 0.01, 8); oc.layers.enableAll(); const buf = new Float32Array(N * N * 4);
  const P = list.map((m) => { const g = m.geometry.clone().applyMatrix4(m.matrixWorld); return { p: g.attributes.position.array, n: g.attributes.normal.array, c: g.attributes.position.count }; }), total = P.reduce((a, q) => a + q.c, 0), up = new Float32Array(total), dn = new Float32Array(total);
  let wsum = 0; const bg = s.background; s.background = new THREE.Color(100, 0, 0); s.overrideMaterial = dm; r.toneMapping = THREE.NoToneMapping;
  for (let i = 0; i < dirs; i++) {
    const y = 1 - (2 * (i + 0.5)) / dirs; if (y < -0.35) continue; const a = i * 2.399963, q = Math.sqrt(1 - y * y), d = new THREE.Vector3(Math.cos(a) * q, y, Math.sin(a) * q), sky = y > 0 ? 0.75 + 0.5 * y : 0.45; wsum += sky * 0.25;
    oc.position.copy(c0).addScaledVector(d, 4); oc.up.set(0, 1, 0); if (Math.abs(y) > 0.98) oc.up.set(1, 0, 0); oc.lookAt(c0); oc.updateMatrixWorld(true); r.setRenderTarget(rt); r.render(s, oc); r.readRenderTargetPixels(rt, 0, 0, N, N, buf);
    const e = oc.matrixWorldInverse.elements; let k = 0;
    for (const m of P) for (let v = 0; v < m.c; v++, k++) {
      const nx = m.n[v * 3], ny = m.n[v * 3 + 1], nz = m.n[v * 3 + 2], nd = nx * d.x + ny * d.y + nz * d.z, sg = nd > 0 ? 1 : -1, x = m.p[v * 3] + sg * nx * 0.006, yy = m.p[v * 3 + 1] + sg * ny * 0.006, z = m.p[v * 3 + 2] + sg * nz * 0.006;
      const u = e[0] * x + e[4] * yy + e[8] * z + e[12], w = e[1] * x + e[5] * yy + e[9] * z + e[13], dep = -(e[2] * x + e[6] * yy + e[10] * z + e[14]), px = Math.floor(((u / B + 1) / 2) * N), py = Math.floor(((w / B + 1) / 2) * N);
      if (px >= 0 && py >= 0 && px < N && py < N && buf[(py * N + px) * 4] < dep - 0.006) continue;
      if (nd > 0) up[k] += nd * sky; else dn[k] -= nd * sky;
    }
  }
  r.setRenderTarget(null); s.background = bg; s.overrideMaterial = null; r.toneMapping = THREE.ACESFilmicToneMapping; restore.forEach((f) => f());
  const out = new Uint8Array(total); let k = 0; for (const m of list) { const a = m.geometry.attributes.ao as THREE.BufferAttribute; for (let v = 0; v < a.count; v++, k++) out[k] = Math.round(255 * Math.min(1, 0.30 + 1.15 * Math.max(up[k], dn[k]) / wsum)); (a.array as Uint8Array).set(out.subarray(k - a.count, k)); a.needsUpdate = true; }
  let b = ""; for (let i = 0; i < total; i += 32768) b += String.fromCharCode(...out.subarray(i, i + 32768)); return btoa(b);
}
/** deepest overlap of the hand skin with the rim and the distance of the fingertip from the start button (mm) */
function contact() {
  const v = new THREE.Vector3(), inv = cab.wheel.matrixWorld.clone(); s.updateMatrixWorld(true); inv.copy(cab.wheel.matrixWorld).invert(); const o: Record<string, number> = {}, worst: Record<string, string> = {};
  cab.arms.group.traverse((q) => { const m = q as THREE.SkinnedMesh; if (!m.isSkinnedMesh || !m.name.startsWith("skin")) return; let min = 1, near = 0, btn = 1; const n = m.geometry.attributes.position.count;
    for (let i = 0; i < n; i++) { m.getVertexPosition(i, v); v.applyMatrix4(m.matrixWorld); btn = Math.min(btn, v.distanceTo(START_BTN)); v.applyMatrix4(inv); const d = Math.hypot(Math.hypot(v.y, v.z) - 0.178, v.x) - 0.0172; if (d < min) { min = d; const g = m.geometry.attributes; worst[m.name] = m.skeleton.bones[g.skinIndex.getX(i)].name; } if (d < 0.002) near++; } o[m.name + "_deepest_mm"] = -min * 1000; o[m.name + "_contactVerts"] = near; o[m.name + "_button_mm"] = btn * 1000; });
  return { ...o, worst };
}
(window as unknown as Record<string, unknown>).lab = { ready: true, cab, car, st, ds, run, shoot, bake, contact, info: () => ({ calls: r.info.render.calls, tris: r.info.render.triangles, verts: cab.bakeList().reduce((a, m) => a + m.geometry.attributes.position.count, 0) }) };
