// Urban street world (keep-left, Indian conventions). Units: metres. World: x east, z south, y up.
// Heading h: forward = (cos h, 0, -sin h). Left of travel = (fz, -fx) in (x, z).
import * as THREE from "three";
import { Batch, M, canvasTex, col, rnd, SHOP_COLS, SHOP_ROWS, type FacadeKind } from "./kit";

export const ROADS = [-120, 0, 120];  // road centre lines (both axes)
export const EXT = 240;               // world half-extent
export const LANE_W = 3.5, HALF = 7.5, WALK = 3.5, KERB_H = 0.15;
export const STOP = 13.5;             // stop line distance from intersection centre
const ZEBRA0 = 9.0, ZEBRA1 = 12.5;

export interface Arc { cx: number; cz: number; r: number; phi0: number; sgn: 1 | -1; ang: number }  // phi CCW in (x, -z)
export interface Lane {
  id: string; axis: 0 | 1;            // 0: along x (E-W road), 1: along z (N-S road)
  road: number;                       // road centre coordinate (z for axis 0, x for axis 1)
  dir: 1 | -1;                        // +1: +x / +z direction
  idx: 0 | 1;                         // 0 inner (overtaking), 1 kerb lane
  heading: number;                    // heading at s = 0
  start: THREE.Vector2;               // (x, z) at s = 0
  fwd: THREE.Vector2; left: THREE.Vector2; length: number; width: number;
  seg: string;                        // road segment (lanes of one road + direction)
  arc?: Arc;                          // curved lane (circular arc)
  next?: Lane;                        // successor (circuit roads); lanes without one wrap at the city edge
}
export interface Signal { i: number; j: number; axis: 0 | 1; dir: 1 | -1; x: number; z: number; ry: number; far: boolean }
export interface Collider { cx: number; cz: number; hx: number; hz: number; h: number } // axis-aligned box (buildings, poles)

export const lanes: Lane[] = [];        // straight lanes (grid)
export const arcLanes: Lane[] = [];     // curved lanes joining the z = 0 and z = -120 avenues into a circuit
export const allLanes: Lane[] = [];
export const CURVE_R = 60, CURVE_CZ = -60;   // curve road centre radius; curve centres at (+-EXT, CURVE_CZ)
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
    const seg = `${axis ? "NS" : "EW"}${road}${dir > 0 ? "+" : "-"}`;
    lanes.push({ id: `${seg}${idx}`, axis, road, dir, idx, heading, start, fwd, left, length: 2 * EXT, width: LANE_W, seg });
  }
  // Circuit: 180-degree curves (centre radius CURVE_R) beyond both ends of the z = 0 and z = -120 avenues.
  // Lane radius = CURVE_R -+ offset; keep-left: the kerb lane is on the left of travel.
  arcLanes.length = 0;
  const L = (id: string) => lanes.find((l) => l.id === id)!;
  for (const [side, sgnX] of [["E", 1], ["W", -1]] as const) {
    const cx = sgnX * EXT, cz = CURVE_CZ;
    // left turn (inner, CCW for E): z=0 -> z=-120 on the east side; z=-120 -> z=0 on the west side
    // right turn (outer): the opposite carriageways
    const turns: [string, string, 1 | -1, number][] = side === "E"
      ? [["EW0+", "EW-120-", 1, -Math.PI / 2], ["EW-120+", "EW0-", -1, Math.PI / 2]]
      : [["EW-120-", "EW0+", 1, Math.PI / 2], ["EW0-", "EW-120+", -1, -Math.PI / 2]];
    for (const [from, to, sgn, phi0] of turns) for (const idx of [0, 1] as const) {
      const off = idx === 0 ? 1.75 : 5.25, r = sgn > 0 ? CURVE_R - off : CURVE_R + off;    // CCW: centre on the left
      const arc: Arc = { cx, cz, r, phi0, sgn, ang: Math.PI };
      const seg = `C${side}${from}`;
      const st = new THREE.Vector2(cx + r * Math.cos(phi0), cz - r * Math.sin(phi0));
      const h0 = phi0 + sgn * Math.PI / 2;
      const lane: Lane = { id: `${seg}${idx}`, axis: 0, road: 0, dir: 1, idx, heading: h0, start: st,
        fwd: new THREE.Vector2(Math.cos(h0), -Math.sin(h0)), left: new THREE.Vector2(-Math.sin(h0), -Math.cos(h0)),
        length: r * Math.PI, width: LANE_W, seg, arc };
      L(from + idx).next = lane; lane.next = L(to + idx);
      arcLanes.push(lane);
    }
  }
  allLanes.length = 0; allLanes.push(...lanes, ...arcLanes);
}
export function lanePoint(l: Lane, s: number, offLeft = 0) {
  if (l.arc) {
    const a = l.arc, phi = a.phi0 + a.sgn * s / a.r, r = a.r - a.sgn * offLeft;
    return new THREE.Vector2(a.cx + r * Math.cos(phi), a.cz - r * Math.sin(phi));
  }
  return new THREE.Vector2(l.start.x + l.fwd.x * s + l.left.x * offLeft, l.start.y + l.fwd.y * s + l.left.y * offLeft);
}
export function laneHeading(l: Lane, s: number) { return l.arc ? l.arc.phi0 + l.arc.sgn * (s / l.arc.r + Math.PI / 2) : l.heading; }
const wrapPi = (a: number) => ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
export function laneLocal(l: Lane, x: number, z: number) {
  if (l.arc) {
    const a = l.arc, X = x - a.cx, Y = a.cz - z, r = Math.hypot(X, Y);
    const mid = a.phi0 + a.sgn * a.ang / 2, dphi = a.sgn * wrapPi(Math.atan2(Y, X) - mid) + a.ang / 2;
    return { s: dphi * a.r, offLeft: a.sgn * (a.r - r) };
  }
  const dx = x - l.start.x, dz = z - l.start.y;
  return { s: dx * l.fwd.x + dz * l.fwd.y, offLeft: dx * l.left.x + dz * l.left.y };
}
export function laneAt(x: number, z: number, heading?: number): Lane | null {
  let best: Lane | null = null, bd = 1e9;
  for (const l of allLanes) {
    const { s, offLeft } = laneLocal(l, x, z);
    if (s < 0 || s > l.length || Math.abs(offLeft) > l.width / 2) continue;
    if (heading !== undefined && Math.abs(wrapPi(heading - laneHeading(l, s))) > 1.2) continue;
    if (Math.abs(offLeft) < bd) { bd = Math.abs(offLeft); best = l; }
  }
  return best;
}
/** distances along a lane to the stop lines it meets (for signals) */
export function stopLines(l: Lane): { s: number; i: number; j: number }[] {
  const out: { s: number; i: number; j: number }[] = [];
  if (l.arc) return out;
  ROADS.forEach((c, k) => {
    const centreS = (c - (l.axis === 0 ? l.start.x : l.start.y)) * l.dir;
    const i = l.axis === 0 ? k : ROADS.indexOf(l.road), j = l.axis === 0 ? ROADS.indexOf(l.road) : k;
    out.push({ s: centreS - STOP, i, j });
  });
  return out;
}
export function onRoad(x: number, z: number) {
  for (const c of ROADS) if ((Math.abs(z - c) <= HALF && Math.abs(x) <= EXT) || (Math.abs(x - c) <= HALF && Math.abs(z) <= EXT)) return true;
  if (Math.abs(x) >= EXT) { const r = Math.hypot(Math.abs(x) - EXT, z - CURVE_CZ); if (r >= CURVE_R - HALF && r <= CURVE_R + HALF) return true; }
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
/** Axis-aligned box whose UVs are world metres / tile (no stretched textures on long kerbs and footpaths). */
function boxM(b: Batch, key: string, color: number, cx: number, y0: number, cz: number, sx: number, sy: number, sz: number, tile = 4) {
  const g = new THREE.BoxGeometry(sx, sy, sz), p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
  for (let i = 0; i < p.count; i++) {
    const wx = p.getX(i) + cx, wy = p.getY(i) + y0 + sy / 2, wz = p.getZ(i) + cz;
    if (Math.abs(n.getY(i)) > 0.5) uv.setXY(i, wx / tile, wz / tile);
    else if (Math.abs(n.getX(i)) > 0.5) uv.setXY(i, wz / tile, wy / tile);
    else uv.setXY(i, wx / tile, wy / tile);
  }
  b.add(key, g, color, cx, y0 + sy / 2, cz);
}
/** Flat ring sector in the x-z plane; angle phi is CCW in (x, -z) like the lane arcs. UVs in world metres / tile. */
function ringXZ(b: Batch, key: string, color: number, cx: number, cz: number, r0: number, r1: number, t0: number, t1: number, y: number, uvScale = 0, seg = 64) {
  const g = new THREE.RingGeometry(r0, r1, seg, 1, t0, t1 - t0); g.rotateX(-Math.PI / 2); g.translate(cx, y, cz);
  if (uvScale) { const p = g.attributes.position, uv = g.attributes.uv; for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / uvScale, p.getZ(i) / uvScale); }
  b.add(key, g, color);
}
/** Vertical kerb face along an arc (faces away from the centre when out = true). */
function arcWall(b: Batch, key: string, color: number, cx: number, cz: number, r: number, t0: number, t1: number, y0: number, y1: number, out: boolean, seg = 64) {
  const pos: number[] = [], idx: number[] = [];
  for (let k = 0; k <= seg; k++) { const t = t0 + ((t1 - t0) * k) / seg, x = cx + r * Math.cos(t), z = cz - r * Math.sin(t); pos.push(x, y0, z, x, y1, z); }
  for (let k = 0; k < seg; k++) { const a = 2 * k; if (out) idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); else idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(new Array((pos.length / 3) * 2).fill(0), 2)); g.setIndex(idx); g.computeVertexNormals();
  b.add(key, g, color);
}
const BOX = new THREE.BoxGeometry(1, 1, 1), CYL = new THREE.CylinderGeometry(1, 1, 1, 12);
/** Local frame (building / furniture): put() places unit shapes in frame coordinates. */
class Frame {
  m = new THREE.Matrix4(); private l = new THREE.Matrix4(); private o = new THREE.Matrix4();
  private q = new THREE.Quaternion(); private e = new THREE.Euler(); private v = new THREE.Vector3(); private s = new THREE.Vector3();
  constructor(public b: Batch, x: number, z: number, ry: number) { this.m.makeRotationY(ry).setPosition(x, 0, z); }
  put(key: string, geo: THREE.BufferGeometry, color: number, x: number, y: number, z: number, sx = 1, sy = 1, sz = 1, rx = 0, ry = 0) {
    this.l.compose(this.v.set(x, y, z), this.q.setFromEuler(this.e.set(rx, ry, 0)), this.s.set(sx, sy, sz));
    this.b.addMatrix(key, geo, color, this.o.multiplyMatrices(this.m, this.l)); return this;
  }
  box(key: string, color: number, x: number, y0: number, z: number, sx: number, sy: number, sz: number, rx = 0) { return this.put(key, BOX, color, x, y0 + sy / 2, z, sx, sy, sz, rx); }
}

export interface World { group: THREE.Group; signalLamps: THREE.InstancedMesh; signalHeads: THREE.InstancedMesh;
  paintSignals: (t: number) => void; scenery: THREE.Object3D[] }

function spansAlong(): number[][] {           // road stretches between intersection boxes (stop line to stop line)
  const spans: number[][] = []; let a = -EXT;
  for (const x of ROADS) { spans.push([a, x - STOP]); a = x + STOP; }
  spans.push([a, EXT]); return spans;
}

export function buildWorld(scene: THREE.Scene): World {
  buildLanes();
  signals.length = 0; colliders.length = 0;
  const group = new THREE.Group(); scene.add(group);
  const b = new Batch();
  quadXZ(b, "paving", 0xd6d2ca, -EXT - 90, -EXT - 90, EXT + 90, EXT + 90, -0.02, 4);
  for (const c of ROADS) {
    quadXZ(b, "asphalt", 0xffffff, -EXT, c - HALF, EXT, c + HALF, 0.0, 9);
    quadXZ(b, "asphalt", 0xffffff, c - HALF, -EXT, c + HALF, EXT, 0.001, 9);
    for (const x of ROADS) quadXZ(b, "asphalt", 0xd2d2d2, x - HALF, c - HALF, x + HALF, c + HALF, 0.002, 9);   // junction box: older, lighter surface
  }
  // ---- markings (worn paint, UVs in metres) ----
  const W = 0xe9e9e4, Y = 0xe2b21c, mk = 0.012, lw = 0.12, MUV = 1.6;
  for (const axis of [0, 1]) for (const c of ROADS) {
    const seg = (a0: number, a1: number, off: number, color: number, w = lw) => {
      if (axis === 0) quadXZ(b, "mark", color, a0, c + off - w / 2, a1, c + off + w / 2, mk, MUV);
      else quadXZ(b, "mark", color, c + off - w / 2, a0, c + off + w / 2, a1, mk, MUV);
    };
    for (const [a0, a1] of spansAlong()) {
      seg(a0, a1, -0.18, Y); seg(a0, a1, 0.18, Y);
      seg(a0, a1, -(HALF - 0.35), W, 0.15); seg(a0, a1, HALF - 0.35, W, 0.15);
      for (let d = a0 + 1; d < a1 - 3; d += 9) { seg(d, d + 3, -3.5, W); seg(d, d + 3, 3.5, W); }
    }
    for (const x of ROADS) for (const sgn of [1, -1]) {
      const sl = x - sgn * STOP;
      const sideOff = axis === 0 ? (sgn > 0 ? -1 : 1) : (sgn > 0 ? 1 : -1);
      if (axis === 0) quadXZ(b, "mark", W, sl - 0.25, c + (sideOff < 0 ? -HALF + 0.3 : 0.3), sl + 0.25, c + (sideOff < 0 ? -0.3 : HALF - 0.3), mk, MUV);
      else quadXZ(b, "mark", W, c + (sideOff < 0 ? -HALF + 0.3 : 0.3), sl - 0.25, c + (sideOff < 0 ? -0.3 : HALF - 0.3), sl + 0.25, mk, MUV);
      for (let k = -HALF + 0.6; k < HALF - 0.5; k += 1.0) {
        const z0 = x - sgn * ZEBRA1, z1 = x - sgn * ZEBRA0;
        if (axis === 0) quadXZ(b, "mark", W, Math.min(z0, z1), c + k, Math.max(z0, z1), c + k + 0.5, mk, MUV);
        else quadXZ(b, "mark", W, c + k, Math.min(z0, z1), c + k + 0.5, Math.max(z0, z1), mk, MUV);
      }
    }
  }
  // straight-ahead lane arrows, tyre-wear paths, oil drips at stop lines, manhole covers
  const arrow = new THREE.Shape([[0, -0.09], [3.4, -0.09], [3.4, -0.32], [4.8, 0], [3.4, 0.32], [3.4, 0.09], [0, 0.09]].map(([u, v]) => new THREE.Vector2(u, v)));
  const arrowG = new THREE.ShapeGeometry(arrow); arrowG.rotateX(-Math.PI / 2);
  const man = new THREE.CircleGeometry(0.34, 20); man.rotateX(-Math.PI / 2);
  for (const l of lanes) {
    for (const st of stopLines(l)) {
      if (st.s < 30 || st.s > l.length - 5) continue;
      const p = lanePoint(l, st.s - 16); b.add("mark", arrowG, W, p.x, mk, p.y, 0, l.heading, 0);
      const o = lanePoint(l, st.s - 2.5 - rnd() * 3); quadXZ(b, "stain", 0xffffff, o.x - 1.1, o.y - 1.1, o.x + 1.1, o.y + 1.1, 0.006);
    }
    for (let s = 2; s < l.length - 30; s += 22 + rnd() * 30) {
      const len = 14 + rnd() * 26, p0 = lanePoint(l, s), mid = s + len / 2;
      if (inIntersection(p0.x, p0.y, 4) || inIntersection(lanePoint(l, s + len).x, lanePoint(l, s + len).y, 4)) continue;
      for (const off of [-0.78, 0.78]) {
        const q = lanePoint(l, mid, off);
        if (l.axis === 0) quadXZ(b, "wear", 0xffffff, q.x - len / 2, q.y - 0.35, q.x + len / 2, q.y + 0.35, 0.004);
        else quadXZ(b, "wear", 0xffffff, q.x - 0.35, q.y - len / 2, q.x + 0.35, q.y + len / 2, 0.004);
      }
      if (rnd() < 0.25) { const q = lanePoint(l, mid, (rnd() - 0.5) * 1.2); b.add("metal", man, 0x56585c, q.x, 0.007, q.y); }
    }
  }
  // ---- footpaths: paver blocks, kerbs painted black/yellow near junctions, corner squares, bollards ----
  for (const axis of [0, 1]) for (const c of ROADS) for (const sgn of [1, -1]) {
    const circuit = axis === 0 && (c === 0 || c === -120);           // these avenues continue into the curves
    let a = circuit ? -EXT : -EXT - 60;
    const ends = [...ROADS.map((x) => [x - HALF - WALK, x + HALF + WALK]), circuit ? [EXT, EXT] : [EXT + 60, EXT + 60]];
    for (const [e0, e1] of ends) {
      const a0 = a, a1 = e0;
      if (a1 > a0 + 0.5) {
        const o0 = c + sgn * HALF, o1 = c + sgn * (HALF + WALK), lo = Math.min(o0, o1), hi = Math.max(o0, o1);
        const put = (key: string, col: number, s0: number, s1: number, l0: number, l1: number, h: number) => {
          const m = (s0 + s1) / 2, len = s1 - s0;
          if (axis === 0) boxM(b, key, col, m, 0, (l0 + l1) / 2, len, h, l1 - l0); else boxM(b, key, col, (l0 + l1) / 2, 0, m, l1 - l0, h, len);
        };
        put("paving", 0xffffff, a0, a1, lo + (sgn > 0 ? 0.22 : 0), hi - (sgn < 0 ? 0.22 : 0), KERB_H);
        const k0 = Math.min(o0, o0 + sgn * 0.22), k1 = Math.max(o0, o0 + sgn * 0.22);
        const nearA = a0 > -EXT - 59, stripe = 16;
        let s = a0;
        const stripeTo = (until: number) => { let k = 0; while (s < until - 0.01) { const e = Math.min(until, s + 1); put("plaster", k++ % 2 ? 0xd9ad1f : 0x1c1c1e, s, e, k0, k1, KERB_H + 0.02); s = e; } };
        if (nearA) stripeTo(Math.min(a1, a0 + stripe));
        const plainEnd = Math.max(s, a1 - stripe);
        if (plainEnd > s) { put("plaster", 0xb5b2aa, s, plainEnd, k0, k1, KERB_H + 0.02); s = plainEnd; }
        stripeTo(a1);
      }
      a = e1;
    }
  }
  const bollard = new THREE.CylinderGeometry(0.09, 0.11, 0.9, 10);
  for (const x of ROADS) for (const z of ROADS) for (const sx of [1, -1]) for (const sz of [1, -1]) {
    boxM(b, "paving", 0xffffff, x + sx * (HALF + WALK / 2), 0, z + sz * (HALF + WALK / 2), WALK, KERB_H, WALK);
    for (const [ox, oz] of [[HALF + 0.35, HALF + WALK - 0.6], [HALF + WALK - 0.6, HALF + 0.35]]) {
      const bx = x + sx * ox, bz = z + sz * oz;
      b.add("paint", bollard, 0x1c1c1e, bx, KERB_H + 0.45, bz); b.add("paint", new THREE.CylinderGeometry(0.095, 0.095, 0.16, 10), 0xd9ad1f, bx, KERB_H + 0.62, bz);
      colliders.push({ cx: bx, cz: bz, hx: 0.11, hz: 0.11, h: 0.9 });
    }
  }
  // ---- street lights, trees (with tree pits), bus shelters ----
  const poleG = new THREE.CylinderGeometry(0.07, 0.13, 8, 10), armG = new THREE.CylinderGeometry(0.045, 0.045, 2.2, 8), lampG = new THREE.BoxGeometry(0.7, 0.12, 0.3);
  for (const axis of [0, 1]) for (const c of ROADS) for (const sgn of [1, -1]) {
    for (let a = -EXT + 15; a < EXT; a += 32) {
      if (ROADS.some((x) => Math.abs(a - x) < HALF + WALK + 4)) continue;
      const o = c + sgn * (HALF + 0.6), ry = axis === 0 ? (sgn > 0 ? Math.PI / 2 : -Math.PI / 2) : (sgn > 0 ? Math.PI : 0);
      const [px, pz] = axis === 0 ? [a, o] : [o, a];
      b.add("metal", poleG, 0x6a6e74, px, 4 + KERB_H, pz);
      const ax = axis === 0 ? px : px - sgn * 1.0, az = axis === 0 ? pz - sgn * 1.0 : pz;
      b.add("metal", armG, 0x6a6e74, ax, 8, az, 0, ry + Math.PI / 2, Math.PI / 2);
      b.add("metal", lampG, 0x3a3d42, axis === 0 ? px : px - sgn * 2.0, 8.0, axis === 0 ? pz - sgn * 2.0 : pz, 0, ry, 0);
      b.add("glow", new THREE.PlaneGeometry(0.6, 0.22).rotateX(Math.PI / 2), 0xfff1d0, axis === 0 ? px : px - sgn * 2.0, 7.93, axis === 0 ? pz - sgn * 2.0 : pz, 0, ry, 0);
      colliders.push({ cx: px, cz: pz, hx: 0.15, hz: 0.15, h: 8 });
      const ta = a + 16; if (ROADS.some((x) => Math.abs(ta - x) < HALF + WALK + 5) || ta > EXT) continue;
      const to = c + sgn * (HALF + WALK - 1.0), [tx, tz] = axis === 0 ? [ta, to] : [to, ta];
      tree(b, tx, tz); colliders.push({ cx: tx, cz: tz, hx: 0.25, hz: 0.25, h: 3 });
    }
    // one bus shelter per block side, against the building line, facing the road
    for (let k = 0; k < ROADS.length + 1; k++) {
      const lo = k === 0 ? -EXT : ROADS[k - 1] + HALF + WALK, hi = k === ROADS.length ? EXT : ROADS[k] - HALF - WALK;
      if (hi - lo < 60 || rnd() < 0.35) continue;
      const a = lo + (hi - lo) * (0.3 + rnd() * 0.4), o = c + sgn * (HALF + WALK - 0.95);
      const [x, z] = axis === 0 ? [a, o] : [o, a];
      const face = axis === 0 ? (sgn > 0 ? Math.PI : 0) : (sgn > 0 ? -Math.PI / 2 : Math.PI / 2);
      busShelter(b, x, z, face);
      colliders.push({ cx: x, cz: z, hx: axis === 0 ? 2.1 : 0.9, hz: axis === 0 ? 0.9 : 2.1, h: 2.6 });
    }
  }
  // ---- circuit curves (180 deg, centre radius CURVE_R) at both city ends ----
  for (const sx of [1, -1]) {
    const cx = sx * EXT, cz = CURVE_CZ, t0 = sx > 0 ? -Math.PI / 2 : Math.PI / 2, t1 = t0 + Math.PI, R = CURVE_R;
    ringXZ(b, "asphalt", 0xffffff, cx, cz, R - HALF, R + HALF, t0, t1, 0.0, 9, 96);
    ringXZ(b, "mark", Y, cx, cz, R - 0.24, R - 0.12, t0, t1, mk, MUV, 96); ringXZ(b, "mark", Y, cx, cz, R + 0.12, R + 0.24, t0, t1, mk, MUV, 96);
    ringXZ(b, "mark", W, cx, cz, R - HALF + 0.28, R - HALF + 0.43, t0, t1, mk, MUV, 96); ringXZ(b, "mark", W, cx, cz, R + HALF - 0.43, R + HALF - 0.28, t0, t1, mk, MUV, 96);
    for (const rr of [R - 3.5, R + 3.5]) for (let d = 1; d < Math.PI * rr - 3; d += 9) ringXZ(b, "mark", W, cx, cz, rr - lw / 2, rr + lw / 2, t0 + d / rr, t0 + (d + 3) / rr, mk, MUV, 4);
    // kerbs (top + road-facing face), footpaths, inner park
    const kIn = R - HALF, kOut = R + HALF;
    ringXZ(b, "plaster", 0xb5b2aa, cx, cz, kIn - 0.22, kIn, t0, t1, KERB_H + 0.02, 0, 96); arcWall(b, "plaster", 0xb5b2aa, cx, cz, kIn, t0, t1, 0, KERB_H + 0.02, true, 96);
    ringXZ(b, "plaster", 0xb5b2aa, cx, cz, kOut, kOut + 0.22, t0, t1, KERB_H + 0.02, 0, 96); arcWall(b, "plaster", 0xb5b2aa, cx, cz, kOut, t0, t1, 0, KERB_H + 0.02, false, 96);
    ringXZ(b, "paving", 0xffffff, cx, cz, kIn - WALK, kIn - 0.22, t0, t1, KERB_H, 4, 96);
    ringXZ(b, "paving", 0xffffff, cx, cz, kOut + 0.22, kOut + WALK, t0, t1, KERB_H, 4, 96);
    ringXZ(b, "grass", 0xffffff, cx, cz, 0, kIn - WALK, t0, t1, KERB_H - 0.01, 6, 48);
    for (let d = 10; d < Math.PI * (kOut + 2); d += 26) {                  // trees + street lights on the outer footpath
      const t = t0 + d / (kOut + 2), tx = cx + (kOut + WALK - 1.0) * Math.cos(t), tz = cz - (kOut + WALK - 1.0) * Math.sin(t);
      tree(b, tx, tz); colliders.push({ cx: tx, cz: tz, hx: 0.25, hz: 0.25, h: 3 });
    }
    for (let d = 6; d < Math.PI * (kIn - 2); d += 30) {                    // poles on the inner footpath
      const t = t0 + d / (kIn - 2), px = cx + (kIn - 0.6) * Math.cos(t), pz = cz - (kIn - 0.6) * Math.sin(t);
      b.add("metal", poleG, 0x6a6e74, px, 4 + KERB_H, pz); colliders.push({ cx: px, cz: pz, hx: 0.15, hz: 0.15, h: 8 });
    }
    for (let k = 0; k < 9; k++) { const t = t0 + 0.2 + rnd() * (Math.PI - 0.4), r = 8 + rnd() * 34; tree(b, cx + r * Math.cos(t), cz - r * Math.sin(t)); }
  }
  // ---- buildings ----
  const edges = [-EXT, ...ROADS, EXT];
  for (let i = 0; i < edges.length - 1; i++) for (let j = 0; j < edges.length - 1; j++) {
    const x0 = edges[i] + (i === 0 ? 8 : HALF + WALK + 1.2), x1 = edges[i + 1] - (i === edges.length - 2 ? 8 : HALF + WALK + 1.2);
    const z0 = edges[j] + (j === 0 ? 8 : HALF + WALK + 1.2), z1 = edges[j + 1] - (j === edges.length - 2 ? 8 : HALF + WALK + 1.2);
    block(b, x0, z0, x1, z1);
  }
  b.build(group, M, ["mark", "asphalt", "paving", "glow", "wear", "stain"]);
  group.children.forEach((o) => { const me = o as THREE.Mesh; if (me.material === M.wear || me.material === M.stain) { me.castShadow = me.receiveShadow = false; me.renderOrder = 1; } });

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

// ---------------- scenery ----------------
const CARD = new THREE.PlaneGeometry(1, 1);
function tree(b: Batch, x: number, z: number) {
  const h = 5 + rnd() * 3, tint = [0xffffff, 0xeef5dd, 0xdfeac8, 0xf4f0d6][Math.floor(rnd() * 4)];
  quadXZ(b, "paint", 0x3f3226, x - 0.6, z - 0.6, x + 0.6, z + 0.6, KERB_H + 0.006);                 // tree pit
  b.add("bark", new THREE.CylinderGeometry(0.13, 0.2, h * 0.55, 8), 0xffffff, x, KERB_H + h * 0.275, z);
  for (const s of [-1, 1]) b.add("bark", new THREE.CylinderGeometry(0.04, 0.08, h * 0.3, 6), 0xffffff, x + s * 0.18, KERB_H + h * 0.66, z, 0, rnd() * 3, -s * 0.38);
  const n = 4 + Math.floor(rnd() * 3);
  for (let k = 0; k < n; k++) {
    const a = rnd() * 6.28, r = k === 0 ? 0 : 0.7 + rnd() * 0.9, cy = KERB_H + h * (k === 0 ? 0.86 : 0.58 + rnd() * 0.25);
    const s = (k === 0 ? 2.8 : 2.0) + rnd() * 1.2, cx = x + Math.cos(a) * r, cz = z + Math.sin(a) * r, r0 = rnd() * 3;
    for (let q = 0; q < 3; q++) b.add("leaf", CARD, tint, cx, cy, cz, 0, r0 + (q * Math.PI) / 3, 0, s, s * 0.85, 1);
    b.add("leaf", CARD, tint, cx, cy + 0.15, cz, -Math.PI / 2 + (rnd() - 0.5) * 0.5, 0, r0, s * 0.9, s * 0.9, 1);
  }
}
function busShelter(b: Batch, x: number, z: number, face: number) {
  const f = new Frame(b, x, z, face);                // local +z faces the road
  f.box("metal", 0x9aa1a8, 0, 2.55, 0, 4.2, 0.08, 1.9, -0.06);
  f.box("glass", 0x9fb6c3, 0, KERB_H + 0.3, -0.85, 4.0, 1.9, 0.04);
  for (const sx of [-2, 2]) for (const sz of [-0.85, 0.75]) f.put("metal", CYL, 0x6d737a, sx, KERB_H + 1.2, sz, 0.05, 2.4, 0.05);
  f.box("metal", 0x7a5a3c, 0, KERB_H + 0.42, -0.55, 3.2, 0.06, 0.42);
  f.box("paint", 0x1f4f8b, -2.0, 2.0, 0.78, 0.06, 0.5, 0.7);
}

const AWNING = [0xb3261e, 0x1f5f8b, 0x2f6e3f, 0xc98a1a, 0x6b2f6b, 0x0f7f8a];
const PLASTER = [0xf3efe6, 0xf1e3b8, 0xf0d0b8, 0xd9e4ea, 0xe8e6df, 0xdccbb0, 0xc9dcc4, 0xe8c7a0, 0xd9a066, 0xe9d6e6, 0xbcd3e0];
const STYLE_W: [FacadeKind, number][] = [["apartment", 0.3], ["plaster", 0.17], ["flat", 0.12], ["brick", 0.08], ["arched", 0.08], ["office", 0.13], ["ribbon", 0.12]];
const GF = 4.2, FL = 3.4;
function pickStyle(): FacadeKind { let r = rnd(); for (const [k, w] of STYLE_W) { if ((r -= w) < 0) return k; } return "flat"; }

/** One building. (cx, cz) centre of the plot; F frontage width, D depth; ang rotates local +z onto the street side. */
function building(b: Batch, cx: number, cz: number, F: number, D: number, ang: number) {
  const style = pickStyle(), plasterLike = style === "apartment" || style === "plaster" || style === "flat" || style === "arched";
  const tall = rnd() < (style === "office" || style === "ribbon" ? 0.45 : 0.1);
  let up = tall ? 6 + Math.floor(rnd() * 10) : 1 + Math.floor(rnd() * 4);
  if (style === "office" || style === "ribbon") up = Math.max(up, 3);
  const H = GF + up * FL, tint = plasterLike ? PLASTER[Math.floor(rnd() * PLASTER.length)] : [0xffffff, 0xf0f0f0, 0xe6e9ee][Math.floor(rnd() * 3)];
  const setback = D > 14 && rnd() < 0.15 ? 4 : 0, Db = D - setback, zf = D / 2 - setback, zc = zf - Db / 2;
  const f = new Frame(b, cx, cz, ang);
  // main volume, facade UVs in metres, floors aligned above the ground floor
  const g = new THREE.BoxGeometry(F, H, Db), p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
  for (let i = 0; i < p.count; i++) {
    const ny = Math.abs(n.getY(i)), u = Math.abs(n.getX(i)) > 0.5 ? p.getZ(i) : p.getX(i);
    uv.setXY(i, ny > 0.5 ? 0 : u / 12.8, ny > 0.5 ? 0 : (p.getY(i) + H / 2 - GF) / 13.6);
  }
  f.put("f_" + style, g, tint, 0, H / 2, zc);
  // ground floor shop units (atlas cells), sunshade or fabric awning
  const nShop = Math.max(1, Math.round(F / 5.2)), uw = F / nShop;
  for (let k = 0; k < nShop; k++) {
    let cell = Math.floor(rnd() * SHOP_COLS * SHOP_ROWS); if (style === "office") cell = 2 + 3 * Math.floor(rnd() * 6);
    const pg = new THREE.PlaneGeometry(uw - 0.14, GF - 0.3), pu = pg.attributes.uv;
    const c0 = (cell % SHOP_COLS) / SHOP_COLS, r0 = 1 - (Math.floor(cell / SHOP_COLS) + 1) / SHOP_ROWS;
    for (let i = 0; i < pu.count; i++) pu.setXY(i, c0 + pu.getX(i) / SHOP_COLS, r0 + pu.getY(i) / SHOP_ROWS);
    f.put("shopfront", pg, 0xffffff, -F / 2 + uw * (k + 0.5), (GF - 0.3) / 2 + 0.05, zf + 0.03);
  }
  if (rnd() < 0.6) f.box("plaster", 0xcfcac0, 0, GF - 0.16, zf + 0.55, F, 0.14, 1.1);
  else f.box("paint", AWNING[Math.floor(rnd() * AWNING.length)], 0, GF - 0.45, zf + 0.7, F * 0.96, 0.05, 1.5, 0.32);
  // upper floors: slab ledges + balconies on apartments
  if (style === "apartment" || style === "plaster") for (let k = 1; k < up; k++) f.box("plaster", tint, 0, GF + k * FL - 0.06, zf + 0.15, F + 0.1, 0.12, 0.3);
  if (style === "apartment") {
    const start = rnd() < 0.5 ? 0 : 1;
    for (let m = -8; m < 8; m++) {
      const bx = 3.2 * (m + 0.5); if (Math.abs(bx) > F / 2 - 1.6 || ((m + 16) % 2) !== start) continue;
      for (let k = 1; k < up; k++) {
        const y = GF + (k - 1) * FL;
        f.box("plaster", tint, bx, y, zf + 0.5, 2.8, 0.14, 1.0);
        f.box("plaster", tint, bx, y + 0.14, zf + 0.97, 2.8, 0.95, 0.07);
        for (const s of [-1, 1]) f.box("plaster", tint, bx + s * 1.37, y + 0.14, zf + 0.5, 0.07, 0.95, 1.0);
      }
    }
  }
  // roof: parapet cap, water tanks, stair room / plant
  f.box("plaster", 0xb9b5ad, 0, H, zc, F + 0.25, 0.5, Db + 0.25);
  const tanks = plasterLike ? Math.floor(rnd() * 3) : 0;
  for (let k = 0; k < tanks; k++) f.put("paint", CYL, 0x1d1e20, (rnd() - 0.5) * (F - 3), H + 1.2, zc + (rnd() - 0.5) * (Db - 3), 0.6, 1.3, 0.6);
  if (rnd() < 0.6) f.box("plaster", tint, (rnd() - 0.5) * (F - 4), H + 0.5, zc + (rnd() - 0.5) * (Db - 5), 2.6, 2.5, 3.0);
  if (!plasterLike) for (let k = 0; k < 2; k++) f.box("metal", 0x8b9096, (rnd() - 0.5) * (F - 4), H + 0.5, zc + (rnd() - 0.5) * (Db - 4), 2.2, 1.4, 1.4);
  // compound wall with gate when the building is set back
  if (setback) { const gw = 3.5, side = (F - gw) / 2; for (const s of [-1, 1]) f.box("plaster", tint, s * (gw / 2 + side / 2), 0, D / 2 - 0.12, side, 1.6, 0.22); }
  const rot = Math.abs(Math.sin(ang)) > 0.5;
  colliders.push({ cx, cz, hx: (rot ? D : F) / 2, hz: (rot ? F : D) / 2, h: H });
}
function block(b: Batch, x0: number, z0: number, x1: number, z1: number) {
  if (x1 - x0 < 10 || z1 - z0 < 10) return;
  const depth = () => 12 + rnd() * 8;
  const row = (from: number, to: number, place: (a: number, w: number, d: number) => void) => {
    let a = from;
    while (a < to - 8) {
      if (rnd() < 0.12) { a += 2 + rnd() * 3; continue; }              // side lane / gap between plots
      const w = Math.min(8 + rnd() * 14, to - a), d = depth(); place(a, w, d); a += w;
    }
  };
  row(x0, x1, (a, w, d) => building(b, a + w / 2, z0 + d / 2, w - 0.3, d, Math.PI));          // north side faces -z
  row(x0, x1, (a, w, d) => building(b, a + w / 2, z1 - d / 2, w - 0.3, d, 0));                // south side faces +z
  row(z0 + 21, z1 - 21, (a, w, d) => building(b, x0 + d / 2, a + w / 2, w - 0.3, d, -Math.PI / 2));
  row(z0 + 21, z1 - 21, (a, w, d) => building(b, x1 - d / 2, a + w / 2, w - 0.3, d, Math.PI / 2));
  quadXZ(b, "grass", 0xffffff, x0 + 21, z0 + 21, x1 - 21, z1 - 21, 0.02, 6);
}

export function skyTexture() {
  return canvasTex(4, 256, (x, w, h) => {
    const g = x.createLinearGradient(0, 0, 0, h); g.addColorStop(0, "#5b8fd1"); g.addColorStop(0.55, "#a9c7e6"); g.addColorStop(1, "#dfe7ee");
    x.fillStyle = g; x.fillRect(0, 0, w, h);
  }, true, false);
}

// ---------------- map export for the AI backend (HD-map assumption: static road layout only) ----------------
// World -> backend frame: X = x, Y = -z (right-handed, heading CCW). Lanes of a segment are listed leftmost first
// (keep-left: kerb lane first). Signal heads are static infrastructure positions (their state is NOT exported).
export function mapJson() {
  const segs = new Map<string, Lane[]>();
  for (const l of allLanes) { if (!segs.has(l.seg)) segs.set(l.seg, []); segs.get(l.seg)!.push(l); }
  const lane = (l: Lane) => l.arc
    ? { id: l.id, kind: "arc", width: l.width, length: l.length, center: [l.arc.cx, -l.arc.cz], radius: l.arc.r, phi0: l.arc.phi0, dir: l.arc.sgn, angle: l.arc.ang }
    : { id: l.id, kind: "straight", width: l.width, length: l.length, start: [l.start.x, -l.start.y], heading: l.heading };
  const out = [];
  for (const [id, ls] of segs) {
    ls.sort((a, b) => b.idx - a.idx);                                   // idx 1 (kerb) = leftmost
    const l0 = ls[0];
    const stops = stopLines(l0).filter((st) => st.s > 0 && st.s < l0.length).map((st) => ({
      s: st.s, centre: [ROADS[st.i], -ROADS[st.j]], heads: signals.filter((g) => g.i === st.i && g.j === st.j && g.axis === l0.axis && g.dir === l0.dir)
        .map((g) => [g.x, -g.z, 4.2 + KERB_H]) }));
    out.push({ id, lanes: ls.map(lane), next: l0.next ? l0.next.seg : null, stops });
  }
  return { version: 1, frame: "X=x, Y=-z", segments: out };
}
