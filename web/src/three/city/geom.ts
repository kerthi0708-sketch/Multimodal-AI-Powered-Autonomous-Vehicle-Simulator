// Geometry helpers and scenery pieces (buildings by district style, trees, furniture) for the city.
// Everything is merged into Batch meshes (one draw call per material and tile). Units: metres, x east, z south.
import * as THREE from "three";
import { Batch, SHOP_COLS, SHOP_ROWS, rnd, type FacadeKind } from "../kit";
import type { Collider } from "./network";

export const KERB_H = 0.15;
export const BOX = new THREE.BoxGeometry(1, 1, 1), CYL = new THREE.CylinderGeometry(1, 1, 1, 12), CARD = new THREE.PlaneGeometry(1, 1);
const CYL8 = new THREE.CylinderGeometry(1, 1, 1, 8);

// ---------------- primitives ----------------
export function quadXZ(b: Batch, key: string, color: number, x0: number, z0: number, x1: number, z1: number, y: number, uvScale = 0) {
  const g = new THREE.PlaneGeometry(x1 - x0, z1 - z0);
  g.rotateX(-Math.PI / 2); g.translate((x0 + x1) / 2, y, (z0 + z1) / 2);
  if (uvScale) { const p = g.attributes.position, uv = g.attributes.uv; for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / uvScale, p.getZ(i) / uvScale); }
  b.add(key, g, color);
}
/** quad along an axis: a0..a1 along the road axis, o0..o1 across it */
export function quadAx(b: Batch, key: string, color: number, axis: 0 | 1, c: number, a0: number, a1: number, o0: number, o1: number, y: number, uv = 0) {
  if (axis === 0) quadXZ(b, key, color, a0, c + Math.min(o0, o1), a1, c + Math.max(o0, o1), y, uv);
  else quadXZ(b, key, color, c + Math.min(o0, o1), a0, c + Math.max(o0, o1), a1, y, uv);
}
/** Axis-aligned box whose UVs are world metres / tile. */
export function boxM(b: Batch, key: string, color: number, cx: number, y0: number, cz: number, sx: number, sy: number, sz: number, tile = 4) {
  const g = new THREE.BoxGeometry(sx, sy, sz), p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
  for (let i = 0; i < p.count; i++) {
    const wx = p.getX(i) + cx, wy = p.getY(i) + y0 + sy / 2, wz = p.getZ(i) + cz;
    if (Math.abs(n.getY(i)) > 0.5) uv.setXY(i, wx / tile, wz / tile);
    else if (Math.abs(n.getX(i)) > 0.5) uv.setXY(i, wz / tile, wy / tile);
    else uv.setXY(i, wx / tile, wy / tile);
  }
  b.add(key, g, color, cx, y0 + sy / 2, cz);
}
export function boxAx(b: Batch, key: string, color: number, axis: 0 | 1, c: number, a0: number, a1: number, o0: number, o1: number, y0: number, h: number, tile = 4) {
  const am = (a0 + a1) / 2, al = Math.abs(a1 - a0), om = c + (o0 + o1) / 2, ol = Math.abs(o1 - o0);
  if (axis === 0) boxM(b, key, color, am, y0, om, al, h, ol, tile); else boxM(b, key, color, om, y0, am, ol, h, al, tile);
}
/** Flat ring sector in the x-z plane; angle phi is CCW in (x, -z) like the lane arcs. */
export function ringXZ(b: Batch, key: string, color: number, cx: number, cz: number, r0: number, r1: number, t0: number, t1: number, y: number, uvScale = 0, seg = 64) {
  const g = new THREE.RingGeometry(Math.max(r0, 0.001), r1, seg, 1, t0, t1 - t0); g.rotateX(-Math.PI / 2); g.translate(cx, y, cz);
  if (uvScale) { const p = g.attributes.position, uv = g.attributes.uv; for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / uvScale, p.getZ(i) / uvScale); }
  b.add(key, g, color);
}
/** Vertical face along an arc (faces away from the centre when out = true). */
export function arcWall(b: Batch, key: string, color: number, cx: number, cz: number, r: number, t0: number, t1: number, y0: number, y1: number, out: boolean, seg = 64) {
  const pos: number[] = [], idx: number[] = [];
  for (let k = 0; k <= seg; k++) { const t = t0 + ((t1 - t0) * k) / seg, x = cx + r * Math.cos(t), z = cz - r * Math.sin(t); pos.push(x, y0, z, x, y1, z); }
  for (let k = 0; k < seg; k++) { const a = 2 * k; if (out) idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); else idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("uv", new THREE.Float32BufferAttribute(new Array((pos.length / 3) * 2).fill(0), 2)); g.setIndex(idx); g.computeVertexNormals();
  b.add(key, g, color);
}
/** Local frame (building / furniture): put() places unit shapes in frame coordinates; local +z faces the street. */
export class Frame {
  m = new THREE.Matrix4(); private l = new THREE.Matrix4(); private o = new THREE.Matrix4();
  private q = new THREE.Quaternion(); private e = new THREE.Euler(); private v = new THREE.Vector3(); private s = new THREE.Vector3();
  constructor(public b: Batch, public x: number, public z: number, public ry: number) { this.m.makeRotationY(ry).setPosition(x, 0, z); }
  put(key: string, geo: THREE.BufferGeometry, color: number, x: number, y: number, z: number, sx = 1, sy = 1, sz = 1, rx = 0, ry = 0, rz = 0) {
    this.l.compose(this.v.set(x, y, z), this.q.setFromEuler(this.e.set(rx, ry, rz)), this.s.set(sx, sy, sz));
    this.b.addMatrix(key, geo, color, this.o.multiplyMatrices(this.m, this.l)); return this;
  }
  box(key: string, color: number, x: number, y0: number, z: number, sx: number, sy: number, sz: number, rx = 0) { return this.put(key, BOX, color, x, y0 + sy / 2, z, sx, sy, sz, rx); }
  /** world position of a local point */
  w(x: number, z: number) { const c = Math.cos(this.ry), s = Math.sin(this.ry); return [this.x + x * c + z * s, this.z - x * s + z * c]; }
}
/** collider of a rotated local box (axis-aligned bounding box in the world) */
export function colliderOf(cx: number, cz: number, F: number, D: number, ang: number, h: number): Collider {
  const rot = Math.abs(Math.sin(ang)) > 0.5;
  return { cx, cz, hx: (rot ? D : F) / 2, hz: (rot ? F : D) / 2, h };
}

// ---------------- occupancy grid (keeps buildings off roads and off each other) ----------------
export class Grid {
  cell = 2; nx: number; nz: number; a: Uint8Array;
  constructor(public x0: number, public z0: number, x1: number, z1: number) {
    this.nx = Math.ceil((x1 - x0) / this.cell); this.nz = Math.ceil((z1 - z0) / this.cell); this.a = new Uint8Array(this.nx * this.nz);
  }
  private range(x0: number, z0: number, x1: number, z1: number) {
    const c = this.cell;
    return [Math.max(0, Math.floor((Math.min(x0, x1) - this.x0) / c)), Math.max(0, Math.floor((Math.min(z0, z1) - this.z0) / c)),
      Math.min(this.nx - 1, Math.floor((Math.max(x0, x1) - this.x0) / c)), Math.min(this.nz - 1, Math.floor((Math.max(z0, z1) - this.z0) / c))];
  }
  mark(x0: number, z0: number, x1: number, z1: number, v = 1) {
    const [i0, j0, i1, j1] = this.range(x0, z0, x1, z1);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) this.a[j * this.nx + i] = Math.max(this.a[j * this.nx + i], v);
  }
  markDisk(cx: number, cz: number, r: number, v = 1) {
    const [i0, j0, i1, j1] = this.range(cx - r, cz - r, cx + r, cz + r);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const x = this.x0 + (i + 0.5) * this.cell, z = this.z0 + (j + 0.5) * this.cell;
      if (Math.hypot(x - cx, z - cz) <= r) this.a[j * this.nx + i] = Math.max(this.a[j * this.nx + i], v);
    }
  }
  free(x0: number, z0: number, x1: number, z1: number) {
    if (Math.min(x0, x1) < this.x0 || Math.min(z0, z1) < this.z0) return false;
    const [i0, j0, i1, j1] = this.range(x0, z0, x1, z1);
    if (i1 >= this.nx - 1 || j1 >= this.nz - 1) return false;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (this.a[j * this.nx + i]) return false;
    return true;
  }
  at(x: number, z: number) {
    const i = Math.floor((x - this.x0) / this.cell), j = Math.floor((z - this.z0) / this.cell);
    return i < 0 || j < 0 || i >= this.nx || j >= this.nz ? 255 : this.a[j * this.nx + i];
  }
}

// ---------------- vegetation & furniture ----------------
export const TREE_TINTS = [0xffffff, 0xeef5dd, 0xdfeac8, 0xf4f0d6, 0xd2e6b8, 0xc8dca8];
export function tree(b: Batch, x: number, z: number, opts: { pit?: boolean; scale?: number; kind?: "round" | "palm" | "tall" } = {}) {
  const sc = opts.scale ?? 1, kind = opts.kind ?? "round", base = opts.pit === false ? 0.01 : KERB_H;
  if (opts.pit !== false) quadXZ(b, "paint", 0x3f3226, x - 0.6, z - 0.6, x + 0.6, z + 0.6, KERB_H + 0.006);
  const tint = TREE_TINTS[Math.floor(rnd() * TREE_TINTS.length)];
  if (kind === "palm") {
    const h = (7 + rnd() * 4) * sc;
    b.add("bark", CYL8, 0xffffff, x, base + h / 2, z, 0, 0, (rnd() - 0.5) * 0.08, 0.16, h, 0.16);
    for (let k = 0; k < 7; k++) { const a = (k / 7) * 6.28 + rnd() * 0.4; b.add("leaf", CARD, tint, x + Math.cos(a) * 1.4, base + h - 0.3, z + Math.sin(a) * 1.4, -0.9, -a + Math.PI / 2, 0, 1.3, 3.6, 1); }
    return;
  }
  const h = (kind === "tall" ? 9 + rnd() * 4 : 5 + rnd() * 3) * sc;
  b.add("bark", CYL8, 0xffffff, x, base + h * 0.275, z, 0, 0, 0, 0.13 * sc + 0.05, h * 0.55, 0.13 * sc + 0.05);
  const n = kind === "tall" ? 5 : 3 + Math.floor(rnd() * 3);
  for (let k = 0; k < n; k++) {
    const a = rnd() * 6.28, r = k === 0 ? 0 : (0.7 + rnd() * 0.9) * sc, cy = base + h * (k === 0 ? 0.86 : 0.58 + rnd() * 0.25);
    const s = ((k === 0 ? 2.8 : 2.0) + rnd() * 1.2) * sc * (kind === "tall" ? 0.8 : 1), cx = x + Math.cos(a) * r, cz = z + Math.sin(a) * r, r0 = rnd() * 3;
    for (let q = 0; q < 2; q++) b.add("leaf", CARD, tint, cx, cy, cz, 0, r0 + (q * Math.PI) / 2, 0, s, s * (kind === "tall" ? 1.3 : 0.85), 1);
    b.add("leaf", CARD, tint, cx, cy + 0.15, cz, -Math.PI / 2 + (rnd() - 0.5) * 0.5, 0, r0, s * 0.9, s * 0.9, 1);
  }
}
export function bush(b: Batch, x: number, z: number, s = 1) {
  const tint = TREE_TINTS[Math.floor(rnd() * TREE_TINTS.length)];
  for (let q = 0; q < 2; q++) b.add("leaf", CARD, tint, x, 0.5 * s, z, 0, q * Math.PI / 2 + rnd(), 0, 1.6 * s, 1.1 * s, 1);
}
export function busShelter(b: Batch, x: number, z: number, face: number) {
  const f = new Frame(b, x, z, face);
  f.box("metal", 0x9aa1a8, 0, 2.55, 0, 4.2, 0.08, 1.9, -0.06);
  f.box("glass", 0x9fb6c3, 0, KERB_H + 0.3, -0.85, 4.0, 1.9, 0.04);
  for (const sx of [-2, 2]) for (const sz of [-0.85, 0.75]) f.put("metal", CYL, 0x6d737a, sx, KERB_H + 1.2, sz, 0.05, 2.4, 0.05);
  f.box("metal", 0x7a5a3c, 0, KERB_H + 0.42, -0.55, 3.2, 0.06, 0.42);
  f.box("paint", 0x1f4f8b, -2.0, 2.0, 0.78, 0.06, 0.5, 0.7);
}
export function bench(b: Batch, x: number, z: number, ry: number) {
  const f = new Frame(b, x, z, ry);
  f.box("paint", 0x7a5a3c, 0, 0.42, 0, 1.8, 0.06, 0.45); f.box("paint", 0x7a5a3c, 0, 0.55, -0.2, 1.8, 0.4, 0.05);
  for (const s of [-0.8, 0.8]) f.box("metal", 0x30343a, s, 0, 0, 0.06, 0.42, 0.45);
}
/** compound wall around a rectangle (local frame), gate gap on the street side (+z) */
export function compound(f: Frame, F: number, D: number, color: number, h = 1.6, gate = 4) {
  const side = (F - gate) / 2;
  for (const s of [-1, 1]) f.box("plaster", color, s * (gate / 2 + side / 2), 0, D / 2, side, h, 0.22);
  f.box("plaster", color, 0, 0, -D / 2, F, h, 0.22);
  for (const s of [-1, 1]) f.box("plaster", color, s * F / 2, 0, 0, 0.22, h, D);
  for (const s of [-1, 1]) f.box("plaster", 0xbab4a8, s * gate / 2, 0, D / 2, 0.45, h + 0.4, 0.45);
  f.box("metal", 0x2c2f33, -gate / 4, 0.05, D / 2, gate / 2 - 0.3, h - 0.3, 0.05);
}
export function fence(f: Frame, F: number, D: number, gate = 8) {
  const post = (x: number, z: number) => f.put("metal", CYL, 0x7b8188, x, 1.1, z, 0.05, 2.2, 0.05);
  for (let x = -F / 2; x <= F / 2; x += 3) { post(x, -D / 2); if (Math.abs(x) > gate / 2) post(x, D / 2); }
  for (let z = -D / 2; z <= D / 2; z += 3) { post(-F / 2, z); post(F / 2, z); }
  f.box("glass", 0x8a9299, 0, 0.1, -D / 2, F, 2.0, 0.03);
  for (const s of [-1, 1]) { f.box("glass", 0x8a9299, s * F / 2, 0.1, 0, 0.03, 2.0, D); f.box("glass", 0x8a9299, s * (gate / 2 + (F / 2 - gate / 2) / 2), 0.1, D / 2, F / 2 - gate / 2, 2.0, 0.03); }
}
const CAR_COLS = [0xf2f2f0, 0xf2f2f0, 0xb8bcc2, 0x8a8f96, 0x1c1d21, 0x6e1a1a, 0x1f3a5f, 0xc9c3b5, 0xa11d1d];
/** static parked car (low poly), local frame: length along z */
export function parkedCar(b: Batch, x: number, z: number, ry: number, colliders: Collider[]) {
  const f = new Frame(b, x, z, ry), c = CAR_COLS[Math.floor(rnd() * CAR_COLS.length)], L = 4.1 + rnd() * 0.6, W = 1.75;
  f.box("paint", c, 0, 0.32, 0, W, 0.62, L);
  f.box("glass", 0x1d262e, 0, 0.94, -0.15, W * 0.86, 0.5, L * 0.5);
  f.box("paint", c, 0, 1.42, -0.15, W * 0.84, 0.05, L * 0.44);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) f.put("paint", CYL8, 0x141414, sx * (W / 2 - 0.05), 0.33, sz * (L / 2 - 0.8), 0.33, 0.22, 0.33, 0, 0, Math.PI / 2);
  colliders.push(colliderOf(x, z, W, L, ry, 1.5));
}

// ---------------- buildings ----------------
export const PLASTER = [0xf3efe6, 0xf1e3b8, 0xf0d0b8, 0xd9e4ea, 0xe8e6df, 0xdccbb0, 0xc9dcc4, 0xe8c7a0, 0xd9a066, 0xe9d6e6, 0xbcd3e0];
const AWNING = [0xb3261e, 0x1f5f8b, 0x2f6e3f, 0xc98a1a, 0x6b2f6b, 0x0f7f8a];
const GF = 4.2, FL = 3.4;
export interface BuildOpts { style?: FacadeKind; floors?: number; shops?: boolean; tint?: number; setback?: number; balcony?: boolean }
const pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)];
function facadeBox(f: Frame, style: FacadeKind, F: number, H: number, D: number, zc: number, tint: number, y0 = 0, gf = GF) {
  const g = new THREE.BoxGeometry(F, H, D), p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
  for (let i = 0; i < p.count; i++) {
    const ny = Math.abs(n.getY(i)), u = Math.abs(n.getX(i)) > 0.5 ? p.getZ(i) : p.getX(i);
    uv.setXY(i, ny > 0.5 ? 0 : u / 12.8, ny > 0.5 ? 0 : (p.getY(i) + H / 2 + y0 - gf) / 13.6);
  }
  f.put("f_" + style, g, tint, 0, y0 + H / 2, zc);
}
function shopRow(f: Frame, F: number, zf: number, office = false) {
  const nShop = Math.max(1, Math.round(F / 5.2)), uw = F / nShop;
  for (let k = 0; k < nShop; k++) {
    let cell = Math.floor(rnd() * SHOP_COLS * SHOP_ROWS); if (office) cell = 2 + 3 * Math.floor(rnd() * 6);
    const pg = new THREE.PlaneGeometry(uw - 0.14, GF - 0.3), pu = pg.attributes.uv;
    const c0 = (cell % SHOP_COLS) / SHOP_COLS, r0 = 1 - (Math.floor(cell / SHOP_COLS) + 1) / SHOP_ROWS;
    for (let i = 0; i < pu.count; i++) pu.setXY(i, c0 + pu.getX(i) / SHOP_COLS, r0 + pu.getY(i) / SHOP_ROWS);
    f.put("shopfront", pg, 0xffffff, -F / 2 + uw * (k + 0.5), (GF - 0.3) / 2 + 0.05, zf + 0.03);
  }
}
/** Street building (the original mixed-use type). (cx, cz) plot centre; F frontage, D depth; ang: local +z onto the street. */
export function building(b: Batch, cx: number, cz: number, F: number, D: number, ang: number, colliders: Collider[], o: BuildOpts = {}) {
  const style: FacadeKind = o.style ?? pick(["apartment", "apartment", "plaster", "flat", "brick", "arched", "office", "ribbon"] as FacadeKind[]);
  const plasterLike = style === "apartment" || style === "plaster" || style === "flat" || style === "arched";
  let up = o.floors ?? (rnd() < (style === "office" || style === "ribbon" ? 0.45 : 0.1) ? 6 + Math.floor(rnd() * 10) : 1 + Math.floor(rnd() * 4));
  if ((style === "office" || style === "ribbon") && o.floors === undefined) up = Math.max(up, 3);
  const H = GF + up * FL, tint = o.tint ?? (plasterLike ? pick(PLASTER) : pick([0xffffff, 0xf0f0f0, 0xe6e9ee]));
  const setback = o.setback ?? (D > 14 && rnd() < 0.15 ? 4 : 0), Db = D - setback, zf = D / 2 - setback, zc = zf - Db / 2;
  const f = new Frame(b, cx, cz, ang);
  facadeBox(f, style, F, H, Db, zc, tint);
  if (o.shops !== false) {
    shopRow(f, F, zf, style === "office");
    if (rnd() < 0.6) f.box("plaster", 0xcfcac0, 0, GF - 0.16, zf + 0.55, F, 0.14, 1.1);
    else f.box("paint", pick(AWNING), 0, GF - 0.45, zf + 0.7, F * 0.96, 0.05, 1.5, 0.32);
  }
  if (style === "apartment" || style === "plaster") for (let k = 1; k < up; k++) f.box("plaster", tint, 0, GF + k * FL - 0.06, zf + 0.15, F + 0.1, 0.12, 0.3);
  if (style === "apartment" && o.balcony !== false && up <= 6) {
    const start = rnd() < 0.5 ? 0 : 1;
    for (let m = -8; m < 8; m++) {
      const bx = 3.2 * (m + 0.5); if (Math.abs(bx) > F / 2 - 1.6 || ((m + 16) % 2) !== start) continue;
      for (let k = 1; k < up; k++) {
        const y = GF + (k - 1) * FL;
        f.box("plaster", tint, bx, y, zf + 0.5, 2.8, 0.14, 1.0);
        f.box("plaster", tint, bx, y + 0.14, zf + 0.97, 2.8, 0.95, 0.07);
      }
    }
  }
  f.box("plaster", 0xb9b5ad, 0, H, zc, F + 0.25, 0.5, Db + 0.25);
  const tanks = plasterLike ? Math.floor(rnd() * 3) : 0;
  for (let k = 0; k < tanks; k++) f.put("paint", CYL8, 0x1d1e20, (rnd() - 0.5) * (F - 3), H + 1.2, zc + (rnd() - 0.5) * (Db - 3), 0.6, 1.3, 0.6);
  if (rnd() < 0.6) f.box("plaster", tint, (rnd() - 0.5) * (F - 4), H + 0.5, zc + (rnd() - 0.5) * (Db - 5), 2.6, 2.5, 3.0);
  if (!plasterLike) for (let k = 0; k < 2; k++) f.box("metal", 0x8b9096, (rnd() - 0.5) * (F - 4), H + 0.5, zc + (rnd() - 0.5) * (Db - 4), 2.2, 1.4, 1.4);
  if (setback) { const gw = 3.5, side = (F - gw) / 2; for (const s of [-1, 1]) f.box("plaster", tint, s * (gw / 2 + side / 2), 0, D / 2 - 0.12, side, 1.6, 0.22); }
  colliders.push(colliderOf(cx, cz, F, D, ang, H));
}
/** Downtown tower: podium with shops + slimmer glass shaft, crown. */
export function tower(b: Batch, cx: number, cz: number, F: number, D: number, ang: number, colliders: Collider[]) {
  const f = new Frame(b, cx, cz, ang), style: FacadeKind = pick(["office", "ribbon", "ribbon", "office", "flat"] as FacadeKind[]);
  const floors = 10 + Math.floor(rnd() * 20), pod = 2 + Math.floor(rnd() * 2), pH = GF + pod * FL;
  const tint = pick([0xffffff, 0xe8eef4, 0xdfe6ec, 0xf2ede4, 0xd4dde6]);
  facadeBox(f, pick(["office", "flat"] as FacadeKind[]), F, pH, D, 0, tint);
  shopRow(f, F, D / 2, true);
  f.box("plaster", 0xb9b5ad, 0, pH, 0, F + 0.3, 0.4, D + 0.3);
  const sf = F * (0.6 + rnd() * 0.25), sd = D * (0.6 + rnd() * 0.25), sH = floors * FL;
  facadeBox(f, style, sf, sH, sd, -D * 0.05, tint, pH, pH);
  const top = pH + sH;
  f.box("metal", 0x9aa0a6, 0, top, -D * 0.05, sf + 0.4, 0.8, sd + 0.4);
  if (rnd() < 0.5) f.box("glass", 0x5b7184, 0, top + 0.8, -D * 0.05, sf * 0.6, 3.5, sd * 0.6);
  if (rnd() < 0.35) f.put("metal", CYL, 0xc8ccd0, 0, top + 6, -D * 0.05, 0.12, 10, 0.12);
  colliders.push(colliderOf(cx, cz, F, D, ang, top));
}
/** Industrial shed: corrugated walls, pitched or sawtooth roof, roller doors, side office. */
export function warehouse(b: Batch, cx: number, cz: number, F: number, D: number, ang: number, colliders: Collider[]) {
  const f = new Frame(b, cx, cz, ang), H = 7 + rnd() * 5, wall = pick([0xc9ccd0, 0xb9c4cc, 0xd8d2c4, 0x9fb0a0, 0xc4b59a, 0x8fa3b8]);
  const ribs = new THREE.BoxGeometry(1, 1, 1);
  f.box("metal", wall, 0, 0, 0, F, H, D);
  for (let x = -F / 2 + 1.5; x < F / 2; x += 1.5) f.put("metal", ribs, wall, x, H / 2, D / 2 + 0.04, 0.12, H, 0.08);
  const saw = rnd() < 0.4;
  if (saw) {
    const nT = Math.max(2, Math.round(D / 8)), tD = D / nT;
    for (let k = 0; k < nT; k++) {
      const z = -D / 2 + tD * (k + 0.5);
      f.put("metal", BOX, 0x7d858c, 0, H + 1.2, z + tD * 0.1, F, 0.12, tD * 1.02, -0.32);
      f.box("glass", 0x8fa4b4, 0, H, z + tD / 2 - 0.1, F, 2.4, 0.08);
    }
  } else {
    for (const s of [-1, 1]) f.put("metal", BOX, 0x6f777e, 0, H + D * 0.12, s * D / 4, F + 0.4, 0.15, D / 2 * 1.04, s * -0.24);
    f.box("metal", wall, 0, H, 0, F, 0.05, 0.3);
  }
  const doors = Math.max(1, Math.floor(F / 14));
  for (let k = 0; k < doors; k++) { const x = -F / 2 + (F / doors) * (k + 0.5); f.box("metal", pick([0x5c6670, 0x34495e, 0x8b5e34]), x, 0, D / 2 + 0.06, 4.2, 4.6, 0.08); f.box("paint", 0xe0b52a, x, 0, D / 2 + 0.5, 4.6, 0.12, 0.9); }
  if (rnd() < 0.6) { const ow = Math.min(12, F * 0.3); facadeBox(f, "ribbon", ow, 7.6, 6, D / 2 + 3, 0xffffff); f.box("plaster", 0xb9b5ad, 0, 7.6, D / 2 + 3, ow + 0.2, 0.3, 6.2); }
  colliders.push(colliderOf(cx, cz, F, D + 6, ang, H + 2));
}
export function chimney(b: Batch, x: number, z: number, colliders: Collider[]) {
  const h = 22 + rnd() * 18;
  b.add("plaster", CYL, 0x8d5a46, x, h / 2, z, 0, 0, 0, 1.3, h, 1.3);
  for (let k = 1; k < 4; k++) b.add("paint", CYL, 0xf2f2f0, x, h - k * 3.2, z, 0, 0, 0, 1.36, 0.8, 1.36);
  colliders.push({ cx: x, cz: z, hx: 1.4, hz: 1.4, h });
}
export function tank(b: Batch, x: number, z: number, r: number, colliders: Collider[]) {
  const h = 6 + rnd() * 8;
  b.add("metal", CYL, 0xd9dcdf, x, h / 2, z, 0, 0, 0, r, h, r);
  b.add("metal", new THREE.ConeGeometry(1, 1, 16), 0xc3c7cb, x, h + 0.6, z, 0, 0, 0, r, 1.2, r);
  colliders.push({ cx: x, cz: z, hx: r, hz: r, h });
}
export function containers(b: Batch, cx: number, cz: number, rows: number, cols: number, ang: number, colliders: Collider[]) {
  const f = new Frame(b, cx, cz, ang), cl = [0xb03a2e, 0x1f618d, 0x117a65, 0xd4ac0d, 0x6e2c00, 0x7f8c8d, 0xca6f1e];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const st = 1 + Math.floor(rnd() * 3);
    for (let k = 0; k < st; k++) f.box("metal", pick(cl), (c - (cols - 1) / 2) * 2.8, k * 2.6, (r - (rows - 1) / 2) * 12.6, 2.44, 2.59, 12.2);
  }
  colliders.push(colliderOf(cx, cz, cols * 2.8, rows * 12.6, ang, 8));
}
/** Independent house: 1-3 floors, flat or pitched roof, porch, compound wall + gate, garden tree. Plot F x D. */
export function house(b: Batch, cx: number, cz: number, F: number, D: number, ang: number, colliders: Collider[]) {
  const f = new Frame(b, cx, cz, ang), tint = pick(PLASTER), up = rnd() < 0.55 ? 1 : rnd() < 0.8 ? 2 : 3;
  const hw = F - 2.5, hd = D * 0.55, zc = -D / 2 + hd / 2 + 1.2, H = 3.3 * up;
  facadeBox(f, pick(["plaster", "flat", "arched", "apartment"] as FacadeKind[]), hw, H, hd, zc, tint, 0, 0);
  if (rnd() < 0.45) {                          // pitched tiled roof
    const rc = pick([0xa0482e, 0x8c3b26, 0x6d4c41, 0x5d6d7e]);
    for (const s of [-1, 1]) f.put("paint", BOX, rc, 0, H + hd * 0.18, zc + s * hd / 4, hw + 0.6, 0.14, hd / 2 * 1.12, s * 0.62);
    const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute([-0.5, 0, 0.5, 0.5, 0, 0.5, 0, 1, 0.5, 0.5, 0, -0.5, -0.5, 0, -0.5, 0, 1, -0.5], 3));
    g.setIndex([0, 1, 2, 3, 4, 5]); g.setAttribute("uv", new THREE.Float32BufferAttribute(new Array(12).fill(0), 2)); g.computeVertexNormals();
    f.put("plaster", g, tint, 0, H, zc, hd, hd * 0.36, hw, 0, Math.PI / 2);
  } else {
    f.box("plaster", 0xc9c3b6, 0, H, zc, hw + 0.2, 0.45, hd + 0.2);
    if (rnd() < 0.6) f.put("paint", CYL8, 0x1d1e20, hw * 0.3, H + 1.0, zc - hd * 0.2, 0.55, 1.1, 0.55);
  }
  f.box("plaster", 0xcfc8ba, 0, 0, zc + hd / 2 + 1.0, hw * 0.4, 0.25, 2.0);
  f.box("plaster", tint, 0, 2.6, zc + hd / 2 + 1.0, hw * 0.45, 0.15, 2.2);
  compound(f, F - 0.4, D - 0.4, pick([0xe9e4da, 0xd8cfbf, tint, 0xbfc5c9]), 1.4, 3.2);
  if (rnd() < 0.7) { const [tx, tz] = f.w((rnd() - 0.5) * (F - 4), D / 2 - 2.5); tree(b, tx, tz, { pit: false, scale: 0.8 + rnd() * 0.3, kind: rnd() < 0.25 ? "palm" : "round" }); }
  if (rnd() < 0.35) { const [px, pz] = f.w(hw / 2 - 1.2, D / 2 - 3.5); parkedCar(b, px, pz, ang, colliders); }
  colliders.push(colliderOf(...(f.w(0, zc) as [number, number]), hw, hd, ang, H + 1));
}
/** Apartment tower (housing society): 7-15 floors, balconies as slab bands. */
export function aptTower(b: Batch, cx: number, cz: number, F: number, D: number, ang: number, colliders: Collider[]) {
  const f = new Frame(b, cx, cz, ang), up = 7 + Math.floor(rnd() * 9), tint = pick(PLASTER), H = 3.2 + up * FL;
  facadeBox(f, "apartment", F, H, D, 0, tint, 0, 3.2);
  for (let k = 1; k <= up; k++) f.box("plaster", tint, 0, 3.2 + (k - 1) * FL - 0.1, 0, F + 0.9, 0.14, D + 0.9);
  f.box("plaster", 0xb9b5ad, 0, H, 0, F + 0.3, 0.6, D + 0.3);
  f.box("plaster", tint, 0, H + 0.6, -D * 0.1, F * 0.3, 3, D * 0.4);
  f.put("paint", CYL8, 0x2a2c2e, F * 0.25, H + 1.6, D * 0.2, 1.0, 2.0, 1.0);
  colliders.push(colliderOf(cx, cz, F + 1, D + 1, ang, H));
}
/** Tech campus block: glass curtain wall, entrance canopy, rooftop plant. */
export function campus(b: Batch, cx: number, cz: number, F: number, D: number, ang: number, colliders: Collider[]) {
  const f = new Frame(b, cx, cz, ang), floors = 4 + Math.floor(rnd() * 8), H = 4.5 + floors * 3.8;
  facadeBox(f, pick(["ribbon", "office"] as FacadeKind[]), F, H, D, 0, pick([0xffffff, 0xdfe9f2, 0xe6f0e8, 0xf2ece0]), 0, 0);
  f.box("glass", 0x6f8ea5, -F * 0.25, 0, D / 2 + 0.4, F * 0.25, H, 0.5);
  f.box("metal", 0xdde2e6, 0, 4.2, D / 2 + 3, F * 0.3, 0.3, 6);
  for (const s of [-1, 1]) f.put("metal", CYL, 0xdde2e6, s * F * 0.14, 2.1, D / 2 + 5.6, 0.12, 4.2, 0.12);
  f.box("metal", 0x9aa1a8, F * 0.2, H, 0, F * 0.3, 2.2, D * 0.4);
  colliders.push(colliderOf(cx, cz, F, D + 6, ang, H + 2));
}
/** Civic building: wide, columned portico, set back behind a lawn. */
export function civic(b: Batch, cx: number, cz: number, F: number, D: number, ang: number, colliders: Collider[], dome = false) {
  const f = new Frame(b, cx, cz, ang), up = 2 + Math.floor(rnd() * 3), H = GF + up * FL, tint = pick([0xf1e3b8, 0xf3efe6, 0xe8c7a0, 0xdccbb0, 0xd9a066]);
  facadeBox(f, pick(["arched", "brick", "flat"] as FacadeKind[]), F, H, D, 0, tint);
  const pw = Math.min(F * 0.4, 22);
  f.box("plaster", tint, 0, H - 1.2, D / 2 + 3, pw, 1.2, 6);
  for (let k = 0; k < 6; k++) f.put("plaster", CYL, 0xf4efe4, -pw / 2 + 1 + (k * (pw - 2)) / 5, (H - 1.2) / 2, D / 2 + 5.4, 0.45, H - 1.2, 0.45);
  f.box("plaster", 0xcfc8ba, 0, 0, D / 2 + 3, pw + 2, 0.5, 7);
  f.box("plaster", 0xb9b5ad, 0, H, 0, F + 0.4, 0.8, D + 0.4);
  if (dome) f.put("plaster", new THREE.SphereGeometry(1, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2), 0xe8e2d4, 0, H + 0.8, 0, 7, 6, 7);
  const [fx, fz] = f.w(pw / 2 + 6, D / 2 + 10);
  b.add("metal", CYL, 0xdedede, fx, 6, fz, 0, 0, 0, 0.08, 12, 0.08);
  b.add("paint", CARD, 0xff9933, fx + 1.0, 11.3, fz, 0, ang, 0, 2, 0.45, 1); b.add("paint", CARD, 0xf4f4f4, fx + 1.0, 10.85, fz, 0, ang, 0, 2, 0.45, 1); b.add("paint", CARD, 0x138808, fx + 1.0, 10.4, fz, 0, ang, 0, 2, 0.45, 1);
  colliders.push(colliderOf(cx, cz, F, D + 12, ang, H + 1));
}
/** Market stall with a tarp roof. */
export function stall(b: Batch, x: number, z: number, ry: number, colliders: Collider[]) {
  const f = new Frame(b, x, z, ry), tarp = pick([0x1f5f8b, 0xb3261e, 0x2f6e3f, 0xc98a1a, 0xe46b1c, 0x6b2f6b]);
  for (const sx of [-1.3, 1.3]) for (const sz of [-1, 1]) f.put("metal", CYL, 0x5a4a3a, sx, 1.2, sz, 0.04, 2.4, 0.04);
  f.put("paint", BOX, tarp, 0, 2.45, 0, 3.0, 0.05, 2.4, 0.12);
  f.box("paint", 0x7a5a3c, 0, 0.75, 0.3, 2.6, 0.08, 1.2);
  for (let k = 0; k < 6; k++) f.box("paint", pick([0xd35400, 0x27ae60, 0xf1c40f, 0xc0392b, 0x8e44ad, 0xe67e22]), -1.0 + k * 0.4, 0.83, 0.3 + (rnd() - 0.5) * 0.6, 0.35, 0.2, 0.3);
  colliders.push(colliderOf(x, z, 2.8, 2.2, ry, 2.5));
}
/** Railway station hall with clock tower. */
export function stationHall(b: Batch, cx: number, cz: number, F: number, D: number, ang: number, colliders: Collider[]) {
  const f = new Frame(b, cx, cz, ang);
  facadeBox(f, "arched", F, 11, D, 0, 0xc0392b);
  f.box("plaster", 0xf3efe6, 0, 11, 0, F + 0.6, 0.8, D + 0.6);
  f.box("plaster", 0xf3efe6, 0, 0, D / 2 + 4, F * 0.8, 0.3, 8);
  f.box("metal", 0x9aa0a6, 0, 5.0, D / 2 + 4, F * 0.8, 0.25, 8);
  for (let k = 0; k < 8; k++) f.put("metal", CYL, 0x5d6d7e, -F * 0.38 + (k * F * 0.76) / 7, 2.5, D / 2 + 7.6, 0.12, 5, 0.12);
  facadeBox(f, "arched", 7, 26, 7, D / 2 - 3.5, 0xc0392b);
  f.box("plaster", 0xf3efe6, 0, 26, D / 2 - 3.5, 8, 1, 8);
  f.put("glow", new THREE.CircleGeometry(1.6, 24), 0xfff6dd, 0, 22, D / 2 + 0.03);
  colliders.push(colliderOf(cx, cz, F, D + 8, ang, 27));
}
