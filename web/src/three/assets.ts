// GLB vehicle assets: load, normalise (forward = +x, wheels on y = 0, real-world length) and bake into
// merged body geometries (one per material) PLUS separated wheel geometries centered at each wheel hub
// so instanced traffic wheels can spin from real speed and front wheels can steer from path curvature.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

export interface BakedPart { geometry: THREE.BufferGeometry; material: THREE.MeshStandardMaterial; area: number }
export interface BakedWheel {
  parts: BakedPart[];
  cx: number; cy: number; cz: number;
  radius: number;
  front: boolean;
  left: boolean;
}
export interface BakedVehicle {
  id: string;
  parts: BakedPart[];
  wheels: BakedWheel[];
  bodyIndex: number;
  L: number; W: number; H: number;
  tris: number;
}

const loader = new GLTFLoader();

function triArea(g: THREE.BufferGeometry) {
  const p = g.attributes.position, idx = g.index; let a = 0;
  const A = new THREE.Vector3(), B = new THREE.Vector3(), C = new THREE.Vector3();
  const n = idx ? idx.count : p.count;
  for (let i = 0; i < n; i += 3) {
    const i0 = idx ? idx.getX(i) : i, i1 = idx ? idx.getX(i + 1) : i + 1, i2 = idx ? idx.getX(i + 2) : i + 2;
    A.fromBufferAttribute(p as THREE.BufferAttribute, i0); B.fromBufferAttribute(p as THREE.BufferAttribute, i1); C.fromBufferAttribute(p as THREE.BufferAttribute, i2);
    a += B.sub(A).cross(C.sub(A)).length() / 2;
  }
  return a;
}

function toStandard(m: THREE.Material): THREE.MeshStandardMaterial {
  const s = (m as THREE.MeshStandardMaterial).isMeshStandardMaterial ? (m as THREE.MeshStandardMaterial).clone()
    : new THREE.MeshStandardMaterial({ color: (m as THREE.MeshBasicMaterial).color ?? 0xffffff, map: (m as THREE.MeshBasicMaterial).map ?? null });
  s.side = THREE.FrontSide;
  return s;
}

const WHEEL_NAME = /(?:front|back|rear)?(?:left|right)?wheel|tires?|rim\d|rubber/i;
const SPARE_NAME = /spare/i;

function isWheelNode(obj: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    const nm = cur.name || "";
    if (SPARE_NAME.test(nm)) return false;
    if (WHEEL_NAME.test(nm)) return true;
    cur = cur.parent;
  }
  return false;
}

/** Splits a non-indexed BufferGeometry into triangle buckets by predicate on triangle centroid. */
function splitGeoByCentroid(geo: THREE.BufferGeometry, bucketFn: (x: number, y: number, z: number) => string): Map<string, THREE.BufferGeometry> {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const attrs = Object.keys(geo.attributes);
  const buckets = new Map<string, Record<string, number[]>>();
  const nTri = Math.floor(pos.count / 3);
  for (let t = 0; t < nTri; t++) {
    const i0 = t * 3, i1 = i0 + 1, i2 = i0 + 2;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    const k = bucketFn(cx, cy, cz);
    let rec = buckets.get(k);
    if (!rec) { rec = {}; for (const a of attrs) rec[a] = []; buckets.set(k, rec); }
    for (const a of attrs) {
      const ba = geo.attributes[a] as THREE.BufferAttribute;
      const sz = ba.itemSize;
      for (const vi of [i0, i1, i2]) for (let c = 0; c < sz; c++) rec[a].push(ba.array[vi * sz + c]);
    }
  }
  const out = new Map<string, THREE.BufferGeometry>();
  for (const [k, rec] of buckets) {
    const sub = new THREE.BufferGeometry();
    for (const a of attrs) {
      const ba = geo.attributes[a] as THREE.BufferAttribute;
      sub.setAttribute(a, new THREE.Float32BufferAttribute(rec[a], ba.itemSize, ba.normalized));
    }
    out.set(k, sub);
  }
  return out;
}

function mergeGroupList(list: { mat: THREE.Material; geos: THREE.BufferGeometry[] }[]): BakedPart[] {
  const parts: BakedPart[] = [];
  for (const { mat, geos } of list) {
    const keep = ["position", "normal", "uv", "color"].filter((k) => geos.every((g) => g.attributes[k]));
    for (const g0 of geos) {
      for (const k of Object.keys(g0.attributes)) if (!keep.includes(k)) g0.deleteAttribute(k);
      if (!g0.attributes.normal) g0.computeVertexNormals();
    }
    const merged = mergeGeometries(geos, false);
    if (!merged) continue;
    const material = toStandard(mat);
    material.vertexColors = !!merged.attributes.color;
    parts.push({ geometry: merged, material, area: 0 });
  }
  return parts;
}

/** yawDeg rotates the normalised model (use 180 when the model's front ended up at -x). */
export async function bakeVehicle(id: string, url: string, targetLength: number, yawDeg = 0, dims?: number[]): Promise<BakedVehicle> {
  const g = await loader.loadAsync(url);
  const root = g.scene; root.updateMatrixWorld(true);
  const bodyGroups = new Map<string, { mat: THREE.Material; geos: THREE.BufferGeometry[] }>();
  const rawWheelItems: { mat: THREE.Material; geo: THREE.BufferGeometry }[] = [];

  root.traverse((o) => {
    const me = o as THREE.Mesh; if (!me.isMesh) return;
    const mats = Array.isArray(me.material) ? me.material : [me.material];
    const base = me.geometry.index ? me.geometry.toNonIndexed() : me.geometry.clone();
    base.applyMatrix4(me.matrixWorld);
    const geosByMat: THREE.BufferGeometry[] = [];
    if (mats.length > 1 && me.geometry.groups.length) {
      for (const gr of me.geometry.groups) {
        const sub = new THREE.BufferGeometry();
        for (const k of Object.keys(base.attributes)) {
          const a = base.attributes[k] as THREE.BufferAttribute;
          sub.setAttribute(k, new THREE.BufferAttribute(a.array.slice(gr.start * a.itemSize, (gr.start + gr.count) * a.itemSize), a.itemSize, a.normalized));
        }
        geosByMat[gr.materialIndex ?? 0] = sub;
      }
    } else geosByMat[0] = base;

    const wheelFlag = isWheelNode(me);
    mats.forEach((m, i) => {
      const geo = geosByMat[i]; if (!geo) return;
      if (wheelFlag) {
        rawWheelItems.push({ mat: m, geo });
      } else {
        const key = m.uuid;
        if (!bodyGroups.has(key)) bodyGroups.set(key, { mat: m, geos: [] });
        bodyGroups.get(key)!.geos.push(geo);
      }
    });
  });

  const parts = mergeGroupList([...bodyGroups.values()]);
  // Compute total normalization box over body + wheels together
  const bb = new THREE.Box3();
  for (const p of parts) { p.geometry.computeBoundingBox(); bb.union(p.geometry.boundingBox!); }
  for (const w of rawWheelItems) { w.geo.computeBoundingBox(); bb.union(w.geo.boundingBox!); }
  const size = bb.getSize(new THREE.Vector3()), c = bb.getCenter(new THREE.Vector3());
  const m = new THREE.Matrix4().makeTranslation(-c.x, -bb.min.y, -c.z);
  const rot = new THREE.Matrix4().makeRotationY((size.z > size.x ? Math.PI / 2 : 0) + THREE.MathUtils.degToRad(yawDeg));
  const s = targetLength / Math.max(size.x, size.z);
  const lx = Math.max(size.x, size.z), lz = Math.min(size.x, size.z);
  const sc = dims ? new THREE.Vector3(dims[0] / lx, dims[2] / size.y, dims[1] / lz) : new THREE.Vector3(s, s, s);
  const xf = new THREE.Matrix4().makeScale(sc.x, sc.y, sc.z).multiply(rot).multiply(m);

  let tris = 0;
  for (const p of parts) {
    p.geometry.applyMatrix4(xf); p.geometry.computeBoundingBox(); p.geometry.computeBoundingSphere();
    p.area = triArea(p.geometry);
    tris += Math.floor((p.geometry.index ? p.geometry.index.count : p.geometry.attributes.position.count) / 3);
  }

  // Group normalized wheel geometry by quadrant/axle cluster so every wheel spins & steers around its own hub
  const wheels: BakedWheel[] = [];
  if (rawWheelItems.length) {
    const cornerMap = new Map<string, Map<string, { mat: THREE.Material; geos: THREE.BufferGeometry[] }>>();
    for (const item of rawWheelItems) {
      item.geo.applyMatrix4(xf);
      item.geo.computeBoundingBox();
      const b = item.geo.boundingBox!;
      const sz = b.getSize(new THREE.Vector3());
      // Split meshes that span left+right or front+back into individual corner buckets
      if (sz.x > 0.9 || sz.z > 0.9) {
        const split = splitGeoByCentroid(item.geo, (x, _y, z) => {
          const fb = x >= 0 ? "F" : "R";
          const lr = z >= 0 ? "R" : "L"; // local +z is right
          return `${fb}${lr}`;
        });
        for (const [ck, sgeo] of split) {
          let mm = cornerMap.get(ck); if (!mm) { mm = new Map(); cornerMap.set(ck, mm); }
          const mk = item.mat.uuid; if (!mm.has(mk)) mm.set(mk, { mat: item.mat, geos: [] });
          mm.get(mk)!.geos.push(sgeo);
        }
      } else {
        const cc = b.getCenter(new THREE.Vector3());
        const ck = `${cc.x >= 0 ? "F" : "R"}${cc.z >= 0 ? "R" : "L"}`;
        let mm = cornerMap.get(ck); if (!mm) { mm = new Map(); cornerMap.set(ck, mm); }
        const mk = item.mat.uuid; if (!mm.has(mk)) mm.set(mk, { mat: item.mat, geos: [] });
        mm.get(mk)!.geos.push(item.geo);
      }
    }
    for (const [ck, matMap] of cornerMap) {
      const wParts = mergeGroupList([...matMap.values()]);
      if (!wParts.length) continue;
      const wbb = new THREE.Box3();
      for (const wp of wParts) { wp.geometry.computeBoundingBox(); wbb.union(wp.geometry.boundingBox!); }
      const wc = wbb.getCenter(new THREE.Vector3());
      const ws = wbb.getSize(new THREE.Vector3());
      const radius = Math.max(0.18, Math.min(0.62, ws.y * 0.5));
      // Sanity check: ignore any bizarre merged body accidentally tagged with wheel name
      if (ws.x > 1.8 || ws.z > 1.2 || wc.y > 0.95) {
        parts.push(...wParts);
        continue;
      }
      const inv = new THREE.Matrix4().makeTranslation(-wc.x, -wc.y, -wc.z);
      for (const wp of wParts) {
        wp.geometry.applyMatrix4(inv);
        wp.geometry.computeBoundingBox();
        wp.geometry.computeBoundingSphere();
        tris += Math.floor((wp.geometry.index ? wp.geometry.index.count : wp.geometry.attributes.position.count) / 3);
      }
      wheels.push({
        parts: wParts,
        cx: wc.x, cy: wc.y, cz: wc.z,
        radius,
        front: ck.startsWith("F"),
        left: ck.endsWith("L"),
      });
    }
  }

  const bb2 = new THREE.Box3();
  for (const p of parts) bb2.union(p.geometry.boundingBox!);
  for (const w of wheels) {
    bb2.expandByPoint(new THREE.Vector3(w.cx - w.radius, w.cy - w.radius, w.cz - 0.15));
    bb2.expandByPoint(new THREE.Vector3(w.cx + w.radius, w.cy + w.radius, w.cz + 0.15));
  }
  const d = bb2.getSize(new THREE.Vector3());
  // Body paint = largest-area opaque material that is not near-black / textured glass
  let bodyIndex = -1, best = 0;
  parts.forEach((p, i) => {
    const col = p.material.color, lum = 0.2126 * col.r + 0.7152 * col.g + 0.0722 * col.b;
    if (p.material.transparent || p.material.map || lum < 0.03) return;
    if (p.area > best) { best = p.area; bodyIndex = i; }
  });
  return { id, parts, wheels, bodyIndex, L: d.x, W: d.z, H: d.y, tris };
}

/** A plain (non-instanced) group of a baked vehicle, for the asset lab. */
export function vehicleGroup(v: BakedVehicle, paint?: THREE.Color): THREE.Group {
  const g = new THREE.Group();
  v.parts.forEach((p, i) => {
    const mat = i === v.bodyIndex && paint ? p.material.clone() : p.material;
    if (i === v.bodyIndex && paint) (mat as THREE.MeshStandardMaterial).color.copy(paint);
    const me = new THREE.Mesh(p.geometry, mat); me.castShadow = true; me.receiveShadow = true; g.add(me);
  });
  for (const w of v.wheels) {
    const wg = new THREE.Group(); wg.position.set(w.cx, w.cy, w.cz);
    for (const wp of w.parts) {
      const me = new THREE.Mesh(wp.geometry, wp.material); me.castShadow = true; me.receiveShadow = true; wg.add(me);
    }
    g.add(wg);
  }
  return g;
}
