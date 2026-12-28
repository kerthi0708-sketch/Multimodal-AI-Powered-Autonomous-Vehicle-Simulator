// Authored geometry used alongside the GLB fleet (project code, no third-party assets):
//  - riders for motorcycles/scooters (real two-wheelers carry riders; a riderless bike is a poor detection target)
//  - a lofted Bajaj-style auto-rickshaw (no free, login-free model exists); smooth superellipse sections
//    in the style of the PetalBot loft, which detected far better than extruded boxy shapes in T0.
// Local axes: +x forward, +y up, +z right.
import * as THREE from "three";
import { Batch } from "./kit";
import type { BakedPart, BakedVehicle, BakedWheel } from "./assets";

const cap = (r: number, l: number) => new THREE.CapsuleGeometry(r, l, 6, 12);

/** seated rider; seatX/seatY = hip position; reach = hands forward to the bar */
export function riderBatch(b: Batch, seatX: number, seatY: number, reach = 0.55, helmet = true, cloth = 0x2f3a4c) {
  const skin = 0x8d5a3b, pants = 0x2b2b30;
  b.add("t", cap(0.16, 0.34), cloth, seatX + 0.08, seatY + 0.36, 0, 0, 0, -0.28);                  // torso, leaning forward
  b.add("t", new THREE.SphereGeometry(0.11, 14, 10), skin, seatX + 0.24, seatY + 0.8, 0);         // head
  if (helmet) b.add("t", new THREE.SphereGeometry(0.135, 16, 12, 0, Math.PI * 2, 0, 1.9), 0x18191c, seatX + 0.24, seatY + 0.82, 0);
  for (const z of [0.19, -0.19]) {
    b.add("t", cap(0.055, reach * 0.8), cloth, seatX + 0.25 + reach * 0.35, seatY + 0.55, z, 0, 0, -1.15); // arm
    b.add("t", cap(0.075, 0.38), pants, seatX + 0.2, seatY + 0.02, z * 0.75, 0, 0, -1.4);            // thigh
    b.add("t", cap(0.065, 0.36), pants, seatX + 0.42, seatY - 0.26, z * 0.8, 0, 0, -0.25);           // shin
    b.add("t", new THREE.BoxGeometry(0.22, 0.08, 0.1), 0x1a1a1a, seatX + 0.48, seatY - 0.5, z * 0.8); // shoe
  }
}

export function riderParts(seatX: number, seatY: number, reach = 0.55): BakedPart[] {
  const b = new Batch(); riderBatch(b, seatX, seatY, reach);
  const g = Batch.geo(b.b.t);
  return [{ geometry: g, material: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }), area: 0 }];
}

/** Optional pillion passenger seated behind a motorcycle rider (varied per instance). */
export function pillionPart(seatX: number, seatY: number): BakedPart {
  const b = new Batch();
  const px = seatX - 0.34, py = seatY + 0.05;
  const skin = 0x8d5a3b, cloth = 0xffffff, pants = 0x2c2f36;
  b.add("t", cap(0.145, 0.31), cloth, px, py + 0.34, 0, 0, 0, -0.14);
  b.add("t", new THREE.SphereGeometry(0.105, 12, 8), skin, px + 0.07, py + 0.74, 0);
  b.add("t", new THREE.SphereGeometry(0.128, 12, 10, 0, Math.PI * 2, 0, 1.85), 0x22242a, px + 0.07, py + 0.76, 0);
  for (const z of [0.18, -0.18]) {
    b.add("t", cap(0.05, 0.28), cloth, px + 0.14, py + 0.44, z * 0.9, 0, 0, -1.05);
    b.add("t", cap(0.068, 0.34), pants, px + 0.12, py - 0.02, z * 0.95, 0, 0, -1.35);
    b.add("t", cap(0.058, 0.32), pants, px + 0.26, py - 0.28, z * 1.0, 0, 0, -0.2);
  }
  const g = Batch.geo(b.b.t); g.computeBoundingBox(); g.computeBoundingSphere();
  return { geometry: g, material: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }), area: 0 };
}

/** Optional tarpaulin cargo load for pickup / truck beds. */
export function cargoLoadPart(L: number, W: number, H: number): BakedPart {
  const b = new Batch();
  const len = L * 0.42, wid = W * 0.86, hgt = Math.min(0.95, H * 0.32);
  const cx = -L * 0.24, y0 = Math.max(0.82, H * 0.38);
  b.add("t", new THREE.BoxGeometry(len, hgt, wid), 0xffffff, cx, y0 + hgt * 0.5, 0);
  b.add("t", new THREE.CylinderGeometry(wid * 0.46, wid * 0.5, len * 0.96, 10, 1, false, 0, Math.PI).rotateZ(Math.PI / 2).rotateX(Math.PI / 2), 0xe6e6e0, cx, y0 + hgt, 0);
  const g = Batch.geo(b.b.t); g.computeBoundingBox(); g.computeBoundingSphere();
  return { geometry: g, material: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 }), area: 0 };
}

// ---------------- lofted auto-rickshaw ----------------
function superRing(cx: number, cy: number, w: number, h: number, n = 4, k = 28): number[][] {
  const pts: number[][] = [];
  for (let i = 0; i < k; i++) {
    const t = (i / k) * Math.PI * 2, c = Math.cos(t), s = Math.sin(t);
    pts.push([cx, cy + h * Math.sign(s) * Math.pow(Math.abs(s), 2 / n), w * Math.sign(c) * Math.pow(Math.abs(c), 2 / n)]);
  }
  return pts;
}
/** loft through rings (each ring: k points [x, y, z]); caps both ends */
function loftRings(rings: number[][][]): THREE.BufferGeometry {
  const k = rings[0].length, pos: number[] = [], idx: number[] = [];
  rings.forEach((r) => r.forEach((p) => pos.push(p[0], p[1], p[2])));
  for (let j = 0; j < rings.length - 1; j++) for (let i = 0; i < k; i++) {
    const a = j * k + i, b = j * k + ((i + 1) % k), c = a + k, d = b + k;
    idx.push(a, c, b, b, c, d);
  }
  for (const [j, flip] of [[0, true], [rings.length - 1, false]] as [number, boolean][]) {
    const centre = pos.length / 3, r = rings[j];
    const m = r.reduce((s, p) => [s[0] + p[0] / k, s[1] + p[1] / k, s[2] + p[2] / k], [0, 0, 0]);
    pos.push(m[0], m[1], m[2]);
    for (let i = 0; i < k; i++) { const a = j * k + i, b = j * k + ((i + 1) % k); if (flip) idx.push(centre, a, b); else idx.push(centre, b, a); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
  g.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array((pos.length / 3) * 2), 2));
  return g;
}

export function autoRickshaw(): BakedVehicle {
  const L = 2.65, W = 1.3, wr = 0.215;
  const body = new Batch(), yellow = new Batch(), dark = new Batch(), chrome = new Batch(), glass = new Batch(), lamp = new Batch();
  // tub: sections (x, centre y, half width, half height) -- rear box, passenger floor, driver, tapering nose
  const S: number[][] = [[-1.31, 0.62, 0.64, 0.32], [-1.25, 0.63, 0.66, 0.34], [-0.9, 0.63, 0.66, 0.33], [-0.2, 0.6, 0.64, 0.3],
    [0.35, 0.6, 0.6, 0.3], [0.75, 0.66, 0.5, 0.33], [1.05, 0.72, 0.36, 0.33], [1.22, 0.74, 0.25, 0.3], [1.3, 0.74, 0.12, 0.2]];
  body.add("p", loftRings(S.map(([x, y, w, h]) => superRing(x, y, w, h, 5))), 0xffffff);
  // yellow upper cowl around the windscreen, sweeping into the canopy front
  const C: number[][] = [[0.62, 1.05, 0.5, 0.12], [0.82, 1.1, 0.46, 0.14], [1.0, 1.02, 0.34, 0.12], [1.12, 0.95, 0.22, 0.08]];
  yellow.add("p", loftRings(C.map(([x, y, w, h]) => superRing(x, y, w, h, 4))), 0xf2c418);
  // windscreen (glass) with frame posts
  glass.add("g", new THREE.BoxGeometry(0.03, 0.42, 0.86), 0xffffff, 0.78, 1.38, 0, 0, 0, 0.18);
  for (const z of [0.45, -0.45]) { yellow.add("p", new THREE.BoxGeometry(0.06, 0.5, 0.05), 0xf2c418, 0.78, 1.37, z, 0, 0, 0.18); chrome.add("c", new THREE.CylinderGeometry(0.018, 0.018, 0.85, 8), 0x9aa0a8, -0.15, 1.2, z * 1.42); }
  // canopy: curved canvas hood (superellipse rings, flattened)
  const R: number[][] = [[-1.3, 1.66, 0.67, 0.07], [-1.0, 1.72, 0.68, 0.08], [-0.2, 1.76, 0.68, 0.08], [0.5, 1.74, 0.62, 0.08], [0.85, 1.66, 0.52, 0.06]];
  yellow.add("p", loftRings(R.map(([x, y, w, h]) => superRing(x, y, w, h, 6))), 0xf2c418);
  dark.add("t", new THREE.BoxGeometry(0.06, 0.95, 1.28), 0x15161a, -1.29, 1.16, 0);                 // rear canvas
  glass.add("g", new THREE.BoxGeometry(0.02, 0.22, 0.5), 0xffffff, -1.32, 1.35, 0);                 // rear window
  for (const z of [0.62, -0.62]) {
    dark.add("t", new THREE.BoxGeometry(0.06, 0.95, 0.05), 0x15161a, -1.18, 1.16, z);               // rear posts
    dark.add("t", new THREE.BoxGeometry(0.9, 0.04, 0.04), 0x15161a, -0.75, 1.55, z);                 // side rail
  }
  dark.add("t", new THREE.BoxGeometry(0.55, 0.16, 1.1), 0x3a2e28, -0.85, 0.98, 0);                  // rear bench
  dark.add("t", new THREE.BoxGeometry(0.12, 0.45, 1.1), 0x3a2e28, -1.12, 1.2, 0);
  dark.add("t", new THREE.BoxGeometry(0.4, 0.12, 0.45), 0x2a2422, 0.25, 0.98, 0);                   // driver seat
  chrome.add("c", new THREE.BoxGeometry(0.05, 0.05, 0.62), 0x202125, 0.62, 1.15, 0);                // handlebar
  // nose details
  lamp.add("l", new THREE.SphereGeometry(0.075, 14, 10), 0xfff3d6, 1.29, 0.88, 0);
  for (const z of [0.14, -0.14]) lamp.add("l", new THREE.BoxGeometry(0.03, 0.04, 0.06), 0xff9a1a, 1.24, 0.82, z);
  for (const z of [0.48, -0.48]) lamp.add("l", new THREE.BoxGeometry(0.04, 0.08, 0.1), 0xb01414, -1.33, 0.7, z);
  chrome.add("c", new THREE.BoxGeometry(0.02, 0.11, 0.38), 0xf2c418, -1.33, 0.5, 0);                // commercial (yellow) plate
  dark.add("t", new THREE.BoxGeometry(0.022, 0.05, 0.3), 0x15161a, -1.34, 0.5, 0);
  // wheels separated around their own hubs: 1 front (steerable + spin), 2 rear (spin)
  const std = (opts: THREE.MeshStandardMaterialParameters) => new THREE.MeshStandardMaterial({ vertexColors: true, ...opts });
  const tire = new THREE.CylinderGeometry(wr, wr, 0.13, 20), rim = new THREE.CylinderGeometry(wr * 0.55, wr * 0.55, 0.14, 14);
  const wheelCoords: [number, number, boolean, boolean][] = [
    [1.02, 0, true, true], [-0.78, 0.56, false, false], [-0.78, -0.56, false, true],
  ];
  const wheels: BakedWheel[] = wheelCoords.map(([wx, wz, front, left]) => {
    const wt = new Batch(), wrm = new Batch();
    wt.add("t", tire, 0x111214, 0, 0, 0, Math.PI / 2);
    wrm.add("c", rim, 0xa9afb7, 0, 0, 0, Math.PI / 2);
    const tg = Batch.geo(wt.b.t); tg.computeBoundingBox(); tg.computeBoundingSphere();
    const rg = Batch.geo(wrm.b.c); rg.computeBoundingBox(); rg.computeBoundingSphere();
    return {
      cx: wx, cy: wr, cz: wz, radius: wr, front, left,
      parts: [
        { geometry: tg, material: std({ roughness: 0.85 }), area: 0 },
        { geometry: rg, material: std({ roughness: 0.3, metalness: 0.8 }), area: 0 },
      ],
    };
  });
  body.add("p", new THREE.CylinderGeometry(wr + 0.05, wr + 0.05, 0.16, 20, 1, true, -Math.PI / 2, Math.PI), 0xffffff, 1.02, wr, 0, Math.PI / 2, 0, 0);
  chrome.add("c", new THREE.BoxGeometry(0.04, 0.55, 0.04), 0x2a2c30, 1.05, 0.5, 0.08, 0, 0, -0.2);
  // driver
  const rb = new Batch(); riderBatch(rb, 0.2, 1.0, 0.42, false, 0x6b5a48);
  const parts: BakedPart[] = [
    { geometry: Batch.geo(body.b.p), material: std({ roughness: 0.4, metalness: 0.2 }), area: 1 },            // tintable body
    { geometry: Batch.geo(yellow.b.p), material: std({ roughness: 0.45, metalness: 0.15 }), area: 0 },
    { geometry: Batch.geo(dark.b.t), material: std({ roughness: 0.8 }), area: 0 },
    { geometry: Batch.geo(chrome.b.c), material: std({ roughness: 0.3, metalness: 0.8 }), area: 0 },
    { geometry: Batch.geo(glass.b.g), material: new THREE.MeshStandardMaterial({ color: 0x23303a, roughness: 0.05, metalness: 0.5 }), area: 0 },
    { geometry: Batch.geo(lamp.b.l), material: std({ emissive: 0x222222, roughness: 0.3 }), area: 0 },
    { geometry: Batch.geo(rb.b.t), material: std({ roughness: 0.85 }), area: 0 },
  ];
  for (const p of parts) { p.geometry.computeBoundingBox(); p.geometry.computeBoundingSphere(); }
  return { id: "auto_rickshaw_proc", parts, wheels, bodyIndex: 0, L, W, H: 1.8, tris: 2400 };
}
