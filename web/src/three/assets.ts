// GLB vehicle assets: load, normalise (forward = +x, wheels on y = 0, real-world length) and bake into a few
// merged geometries (one per material) ready for instancing. The body-paint part is detected so traffic can
// be tinted per instance without tinting glass, tyres or lights.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

export interface BakedPart { geometry: THREE.BufferGeometry; material: THREE.MeshStandardMaterial; area: number }
export interface BakedVehicle { id: string; parts: BakedPart[]; bodyIndex: number; L: number; W: number; H: number }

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

/** yawDeg rotates the normalised model (use 180 when the model's front ended up at -x). */
export async function bakeVehicle(id: string, url: string, targetLength: number, yawDeg = 0, dims?: number[]): Promise<BakedVehicle> {
  const g = await loader.loadAsync(url);
  const root = g.scene; root.updateMatrixWorld(true);
  const groups = new Map<string, { mat: THREE.Material; geos: THREE.BufferGeometry[] }>();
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
    mats.forEach((m, i) => {
      const geo = geosByMat[i]; if (!geo) return;
      const key = m.uuid; if (!groups.has(key)) groups.set(key, { mat: m, geos: [] });
      groups.get(key)!.geos.push(geo);
    });
  });
  // keep a common attribute set so geometries merge
  const parts: BakedPart[] = [];
  for (const { mat, geos } of groups.values()) {
    const keep = ["position", "normal", "uv", "color"].filter((k) => geos.every((g) => g.attributes[k]));
    for (const g0 of geos) { for (const k of Object.keys(g0.attributes)) if (!keep.includes(k)) g0.deleteAttribute(k); if (!g0.attributes.normal) g0.computeVertexNormals(); }
    const merged = mergeGeometries(geos, false); if (!merged) continue;
    const material = toStandard(mat); material.vertexColors = !!merged.attributes.color;
    parts.push({ geometry: merged, material, area: 0 });
  }
  // normalise: longest horizontal axis -> x, centre, wheels on the ground, scale to real length
  const bb = new THREE.Box3(); for (const p of parts) { p.geometry.computeBoundingBox(); bb.union(p.geometry.boundingBox!); }
  const size = bb.getSize(new THREE.Vector3()), c = bb.getCenter(new THREE.Vector3());
  const m = new THREE.Matrix4().makeTranslation(-c.x, -bb.min.y, -c.z);
  const rot = new THREE.Matrix4().makeRotationY((size.z > size.x ? Math.PI / 2 : 0) + THREE.MathUtils.degToRad(yawDeg));
  const s = targetLength / Math.max(size.x, size.z);
  const lx = Math.max(size.x, size.z), lz = Math.min(size.x, size.z);
  // per-axis scale to realistic dimensions when given (L, W, H), else uniform by length
  const sc = dims ? new THREE.Vector3(dims[0] / lx, dims[2] / size.y, dims[1] / lz) : new THREE.Vector3(s, s, s);
  const xf = new THREE.Matrix4().makeScale(sc.x, sc.y, sc.z).multiply(rot).multiply(m);
  for (const p of parts) { p.geometry.applyMatrix4(xf); p.geometry.computeBoundingBox(); p.geometry.computeBoundingSphere(); p.area = triArea(p.geometry); }
  const bb2 = new THREE.Box3(); for (const p of parts) bb2.union(p.geometry.boundingBox!);
  const d = bb2.getSize(new THREE.Vector3());
  // body paint = largest-area opaque material that is not near-black / near-white glass-like
  let bodyIndex = -1, best = 0;
  parts.forEach((p, i) => {
    const col = p.material.color, lum = 0.2126 * col.r + 0.7152 * col.g + 0.0722 * col.b;
    if (p.material.transparent || p.material.map || lum < 0.03) return;
    if (p.area > best) { best = p.area; bodyIndex = i; }
  });
  return { id, parts, bodyIndex, L: d.x, W: d.z, H: d.y };
}

/** a plain (non-instanced) group of a baked vehicle, for the asset lab */
export function vehicleGroup(v: BakedVehicle, paint?: THREE.Color): THREE.Group {
  const g = new THREE.Group();
  v.parts.forEach((p, i) => {
    const mat = i === v.bodyIndex && paint ? p.material.clone() : p.material;
    if (i === v.bodyIndex && paint) (mat as THREE.MeshStandardMaterial).color.copy(paint);
    const me = new THREE.Mesh(p.geometry, mat); me.castShadow = true; me.receiveShadow = true; g.add(me);
  });
  return g;
}
