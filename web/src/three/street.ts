// Urban street world (keep-left, Indian conventions). Units: metres. World: x east, z south, y up.
// Heading h: forward = (cos h, 0, -sin h). Left of travel = (fz, -fx) in (x, z).
import * as THREE from "three";
import { Batch, M, canvasTex, col, rnd } from "./kit";

export const ROADS = [-120, 0, 120];  // road centre lines (both axes)
export const EXT = 240;               // world half-extent
export const LANE_W = 3.5, HALF = 7.5, WALK = 3.5, KERB_H = 0.15;
export const STOP = 13.5;             // stop line distance from intersection centre
const ZEBRA0 = 9.0, ZEBRA1 = 12.5;

export interface Lane {
  id: string; axis: 0 | 1;            // 0: along x (E-W road), 1: along z (N-S road)
  road: number;                       // road centre coordinate (z for axis 0, x for axis 1)
  dir: 1 | -1;                        // +1: +x / +z direction
  idx: 0 | 1;                         // 0 inner (overtaking), 1 kerb lane
  heading: number;
  start: THREE.Vector2;               // (x, z) at s = 0
  fwd: THREE.Vector2; left: THREE.Vector2; length: number; width: number;
}
export interface Signal { i: number; j: number; axis: 0 | 1; dir: 1 | -1; x: number; z: number; ry: number; far: boolean }
export interface Collider { cx: number; cz: number; hx: number; hz: number; h: number } // axis-aligned box (buildings, poles)

export const lanes: Lane[] = [];
export const signals: Signal[] = [];
export const colliders: Collider[] = [];

// ---------------- lane graph ----------------
function buildLanes() {
  lanes.length = 0;
  for (const axis of [0, 1] as const) for (const road of ROADS) for (const dir of [1, -1] as const) for (const idx of [0, 1] as const) {
    const fwd = axis === 0 ? new THREE.Vector2(dir, 0) : new THREE.Vector2(0, dir);
    const left = new THREE.Vector2(fwd.y, -fwd.x);
    const off = (idx === 0 ? 1.75 : 5.25);           // keep left: lanes lie to the left of the centre line
    const c = axis === 0 ? new THREE.Vector2(-dir * EXT, road) : new THREE.Vector2(road, -dir * EXT);
    const start = c.clone().add(left.clone().multiplyScalar(off));
    const heading = Math.atan2(-fwd.y, fwd.x);
    lanes.push({ id: `${axis ? "NS" : "EW"}${road}${dir > 0 ? "+" : "-"}${idx}`, axis, road, dir, idx, heading, start,
      fwd, left, length: 2 * EXT, width: LANE_W });
  }
}
export function lanePoint(l: Lane, s: number, offLeft = 0) {
  return new THREE.Vector2(l.start.x + l.fwd.x * s + l.left.x * offLeft, l.start.y + l.fwd.y * s + l.left.y * offLeft);
}
export function laneLocal(l: Lane, x: number, z: number) {
  const dx = x - l.start.x, dz = z - l.start.y;
  return { s: dx * l.fwd.x + dz * l.fwd.y, offLeft: dx * l.left.x + dz * l.left.y };
}
export function laneAt(x: number, z: number, heading?: number): Lane | null {
  let best: Lane | null = null, bd = 1e9;
  for (const l of lanes) {
    const { s, offLeft } = laneLocal(l, x, z);
    if (s < 0 || s > l.length || Math.abs(offLeft) > l.width / 2) continue;
    if (heading !== undefined) { const d = Math.abs(((heading - l.heading + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI); if (d > 1.2) continue; }
    if (Math.abs(offLeft) < bd) { bd = Math.abs(offLeft); best = l; }
  }
  return best;
}
/** distances along a lane to the stop lines it meets (for signals) */
export function stopLines(l: Lane): { s: number; i: number; j: number }[] {
  const out: { s: number; i: number; j: number }[] = [];
  ROADS.forEach((c, k) => {
    const centreS = (c - (l.axis === 0 ? l.start.x : l.start.y)) * l.dir;
    const i = l.axis === 0 ? k : ROADS.indexOf(l.road), j = l.axis === 0 ? ROADS.indexOf(l.road) : k;
    out.push({ s: centreS - STOP, i, j });
  });
  return out;
}
export function onRoad(x: number, z: number) {
  for (const c of ROADS) if ((Math.abs(z - c) <= HALF && Math.abs(x) <= EXT) || (Math.abs(x - c) <= HALF && Math.abs(z) <= EXT)) return true;
  return false;
}
export function inIntersection(x: number, z: number, margin = 0) {
  for (const a of ROADS) for (const b of ROADS) if (Math.abs(x - a) < HALF + margin && Math.abs(z - b) < HALF + margin) return true;
  return false;
}

// ---------------- signal phases (state for rendering; the autopilot must perceive it by camera) ----------------
export const CYCLE = 30;
/** 0 red, 1 yellow, 2 green for the given axis at intersection (i, j) */
export function signalState(i: number, j: number, axis: 0 | 1, t: number): 0 | 1 | 2 {
  const p = (t + i * 7.3 + j * 4.1) % CYCLE, q = axis ? (p + CYCLE / 2) % CYCLE : p;
  return q < 11 ? 2 : q < 14 ? 1 : 0;
}

// ---------------- geometry helpers ----------------
function quadXZ(b: Batch, key: string, color: number, x0: number, z0: number, x1: number, z1: number, y: number, uvScale = 0) {
  const g = new THREE.PlaneGeometry(x1 - x0, z1 - z0);
  g.rotateX(-Math.PI / 2); g.translate((x0 + x1) / 2, y, (z0 + z1) / 2);
  if (uvScale) { const p = g.attributes.position, uv = g.attributes.uv; for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / uvScale, p.getZ(i) / uvScale); }
  b.add(key, g, color);
}
function box(b: Batch, key: string, color: number, cx: number, y0: number, cz: number, sx: number, sy: number, sz: number, ry = 0) {
  b.add(key, new THREE.BoxGeometry(sx, sy, sz), color, cx, y0 + sy / 2, cz, 0, ry, 0);
}

export interface World { group: THREE.Group; signalLamps: THREE.InstancedMesh; signalHeads: THREE.InstancedMesh;
  paintSignals: (t: number) => void; scenery: THREE.Object3D[] }

export function buildWorld(scene: THREE.Scene): World {
  buildLanes();
  signals.length = 0; colliders.length = 0;
  const group = new THREE.Group(); scene.add(group);
  const b = new Batch();
  // ground (grass/soil beyond the city), pavements fill blocks
  quadXZ(b, "paving", 0xffffff, -EXT - 60, -EXT - 60, EXT + 60, EXT + 60, -0.02, 4);
  // asphalt strips + intersections (UV in world metres)
  for (const c of ROADS) {
    quadXZ(b, "asphalt", 0xffffff, -EXT, c - HALF, EXT, c + HALF, 0.0, 12);
    quadXZ(b, "asphalt", 0xffffff, c - HALF, -EXT, c + HALF, EXT, 0.001, 12);
  }
  // markings
  const W = 0xe9e9e4, Y = 0xe2b21c, mk = 0.012, lw = 0.12;
  for (const axis of [0, 1]) for (const c of ROADS) {
    const seg = (a0: number, a1: number, off: number, color: number, w = lw) => {
      if (axis === 0) quadXZ(b, "mark", color, a0, c + off - w / 2, a1, c + off + w / 2, mk);
      else quadXZ(b, "mark", color, c + off - w / 2, a0, c + off + w / 2, a1, mk);
    };
    const spans: number[][] = [];
    let a = -EXT;
    for (const x of ROADS) { spans.push([a, x - STOP]); a = x + STOP; }
    spans.push([a, EXT]);
    for (const [a0, a1] of spans) {
      seg(a0, a1, -0.18, Y); seg(a0, a1, 0.18, Y);                  // double centre line
      seg(a0, a1, -(HALF - 0.35), W, 0.15); seg(a0, a1, HALF - 0.35, W, 0.15); // edge lines
      for (let d = a0 + 1; d < a1 - 3; d += 9) { seg(d, d + 3, -3.5, W); seg(d, d + 3, 3.5, W); } // lane dashes
    }
    // stop lines + zebra crossings at each intersection approach
    for (const x of ROADS) for (const sgn of [1, -1]) {
      const sl = x - sgn * STOP;
      // stop line across the lanes travelling towards the intersection (keep left: their side is the approach's left)
      const sideOff = axis === 0 ? (sgn > 0 ? -1 : 1) : (sgn > 0 ? 1 : -1);
      if (axis === 0) quadXZ(b, "mark", W, sl - 0.25, c + (sideOff < 0 ? -HALF + 0.3 : 0.3), sl + 0.25, c + (sideOff < 0 ? -0.3 : HALF - 0.3), mk);
      else quadXZ(b, "mark", W, c + (sideOff < 0 ? -HALF + 0.3 : 0.3), sl - 0.25, c + (sideOff < 0 ? -0.3 : HALF - 0.3), sl + 0.25, mk);
      for (let k = -HALF + 0.6; k < HALF - 0.5; k += 1.0) {
        const z0 = x - sgn * ZEBRA1, z1 = x - sgn * ZEBRA0;
        if (axis === 0) quadXZ(b, "mark", W, Math.min(z0, z1), c + k, Math.max(z0, z1), c + k + 0.5, mk);
        else quadXZ(b, "mark", W, c + k, Math.min(z0, z1), c + k + 0.5, Math.max(z0, z1), mk);
      }
    }
  }
  // sidewalks with kerbs along every road edge (skipping intersection mouths)
  for (const axis of [0, 1]) for (const c of ROADS) for (const sgn of [1, -1]) {
    let a = -EXT - 60;
    const ends = [...ROADS.map((x) => [x - HALF - WALK, x + HALF + WALK]), [EXT + 60, EXT + 60]];
    for (const [e0, e1] of ends) {
      const a0 = a, a1 = e0;
      if (a1 > a0 + 0.5) {
        const o0 = c + sgn * HALF, o1 = c + sgn * (HALF + WALK);
        const lo = Math.min(o0, o1), hi = Math.max(o0, o1), mid = (a0 + a1) / 2, len = a1 - a0;
        if (axis === 0) { box(b, "paving", 0xffffff, mid, 0, (lo + hi) / 2, len, KERB_H, hi - lo); box(b, "paint", 0xb9b6ae, mid, 0, o0 + sgn * 0.1, len, KERB_H + 0.01, 0.22); }
        else { box(b, "paving", 0xffffff, (lo + hi) / 2, 0, mid, hi - lo, KERB_H, len); box(b, "paint", 0xb9b6ae, o0 + sgn * 0.1, 0, mid, 0.22, KERB_H + 0.01, len); }
      }
      a = e1;
    }
  }
  // street lights + trees along sidewalks
  const poleG = new THREE.CylinderGeometry(0.08, 0.12, 8, 10), armG = new THREE.BoxGeometry(2.2, 0.08, 0.1), lampG = new THREE.BoxGeometry(0.6, 0.12, 0.3);
  for (const axis of [0, 1]) for (const c of ROADS) for (const sgn of [1, -1]) for (let a = -EXT + 15; a < EXT; a += 32) {
    if (ROADS.some((x) => Math.abs(a - x) < HALF + WALK + 4)) continue;
    const o = c + sgn * (HALF + 0.6), ry = axis === 0 ? (sgn > 0 ? Math.PI / 2 : -Math.PI / 2) : (sgn > 0 ? Math.PI : 0);
    const [px, pz] = axis === 0 ? [a, o] : [o, a];
    b.add("metal", poleG, 0x5a5e64, px, 4 + KERB_H, pz);
    const ax = axis === 0 ? px : px - sgn * 1.0, az = axis === 0 ? pz - sgn * 1.0 : pz;
    b.add("metal", armG, 0x5a5e64, ax, 8, az, 0, ry + Math.PI / 2, 0);
    b.add("glow", lampG, 0xfff1d0, axis === 0 ? px : px - sgn * 2.0, 7.92, axis === 0 ? pz - sgn * 2.0 : pz, 0, ry, 0);
    colliders.push({ cx: px, cz: pz, hx: 0.15, hz: 0.15, h: 8 });
    // tree between lights
    const ta = a + 16; if (ROADS.some((x) => Math.abs(ta - x) < HALF + WALK + 5) || ta > EXT) continue;
    const to = c + sgn * (HALF + WALK - 1.0), [tx, tz] = axis === 0 ? [ta, to] : [to, ta];
    tree(b, tx, tz); colliders.push({ cx: tx, cz: tz, hx: 0.25, hz: 0.25, h: 3 });
  }
  // buildings around each block
  const edges = [-EXT, ...ROADS, EXT];
  for (let i = 0; i < edges.length - 1; i++) for (let j = 0; j < edges.length - 1; j++) {
    const x0 = edges[i] + (i === 0 ? 8 : HALF + WALK + 1.5), x1 = edges[i + 1] - (i === edges.length - 2 ? 8 : HALF + WALK + 1.5);
    const z0 = edges[j] + (j === 0 ? 8 : HALF + WALK + 1.5), z1 = edges[j + 1] - (j === edges.length - 2 ? 8 : HALF + WALK + 1.5);
    block(b, x0, z0, x1, z1);
  }
  b.build(group, M, ["mark", "asphalt", "paving", "glow", "leaf"]);

  // traffic signals: heads as instanced meshes (lamps recoloured per phase)
  for (let i = 0; i < ROADS.length; i++) for (let j = 0; j < ROADS.length; j++) for (const axis of [0, 1] as const) for (const dir of [1, -1] as const) {
    const cx = ROADS[i], cz = ROADS[j];
    const fwd = axis === 0 ? [dir, 0] : [0, dir], left = [fwd[1], -fwd[0]];
    for (const far of [false, true]) {
      // near head: left kerb before the crossing; far head: across the junction, left kerb
      const along = far ? HALF + WALK * 0.5 + 0.8 : -(ZEBRA1 + 1.0);
      const x = cx + fwd[0] * along + left[0] * (HALF + 0.9), z = cz + fwd[1] * along + left[1] * (HALF + 0.9);
      signals.push({ i, j, axis, dir, x, z, ry: Math.atan2(-fwd[0], -fwd[1]), far });
      colliders.push({ cx: x, cz: z, hx: 0.15, hz: 0.15, h: 5 });
    }
  }
  const pole = new Batch();
  for (const s of signals) pole.add("metal", new THREE.CylinderGeometry(0.09, 0.11, 4.2, 10), 0x2e3136, s.x, 2.1 + KERB_H, s.z);
  pole.build(group, M);
  const head = new Batch();
  head.add("h", new THREE.BoxGeometry(0.38, 1.08, 0.3), 0x14161a, 0, 0, 0);
  head.add("h", new THREE.BoxGeometry(0.62, 1.32, 0.04), 0x0d0e10, 0, 0, -0.16);                 // backplate
  for (const k of [0, 1, 2]) head.add("h", new THREE.CylinderGeometry(0.15, 0.15, 0.2, 14, 1, true, -1.6, 3.2), 0x14161a, 0, 0.34 - k * 0.34, 0.2, Math.PI / 2);
  const headGeo = Batch.geo(head.b.h);
  const signalHeads = new THREE.InstancedMesh(headGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6 }), signals.length);
  const lampGeo = new THREE.CircleGeometry(0.12, 18);
  const signalLamps = new THREE.InstancedMesh(lampGeo, new THREE.MeshBasicMaterial({ toneMapped: false }), signals.length * 3);
  const d = new THREE.Object3D();
  signals.forEach((s, n) => {
    d.position.set(s.x, 4.2 + KERB_H, s.z); d.rotation.set(0, s.ry, 0); d.updateMatrix(); signalHeads.setMatrixAt(n, d.matrix);
    for (const k of [0, 1, 2]) {
      d.position.set(s.x + Math.sin(s.ry) * 0.16, 4.2 + KERB_H + 0.34 - k * 0.34, s.z + Math.cos(s.ry) * 0.16);
      d.updateMatrix(); signalLamps.setMatrixAt(n * 3 + k, d.matrix); signalLamps.setColorAt(n * 3 + k, new THREE.Color(0.05, 0.05, 0.05));
    }
  });
  signalHeads.castShadow = true; signalHeads.name = "signalHeads"; signalLamps.name = "signalLamps";
  group.add(signalHeads); group.add(signalLamps);
  const ON = [col(0xff2a1f).multiplyScalar(2.0), col(0xffb300).multiplyScalar(1.6), col(0x22e07a).multiplyScalar(1.6)];
  const OFF = [new THREE.Color(0.07, 0.01, 0.01), new THREE.Color(0.07, 0.05, 0.01), new THREE.Color(0.01, 0.06, 0.03)];
  const prev: number[] = [];
  const paintSignals = (t: number) => {
    let ch = false;
    signals.forEach((s, n) => {
      const st = signalState(s.i, s.j, s.axis, t);
      if (prev[n] === st) return; prev[n] = st; ch = true;
      // lamp order top→bottom: red(k=0), yellow(1), green(2)
      for (const k of [0, 1, 2]) signalLamps.setColorAt(n * 3 + k, (k === 0 && st === 0) || (k === 1 && st === 1) || (k === 2 && st === 2) ? ON[k] : OFF[k]);
    });
    if (ch && signalLamps.instanceColor) signalLamps.instanceColor.needsUpdate = true;
  };
  paintSignals(0);
  return { group, signalLamps, signalHeads, paintSignals, scenery: [group] };
}

function tree(b: Batch, x: number, z: number) {
  const h = 4.2 + rnd() * 2.2;
  b.add("paint", new THREE.CylinderGeometry(0.12, 0.18, h * 0.55, 8), 0x5b4532, x, KERB_H + h * 0.275, z);
  const cards = new THREE.PlaneGeometry(1, 1);
  for (let k = 0; k < 4; k++) {
    const s = 2.6 + rnd() * 1.4;
    b.add("leaf", cards, 0xffffff, x, KERB_H + h * 0.72, z, 0, (k * Math.PI) / 4, 0, s, s * 0.9, s);
    b.add("leaf", cards, 0xffffff, x, KERB_H + h * 0.72 + 0.4, z, -Math.PI / 2, 0, (k * Math.PI) / 4, s * 0.9, s * 0.9, 1);
  }
}

const FACADES = ["office", "brick", "flat", "shop"];
const AWNING = [0xb3261e, 0x1f5f8b, 0x2f6e3f, 0xc98a1a, 0x6b2f6b];
function building(b: Batch, cx: number, cz: number, w: number, d: number, front: number) {
  const floors = 3 + Math.floor(rnd() * (rnd() < 0.25 ? 12 : 6)), h = floors * 3.4;
  const kind = FACADES[Math.floor(rnd() * FACADES.length)];
  const g = new THREE.BoxGeometry(w, h, d);
  // UVs in metres so windows keep real size (3.2 m bays, 3.4 m floors; texture tile = 4 bays x 4 floors)
  const p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
  for (let i = 0; i < p.count; i++) {
    const nx = Math.abs(n.getX(i)), ny = Math.abs(n.getY(i));
    const u = nx > 0.5 ? p.getZ(i) : p.getX(i);
    uv.setXY(i, ny > 0.5 ? 0 : u / 12.8, (p.getY(i) + h / 2) / 13.6);
  }
  const tint = [0xffffff, 0xf2e6d6, 0xe3ecf2, 0xf4efe6, 0xe8e0d0][Math.floor(rnd() * 5)];
  b.add(kind, g, tint, cx, h / 2, cz);
  b.add("paint", new THREE.BoxGeometry(w + 0.3, 0.5, d + 0.3), 0x8d8a84, cx, h + 0.25, cz); // parapet
  colliders.push({ cx, cz, hx: w / 2, hz: d / 2, h });
  // shopfront awning on the street side
  const ax = Math.cos(front), az = -Math.sin(front);
  const along = Math.abs(ax) > 0.5 ? d : w;
  b.add("paint", new THREE.BoxGeometry(Math.abs(ax) > 0.5 ? 1.6 : along * 0.9, 0.12, Math.abs(ax) > 0.5 ? along * 0.9 : 1.6),
    AWNING[Math.floor(rnd() * AWNING.length)], cx + ax * (Math.abs(ax) > 0.5 ? w / 2 + 0.8 : 0), 3.6, cz + az * (Math.abs(az) > 0.5 ? d / 2 + 0.8 : 0), 0, 0, Math.abs(ax) > 0.5 ? -0.25 * Math.sign(ax) : 0);
}
function block(b: Batch, x0: number, z0: number, x1: number, z1: number) {
  if (x1 - x0 < 10 || z1 - z0 < 10) return;
  const depth = () => 11 + rnd() * 8;
  // north and south frontages
  for (const [zf, face] of [[z0, Math.PI / 2], [z1, -Math.PI / 2]] as [number, number][]) {
    let x = x0;
    while (x < x1 - 8) {
      const w = Math.min(10 + rnd() * 16, x1 - x), d = depth();
      building(b, x + w / 2, zf === z0 ? z0 + d / 2 : z1 - d / 2, w - 0.4, d, face);
      x += w;
    }
  }
  // west and east frontages (between the corner buildings)
  for (const [xf, face] of [[x0, Math.PI], [x1, 0]] as [number, number][]) {
    let z = z0 + 20;
    while (z < z1 - 28) {
      const w = Math.min(10 + rnd() * 14, z1 - 20 - z), d = depth();
      building(b, xf === x0 ? x0 + d / 2 : x1 - d / 2, z + w / 2, d, w - 0.4, face);
      z += w;
    }
  }
  // inner courtyard greenery
  quadXZ(b, "grass", 0xffffff, x0 + 20, z0 + 20, x1 - 20, z1 - 20, 0.02, 6);
}

export function skyTexture() {
  return canvasTex(4, 256, (x, w, h) => {
    const g = x.createLinearGradient(0, 0, 0, h); g.addColorStop(0, "#5b8fd1"); g.addColorStop(0.55, "#a9c7e6"); g.addColorStop(1, "#dfe7ee");
    x.fillStyle = g; x.fillRect(0, 0, w, h);
  }, true, false);
}
