// Geometry helpers for the cabin: parametric surfaces with UVs in metres, bevelled plates, and one merged mesh per material.
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { MatKey } from "./materials";

export type P3 = [number, number, number];
export const clamp01 = (t: number) => Math.max(0, Math.min(1, t));
export const sstep = (a: number, b: number, t: number) => { t = clamp01((t - a) / (b - a)); return t * t * (3 - 2 * t); };

/** grid surface f(u, v); UVs follow the arc length so textures keep their physical scale */
export function surf(n: number, m: number, f: (u: number, v: number) => P3): THREE.BufferGeometry {
  const p = new Float32Array((n + 1) * (m + 1) * 3), uv = new Float32Array((n + 1) * (m + 1) * 2), ix: number[] = [], w = m + 1;
  for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) { const q = f(i / n, j / m), k = i * w + j; p.set(q, k * 3);
    const d = (a: number) => Math.hypot(p[k * 3] - p[a * 3], p[k * 3 + 1] - p[a * 3 + 1], p[k * 3 + 2] - p[a * 3 + 2]);
    uv[k * 2] = i ? uv[(k - w) * 2] + d(k - w) : 0; uv[k * 2 + 1] = j ? uv[(k - 1) * 2 + 1] + d(k - 1) : 0;
    if (i < n && j < m) ix.push(k, k + w, k + 1, k + 1, k + w, k + w + 1); }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.BufferAttribute(p, 3)); g.setAttribute("uv", new THREE.BufferAttribute(uv, 2)); g.setIndex(ix); g.computeVertexNormals(); return g;
}
/** smooth 2D profile through control points, sampled by t in 0..1 */
export function profile(pts: [number, number][]) {
  const c = new THREE.CatmullRomCurve3(pts.map(([a, b]) => new THREE.Vector3(a, b, 0)), false, "centripetal"), L = c.getSpacedPoints(96);
  return (t: number): [number, number] => { const k = clamp01(t) * 96, i = Math.min(95, Math.floor(k)), f = k - i; return [L[i].x + (L[i + 1].x - L[i].x) * f, L[i].y + (L[i + 1].y - L[i].y) * f]; };
}
export const rbox = (x: number, y: number, z: number, r = 0.004, seg = 3) => new RoundedBoxGeometry(x, y, z, seg, Math.min(r, Math.min(x, y, z) / 2 - 1e-5));
export const tube = (pts: P3[], r: number, seg = 64, rad = 10, closed = false) => new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p)), closed, "centripetal"), seg, r, rad, closed);
/** bevelled plate drawn in (z, y), thickness along -x (towards the driver), front face at x = 0 - depth */
export function plate(pts: [number, number][], depth: number, bevel = 0.002, holes: [number, number][][] = [], smooth = false) {
  const mk = (q: [number, number][], S: typeof THREE.Shape | typeof THREE.Path) => { const s = new S(); if (smooth) { const v = q.map((a) => new THREE.Vector2(...a)); s.moveTo(v[0].x, v[0].y); s.splineThru([...v.slice(1), v[0]]); } else { s.moveTo(...q[0]); for (const a of q.slice(1)) s.lineTo(...a); s.closePath(); } return s; };
  const sh = mk(pts, THREE.Shape) as THREE.Shape; for (const h of holes) sh.holes.push(mk(h, THREE.Path));
  const g = new THREE.ExtrudeGeometry(sh, { depth, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 10 }); g.rotateY(-Math.PI / 2); return g;
}
export const xf = (g: THREE.BufferGeometry, p: P3 = [0, 0, 0], r: P3 = [0, 0, 0], s: P3 = [1, 1, 1]) => g.applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(...p), new THREE.Quaternion().setFromEuler(new THREE.Euler(...r)), new THREE.Vector3(...s)));

export class Kit {
  private parts = new Map<MatKey, THREE.BufferGeometry[]>(); private st: { m: THREE.Matrix4; c: THREE.Color }[] = [];
  add(k: MatKey, g: THREE.BufferGeometry, p?: P3, r?: P3, s?: P3) {
    if (p || r || s) xf(g, p, r, s);
    if (!g.index) g.setIndex([...Array(g.attributes.position.count).keys()]);
    for (const a of Object.keys(g.attributes)) if (!["position", "normal", "uv"].includes(a)) g.deleteAttribute(a);
    g.morphAttributes = {}; if (!this.parts.has(k)) this.parts.set(k, []); this.parts.get(k)!.push(g); return this;
  }
  /** row of thread stitches along a polyline */
  stitch(pts: P3[], color: number, gap = 0.0068, len = 0.0046, closed = false) {
    const c = new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(...p)), closed, "centripetal"), n = Math.max(2, Math.round(c.getLength() / gap)), col = new THREE.Color(color), y = new THREE.Vector3(0, 1, 0);
    c.arcLengthDivisions = 400;
    for (let i = 0; i < n; i++) { const t = (i + 0.5) / n; this.st.push({ m: new THREE.Matrix4().compose(c.getPointAt(t), new THREE.Quaternion().setFromUnitVectors(y, c.getTangentAt(t)), new THREE.Vector3(1, len, 1)), c: col }); }
    return this;
  }
  build(parent: THREE.Object3D, mats: Record<MatKey, THREE.Material>, thread: THREE.Material, key: string) {
    const out: THREE.Mesh[] = [];
    for (const [k, gs] of this.parts) {
      const g = mergeGeometries(gs, false)!; g.setAttribute("ao", new THREE.BufferAttribute(new Uint8Array(g.attributes.position.count).fill(150), 1, true));
      const m = new THREE.Mesh(g, mats[k]); m.name = `${key}:${k}`; m.userData.bake = true; m.castShadow = false; m.receiveShadow = true; parent.add(m); out.push(m);
    }
    if (this.st.length) {
      const i = new THREE.InstancedMesh(new THREE.CapsuleGeometry(0.00075, 0.72, 1, 5).scale(1, 1 / 0.7215, 1), thread, this.st.length);
      this.st.forEach((q, n) => { i.setMatrixAt(n, q.m); i.setColorAt(n, q.c); }); i.name = `${key}:stitch`; i.receiveShadow = true; parent.add(i); out.push(i);
    }
    return out;
  }
}
