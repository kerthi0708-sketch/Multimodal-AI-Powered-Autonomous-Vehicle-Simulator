// Player car: ported from the PetalBot reference (car.js). Lofted body with real wheel arches, glass,
// full cabin with dashboard, instrument screens, steering wheel + hands, opening driver's door, wheels.
// Changes: generic number plate (no branding), no seated figure, three r187 API.
// Local axes: +x forward, +y up, +z the driver's (right-hand) side; India is right-hand drive.
import * as THREE from "three";
import { Batch, canvasTex, col, grainTexture } from "./kit";

export const WB = 2.64, WR = 0.335;
const AX = [1.32, -1.32], DX0 = -0.3, DX1 = 0.74;

function curve(pts: number[][], x: number) {
  for (let i = 1; i < pts.length; i++) if (x <= pts[i][0]) {
    const a = pts[i - 1], b = pts[i];
    let t = Math.max(0, (x - a[0]) / (b[0] - a[0])); t = t * t * (3 - 2 * t);
    return a[1] + (b[1] - a[1]) * t;
  }
  return pts[pts.length - 1][1];
}
const hw = (x: number) => 0.89 * (1 - 0.17 * Math.pow(Math.abs(x) / 2.12, 5));
const top = (x: number) => curve([[-2.12, 0.74], [-2.02, 0.95], [-1.6, 0.99], [-0.3, 0.965], [0.98, 0.95], [1.7, 0.85], [2.02, 0.72], [2.12, 0.58]], x);
const bot = (x: number) => curve([[-2.12, 0.44], [-1.9, 0.27], [-1.2, 0.2], [1.5, 0.2], [1.95, 0.22], [2.12, 0.34]], x);

function section(x: number) {
  const w = hw(x), t = top(x), b = bot(x), cr = x > 0.9 ? 0.045 : 0.02;
  const p = [[b, 0.9], [b + 0.05, 0.97], [b + (t - b) * 0.28, 1], [b + (t - b) * 0.58, 0.995], [t - 0.09, 0.972],
    [t - 0.025, 0.925], [t, 0.855], [t + cr * 0.75, 0.45], [t + cr, 0]].map((q) => [q[0], q[1] * w]);
  AX.forEach((a) => {
    const d = x - a;
    if (Math.abs(d) < 0.405) {
      const ya = WR + Math.sqrt(0.405 * 0.405 - d * d);
      for (let i = 0; i < 6; i++) if (p[i][0] < ya) p[i][0] = ya;
    }
  });
  return p;
}

function loft(step: number, keep: (x: number, k: number, s: number) => boolean, ox = 0, oz = 0) {
  const xs: number[] = [];
  for (let x = -2.12; x < 2.121; x += step) xs.push(x);
  [DX0, DX1].forEach((d) => { let bi = 0; xs.forEach((q, i) => { if (Math.abs(q - d) < Math.abs(xs[bi] - d)) bi = i; }); xs[bi] = d; });
  const pos: number[] = [], idx: number[] = [];
  [1, -1].forEach((s) => {
    const off = pos.length / 3;
    xs.forEach((x) => section(x).forEach((q) => pos.push(x - ox, q[0], s * q[1] - oz)));
    for (let i = 0; i < xs.length - 1; i++) for (let k = 0; k < 8; k++) {
      if (!keep((xs[i] + xs[i + 1]) / 2, k, s)) continue;
      const a = off + i * 9 + k, b = a + 1, c = a + 9, d = c + 1;
      if (s > 0) idx.push(a, c, b, b, c, d); else idx.push(a, b, c, b, d, c);
    }
  });
  if (!ox) [0, xs.length - 1].forEach((i, q) => {
    const n = xs.length * 9;
    for (let k = 0; k < 8; k++) {
      const a = i * 9 + k, b = a + 1, c = n + a, d = c + 1;
      if (q) idx.push(a, c, b, b, c, d); else idx.push(a, b, c, b, d, c);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
  g.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array((pos.length / 3) * 2), 2));
  return g;
}
function quads(list: number[][][]) {
  const p: number[] = [], ix: number[] = [];
  list.forEach((q) => { const o = p.length / 3; q.forEach((v) => p.push(v[0], v[1], v[2])); for (let i = 1; i < q.length - 1; i++) ix.push(o, o + i, o + i + 1); });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(p, 3)); g.setIndex(ix); g.computeVertexNormals();
  g.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array((p.length / 3) * 2), 2));
  return g;
}
function grid(n: number, m: number, f: (u: number, v: number) => number[]) {
  const p: number[] = [], ix: number[] = [];
  for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) {
    const q = f(i / n, j / m); p.push(q[0], q[1], q[2]);
    if (i < n && j < m) { const a = i * (m + 1) + j; ix.push(a, a + m + 1, a + 1, a + 1, a + m + 1, a + m + 2); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(p, 3)); g.setIndex(ix); g.computeVertexNormals();
  g.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array((p.length / 3) * 2), 2));
  return g;
}
function rod(b: Batch, key: string, c: number, p: number[], q: number[], r: number) {
  const a = new THREE.Vector3(p[0], p[1], p[2]), d = new THREE.Vector3(q[0], q[1], q[2]).sub(a), L = d.length();
  const g = new THREE.CylinderGeometry(r, r, L, 10);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize()));
  g.translate((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2);
  b.add(key, g, c);
}
const ZB = 0.765, ZT = 0.585;
const ROOF = (u: number, v: number) => { const x = 0.3 - 1.27 * u, z = (v * 2 - 1) * ZT, e = Math.abs(v * 2 - 1); return [x, 1.435 + 0.05 * (1 - e * e) + 0.025 * Math.sin(u * 3.14), z]; };
const WIND = (u: number, v: number) => { const z = v * 2 - 1, e = 1 - z * z; return [0.98 + (0.3 - 0.98) * u + 0.07 * e * (1 - u * 0.6), 0.955 + 0.485 * u + 0.05 * e * u, z * (ZB + (ZT - ZB) * u)]; };
const REAR = (u: number, v: number) => { const z = v * 2 - 1, e = 1 - z * z; return [-1.72 + 0.75 * u - 0.06 * e * (1 - u), 0.99 + 0.445 * u + 0.05 * e * u, -z * (ZB + (ZT - ZB) * u)]; };
function side(s: number) {
  const y = (p: number[]) => [p[0], p[1], s * (ZB + 0.005 - ((p[1] - 0.955) / 0.48) * (ZB - ZT))];
  return { front: [[0.88, 0.965], [DX0, 0.968], [DX0, 1.425], [0.28, 1.425]].map(y),
    back: [[DX0, 0.968], [-1.6, 0.995], [-0.95, 1.42], [DX0, 1.425]].map(y) };
}

let parts: { body: THREE.BufferGeometry; dark: THREE.BufferGeometry; lights: THREE.BufferGeometry } | null = null;
/** Low-cost variant (PetalBot style) for traffic; used in the stylised-vs-realistic comparison. */
export function carParts() {
  if (parts) return parts;
  const b = new Batch();
  b.add("body", loft(0.09, () => true), 0xffffff); b.add("body", grid(4, 6, ROOF), 0xffffff);
  b.add("dark", grid(3, 6, WIND), 0x10151c); b.add("dark", grid(3, 6, REAR), 0x10151c);
  [1, -1].forEach((s) => { const q = side(s); b.add("dark", quads(s > 0 ? [q.front.slice().reverse(), q.back.slice().reverse()] : [q.front, q.back]), 0x10151c); });
  AX.forEach((x) => [-0.8, 0.8].forEach((z) => {
    b.add("dark", new THREE.CylinderGeometry(WR, WR, 0.22, 20), 0x141519, x, WR, z, Math.PI / 2);
    b.add("dark", new THREE.CylinderGeometry(0.21, 0.21, 0.235, 12), 0x8a9099, x, WR, z, Math.PI / 2);
  }));
  b.add("dark", new THREE.BoxGeometry(2.1, 0.1, 1.5), 0x111111, 0, 0.24, 0);
  [-0.6, 0.6].forEach((z) => {
    b.add("lights", new THREE.SphereGeometry(1, 12, 8), 0xfff4dc, 1.99, 0.66, z, 0, 0, 0, 0.1, 0.06, 0.16);
    b.add("lights", new THREE.SphereGeometry(1, 12, 8), 0xc01818, -2.07, 0.84, z, 0, 0, 0, 0.06, 0.06, 0.19);
  });
  return (parts = { body: Batch.geo(b.b.body), dark: Batch.geo(b.b.dark), lights: Batch.geo(b.b.lights) });
}

export interface PlayerCar {
  g: THREE.Group; tilt: THREE.Group; wheel: THREE.Group; hands: THREE.Group;
  wheels: { steer: THREE.Group | null; spin: THREE.Group }[];
  setDoor: (v: number) => void;
  head: THREE.MeshBasicMaterial; tail: THREE.MeshBasicMaterial; interior: THREE.Object3D[];
  /** canvases for the instrument cluster (1024x342) and centre display (640x400), redrawn by cockpit.ts */
  cluster: { canvas: HTMLCanvasElement; tex: THREE.CanvasTexture }; centre: { canvas: HTMLCanvasElement; tex: THREE.CanvasTexture };
  /** mirror glass meshes (interior rear-view, left wing, right wing on the door); cockpit.ts assigns render-target maps */
  mirrors: { rear: THREE.Mesh; left: THREE.Mesh; right: THREE.Mesh };
}

export function buildCar(paintHex = 0xf28a12): PlayerCar {
  const g = new THREE.Group(), tilt = new THREE.Group(); g.add(tilt);
  const interior: THREE.Object3D[] = [];
  const std = (c: number, o: Partial<THREE.MeshStandardMaterialParameters> = {}) => new THREE.MeshStandardMaterial({ color: col(c), roughness: 0.6, ...o });
  const paint = new THREE.MeshPhysicalMaterial({ color: col(paintHex), roughness: 0.38, metalness: 0.25, clearcoat: 1,
    clearcoatRoughness: 0.04, side: THREE.DoubleSide, envMapIntensity: 1.1 });
  const glass = new THREE.MeshPhysicalMaterial({ color: col(0x3e5160), roughness: 0.02, metalness: 0, transparent: true,
    opacity: 0.46, side: THREE.DoubleSide, depthWrite: false, envMapIntensity: 1.5 });
  const shield = glass.clone(); shield.opacity = 0.1;
  const grain = grainTexture(false); grain.repeat.set(3, 3);
  const fab = grainTexture(true); fab.repeat.set(4, 4);
  const vc = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, map: grain });
  const fabric = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, map: fab });
  const chrome = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.2, metalness: 0.9 });
  const mesh = (ge: THREE.BufferGeometry, m: THREE.Material, p: THREE.Object3D = tilt, sh = true) => {
    const q = new THREE.Mesh(ge, m); q.castShadow = sh; q.receiveShadow = true; p.add(q); return q;
  };
  const isDoor = (x: number, k: number, s: number) => s > 0 && x > DX0 && x < DX1 && k < 6;
  const cabin = (x: number) => x > -1.66 && x < 0.98;
  mesh(loft(0.03, (x, k, s) => !isDoor(x, k, s) && !(cabin(x) && k > 5)), paint);
  const roof = mesh(grid(8, 12, ROOF), paint); roof.receiveShadow = false;
  const lin = grid(8, 12, ROOF); lin.translate(0, -0.03, 0); mesh(lin, std(0xcfc9c0, { side: THREE.DoubleSide, roughness: 1 }), tilt, false);
  mesh(grid(6, 12, WIND), shield, tilt, false); mesh(grid(6, 12, REAR), glass, tilt, false);
  const L = side(-1), Rr = side(1); mesh(quads([L.front, L.back, Rr.back]), glass, tilt, false);

  const b = new Batch();
  [1, -1].forEach((s) => {
    rod(b, "p", 0x15161b, [0.99, 0.95, s * ZB], [0.3, 1.437, s * ZT], 0.032);
    rod(b, "p", 0x15161b, [0.3, 1.437, s * ZT], [-0.97, 1.432, s * ZT], 0.026);
    rod(b, "p", 0x15161b, [-0.97, 1.432, s * ZT], [-1.72, 0.99, s * ZB], 0.04);
    rod(b, "p", 0x15161b, [DX0 - 0.02, 0.95, s * ZB], [DX0 - 0.02, 1.43, s * ZT], 0.03);
    b.add("p", new THREE.BoxGeometry(2.1, 0.1, 0.03), 0x15161b, 0, 0.235, s * 0.86);
    b.add("c", new THREE.BoxGeometry(2.5, 0.014, 0.014), 0xd5d8de, -0.32, 0.965, s * 0.79);
  });
  b.add("p", new THREE.BoxGeometry(2.3, 0.06, 1.62), 0x1a1b20, -0.4, 0.24, 0); b.add("p", new THREE.BoxGeometry(0.05, 0.5, 1.5), 0x1a1b20, 0.95, 0.5, 0);
  b.add("p", new THREE.BoxGeometry(0.1, 0.7, 1.5), 0x24252c, -1.6, 0.6, 0);
  b.add("p", new THREE.BoxGeometry(0.05, 0.17, 1.05), 0x0d0e12, 2.08, 0.47, 0);
  [0.43, 0.47, 0.51].forEach((y) => b.add("c", new THREE.BoxGeometry(0.03, 0.012, 1), 0xaab0ba, 2.11, y, 0));
  b.add("p", new THREE.BoxGeometry(0.06, 0.13, 1.3), 0x15161b, -2.08, 0.5, 0);
  b.add("p", new THREE.BoxGeometry(0.008, 0.62, 0.012), 0x0b0c10, DX0, 0.56, -0.888); b.add("p", new THREE.BoxGeometry(0.008, 0.62, 0.012), 0x0b0c10, DX1, 0.56, -0.886);
  const seat = new THREE.SphereGeometry(1, 18, 12);
  [0.37, -0.37].forEach((z) => {
    b.add("s", seat, 0x3a3b40, -0.3, 0.5, z, 0, 0, 0, 0.3, 0.13, 0.27); b.add("s", seat, 0x3a3b40, -0.62, 0.84, z, 0, 0, 0.2, 0.12, 0.36, 0.26);
    b.add("s", seat, 0x3a3b40, -0.72, 1.2, z, 0, 0, 0.15, 0.07, 0.1, 0.14);
    b.add("s", seat, 0x55565c, -0.6, 0.86, z, 0, 0, 0.2, 0.123, 0.26, 0.16);
  });
  b.add("s", new THREE.BoxGeometry(0.5, 0.2, 1.3), 0x3a3b40, -1.15, 0.46, 0); b.add("s", new THREE.BoxGeometry(0.16, 0.55, 1.3), 0x3a3b40, -1.45, 0.76, 0, 0, 0, 0.2);
  b.add("p", new THREE.BoxGeometry(2, 0.6, 0.03), 0x2a2b34, -0.3, 0.62, -0.8);
  // dashboard
  b.add("p", new THREE.CylinderGeometry(0.13, 0.13, 1.52, 20), 0x1c1d24, 0.73, 0.83, 0, Math.PI / 2, 0, 0, 1.5, 1, 0.72);
  b.add("p", new THREE.BoxGeometry(0.42, 0.03, 1.5), 0x1c1d24, 0.86, 0.915, 0); b.add("p", new THREE.BoxGeometry(0.2, 0.26, 1.5), 0x24252e, 0.74, 0.66, 0);
  b.add("c", new THREE.BoxGeometry(0.01, 0.012, 1.4), 0x9aa1aa, 0.565, 0.79, 0);
  for (const z of [-0.16, 0.12]) { b.add("p", new THREE.BoxGeometry(0.03, 0.06, 0.13), 0x0b0c10, 0.6, 0.83, z); for (let k = 0; k < 4; k++) b.add("c", new THREE.BoxGeometry(0.006, 0.004, 0.12), 0x6d737a, 0.584, 0.808 + k * 0.014, z); }
  b.add("p", new THREE.BoxGeometry(0.02, 0.025, 0.05), 0x5a1010, 0.596, 0.75, -0.02);
  b.add("p", new THREE.BoxGeometry(0.14, 0.1, 0.4), 0x15161b, 0.645, 0.975, 0.37, 0, 0, -0.15); b.add("p", new THREE.BoxGeometry(0.03, 0.22, 0.36), 0x0b0c10, 0.585, 0.93, -0.02, 0, 0, -0.2);
  b.add("p", new THREE.BoxGeometry(0.75, 0.16, 0.2), 0x1c1d24, 0.25, 0.42, 0); b.add("c", new THREE.CylinderGeometry(0.012, 0.012, 0.14, 8), 0xd5d8de, 0.22, 0.56, 0);
  b.add("p", new THREE.SphereGeometry(0.03, 14, 10), 0x15161b, 0.22, 0.64, 0);
  [-0.6, 0.66].forEach((z) => { b.add("c", new THREE.TorusGeometry(0.045, 0.008, 8, 20), 0xc9ced6, 0.555, 0.85, z, 0, Math.PI / 2); b.add("p", new THREE.BoxGeometry(0.01, 0.05, 0.07), 0x0b0c10, 0.55, 0.85, z); });
  b.add("p", new THREE.BoxGeometry(0.03, 0.075, 0.26), 0x15161b, 0.34, 1.36, 0, 0, 0.3, 0.12);
  rod(b, "p", 0x15161b, [0.36, 1.36, 0], [0.33, 1.46, 0], 0.012);
  b.add("p", new THREE.SphereGeometry(1, 16, 12), 0x15161b, 0.76, 1.0, -0.95, 0, 0, 0, 0.09, 0.075, 0.12);
  interior.push(mesh(Batch.geo(b.b.p), vc)); interior.push(mesh(Batch.geo(b.b.c), chrome, tilt, false)); interior.push(mesh(Batch.geo(b.b.s), fabric));
  const mglass = () => new THREE.MeshBasicMaterial({ color: 0x9aa3ab });
  const rmG = new THREE.Group(); rmG.position.set(0.34, 1.36, 0); rmG.rotation.set(0, 0.3, 0.12); tilt.add(rmG);
  const rear = mesh(new THREE.PlaneGeometry(0.235, 0.058), mglass(), rmG, false); rear.position.x = -0.0165; rear.rotation.y = -Math.PI / 2;
  const left = mesh(new THREE.CircleGeometry(1, 28), mglass(), tilt, false); left.position.set(0.668, 1.0, -0.95); left.rotation.y = -Math.PI / 2; left.scale.set(0.105, 0.064, 1);

  // door, hinged at its front edge
  const door = new THREE.Group(); door.position.set(DX1, 0, 0.86); tilt.add(door);
  mesh(loft(0.03, (x, k, s) => isDoor(x, k, s), DX1, 0.86), paint, door);
  const gl = quads([Rr.front]); gl.translate(-DX1, 0, -0.86); mesh(gl, glass, door, false);
  const db = new Batch();
  db.add("p", new THREE.BoxGeometry(0.98, 0.66, 0.04), 0x2a2b34, -0.52, 0.6, -0.07); db.add("p", new THREE.BoxGeometry(0.5, 0.06, 0.09), 0x35364a, -0.5, 0.72, -0.12);
  db.add("c", new THREE.BoxGeometry(0.2, 0.028, 0.03), 0xd5d8de, -0.9, 0.8, 0.022);
  db.add("p", new THREE.SphereGeometry(1, 16, 12), 0x15161b, 0.02, 1.0, 0.1, 0, 0, 0, 0.09, 0.075, 0.12);
  mesh(Batch.geo(db.b.p), vc, door); mesh(Batch.geo(db.b.c), chrome, door, false);
  const right = mesh(new THREE.CircleGeometry(1, 28), mglass(), door, false); right.position.set(-0.072, 1.0, 0.1); right.rotation.y = -Math.PI / 2; right.scale.set(0.105, 0.064, 1);
  const setDoor = (v: number) => { door.rotation.y = -v * 1.15; };

  // lights
  const head = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.5, 1.35, 1.1), toneMapped: false });
  const tail = new THREE.MeshBasicMaterial({ color: col(0x8e1010), toneMapped: false });
  [-0.6, 0.6].forEach((z) => {
    const s = new THREE.SphereGeometry(1, 18, 12);
    const a = mesh(s, head, tilt, false); a.position.set(1.98, 0.665, z); a.scale.set(0.11, 0.055, 0.17);
    const t = mesh(s, tail, tilt, false); t.position.set(-2.065, 0.85, z); t.scale.set(0.06, 0.05, 0.2);
  });
  // generic Indian-format number plate (no branding)
  const pl = canvasTex(256, 64, (x) => {
    x.fillStyle = "#F4F3FA"; x.fillRect(0, 0, 256, 64); x.strokeStyle = "#111"; x.lineWidth = 5; x.strokeRect(3, 3, 250, 58);
    x.fillStyle = "#111"; x.font = "bold 40px Arial"; x.textAlign = "center"; x.fillText("TN 09 AV 26", 128, 46);
  }, true, false);
  [[2.13, 0.4, Math.PI / 2], [-2.125, 0.58, -Math.PI / 2]].forEach((q) => {
    const m = mesh(new THREE.PlaneGeometry(0.44, 0.11), new THREE.MeshStandardMaterial({ map: pl, roughness: 0.5 }), tilt, false);
    m.position.set(q[0], q[1], 0); m.rotation.y = q[2];
  });

  // steering wheel with hands
  const col0 = new THREE.Group(); col0.position.set(0.43, 0.875, 0.37); col0.rotation.z = 0.42; tilt.add(col0);
  const sw = new THREE.Group(); col0.add(sw);
  const leather = std(0x1b1b1e, { roughness: 0.55, map: grain });
  const ring = mesh(new THREE.TorusGeometry(0.178, 0.0195, 14, 64), leather, sw, false); ring.rotation.y = Math.PI / 2;
  [Math.PI / 2, -Math.PI / 2, Math.PI].forEach((a) => { const m = mesh(new THREE.BoxGeometry(0.018, 0.12, a === Math.PI ? 0.05 : 0.04), std(0x232428, { roughness: 0.5, metalness: 0.2 }), sw, false); m.position.set(0.012, -Math.cos(a) * 0.105, Math.sin(a) * 0.105); m.rotation.x = -a; });
  const hub = mesh(new THREE.SphereGeometry(1, 24, 12), leather, sw, false); hub.scale.set(0.028, 0.068, 0.082); hub.position.x = 0.018;
  for (const s of [-1, 1]) { const pad = mesh(new THREE.BoxGeometry(0.008, 0.03, 0.045), std(0x2e3036, { roughness: 0.4 }), sw, false); pad.position.set(0.002, 0.012, s * 0.11);
    const led = mesh(new THREE.BoxGeometry(0.009, 0.004, 0.012), new THREE.MeshBasicMaterial({ color: 0x3dd6f5 }), sw, false); led.position.set(0.0, 0.02, s * 0.11); }
  const cl = mesh(new THREE.CylinderGeometry(0.03, 0.04, 0.22, 12), std(0x17181d), col0, false); cl.rotation.z = Math.PI / 2; cl.position.x = 0.12;
  const hands = new THREE.Group(); sw.add(hands);
  [-1, 1].forEach((s) => {
    const h = mesh(new THREE.CapsuleGeometry(0.026, 0.05, 6, 12), std(0x8a5a3e, { roughness: 0.7 }), hands, false); h.position.set(-0.012, 0.05, s * 0.17); h.rotation.x = s * 0.25;
    const arm = mesh(new THREE.CapsuleGeometry(0.036, 0.3, 6, 12), std(0x2f3640, { roughness: 0.85 }), hands, false); arm.position.set(-0.18, -0.04, s * 0.2); arm.rotation.z = Math.PI / 2 - 0.35;
  });
  interior.push(col0);

  // instrument screen, redrawn a few times a second
  const screen = (w: number, h: number) => { const c = document.createElement("canvas"); c.width = w; c.height = h; const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return { canvas: c, tex: t }; };
  const cluster = screen(1024, 342), centre = screen(640, 400);
  const scrMat = (t: THREE.Texture) => new THREE.MeshBasicMaterial({ map: t, color: new THREE.Color(0.85, 0.85, 0.85) });
  const im = mesh(new THREE.PlaneGeometry(0.3, 0.1), scrMat(cluster.tex), tilt, false);
  im.position.set(0.575, 1.0, 0.37); im.rotation.order = "YXZ"; im.rotation.y = -Math.PI / 2; im.rotation.x = -0.15;
  const cm = mesh(new THREE.PlaneGeometry(0.34, 0.2), scrMat(centre.tex), tilt, false);
  cm.position.set(0.585 - 0.019 * 0.98, 0.93 + 0.019 * 0.2, -0.02); cm.rotation.order = "ZYX"; cm.rotation.set(0, -Math.PI / 2, -0.2);
  interior.push(im, cm);

  // wheels
  const wheels: PlayerCar["wheels"] = [];
  const rim = new Batch();
  rim.add("t", new THREE.TorusGeometry(WR - 0.075, 0.075, 14, 40), 0x131418, 0, 0, 0, 0, 0, 0, 1, 1, 1.35);
  rim.add("t", new THREE.CylinderGeometry(0.235, 0.235, 0.1, 32), 0x1b1c21, 0, 0, 0, Math.PI / 2);
  rim.add("r", new THREE.TorusGeometry(0.225, 0.02, 10, 40), 0xc9ced6, 0, 0, 0.085);
  for (let i = 0; i < 10; i++) { const a = (i / 10) * 6.2832; rim.add("r", new THREE.BoxGeometry(0.2, 0.026, 0.03), 0xc9ced6, Math.cos(a) * 0.12, Math.sin(a) * 0.12, 0.085, 0, 0, a); }
  rim.add("r", new THREE.CylinderGeometry(0.045, 0.05, 0.04, 20), 0xc9ced6, 0, 0, 0.09, Math.PI / 2);
  const tg = Batch.geo(rim.b.t), rg = Batch.geo(rim.b.r);
  [[AX[0], 0.76], [AX[0], -0.76], [AX[1], 0.76], [AX[1], -0.76]].forEach((q, n) => {
    const st = new THREE.Group(), sp = new THREE.Group(); st.position.set(q[0], WR, q[1]); st.add(sp); g.add(st);
    mesh(tg, vc, sp); const r = mesh(rg, chrome, sp); if (q[1] < 0) r.rotation.y = Math.PI;
    const arch = mesh(new THREE.CylinderGeometry(0.4, 0.4, 0.34, 28, 1, true, 0, Math.PI), std(0x0b0c10, { side: THREE.DoubleSide }), g, false);
    arch.rotation.order = "ZXY"; arch.rotation.set(Math.PI / 2, Math.PI / 2, 0); arch.position.set(q[0], WR, q[1] * 0.86);
    wheels.push({ steer: n < 2 ? st : null, spin: sp });
  });
  const ao = canvasTex(128, 64, (x) => { x.filter = "blur(7px)"; x.fillStyle = "rgba(0,0,0,.8)"; x.fillRect(14, 12, 100, 40); }, false, false);
  const am = new THREE.Mesh(new THREE.PlaneGeometry(4.9, 2.5), new THREE.MeshBasicMaterial({ map: ao, transparent: true, depthWrite: false, opacity: 0.75, color: 0 }));
  am.rotation.x = -Math.PI / 2; am.position.y = 0.03; g.add(am);
  setDoor(0);
  g.traverse((o) => { if ((o as THREE.Mesh).isMesh && (o as THREE.Mesh).material === glass) o.renderOrder = 3; });
  return { g, tilt, wheel: sw, hands, wheels, setDoor, head, tail, interior, cluster, centre, mirrors: { rear, left, right } };
}
