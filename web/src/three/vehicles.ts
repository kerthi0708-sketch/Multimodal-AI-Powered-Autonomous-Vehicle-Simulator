// Procedural "realistic" traffic vehicles (authored here; no third-party assets, no licence constraints).
// Realistic Indian-market dimensions; each type is merged into five parts (paint / trim / chrome / glass / lamp)
// so the whole fleet renders with instanced meshes: 5 draw calls per vehicle type regardless of count.
import * as THREE from "three";
import { Batch } from "./kit";

export type VType = "sedan" | "hatchback" | "suv" | "truck" | "bus" | "auto_rickshaw" | "motorcycle";
export const VTYPES: VType[] = ["sedan", "hatchback", "suv", "truck", "bus", "auto_rickshaw", "motorcycle"];
export interface VSpec { L: number; W: number; H: number; wb: number; wr: number }
export const SPEC: Record<VType, VSpec> = {
  sedan: { L: 4.45, W: 1.74, H: 1.48, wb: 2.65, wr: 0.31 },
  hatchback: { L: 3.85, W: 1.69, H: 1.52, wb: 2.45, wr: 0.29 },
  suv: { L: 4.6, W: 1.86, H: 1.8, wb: 2.75, wr: 0.36 },
  truck: { L: 7.6, W: 2.4, H: 3.0, wb: 4.2, wr: 0.5 },
  bus: { L: 11.2, W: 2.55, H: 3.15, wb: 5.6, wr: 0.5 },
  auto_rickshaw: { L: 2.7, W: 1.33, H: 1.75, wb: 1.95, wr: 0.22 },
  motorcycle: { L: 2.02, W: 0.75, H: 1.65, wb: 1.32, wr: 0.31 },
};
// Realistic colour mix (white/silver/grey dominate Indian roads)
export const PAINTS: Record<VType, number[]> = {
  sedan: [0xf2f2f0, 0xf2f2f0, 0xb8bcc2, 0x8a8f96, 0x1c1d21, 0x6e1a1a, 0x1f3a5f, 0xc9c3b5],
  hatchback: [0xf2f2f0, 0xb8bcc2, 0xa11d1d, 0x23477a, 0x8a8f96, 0xd8d2c4, 0x2b2b2e],
  suv: [0xf2f2f0, 0x1c1d21, 0x8a8f96, 0x5a5f55, 0x7a1818, 0xb8bcc2],
  truck: [0xd9802b, 0x2f5fa5, 0xc4302b, 0xe0b52a, 0x3d7a3d],
  bus: [0xb8322a, 0x1f5fa8, 0xe8e6e0, 0x2f7d4f],
  auto_rickshaw: [0x2f6e2f, 0xe3b51c, 0x2f6e2f],
  motorcycle: [0x1c1d21, 0xa11d1d, 0x23477a, 0x8a8f96, 0xf2f2f0],
};

const P = { trim: 0x1a1b1f, rubber: 0x111214, grille: 0x0e0f12, chrome: 0xc9ced6, alloy: 0xa9afb7, plateW: 0xf2f2ee,
  plateY: 0xf2c418, head: 0xfff3d6, tail: 0xb01414, amber: 0xff9a1a, skin: 0x8d5a3b, cloth: 0x2f3a4c, helmet: 0x18191c };

type Parts = Record<"paint" | "trim" | "chrome" | "glass" | "lamp", Batch>;
const newParts = (): Parts => ({ paint: new Batch(), trim: new Batch(), chrome: new Batch(), glass: new Batch(), lamp: new Batch() });
const box = (w: number, h: number, d: number) => new THREE.BoxGeometry(w, h, d);

/** Side profile with real wheel-arch cut-outs, extruded across the width with rounded edges. */
function profileBody(pts: number[][], W: number, axles: number[], wr: number, yb: number, bevel = 0.05) {
  const s = new THREE.Shape();
  const ra = wr + 0.06;
  // bottom edge from front to rear, cutting arches
  const front = pts[0], rear = pts[pts.length - 1];
  s.moveTo(front[0], yb);
  const ax = [...axles].sort((a, b) => b - a);
  for (const a of ax) {
    s.lineTo(a + ra, yb); s.lineTo(a + ra, wr);
    s.absarc(a, wr, ra, 0, Math.PI, false);
    s.lineTo(a - ra, yb);
  }
  s.lineTo(rear[0], yb);
  // upper outline from rear back to front
  for (let i = pts.length - 1; i >= 0; i--) s.lineTo(pts[i][0], pts[i][1]);
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, { depth: W - 2 * bevel, bevelEnabled: true, bevelThickness: bevel,
    bevelSize: bevel, bevelSegments: 3, curveSegments: 18 });
  g.translate(0, 0, -(W - 2 * bevel) / 2);
  return g;
}

function greenhouse(p: Parts, wsB: number[], wsT: number[], rT: number[], rB: number[], Wg: number, pillar = 0.075) {
  const s = new THREE.Shape([new THREE.Vector2(wsB[0], wsB[1]), new THREE.Vector2(wsT[0], wsT[1]),
    new THREE.Vector2(rT[0], rT[1]), new THREE.Vector2(rB[0], rB[1])]);
  const g = new THREE.ExtrudeGeometry(s, { depth: Wg, bevelEnabled: true, bevelThickness: 0.03, bevelSize: 0.03, bevelSegments: 2 });
  g.translate(0, 0, -Wg / 2);
  p.glass.add("g", g, 0xffffff);
  // roof panel
  const roofL = wsT[0] - rT[0];
  p.paint.add("p", box(roofL + 0.04, 0.06, Wg + 0.07), 0xffffff, (wsT[0] + rT[0]) / 2, wsT[1] + 0.02, 0);
  // pillars (A, B, C) on both sides
  for (const z of [Wg / 2 + 0.02, -Wg / 2 - 0.02]) {
    rod(p.paint, wsB, wsT, z, pillar);
    rod(p.paint, rB, rT, z, pillar * 1.6);
    const bx = (wsB[0] + rB[0]) / 2 + 0.05;
    p.paint.add("p", box(pillar * 1.2, wsT[1] - wsB[1], 0.05), 0xffffff, bx, (wsT[1] + wsB[1]) / 2, z);
    p.trim.add("t", box(Math.abs(wsB[0] - rB[0]), 0.03, 0.03), P.chrome, (wsB[0] + rB[0]) / 2, wsB[1] + 0.02, z);
  }
}
function rod(b: Batch, a: number[], c: number[], z: number, t: number) {
  const dx = c[0] - a[0], dy = c[1] - a[1], L = Math.hypot(dx, dy);
  b.add("p", box(L, t, 0.06), 0xffffff, (a[0] + c[0]) / 2, (a[1] + c[1]) / 2, z, 0, 0, Math.atan2(dy, dx));
}

function wheelSet(p: Parts, axles: number[], wr: number, track: number, width = 0.2, dual = false) {
  const tire = new THREE.CylinderGeometry(wr, wr, width, 28);
  const side = new THREE.TorusGeometry(wr * 0.86, wr * 0.14, 8, 28);
  const rimG = new THREE.CylinderGeometry(wr * 0.62, wr * 0.62, width + 0.012, 20);
  const hub = new THREE.CylinderGeometry(wr * 0.16, wr * 0.16, width + 0.03, 12);
  for (const x of axles) for (const s of [1, -1]) {
    const zs = dual && x < 0 ? [s * (track / 2), s * (track / 2 - width - 0.02)] : [s * track / 2];
    for (const z of zs) {
      p.trim.add("t", tire, P.rubber, x, wr, z, Math.PI / 2);
      p.trim.add("t", side, P.rubber, x, wr, z + s * width / 2 * 0.9, 0, 0, 0);
      p.chrome.add("c", rimG, P.alloy, x, wr, z, Math.PI / 2);
      p.trim.add("t", hub, 0x2a2c30, x, wr, z, Math.PI / 2);
    }
  }
}

function plate(p: Parts, x: number, y: number, yellow = false, front = true) {
  p.chrome.add("c", box(0.02, 0.12, 0.5), yellow ? P.plateY : P.plateW, x + (front ? 0.01 : -0.01), y, 0);
  p.trim.add("t", box(0.022, 0.05, 0.36), 0x15161a, x + (front ? 0.012 : -0.012), y, 0);
}

function carLike(t: "sedan" | "hatchback" | "suv"): Parts {
  const S = SPEC[t], p = newParts(), L = S.L / 2, W = S.W, axles = [S.wb / 2 - 0.05, -S.wb / 2 + (t === "hatchback" ? 0.02 : -0.05)];
  const yb = t === "suv" ? 0.36 : 0.2, belt = t === "suv" ? 1.08 : 0.92, H = S.H;
  let body: number[][], wsB: number[], wsT: number[], rT: number[], rB: number[];
  if (t === "sedan") {
    body = [[L, yb + 0.12], [L + 0.02, 0.55], [L - 0.06, 0.74], [L - 0.35, 0.8], [0.95, belt - 0.02],
      [-1.25, belt], [-L + 0.28, belt - 0.02], [-L + 0.05, 0.84], [-L, 0.55], [-L + 0.05, yb + 0.1]];
    wsB = [0.95, belt]; wsT = [0.0, H - 0.04]; rT = [-1.0, H - 0.06]; rB = [-1.62, belt + 0.02];
  } else if (t === "hatchback") {
    body = [[L, yb + 0.12], [L + 0.02, 0.56], [L - 0.06, 0.76], [L - 0.4, 0.84], [0.72, belt - 0.02],
      [-L + 0.22, belt], [-L + 0.02, belt - 0.1], [-L, 0.55], [-L + 0.06, yb + 0.1]];
    wsB = [0.72, belt]; wsT = [-0.12, H - 0.04]; rT = [-L + 0.32, H - 0.07]; rB = [-L + 0.16, belt + 0.03];
  } else {
    body = [[L, yb + 0.15], [L + 0.03, 0.78], [L - 0.04, 0.98], [L - 0.4, belt - 0.03], [0.9, belt],
      [-L + 0.12, belt + 0.02], [-L, belt - 0.15], [-L, 0.7], [-L + 0.06, yb + 0.12]];
    wsB = [0.9, belt]; wsT = [0.25, H - 0.06]; rT = [-L + 0.15, H - 0.06]; rB = [-L + 0.06, belt + 0.03];
  }
  p.paint.add("p", profileBody(body, W, axles, S.wr, yb, 0.07), 0xffffff);
  greenhouse(p, wsB, wsT, rT, rB, W * 0.83);
  if (t === "suv") for (const z of [0.55, -0.55]) p.chrome.add("c", box(1.9, 0.04, 0.05), 0x2a2c30, -0.35, H + 0.03, z);
  // bumpers, sills, grille, lamps, mirrors, plates
  p.trim.add("t", box(0.14, 0.2, W * 0.96), P.trim, L - 0.02, yb + 0.12, 0);
  p.trim.add("t", box(0.14, 0.2, W * 0.96), P.trim, -L + 0.02, yb + 0.12, 0);
  for (const z of [W / 2 - 0.01, -W / 2 + 0.01]) p.trim.add("t", box(S.wb - 0.9, 0.08, 0.03), P.trim, 0, yb + 0.1, z);
  const gy = t === "suv" ? 0.78 : 0.6;
  p.trim.add("t", box(0.05, t === "suv" ? 0.3 : 0.16, W * 0.48), P.grille, L + 0.01, gy, 0);
  for (let i = 0; i < 3; i++) p.chrome.add("c", box(0.02, 0.014, W * 0.46), P.chrome, L + 0.035, gy - 0.06 + i * 0.06, 0);
  for (const z of [W * 0.34, -W * 0.34]) {
    p.lamp.add("l", box(0.05, 0.09, 0.32), P.head, L - 0.02, gy + 0.05, z);
    p.lamp.add("l", box(0.05, 0.1, 0.28), P.tail, -L + 0.03, belt - 0.12, z);
    p.lamp.add("l", box(0.05, 0.04, 0.06), P.amber, L - 0.03, gy - 0.07, z * 1.2);
    p.trim.add("t", box(0.12, 0.09, 0.16), P.trim, wsB[0] - 0.08, belt + 0.06, z > 0 ? W / 2 + 0.05 : -W / 2 - 0.05);
  }
  plate(p, L + 0.03, yb + 0.22); plate(p, -L - 0.03, belt - 0.33, false, false);
  // door shut lines
  for (const z of [W / 2 + 0.004, -W / 2 - 0.004]) {
    p.trim.add("t", box(0.012, belt - yb - 0.2, 0.004), 0x2a2b30, (wsB[0] + rB[0]) / 2 + 0.05, (belt + yb) / 2 + 0.05, z);
    p.trim.add("t", box(0.012, belt - yb - 0.2, 0.004), 0x2a2b30, wsB[0] - 0.05, (belt + yb) / 2 + 0.05, z);
  }
  wheelSet(p, axles, S.wr, W - 0.22, 0.2);
  return p;
}

function truck(): Parts {
  const S = SPEC.truck, p = newParts(), L = S.L / 2, W = S.W, wr = S.wr, axF = L - 1.15, axR = -L + 1.6;
  // cab (forward control, flat front)
  const cabL = 1.9, cx = L - cabL / 2;
  p.paint.add("p", profileBody([[L, 0.55], [L + 0.02, 1.55], [L - 0.25, 2.7], [L - cabL, 2.75], [L - cabL, 0.55]], W, [axF], wr, 0.55, 0.08), 0xffffff);
  const s = new THREE.Shape([new THREE.Vector2(L + 0.02, 1.6), new THREE.Vector2(L - 0.22, 2.55), new THREE.Vector2(L - 0.6, 2.55), new THREE.Vector2(L - 0.4, 1.6)]);
  const ws = new THREE.ExtrudeGeometry(s, { depth: W - 0.2, bevelEnabled: false }); ws.translate(0.03, 0, -(W - 0.2) / 2);
  p.glass.add("g", ws, 0xffffff);
  for (const z of [W / 2 + 0.005, -W / 2 - 0.005]) p.glass.add("g", box(0.8, 0.6, 0.02), 0xffffff, cx + 0.15, 2.1, z);
  p.trim.add("t", box(0.06, 0.45, W * 0.7), P.grille, L + 0.04, 1.05, 0);
  p.trim.add("t", box(0.2, 0.25, W), P.trim, L, 0.55, 0);
  for (const z of [W * 0.38, -W * 0.38]) { p.lamp.add("l", box(0.05, 0.16, 0.22), P.head, L + 0.04, 0.85, z); p.trim.add("t", box(0.06, 0.35, 0.05), P.trim, L - 0.2, 2.2, z > 0 ? W / 2 + 0.18 : -W / 2 - 0.18); }
  // chassis + cargo body (wooden/painted sides)
  p.trim.add("t", box(S.L - cabL, 0.25, W * 0.7), P.trim, -cabL / 2, 0.75, 0);
  const bodyL = S.L - cabL - 0.15, bx = -L + bodyL / 2;
  p.paint.add("p", box(bodyL, 0.12, W), 0xd9c7a2, bx, 1.0, 0);
  for (const z of [W / 2 - 0.04, -W / 2 + 0.04]) {
    p.paint.add("p", box(bodyL, 1.0, 0.08), 0xffffff, bx, 1.55, z);
    for (let i = 0; i < 4; i++) p.trim.add("t", box(0.06, 1.0, 0.1), 0x3a2b1e, bx - bodyL / 2 + 0.2 + i * (bodyL - 0.4) / 3, 1.55, z);
  }
  p.paint.add("p", box(0.08, 1.0, W), 0xffffff, -L + 0.04, 1.55, 0);
  p.paint.add("p", box(0.08, 1.3, W), 0xffffff, bx + bodyL / 2, 1.7, 0);
  for (const z of [W * 0.4, -W * 0.4]) p.lamp.add("l", box(0.04, 0.1, 0.18), P.tail, -L - 0.02, 0.95, z);
  plate(p, L + 0.05, 0.75, true); plate(p, -L - 0.06, 1.25, true, false);
  wheelSet(p, [axF, axR], wr, W - 0.35, 0.28, true);
  return p;
}

function bus(): Parts {
  const S = SPEC.bus, p = newParts(), L = S.L / 2, W = S.W, wr = S.wr, axF = L - 2.4, axR = -L + 3.2;
  p.paint.add("p", profileBody([[L, 0.4], [L + 0.02, 2.95], [L - 0.15, 3.15], [-L + 0.1, 3.15], [-L, 2.95], [-L, 0.4]], W, [axF, axR], wr, 0.4, 0.12), 0xffffff);
  // window band + windscreen
  for (const z of [W / 2 + 0.006, -W / 2 - 0.006]) {
    p.glass.add("g", box(S.L - 2.2, 0.95, 0.02), 0xffffff, -0.5, 2.25, z);
    for (let i = 0; i < 8; i++) p.paint.add("p", box(0.1, 0.95, 0.03), 0xffffff, -L + 1.5 + i * 1.18, 2.25, z * 1.002);
    p.trim.add("t", box(S.L - 0.4, 0.18, 0.015), 0xe8e6e0, 0, 1.35, z);
  }
  p.glass.add("g", box(0.03, 1.35, W - 0.25), 0xffffff, L + 0.02, 2.15, 0);
  p.trim.add("t", box(0.02, 1.25, 0.9), 0x223, L - 0.4, 1.35, W / 2 + 0.012); // door (left side for LHT kerb)
  p.lamp.add("l", box(0.03, 0.22, 1.5), 0xffb347, L + 0.03, 2.98, 0); // destination board
  p.trim.add("t", box(0.15, 0.35, W), P.trim, L, 0.5, 0); p.trim.add("t", box(0.15, 0.35, W), P.trim, -L, 0.5, 0);
  for (const z of [W * 0.38, -W * 0.38]) { p.lamp.add("l", box(0.05, 0.16, 0.26), P.head, L + 0.03, 0.85, z); p.lamp.add("l", box(0.05, 0.3, 0.16), P.tail, -L - 0.03, 1.1, z); }
  plate(p, L + 0.05, 0.62, true); plate(p, -L - 0.05, 0.75, true, false);
  wheelSet(p, [axF, axR], wr, W - 0.35, 0.3, true);
  return p;
}

function autoRickshaw(): Parts {
  const S = SPEC.auto_rickshaw, p = newParts(), L = S.L / 2, W = S.W, wr = S.wr;
  // lower tub (green/yellow paint), front nose narrowing to the single front wheel
  p.paint.add("p", profileBody([[L - 0.05, 0.3], [L, 0.95], [L - 0.35, 1.05], [-L + 0.1, 0.85], [-L, 0.7], [-L + 0.05, 0.3]], W, [-S.wb / 2 + 0.6], wr, 0.3, 0.05), 0xffffff);
  p.paint.add("p", box(0.5, 0.75, W * 0.55), 0xffffff, L - 0.25, 1.35, 0); // nose / windscreen frame
  p.glass.add("g", box(0.04, 0.55, W * 0.5), 0xffffff, L - 0.03, 1.4, 0);
  // black canvas roof + rear panel, open sides with grab bars
  const roof = new THREE.Shape([new THREE.Vector2(L - 0.05, 1.68), new THREE.Vector2(L - 0.15, S.H), new THREE.Vector2(-L + 0.05, S.H), new THREE.Vector2(-L, 1.6)]);
  const rg = new THREE.ExtrudeGeometry(roof, { depth: W, bevelEnabled: true, bevelSize: 0.04, bevelThickness: 0.04, bevelSegments: 2 }); rg.translate(0, -0.05, -W / 2);
  p.trim.add("t", rg, 0x1b1c1e);
  p.trim.add("t", box(0.06, 0.9, W), 0x1b1c1e, -L + 0.05, 1.2, 0);
  for (const z of [W / 2 - 0.03, -W / 2 + 0.03]) { p.chrome.add("c", box(0.03, 0.85, 0.03), 0x9aa0a8, 0.05, 1.25, z); p.chrome.add("c", box(0.03, 0.85, 0.03), 0x9aa0a8, L - 0.45, 1.25, z); }
  p.trim.add("t", box(0.55, 0.12, W - 0.15), 0x2a2522, -0.45, 0.95, 0); // rear bench
  p.lamp.add("l", box(0.05, 0.09, 0.14), P.head, L + 0.01, 0.95, 0);
  for (const z of [W * 0.4, -W * 0.4]) p.lamp.add("l", box(0.04, 0.08, 0.1), P.tail, -L - 0.01, 0.65, z);
  plate(p, -L - 0.03, 0.5, true, false);
  // driver
  driver(p, L - 0.75, 0.95, 0, 0.9);
  // wheels: one front, two rear
  const tire = new THREE.CylinderGeometry(wr, wr, 0.12, 22), rimG = new THREE.CylinderGeometry(wr * 0.55, wr * 0.55, 0.13, 16);
  p.trim.add("t", tire, P.rubber, S.wb / 2 - 0.05, wr, 0, Math.PI / 2); p.chrome.add("c", rimG, P.alloy, S.wb / 2 - 0.05, wr, 0, Math.PI / 2);
  for (const z of [W / 2 - 0.12, -W / 2 + 0.12]) { p.trim.add("t", tire, P.rubber, -S.wb / 2 + 0.6, wr, z, Math.PI / 2); p.chrome.add("c", rimG, P.alloy, -S.wb / 2 + 0.6, wr, z, Math.PI / 2); }
  return p;
}

function driver(p: Parts, x: number, y: number, z: number, s = 1) {
  const cap = (r: number, l: number) => new THREE.CapsuleGeometry(r, l, 4, 10);
  p.trim.add("t", cap(0.17 * s, 0.32 * s), P.cloth, x, y + 0.35 * s, z, 0, 0, 0.12);
  p.trim.add("t", new THREE.SphereGeometry(0.11 * s, 14, 10), P.skin, x + 0.03, y + 0.78 * s, z);
  p.trim.add("t", cap(0.06 * s, 0.4 * s), P.cloth, x + 0.2, y + 0.45 * s, z + 0.16 * s, 0, 0, -1.1);
  p.trim.add("t", cap(0.06 * s, 0.4 * s), P.cloth, x + 0.2, y + 0.45 * s, z - 0.16 * s, 0, 0, -1.1);
  p.trim.add("t", cap(0.075 * s, 0.45 * s), 0x2b2b30, x + 0.22, y + 0.05, z + 0.11, 0, 0, -1.3);
  p.trim.add("t", cap(0.075 * s, 0.45 * s), 0x2b2b30, x + 0.22, y + 0.05, z - 0.11, 0, 0, -1.3);
}

function motorcycle(): Parts {
  const S = SPEC.motorcycle, p = newParts(), wr = S.wr, xf = S.wb / 2, xr = -S.wb / 2;
  const tire = new THREE.TorusGeometry(wr - 0.05, 0.055, 10, 28), rimG = new THREE.CylinderGeometry(wr - 0.09, wr - 0.09, 0.04, 18);
  for (const x of [xf, xr]) { p.trim.add("t", tire, P.rubber, x, wr, 0); p.chrome.add("c", rimG, P.alloy, x, wr, 0, Math.PI / 2); }
  // frame, tank, seat, engine, forks, handlebar, headlamp
  p.trim.add("t", box(1.0, 0.08, 0.08), 0x2a2b30, 0, 0.62, 0, 0, 0, 0.12);
  p.paint.add("p", new THREE.SphereGeometry(1, 16, 10), 0xffffff, 0.2, 0.86, 0, 0, 0, -0.15, 0.32, 0.14, 0.17);
  p.trim.add("t", box(0.6, 0.09, 0.26), 0x151515, -0.25, 0.86, 0, 0, 0, 0.05);
  p.chrome.add("c", box(0.42, 0.3, 0.24), 0x6b6f75, 0.05, 0.45, 0);
  p.chrome.add("c", box(0.6, 0.05, 0.05), 0x9aa0a8, -0.3, 0.32, 0.13); // exhaust
  p.chrome.add("c", box(0.05, 0.75, 0.05), 0x9aa0a8, xf - 0.12, 0.65, 0.08, 0, 0, -0.35);
  p.chrome.add("c", box(0.05, 0.75, 0.05), 0x9aa0a8, xf - 0.12, 0.65, -0.08, 0, 0, -0.35);
  p.trim.add("t", box(0.04, 0.04, 0.7), 0x202125, xf - 0.28, 1.05, 0);
  p.lamp.add("l", new THREE.SphereGeometry(0.08, 12, 8), P.head, xf - 0.06, 0.95, 0);
  p.paint.add("p", box(0.35, 0.06, 0.14), 0xffffff, xr + 0.05, wr + 0.32, 0); // rear fender
  p.lamp.add("l", box(0.03, 0.05, 0.1), P.tail, xr - 0.1, 0.78, 0);
  plate(p, xr - 0.14, 0.68, false, false);
  // rider with helmet
  driver(p, -0.2, 0.86, 0, 1);
  p.trim.add("t", new THREE.SphereGeometry(0.15, 14, 10), P.helmet, -0.17, 0.86 + 0.8, 0);
  return p;
}

const builders: Record<VType, () => Parts> = {
  sedan: () => carLike("sedan"), hatchback: () => carLike("hatchback"), suv: () => carLike("suv"),
  truck, bus, auto_rickshaw: autoRickshaw, motorcycle,
};

// ---------------- shared materials ----------------
let mats: Record<string, THREE.Material> | null = null;
export function vehicleMaterials() {
  if (mats) return mats;
  mats = {
    paint: new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.32, metalness: 0.35, clearcoat: 1, clearcoatRoughness: 0.08 }),
    trim: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, metalness: 0.05 }),
    chrome: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.25, metalness: 0.85 }),
    glass: new THREE.MeshPhysicalMaterial({ color: 0x1b2630, roughness: 0.05, metalness: 0.2, clearcoat: 1, envMapIntensity: 1.4 }),
    lamp: new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false }),
  };
  return mats;
}

export interface Fleet {
  meshes: THREE.InstancedMesh[];                 // all parts of all types
  byType: Record<string, THREE.InstancedMesh[]>; // per type
  /** start a frame: visible instances are packed at the front and count is set, so hidden
   *  vehicles cost nothing on the GPU (instanced meshes otherwise draw every allocated slot) */
  begin(): void;
  push(type: string, m: THREE.Matrix4, paint: THREE.Color): number;
  commit(): void;
}

/** Instanced fleet for the procedural realistic style. capacity per type. */
export function buildFleet(capacity: Record<VType, number>, parent: THREE.Object3D): Fleet {
  const M = vehicleMaterials(), byType: Record<string, THREE.InstancedMesh[]> = {}, all: THREE.InstancedMesh[] = [];
  const hidden = new THREE.Matrix4().makeScale(0, 0, 0);
  const used: Record<string, number> = {};
  for (const t of VTYPES) {
    const parts = builders[t](), list: THREE.InstancedMesh[] = [];
    for (const k of ["paint", "trim", "chrome", "glass", "lamp"] as const) {
      const b = parts[k], key = Object.keys(b.b)[0];
      if (!key) continue;
      const im = new THREE.InstancedMesh(Batch.geo(b.b[key]), M[k], capacity[t]);
      im.name = `${t}:${k}`; im.castShadow = k !== "lamp" && k !== "glass"; im.receiveShadow = true;
      im.userData = { vtype: t, part: k };
      for (let i = 0; i < capacity[t]; i++) im.setMatrixAt(i, hidden);
      for (let i = 0; i < capacity[t]; i++) im.setColorAt(i, new THREE.Color(0xffffff)); // all parts: needed by the GT ID pass
      im.frustumCulled = false;
      parent.add(im); list.push(im); all.push(im);
    }
    byType[t] = list;
  }
  return {
    meshes: all, byType,
    begin() { for (const t of VTYPES) used[t] = 0; },
    push(type, m, paint) {
      const i = used[type]++;
      for (const im of byType[type]) { im.setMatrixAt(i, m); if (im.userData.part === "paint") im.setColorAt(i, paint); }
      return i;
    },
    commit() { for (const t of VTYPES) for (const im of byType[t]) { im.count = used[t]; im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true; } },
  };
}
