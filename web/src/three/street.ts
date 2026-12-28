// City world renderer (keep-left, Indian conventions). Units: metres. World: x east, z south, y up.
// Road network: city/layout.ts (data) -> city/network.ts (lanes, junctions, HD map). This file draws it: road
// surfaces and markings, junction controls (signals, stop / give-way signs, roundabouts), footpaths, street furniture,
// signs, and district-specific buildings. Geometry is merged per 240 m tile and material; tiles beyond the fog are
// hidden and small details only render near the camera (LOD).
import * as THREE from "three";
import { Batch, M, canvasTex, col, rnd } from "./kit";
import {
  buildNetwork, junctions, signals, colliders, roadPieces, ringCorners, laneOffset, signalState, inIntersection,
  RB, WORLD, EXT, CURVE_R, CURVE_CZ, HALF, WALK, KERB_H, type Junction, type Lane,
} from "./city/network";
import { ROAD_DEFS, DISTRICTS, PLACES, districtAt, halfWidth, RING_CORNER_R, type RoadDef, type Style } from "./city/layout";
import {
  quadXZ, quadAx, boxM, boxAx, ringXZ, arcWall, Frame, Grid, BOX, CYL, tree, bush, busShelter, bench, compound, fence, parkedCar,
  building, tower, warehouse, chimney, tank, containers, house, aptTower, campus, civic, stall, stationHall, PLASTER,
} from "./city/geom";
import {
  SignAtlas, signFace, roadText, stopSign, giveWaySign, roundaboutSign, speedSign, nameBlade, districtBoard, directionBoard, placeBoard,
  stopText, giveWayMark, type DirRow,
} from "./city/signs";

export * from "./city/network";

// ---------------- tiles (frustum culling + distance LOD) ----------------
const TILE = 240, NEAR = 210;
let FAR = 470;
class Tiles {
  main = new Map<string, Batch>(); detail = new Map<string, Batch>(); groups: THREE.Group[] = [];
  at(x: number, z: number, detail = false): Batch {
    const m = detail ? this.detail : this.main, k = `${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;
    let b = m.get(k); if (!b) { b = new Batch(); m.set(k, b); } return b;
  }
  /** turn the pending geometry into meshes (one per tile and material) */
  flush(root: THREE.Group, noShadow: string[]) {
    for (const [detail, m] of [[false, this.main], [true, this.detail]] as const) for (const [k, b] of m) {
      if (!Object.keys(b.b).length) continue;
      const [i, j] = k.split(",").map(Number);
      let g = this.groups.find((q) => q.userData.k === k && q.userData.detail === detail);
      if (!g) { g = new THREE.Group(); g.userData = { k, detail, x0: i * TILE, z0: j * TILE }; g.matrixAutoUpdate = false; this.groups.push(g); root.add(g); }
      b.build(g, M, noShadow);
    }
  }
  update(x: number, z: number) {
    for (const g of this.groups) {
      const u = g.userData, dx = Math.max(u.x0 - x, 0, x - (u.x0 + TILE)), dz = Math.max(u.z0 - z, 0, z - (u.z0 + TILE));
      g.visible = Math.hypot(dx, dz) < (u.detail ? NEAR : FAR);
    }
  }
}
/** split [a0, a1] into pieces no longer than `step` */
function* chunks(a0: number, a1: number, step = 60): Generator<[number, number]> {
  for (let a = a0; a < a1 - 0.01; a += step) yield [a, Math.min(a1, a + step)];
}
const P = (axis: 0 | 1, c: number, along: number, across: number): [number, number] => (axis === 0 ? [along, c + across] : [c + across, along]);

export interface Lamp { x: number; z: number; hx: number; hz: number }
export interface World {
  group: THREE.Group; signalLamps: THREE.InstancedMesh; signalHeads: THREE.InstancedMesh;
  paintSignals: (t: number) => void; scenery: THREE.Object3D[];
  update: (x: number, z: number) => void;            // tile visibility (call every frame with the camera position)
  lamps: Lamp[];                                     // street light heads (for night lighting)
  setFar: (m: number) => void;                       // tile draw distance (aerial views / tests)
}

const NO_SHADOW = ["mark", "asphalt", "paving", "glow", "wear", "stain", "grass", "roadtext", "lamp", "pool", "water", "sign"];
const W_ = 0xe9e9e4, Y_ = 0xe2b21c, MK = 0.012, LW = 0.12, MUV = 1.6;

function ensureMaterials(atlas: SignAtlas) {
  const t = atlas.texture();
  M.sign = new THREE.MeshStandardMaterial({ map: t, roughness: 0.45, metalness: 0.0, side: THREE.FrontSide });
  M.roadtext = new THREE.MeshStandardMaterial({ map: t, roughness: 0.6, transparent: true, alphaTest: 0.35, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
  M.lamp = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false, color: 0x8a8a80 });
  M.water = new THREE.MeshStandardMaterial({ color: 0x3f6e86, roughness: 0.08, metalness: 0.6, vertexColors: true });
  const pool = canvasTex(128, 128, (x, w, h) => {
    const g = x.createRadialGradient(w / 2, h / 2, 2, w / 2, h / 2, w / 2); g.addColorStop(0, "rgba(255,214,150,0.55)"); g.addColorStop(0.5, "rgba(255,200,130,0.18)"); g.addColorStop(1, "rgba(255,190,120,0)");
    x.fillStyle = g; x.fillRect(0, 0, w, h);
  }, false, false);
  M.pool = new THREE.MeshBasicMaterial({ map: pool, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
}

// ---------------- world ----------------
export function buildWorld(scene: THREE.Scene): World {
  buildNetwork();
  const group = new THREE.Group(); scene.add(group);
  const T = new Tiles(), atlas = new SignAtlas(), lamps: Lamp[] = [];
  const grid = new Grid(WORLD.x0 - 40, WORLD.z0 - 40, WORLD.x1 + 40, WORLD.z1 + 40);
  ensureMaterials(atlas);
  const roadJ = (r: RoadDef) => junctions.filter((j) => j.kind !== "corner" && (j.ew === r || j.ns === r));
  const other = (j: Junction, r: RoadDef) => (j.ew === r ? j.ns : j.ew);
  const ctrlOf = (j: Junction, r: RoadDef) => (j.type === "signal" ? "signal" : j.type === "roundabout" ? "roundabout" : r.axis === j.prioAxis ? "priority" : j.minor);

  // ---- ground: district cover in 20 m cells, grass beyond the city ----
  const base = new Batch();
  quadXZ(base, "grass", 0xc9d6a8, WORLD.x0 - 700, WORLD.z0 - 700, WORLD.x1 + 700, WORLD.z1 + 700, -0.6, 8);
  base.build(group, M, NO_SHADOW);
  const GROUND: Record<Style, [string, number]> = {
    downtown: ["paving", 0xd6d2ca], bazaar: ["paving", 0xcfc6b8], civic: ["grass", 0xe8eed8], station: ["paving", 0xd8d2c6],
    techpark: ["grass", 0xf4f8ea], industrial: ["paving", 0xaeb0ad], apartments: ["grass", 0xe2e9d2], suburban: ["grass", 0xeef2dc],
    market: ["paving", 0xd2c8b8], park: ["grass", 0xffffff],
  };
  for (let x = WORLD.x0; x < WORLD.x1; x += 20) for (let z = WORLD.z0; z < WORLD.z1; z += 20) {
    const [k, c] = GROUND[districtAt(x + 10, z + 10).style];
    quadXZ(T.at(x + 10, z + 10), k, c, x, z, x + 20, z + 20, -0.02, k === "grass" ? 6 : 4);
  }

  // ---- roads ----
  for (const r of ROAD_DEFS) drawRoad(r);
  for (const j of junctions) drawJunction(j);
  for (const c of ringCorners) drawCorner(c);
  drawLoops();
  for (const j of junctions) for (const a of j.approaches) if (a.lane.idx === a.lane.n - 1) drawApproach(a.lane, j, a.s, a.control);
  drawSigns();
  T.flush(group, NO_SHADOW);

  // ---- buildings & landmarks (after the roads are in the occupancy grid) ----
  const FRONT = makeFront();
  landmarks();
  for (const r of ROAD_DEFS) for (const sgn of [-1, 1] as const) frontage(r, sgn);
  infill();
  scatterTrees();
  T.flush(group, NO_SHADOW);
  atlas.tex.needsUpdate = true;
  group.traverse((o) => { const me = o as THREE.Mesh; if (me.isMesh && (me.material === M.wear || me.material === M.stain || me.material === M.pool || me.material === M.roadtext)) { me.castShadow = me.receiveShadow = false; me.renderOrder = 1; } });

  // ---- traffic signal heads (instanced; lamps recoloured per phase) ----
  const pole = new Batch();
  for (const s of signals) pole.add("metal", new THREE.CylinderGeometry(0.09, 0.11, 4.2, 10), 0x2e3136, s.x, 2.1 + KERB_H, s.z);
  pole.build(group, M);
  const head = new Batch();
  head.add("h", new THREE.BoxGeometry(0.38, 1.08, 0.3), 0x14161a, 0, 0, 0);
  head.add("h", new THREE.BoxGeometry(0.62, 1.32, 0.04), 0x0d0e10, 0, 0, -0.16);
  for (const k of [0, 1, 2]) head.add("h", new THREE.CylinderGeometry(0.15, 0.15, 0.2, 14, 1, true, -1.6, 3.2), 0x14161a, 0, 0.34 - k * 0.34, 0.2, Math.PI / 2);
  const signalHeads = new THREE.InstancedMesh(Batch.geo(head.b.h), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6 }), signals.length);
  const signalLamps = new THREE.InstancedMesh(new THREE.CircleGeometry(0.12, 18), new THREE.MeshBasicMaterial({ toneMapped: false }), signals.length * 3);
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
      const st = signalState(s.jn, s.axis, t);
      if (prev[n] === st) return; prev[n] = st; ch = true;
      for (const k of [0, 1, 2]) signalLamps.setColorAt(n * 3 + k, (k === 0 && st === 0) || (k === 1 && st === 1) || (k === 2 && st === 2) ? ON[k] : OFF[k]);
    });
    if (ch && signalLamps.instanceColor) signalLamps.instanceColor.needsUpdate = true;
  };
  paintSignals(0);
  return { group, signalLamps, signalHeads, paintSignals, scenery: [group], update: (x, z) => T.update(x, z), lamps, setFar: (m) => { FAR = m; } };

  // =====================================================================================================
  function drawRoad(r: RoadDef) {
    const H = halfWidth(r), E = r.median / 2 + r.n * r.w, med = r.median / 2, ax = r.axis, c = r.c;
    const yA = ax === 0 ? 0.0 : 0.001;
    const js = roadJ(r);
    // occupancy: carriageway + footpaths
    for (const [a0, a1] of chunks(r.a0, r.a1, 200)) { const [x0, z0] = P(ax, c, a0, -(H + r.walk + 0.3)), [x1, z1] = P(ax, c, a1, H + r.walk + 0.3); grid.mark(x0, z0, x1, z1); }
    for (const [p0, p1] of roadPieces.get(r.id)!) {
      // asphalt (extend into a roundabout or a ring corner where the piece was cut)
      let e0 = p0, e1 = p1;
      for (const j of js) if (j.type === "roundabout") { const al = ax === 0 ? j.x : j.z; if (Math.abs(al - RB.entry - p1) < 0.5) e1 = al - (RB.ring + RB.width / 2 - 1); if (Math.abs(al + RB.entry - p0) < 0.5) e0 = al + (RB.ring + RB.width / 2 - 1); }
      for (const [a0, a1] of chunks(e0, e1)) {
        const [mx, mz] = P(ax, c, (a0 + a1) / 2, 0);
        quadAx(T.at(mx, mz), "asphalt", 0xffffff, ax, c, a0, a1, -H, H, yA, 9);
      }
      // spans between junction areas (markings, median, furniture)
      const cuts = js.filter((j) => j.type !== "roundabout").map((j) => {
        const al = ax === 0 ? j.x : j.z, o = other(j, r), hC = halfWidth(o), k = ctrlOf(j, r);
        return [al - hC - (k === "signal" ? 6.3 : k === "priority" ? 0.3 : 4.3), al + hC + (k === "signal" ? 6.3 : k === "priority" ? 0.3 : 4.3)];
      }).sort((a, b) => a[0] - b[0]);
      const spans: [number, number][] = []; let a = p0;
      for (const [c0, c1] of cuts) { if (c1 < p0 || c0 > p1) continue; if (c0 > a + 0.5) spans.push([a, Math.min(c0, p1)]); a = Math.max(a, c1); }
      if (p1 > a + 0.5) spans.push([a, p1]);
      for (const [s0, s1] of spans) for (const [a0, a1] of chunks(s0, s1)) {
        const [mx, mz] = P(ax, c, (a0 + a1) / 2, 0), b = T.at(mx, mz), bd = T.at(mx, mz, true);
        const line = (o: number, color: number, w = LW, dash = 0, gap = 0) => {
          if (!dash) { quadAx(b, "mark", color, ax, c, a0, a1, o - w / 2, o + w / 2, MK, MUV); return; }
          for (let q = a0 + 0.5; q < a1 - dash * 0.5; q += dash + gap) quadAx(b, "mark", color, ax, c, q, Math.min(q + dash, a1), o - w / 2, o + w / 2, MK, MUV);
        };
        if (r.median > 0) {
          boxAx(b, "plaster", 0xb5b2aa, ax, c, a0, a1, -med, med, 0, KERB_H + 0.05);
          quadAx(b, "grass", 0xffffff, ax, c, a0, a1, -med + 0.25, med - 0.25, KERB_H + 0.06, 6);
          for (const s of [-1, 1]) line(s * (med + 0.3), W_, 0.15);
        } else if (r.cls === "arterial") { line(-0.18, Y_); line(0.18, Y_); }
        else if (r.cls === "collector") line(0, W_, LW, 3, 5);
        else line(0, W_, 0.1, 1.5, 4.5);
        for (let k = 1; k < r.n; k++) for (const s of [-1, 1]) line(s * (med + k * r.w), W_, LW, 3, 6);
        if (r.park >= 0.4) for (const s of [-1, 1]) line(s * (E + 0.08), W_, 0.15);
        if (r.park >= 2) for (let q = a0 + 3; q < a1 - 3; q += 5.6) for (const s of [-1, 1]) quadAx(bd, "mark", W_, ax, c, q, q + 0.1, s * E, s * H, MK, MUV);
        // tyre wear in each lane (detail)
        for (let q = a0 + rnd() * 10; q < a1 - 18; q += 26 + rnd() * 30) for (let k = 0; k < r.n; k++) for (const s of [-1, 1]) {
          const o = s * laneOffset(r, k), len = 12 + rnd() * 14;
          for (const w of [-0.78, 0.78]) quadAx(bd, "wear", 0xffffff, ax, c, q, Math.min(q + len, a1), o + w - 0.35, o + w + 0.35, 0.004);
        }
      }
      // footpaths with kerbs (gaps at junction mouths on the side the cross road joins)
      for (const sgn of [-1, 1] as const) {
        const mouths = js.filter((j) => j.type !== "roundabout").filter((j) => { const o = other(j, r); return sgn > 0 ? o.a1 > c + 1 : o.a0 < c - 1; })
          .map((j) => { const al = ax === 0 ? j.x : j.z, o = other(j, r); return [al - halfWidth(o) - o.walk, al + halfWidth(o) + o.walk]; }).sort((p, q) => p[0] - q[0]);
        const runs: [number, number][] = []; let s = p0;
        for (const [m0, m1] of mouths) { if (m1 < p0 || m0 > p1) continue; if (m0 > s + 0.3) runs.push([s, Math.min(m0, p1)]); s = Math.max(s, m1); }
        if (p1 > s + 0.3) runs.push([s, p1]);
        for (const [r0, r1] of runs) for (const [a0, a1] of chunks(r0, r1)) {
          const [mx, mz] = P(ax, c, (a0 + a1) / 2, sgn * H), b = T.at(mx, mz);
          boxAx(b, "paving", 0xffffff, ax, c, a0, a1, sgn * (H + 0.22), sgn * (H + r.walk), 0, KERB_H);
          boxAx(b, "plaster", 0xb5b2aa, ax, c, a0, a1, sgn * H, sgn * (H + 0.22), 0, KERB_H + 0.02);
        }
        furniture(r, sgn, runs, H);
      }
    }
  }

  function furniture(r: RoadDef, sgn: 1 | -1, runs: [number, number][], H: number) {
    const ax = r.axis, c = r.c, face = ax === 0 ? (sgn > 0 ? Math.PI : 0) : (sgn > 0 ? -Math.PI / 2 : Math.PI / 2);
    const lightGap = r.cls === "highway" ? 40 : r.cls === "arterial" ? 34 : 38;
    const lightsHere = r.cls !== "residential" || sgn > 0;          // residential: lights on one side only
    const treeGap = r.cls === "residential" ? 15 : r.cls === "collector" ? 19 : 32;
    for (const [r0, r1] of runs) {
      if (r1 - r0 < 14) continue;
      if (lightsHere) for (let a = r0 + 8 + rnd() * 6; a < r1 - 6; a += lightGap) streetLight(r, sgn, a, H, face);
      const dist = districtAt(...P(ax, c, (r0 + r1) / 2, sgn * (H + 6)));
      const palm = dist.style === "techpark" || dist.style === "civic";
      if (dist.style !== "industrial" || rnd() < 0.3) for (let a = r0 + treeGap / 2 + rnd() * 4; a < r1 - 5; a += treeGap * (0.8 + rnd() * 0.4)) {
        const [tx, tz] = P(ax, c, a, sgn * (H + r.walk - 0.9));
        if (inIntersection(tx, tz, 5)) continue;
        tree(T.at(tx, tz), tx, tz, { kind: palm && rnd() < 0.5 ? "palm" : r.cls === "residential" && rnd() < 0.3 ? "tall" : "round" });
        colliders.push({ cx: tx, cz: tz, hx: 0.25, hz: 0.25, h: 3 });
      }
      if (r.cls === "arterial" && r1 - r0 > 90 && rnd() < 0.55) {
        const a = r0 + (r1 - r0) * (0.3 + rnd() * 0.4), [x, z] = P(ax, c, a, sgn * (H + r.walk - 0.95));
        busShelter(T.at(x, z), x, z, face);
        colliders.push({ cx: x, cz: z, hx: ax === 0 ? 2.1 : 0.9, hz: ax === 0 ? 0.9 : 2.1, h: 2.6 });
      }
    }
  }
  function streetLight(r: RoadDef, sgn: 1 | -1, a: number, H: number, face: number) {
    const ax = r.axis, c = r.c, [px, pz] = P(ax, c, a, sgn * (H + 0.6));
    if (inIntersection(px, pz, 4)) return;
    const b = T.at(px, pz), arm = r.cls === "highway" ? 2.6 : 2.0, hgt = r.cls === "highway" ? 10 : r.cls === "residential" ? 7 : 8.5;
    b.add("metal", new THREE.CylinderGeometry(0.07, 0.14, hgt, 8), 0x6a6e74, px, hgt / 2 + KERB_H, pz);
    const [hx, hz] = P(ax, c, a, sgn * (H + 0.6 - arm));
    b.add("metal", BOX, 0x6a6e74, (px + hx) / 2, hgt, (pz + hz) / 2, 0, ax === 0 ? Math.PI / 2 : 0, 0, 0.08, 0.08, arm);
    b.add("metal", new THREE.BoxGeometry(0.7, 0.14, 0.32), 0x3a3d42, hx, hgt - 0.05, hz, 0, face, 0);
    b.add("lamp", new THREE.PlaneGeometry(0.6, 0.24).rotateX(Math.PI / 2), 0xfff1d0, hx, hgt - 0.13, hz, 0, face, 0);
    const [qx, qz] = P(ax, c, a, sgn * (H - arm - 1.2));
    quadXZ(T.at(qx, qz, true), "pool", 0xffffff, qx - 9, qz - 9, qx + 9, qz + 9, 0.02);
    colliders.push({ cx: px, cz: pz, hx: 0.15, hz: 0.15, h: hgt });
    lamps.push({ x: px, z: pz, hx, hz });
  }

  function drawJunction(j: Junction) {
    if (j.kind === "corner") return;
    const b = T.at(j.x, j.z), bd = T.at(j.x, j.z, true);
    if (j.type === "roundabout") { drawRoundabout(j); return; }
    quadXZ(b, "asphalt", 0xd2d2d2, j.x - j.hx, j.z - j.hz, j.x + j.hx, j.z + j.hz, 0.002, 9);
    // corner squares of footpath
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const armX = sx > 0 ? j.arms.E : j.arms.W, armZ = sz > 0 ? j.arms.S : j.arms.N;
      if (!armX || !armZ) continue;
      const wx = j.ns.walk, wz = j.ew.walk;
      boxM(b, "paving", 0xffffff, j.x + sx * (j.hx + wx / 2), 0, j.z + sz * (j.hz + wz / 2), wx, KERB_H, wz);
      // bollards guard the outer corner (building side): at the kerb corner they sat inside the swept area of a tight
      // left turn and inside the autopilot's arc-shaped LiDAR safety corridor (checked map-wide: 0 paths affected here)
      if (j.type === "signal" || j.type === "stop") for (const [ox, oz] of [[j.hx + wx - 0.45, j.hz + wz - 1.2], [j.hx + wx - 1.2, j.hz + wz - 0.45]]) {
        const bx = j.x + sx * ox, bz = j.z + sz * oz;
        bd.add("paint", new THREE.CylinderGeometry(0.09, 0.11, 0.9, 8), 0x1c1c1e, bx, KERB_H + 0.45, bz);
        bd.add("paint", new THREE.CylinderGeometry(0.095, 0.095, 0.16, 8), 0xd9ad1f, bx, KERB_H + 0.62, bz);
        colliders.push({ cx: bx, cz: bz, hx: 0.11, hz: 0.11, h: 0.9 });
      }
    }
    // street name blades on one corner pole (on an existing corner)
    const corner = ([[1, 1], [1, -1], [-1, 1], [-1, -1]] as const).find(([sx, sz]) => (sx > 0 ? j.arms.E : j.arms.W) && (sz > 0 ? j.arms.S : j.arms.N));
    if (corner) {
      // set back towards the building line: a pole right at the kerb corner sits in the swept area of a tight left turn
      // (and inside the autopilot's arc-shaped LiDAR safety corridor), which made cars wait at the corner indefinitely
      const [sx, sz] = corner, px = j.x + sx * (j.hx + j.ns.walk - 0.4), pz = j.z + sz * (j.hz + j.ew.walk - 0.4);
      b.add("metal", CYL, 0x3d4247, px, 1.8 + KERB_H, pz, 0, 0, 0, 0.05, 3.6, 0.05);
      const ew = nameBlade(atlas, j.ew.name), ns = nameBlade(atlas, j.ns.name);
      for (const ry of [0, Math.PI]) signFace(b, ew, px - sx * 1.0, 3.25, pz, ry, 2.0, 0.375, false);
      for (const ry of [Math.PI / 2, -Math.PI / 2]) signFace(b, ns, px, 3.7, pz - sz * 1.0, ry, 2.0, 0.375, false);
      colliders.push({ cx: px, cz: pz, hx: 0.1, hz: 0.1, h: 3.6 });
    }
  }

  function drawRoundabout(j: Junction) {
    const b = T.at(j.x, j.z), bd = T.at(j.x, j.z, true), r0 = RB.ring - RB.width / 2, r1 = RB.ring + RB.width / 2;
    grid.markDisk(j.x, j.z, r1 + 6);
    ringXZ(b, "asphalt", 0xdadada, j.x, j.z, r0 - 0.3, r1 + 0.6, 0, Math.PI * 2, 0.002, 9, 72);
    ringXZ(b, "mark", W_, j.x, j.z, r0 + 0.25, r0 + 0.4, 0, Math.PI * 2, MK + 0.001, MUV, 72);
    for (let k = 0; k < 40; k++) { const t0 = (k / 40) * Math.PI * 2; ringXZ(b, "mark", W_, j.x, j.z, RB.ring - 0.06, RB.ring + 0.06, t0, t0 + 0.07, MK + 0.001, MUV, 3); }
    // island: kerb wall, grass, fountain / pillar, trees
    ringXZ(b, "plaster", 0xb5b2aa, j.x, j.z, RB.island - 0.3, RB.island, 0, Math.PI * 2, KERB_H + 0.25, 0, 48);
    arcWall(b, "plaster", 0xb5b2aa, j.x, j.z, RB.island, 0, Math.PI * 2, 0, KERB_H + 0.25, true, 48);
    ringXZ(b, "grass", 0xffffff, j.x, j.z, 0, RB.island - 0.3, 0, Math.PI * 2, KERB_H + 0.24, 6, 48);
    if (j.name.startsWith("Lotus")) {
      b.add("plaster", CYL, 0xe8e2d4, j.x, 0.6, j.z, 0, 0, 0, 5.5, 1.0, 5.5);
      b.add("water", CYL, 0x5d8fa8, j.x, 1.12, j.z, 0, 0, 0, 5.0, 0.06, 5.0);
      for (let k = 0; k < 8; k++) { const a = (k / 8) * Math.PI * 2; b.add("paint", new THREE.SphereGeometry(1, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2), 0xf1a7c0, j.x + Math.cos(a) * 1.4, 1.1, j.z + Math.sin(a) * 1.4, 0, a, 0.7, 1.4, 0.9, 0.6); }
      b.add("plaster", CYL, 0xf3efe6, j.x, 3, j.z, 0, 0, 0, 0.35, 4, 0.35);
    } else {
      b.add("plaster", BOX, 0xd8cfbf, j.x, 1.2, j.z, 0, 0, 0, 3, 2.4, 3);
      b.add("plaster", CYL, 0xe8e2d4, j.x, 6, j.z, 0, 0, 0, 0.7, 8, 0.7);
      for (let k = 0; k < 5; k++) { const a = (k / 5) * 6.28 + 0.3; tree(b, j.x + Math.cos(a) * 7.5, j.z + Math.sin(a) * 7.5, { pit: false, scale: 0.9 }); }
    }
    colliders.push({ cx: j.x, cz: j.z, hx: RB.island * 0.8, hz: RB.island * 0.8, h: 1.2 });
    // outer footpath sectors between the arms
    const arms: [boolean, number][] = [[j.arms.E, 0], [j.arms.N, Math.PI / 2], [j.arms.W, Math.PI], [j.arms.S, -Math.PI / 2]];
    const fr0 = r1 + 0.6, fr1 = fr0 + 3;
    for (let k = 0; k < 4; k++) {
      const a0 = arms[k][1], a1 = a0 + Math.PI / 2;
      const hw = (rd: RoadDef) => Math.asin(Math.min(0.95, (halfWidth(rd) + rd.walk) / fr0));
      const s0 = a0 + (arms[k][0] ? hw(k % 2 === 0 ? j.ew : j.ns) : 0), s1 = a1 - (arms[(k + 1) % 4][0] ? hw((k + 1) % 2 === 0 ? j.ew : j.ns) : 0);
      if (s1 <= s0) continue;
      ringXZ(b, "plaster", 0xb5b2aa, j.x, j.z, fr0, fr0 + 0.22, s0, s1, KERB_H + 0.02, 0, 16);
      ringXZ(b, "paving", 0xffffff, j.x, j.z, fr0 + 0.22, fr1, s0, s1, KERB_H, 4, 16);
      arcWall(b, "plaster", 0xb5b2aa, j.x, j.z, fr0, s0, s1, 0, KERB_H + 0.02, false, 16);
      const am = (s0 + s1) / 2, lx = j.x + (fr0 + 0.6) * Math.cos(am), lz = j.z - (fr0 + 0.6) * Math.sin(am);
      bd.add("metal", new THREE.CylinderGeometry(0.07, 0.14, 8.5, 8), 0x6a6e74, lx, 4.25 + KERB_H, lz);
      b.add("lamp", new THREE.PlaneGeometry(0.6, 0.24).rotateX(Math.PI / 2), 0xfff1d0, lx - 1.5 * Math.cos(am), 8.4, lz + 1.5 * Math.sin(am));
      lamps.push({ x: lx, z: lz, hx: lx - 1.5 * Math.cos(am), hz: lz + 1.5 * Math.sin(am) }); colliders.push({ cx: lx, cz: lz, hx: 0.15, hz: 0.15, h: 8.5 });
    }
  }

  function drawCorner(c: { cx: number; cz: number; qx: number; qz: number; H: number }) {
    const R = RING_CORNER_R, H = c.H, mid = Math.atan2(-c.qz, c.qx), t0 = mid - Math.PI / 4, t1 = mid + Math.PI / 4;
    const mx = c.cx + R * Math.cos(mid), mz = c.cz - R * Math.sin(mid), b = T.at(mx, mz), med = 2;
    for (let k = 0; k <= 12; k++) { const t = t0 + ((t1 - t0) * k) / 12; grid.markDisk(c.cx + R * Math.cos(t), c.cz - R * Math.sin(t), H + 4); }
    ringXZ(b, "asphalt", 0xffffff, c.cx, c.cz, R - H, R + H, t0, t1, 0.0, 9, 32);
    ringXZ(b, "plaster", 0xb5b2aa, c.cx, c.cz, R - med, R + med, t0, t1, KERB_H + 0.05, 0, 32);
    ringXZ(b, "grass", 0xffffff, c.cx, c.cz, R - med + 0.25, R + med - 0.25, t0, t1, KERB_H + 0.06, 6, 32);
    arcWall(b, "plaster", 0xb5b2aa, c.cx, c.cz, R - med, t0, t1, 0, KERB_H + 0.05, false, 32); arcWall(b, "plaster", 0xb5b2aa, c.cx, c.cz, R + med, t0, t1, 0, KERB_H + 0.05, true, 32);
    for (const rr of [R - med - 3.75, R + med + 3.75]) for (let dd = 1; dd < (Math.PI / 2) * rr - 3; dd += 9) ringXZ(b, "mark", W_, c.cx, c.cz, rr - LW / 2, rr + LW / 2, t0 + dd / rr, t0 + (dd + 3) / rr, MK, MUV, 4);
    for (const [rA, rB] of [[R - H - 3, R - H], [R + H, R + H + 3]]) {
      ringXZ(b, "paving", 0xffffff, c.cx, c.cz, rA, rB, t0, t1, KERB_H, 4, 32);
      arcWall(b, "plaster", 0xb5b2aa, c.cx, c.cz, rA === R - H - 3 ? rB : rA, t0, t1, 0, KERB_H, rA !== R - H - 3, 32);
    }
  }

  function drawLoops() {
    // central grid loops: 180-degree curves (centre radius CURVE_R) beyond both ends of Harbour Av. and Marina Av.
    for (const sx of [1, -1]) {
      const cx = sx * EXT, cz = CURVE_CZ, t0 = sx > 0 ? -Math.PI / 2 : Math.PI / 2, t1 = t0 + Math.PI, R = CURVE_R;
      const b = T.at(cx + sx * 30, cz);
      grid.markDisk(cx + sx * 1, cz, R + HALF + WALK + 1);
      ringXZ(b, "asphalt", 0xffffff, cx, cz, R - HALF, R + HALF, t0, t1, 0.0, 9, 96);
      ringXZ(b, "mark", Y_, cx, cz, R - 0.24, R - 0.12, t0, t1, MK, MUV, 96); ringXZ(b, "mark", Y_, cx, cz, R + 0.12, R + 0.24, t0, t1, MK, MUV, 96);
      ringXZ(b, "mark", W_, cx, cz, R - HALF + 0.43, R - HALF + 0.58, t0, t1, MK, MUV, 96); ringXZ(b, "mark", W_, cx, cz, R + HALF - 0.58, R + HALF - 0.43, t0, t1, MK, MUV, 96);
      for (const rr of [R - 3.5, R + 3.5]) for (let dd = 1; dd < Math.PI * rr - 3; dd += 9) ringXZ(b, "mark", W_, cx, cz, rr - LW / 2, rr + LW / 2, t0 + dd / rr, t0 + (dd + 3) / rr, MK, MUV, 4);
      const kIn = R - HALF, kOut = R + HALF;
      ringXZ(b, "plaster", 0xb5b2aa, cx, cz, kIn - 0.22, kIn, t0, t1, KERB_H + 0.02, 0, 96); arcWall(b, "plaster", 0xb5b2aa, cx, cz, kIn, t0, t1, 0, KERB_H + 0.02, true, 96);
      ringXZ(b, "plaster", 0xb5b2aa, cx, cz, kOut, kOut + 0.22, t0, t1, KERB_H + 0.02, 0, 96); arcWall(b, "plaster", 0xb5b2aa, cx, cz, kOut, t0, t1, 0, KERB_H + 0.02, false, 96);
      ringXZ(b, "paving", 0xffffff, cx, cz, kIn - WALK, kIn - 0.22, t0, t1, KERB_H, 4, 96);
      ringXZ(b, "paving", 0xffffff, cx, cz, kOut + 0.22, kOut + WALK, t0, t1, KERB_H, 4, 96);
      ringXZ(b, "grass", 0xffffff, cx, cz, 0, kIn - WALK, t0, t1, KERB_H - 0.01, 6, 48);
      for (let dd = 10; dd < Math.PI * (kOut + 2); dd += 26) {
        const t = t0 + dd / (kOut + 2), tx = cx + (kOut + WALK - 1.0) * Math.cos(t), tz = cz - (kOut + WALK - 1.0) * Math.sin(t);
        tree(b, tx, tz); colliders.push({ cx: tx, cz: tz, hx: 0.25, hz: 0.25, h: 3 });
      }
      for (let dd = 6; dd < Math.PI * (kIn - 2); dd += 30) {
        const t = t0 + dd / (kIn - 2), px = cx + (kIn - 0.6) * Math.cos(t), pz = cz - (kIn - 0.6) * Math.sin(t);
        b.add("metal", new THREE.CylinderGeometry(0.07, 0.13, 8, 8), 0x6a6e74, px, 4 + KERB_H, pz); colliders.push({ cx: px, cz: pz, hx: 0.15, hz: 0.15, h: 8 });
        const hx = cx + (kIn + 1.4) * Math.cos(t), hz = cz - (kIn + 1.4) * Math.sin(t);
        b.add("lamp", new THREE.PlaneGeometry(0.6, 0.24).rotateX(Math.PI / 2), 0xfff1d0, hx, 7.9, hz); lamps.push({ x: px, z: pz, hx, hz });
      }
      for (let k = 0; k < 9; k++) { const t = t0 + 0.2 + rnd() * (Math.PI - 0.4), r = 8 + rnd() * 34; tree(b, cx + r * Math.cos(t), cz - r * Math.sin(t)); }
    }
  }

  /** stop line / zebra / give-way marks, road text, sign posts and lane arrows for one approach direction */
  function drawApproach(l: Lane, j: Junction, s: number, ctrl: string) {
    const r = l.rd, ax = r.axis, c = r.c, dir = l.dir, side = ax === 0 ? -dir : dir, med = r.median / 2, E = med + r.n * r.w, H = halfWidth(r);
    const al = dir > 0 ? l.a0 + s : l.a1 - s;
    const [mx, mz] = P(ax, c, al, side * E / 2), b = T.at(mx, mz);
    const across = (o0: number, o1: number, a0: number, a1: number, w = 0) => quadAx(b, "mark", W_, ax, c, Math.min(a0, a1), Math.max(a0, a1), o0, o1, MK + w, MUV);
    const core = Math.abs(j.x) <= 120 && Math.abs(j.z) <= 120;
    if (ctrl === "signal" || ctrl === "stop") across(side * (med + 0.15), side * (E - 0.15), al - 0.25, al + 0.25);
    if (ctrl === "signal" || core) for (let k = -E + 0.6; k < E - 0.5; k += 1.0) across(k, k + 0.5, al + dir * 1.3, al + dir * 4.8);
    if (ctrl === "give_way" || ctrl === "roundabout")
      for (const back of [0, 0.6]) for (let k = med + 0.2; k < E - 0.3; k += 1.0) across(side * k, side * (k + 0.55), al - dir * back - 0.15, al - dir * back + 0.15);
    const hd = l.heading;
    for (let k = 0; k < r.n; k++) {
      const o = side * laneOffset(r, k);
      if (ctrl === "stop") { const [x, z] = P(ax, c, al - dir * 4.5, o); roadText(b, stopText(atlas), x, z, hd, Math.min(2.6, r.w * 0.8), 1.5); }
      if (ctrl === "give_way" || ctrl === "roundabout") { const [x, z] = P(ax, c, al - dir * 6.5, o); roadText(b, giveWayMark(atlas), x, z, hd, 1.4, 2.6); }
      if (r.n > 1 && ctrl !== "priority" && s > 40) {
        const [x, z] = P(ax, c, al - dir * 18, o);
        const arrow = new THREE.Shape([[0, -0.09], [3.4, -0.09], [3.4, -0.32], [4.8, 0], [3.4, 0.32], [3.4, 0.09], [0, 0.09]].map(([u, v]) => new THREE.Vector2(u, v)));
        const g = new THREE.ShapeGeometry(arrow); g.rotateX(-Math.PI / 2); b.add("mark", g, W_, x - Math.cos(hd) * 2.4, MK, z + Math.sin(hd) * 2.4, 0, hd, 0);
        if (k === r.n - 1 || k === 0) {                                    // turn arrow branch (left on the kerb lane, right on the inner)
          const tg = new THREE.ShapeGeometry(new THREE.Shape([[0, -0.09], [1.0, -0.09], [1.0, -0.3], [1.7, 0], [1.0, 0.3], [1.0, 0.09], [0, 0.09]].map(([u, v]) => new THREE.Vector2(u, v))));
          tg.rotateX(-Math.PI / 2); const t = k === r.n - 1 ? 1 : -1;
          b.add("mark", tg, W_, x - Math.cos(hd) * 0.6, MK, z + Math.sin(hd) * 0.6, 0, hd + t * Math.PI / 2, 0);
        }
      }
    }
    // sign post on the left kerb
    const [px, pz] = P(ax, c, al - dir * 1.0, side * (H + 0.55)), ry = hd - Math.PI / 2;
    const uv = ctrl === "stop" ? stopSign(atlas) : ctrl === "give_way" ? giveWaySign(atlas) : ctrl === "roundabout" ? roundaboutSign(atlas) : null;
    if (uv) {
      b.add("metal", CYL, 0x8a8f96, px, 1.3 + KERB_H, pz, 0, 0, 0, 0.04, 2.6, 0.04);
      signFace(b, uv, px - Math.sin(ry) * 0.05, 2.45, pz - Math.cos(ry) * 0.05, ry, 0.75, ctrl === "give_way" ? 0.66 : 0.75);
      colliders.push({ cx: px, cz: pz, hx: 0.06, hz: 0.06, h: 2.8 });
    }
    // direction board ~80 m before signals and roundabouts
    if ((ctrl === "signal" || ctrl === "roundabout") && s > 110) {
      const f = new THREE.Vector2(Math.cos(hd), -Math.sin(hd)), left = new THREE.Vector2(f.y, -f.x);
      const rows: DirRow[] = [], seen = new Set<string>();
      const here = districtAt(j.x, j.z).name;
      for (const [dirName, g, arm] of [["left", left, armOf(left)], ["up", f, armOf(f)], ["right", left.clone().negate(), armOf(left.clone().negate())]] as const) {
        if (!j.arms[arm]) continue;
        let name = "";
        for (const dd of [320, 600, 900]) { const dn = districtAt(j.x + g.x * dd, j.z + g.y * dd).name; if (dn !== here || dd === 900) { name = dn; break; } }
        if (seen.has(name)) name = (arm === "E" || arm === "W" ? j.ew.name : j.ns.name);
        seen.add(name); rows.push({ dir: dirName, text: name });
      }
      if (rows.length) {
        const uvB = directionBoard(atlas, JSON.stringify(rows), rows, r.cls === "highway"), wB = 3.6, hB = (wB * (40 + rows.length * 68)) / 384;
        // Shift slightly clear of nearby street-light poles so no post slices through the board
        let boardAlong = al - dir * 80;
        const sideOff = side * (H + Math.min(r.walk, 3) * 0.65);
        for (let tries = 0; tries < 3; tries++) {
          const [tx, tz] = P(ax, c, boardAlong, sideOff);
          if (!lamps.some((lp) => Math.hypot(lp.x - tx, lp.z - tz) < 3.6)) break;
          boardAlong -= dir * 5.0;
        }
        const [bx, bz] = P(ax, c, boardAlong, sideOff), bb = T.at(bx, bz);
        for (const k of [-1, 1]) { const ox = Math.cos(ry) * k * wB * 0.4, oz = -Math.sin(ry) * k * wB * 0.4; bb.add("metal", CYL, 0x8a8f96, bx + ox, (2.2 + hB) / 2, bz + oz, 0, 0, 0, 0.06, 2.2 + hB, 0.06); colliders.push({ cx: bx + ox, cz: bz + oz, hx: 0.07, hz: 0.07, h: 3 }); }
        signFace(bb, uvB, bx + Math.sin(ry) * 0.08, 2.2 + hB / 2, bz + Math.cos(ry) * 0.08, ry, wB, hB);
      }
    }
  }
  function armOf(g: THREE.Vector2): "E" | "W" | "N" | "S" { return Math.abs(g.x) > 0.5 ? (g.x > 0 ? "E" : "W") : g.y > 0 ? "S" : "N"; }

  function drawSigns() {
    const TAG: Record<Style, string> = { downtown: "Business district", bazaar: "Heritage market streets", civic: "Hospital · Civic offices", station: "Railway station",
      techpark: "IT corridor", industrial: "Logistics & factories", apartments: "Residential area · drive slow", suburban: "Residential area · 30 km/h",
      market: "Shopping street", park: "Lake & gardens" };
    for (const r of ROAD_DEFS) {
      const H = halfWidth(r);
      for (const dir of [1, -1] as const) {
        const side = r.axis === 0 ? -dir : dir, hd = r.axis === 0 ? (dir > 0 ? 0 : Math.PI) : (dir > 0 ? -Math.PI / 2 : Math.PI / 2), ry = hd - Math.PI / 2;
        // speed limit after each piece start, then every ~450 m
        for (const [p0, p1] of roadPieces.get(r.id)!) {
          for (let d = 45; d < p1 - p0 - 30; d += 450) {
            const al = dir > 0 ? p0 + d : p1 - d, [x, z] = P(r.axis, r.c, al, side * (H + 0.55));
            if (inIntersection(x, z, 6)) continue;
            const b = T.at(x, z); b.add("metal", CYL, 0x8a8f96, x, 1.3 + KERB_H, z, 0, 0, 0, 0.04, 2.6, 0.04);
            signFace(b, speedSign(atlas, r.kmh), x - Math.sin(ry) * 0.05, 2.45, z - Math.cos(ry) * 0.05, ry, 0.7, 0.7); colliders.push({ cx: x, cz: z, hx: 0.06, hz: 0.06, h: 2.8 });
          }
        }
        // district welcome boards where the road enters a new district
        if (r.cls === "residential") continue;
        let prevName = "";
        for (let q = 0; q <= r.a1 - r.a0; q += 20) {
          const al = dir > 0 ? r.a0 + q : r.a1 - q, [x, z] = P(r.axis, r.c, al, 0), dist = districtAt(x, z);
          if (prevName && dist.name !== prevName) {
            const bal = al + dir * 15, [bx, bz] = P(r.axis, r.c, bal, side * (H + Math.min(r.walk, 3) * 0.6));
            if (!inIntersection(bx, bz, 25)) {
              const b = T.at(bx, bz), uv = districtBoard(atlas, dist.name, TAG[dist.style]);
              for (const k of [-1, 1]) { const ox = Math.cos(ry) * k * 1.2, oz = -Math.sin(ry) * k * 1.2; b.add("metal", CYL, 0x8a8f96, bx + ox, 1.9, bz + oz, 0, 0, 0, 0.07, 3.8, 0.07); colliders.push({ cx: bx + ox, cz: bz + oz, hx: 0.08, hz: 0.08, h: 3.8 }); }
              signFace(b, uv, bx - Math.sin(ry) * 0.08, 3.2, bz - Math.cos(ry) * 0.08, ry, 3.2, 1.6);
            }
          }
          prevName = dist.name;
        }
      }
    }
  }

  // ---------------- buildings ----------------
  function landmarks() {
    const at = (name: string) => PLACES.find((p) => p.name === name)!;
    const reserve = (x: number, z: number, w: number, d: number) => { if (!grid.free(x - w / 2, z - d / 2, x + w / 2, z + d / 2)) return false; grid.mark(x - w / 2 - 2, z - d / 2 - 2, x + w / 2 + 2, z + d / 2 + 2, 2); return true; };
    const sign = (x: number, z: number, ry: number, name: string, color: string) => { const b = T.at(x, z); for (const k of [-1, 1]) b.add("metal", CYL, 0x8a8f96, x + Math.cos(ry) * k * 1.4, 1.6, z - Math.sin(ry) * k * 1.4, 0, 0, 0, 0.06, 3.2, 0.06); signFace(b, placeBoard(atlas, name, color), x, 3.0, z, ry, 3.4, 0.85); };
    // railway station: hall facing Station Road (north)
    { const p = at("Central Railway Station"); if (reserve(p.x, p.z + 8, 90, 40)) { stationHall(T.at(p.x, p.z), p.x, p.z + 8, 80, 22, Math.PI, colliders); sign(p.x - 30, p.z - 14, Math.PI, "Central Railway Station", "#7b1e1e"); } }
    { const p = at("City Hospital"); if (reserve(p.x, p.z, 70, 60)) { civic(T.at(p.x, p.z), p.x, p.z, 60, 34, -Math.PI / 2, colliders); sign(p.x - 32, p.z + 24, -Math.PI / 2, "City Hospital", "#b71c1c"); } }
    { const p = at("Municipal Corporation"); if (reserve(p.x, p.z, 70, 60)) { civic(T.at(p.x, p.z), p.x, p.z, 56, 30, -Math.PI / 2, colliders, true); sign(p.x - 32, p.z - 24, -Math.PI / 2, "Municipal Corporation", "#1d4e89"); } }
    { const p = at("Marina Tower"); if (reserve(p.x, p.z, 40, 40)) tower(T.at(p.x, p.z), p.x, p.z, 34, 34, 0, colliders); }
    { const p = at("Temple Square"); if (reserve(p.x, p.z, 46, 46)) temple(p.x, p.z); }
    { const p = at("Banyan Lake"); lake(p.x, p.z, 95, 60); }
    { const p = at("Infinity IT Campus"); if (reserve(p.x, p.z, 90, 60)) { campus(T.at(p.x, p.z), p.x, p.z, 80, 30, Math.PI, colliders); sign(p.x - 44, p.z - 34, Math.PI, "Infinity IT Campus", "#0d47a1"); } }
    { const p = at("Eastgate Logistics Hub"); if (reserve(p.x, p.z, 120, 70)) { warehouse(T.at(p.x, p.z), p.x, p.z, 110, 46, Math.PI, colliders); sign(p.x - 60, p.z - 40, Math.PI, "Eastgate Logistics Hub", "#37474f"); } }
    { const p = at("Sunrise School"); if (reserve(p.x, p.z, 70, 50)) { civic(T.at(p.x, p.z), p.x, p.z, 58, 22, Math.PI, colliders); sign(p.x - 34, p.z - 26, Math.PI, "Sunrise School", "#2e7d32"); } }
    { const p = at("Green Meadows Club"); if (reserve(p.x, p.z, 60, 50)) { civic(T.at(p.x, p.z), p.x, p.z, 40, 20, 0, colliders); sign(p.x - 30, p.z + 26, 0, "Green Meadows Club", "#2e7d32"); } }
  }
  function temple(x: number, z: number) {
    const b = T.at(x, z), f = new Frame(b, x, z, Math.PI);
    f.box("plaster", 0xd9cfb8, 0, 0, 0, 40, 0.6, 40);
    for (let k = 0; k < 6; k++) { const w = 14 - k * 1.9, h = 3.2; f.box("plaster", [0xd4a373, 0xe9c46a, 0xf4a261, 0xe76f51, 0x2a9d8f, 0xe9c46a][k], 0, 0.6 + k * h, 8, w, h, w * 0.6); }
    f.box("paint", 0xd4af37, 0, 0.6 + 6 * 3.2, 8, 1.2, 2.4, 1.2);
    f.box("plaster", 0xece4d2, 0, 0.6, -6, 16, 7, 14); f.put("plaster", new THREE.SphereGeometry(1, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2), 0xd4af37, 0, 7.6, -6, 4, 4, 4);
    for (const s of [-1, 1]) for (let k = 0; k < 4; k++) f.put("plaster", CYL, 0xf4efe4, s * 8, 3.5, -12 + k * 4, 0.4, 7, 0.4);
    colliders.push({ cx: x, cz: z, hx: 20, hz: 20, h: 22 });
  }
  function lake(x: number, z: number, rx: number, rz: number) {
    const b = T.at(x, z), g = new THREE.CircleGeometry(1, 48); g.rotateX(-Math.PI / 2);
    grid.mark(x - rx - 6, z - rz - 6, x + rx + 6, z + rz + 6, 2);
    b.add("paving", g, 0xbfb8a8, x, 0.005, z, 0, 0, 0, rx + 3.5, 1, rz + 3.5);
    b.add("water", g, 0x6b9cb5, x, 0.02, z, 0, 0, 0, rx, 1, rz);
    for (let k = 0; k < 60; k++) { const a = (k / 60) * Math.PI * 2, tx = x + Math.cos(a) * (rx + 7 + rnd() * 4), tz = z + Math.sin(a) * (rz + 7 + rnd() * 4); tree(T.at(tx, tz), tx, tz, { pit: false, kind: k % 5 === 0 ? "palm" : "round" }); }
    for (let k = 0; k < 12; k++) { const a = (k / 12) * Math.PI * 2 + 0.1; bench(T.at(x, z, true), x + Math.cos(a) * (rx + 4.5), z + Math.sin(a) * (rz + 4.5), -a + Math.PI / 2); }
    colliders.push({ cx: x, cz: z, hx: rx * 0.7, hz: rz * 0.7, h: 0.1 });
  }

  /** buildings facing a road, along one side, by district style */
  function frontage(r: RoadDef, sgn: 1 | -1) {
    const H = halfWidth(r), ax = r.axis, c = r.c;
    const ang = ax === 0 ? (sgn > 0 ? Math.PI : 0) : (sgn > 0 ? -Math.PI / 2 : Math.PI / 2);
    const o0 = H + r.walk + 2.4;           // clear of the road cells (2 m grid)
    let a = r.a0 + 2;
    while (a < r.a1 - 6) {
      const [px, pz] = P(ax, c, a + 6, sgn * (o0 + 8)), dist = districtAt(px, pz), st = dist.style;
      const spec = FRONT[st];
      const w = spec.w[0] + rnd() * (spec.w[1] - spec.w[0]), dd = spec.d[0] + rnd() * (spec.d[1] - spec.d[0]);
      if (rnd() < spec.gap) { a += 3 + rnd() * 6; continue; }
      const [x0, z0] = P(ax, c, a, sgn * o0), [x1, z1] = P(ax, c, a + w, sgn * (o0 + dd));
      if (!grid.free(x0, z0, x1, z1) || districtAt(...P(ax, c, a + w / 2, sgn * (o0 + dd / 2))).style !== st) { a += 4; continue; }
      grid.mark(x0, z0, x1, z1, 2);
      const [cx, cz] = P(ax, c, a + w / 2, sgn * (o0 + dd / 2));
      spec.place(cx, cz, w, dd, ang);
      a += w + spec.space;
    }
  }
  function infill() {
    for (const d of DISTRICTS) {
      const spec = FRONT[d.style], step = spec.fill;
      for (let x = d.x0 + step / 2; x < d.x1; x += step) for (let z = d.z0 + step / 2; z < d.z1; z += step) {
        if (districtAt(x, z) !== d) continue;
        const jx = x + (rnd() - 0.5) * step * 0.3, jz = z + (rnd() - 0.5) * step * 0.3;
        const w = spec.w[0] + rnd() * (spec.w[1] - spec.w[0]), dd = spec.d[0] + rnd() * (spec.d[1] - spec.d[0]);
        const ang = [0, Math.PI / 2, Math.PI, -Math.PI / 2][Math.floor(rnd() * 4)], rot = Math.abs(Math.sin(ang)) > 0.5;
        const hw = (rot ? dd : w) / 2, hd = (rot ? w : dd) / 2;
        if (grid.free(jx - hw - 2, jz - hd - 2, jx + hw + 2, jz + hd + 2)) { grid.mark(jx - hw, jz - hd, jx + hw, jz + hd, 2); spec.inner(jx, jz, w, dd, ang); }
        else if (spec.trees && grid.at(jx, jz) === 0) { tree(T.at(jx, jz), jx, jz, { pit: false, kind: rnd() < 0.2 ? "tall" : "round" }); grid.mark(jx - 1, jz - 1, jx + 1, jz + 1, 2); }
      }
    }
  }
  function scatterTrees() {
    const DENS: Partial<Record<Style, number>> = { park: 1 / 220, suburban: 1 / 500, apartments: 1 / 450, techpark: 1 / 420, civic: 1 / 600, industrial: 1 / 2500 };
    for (const d of DISTRICTS) {
      const k = DENS[d.style]; if (!k) continue;
      const n = Math.round((d.x1 - d.x0) * (d.z1 - d.z0) * k);
      for (let q = 0; q < n; q++) {
        const x = d.x0 + rnd() * (d.x1 - d.x0), z = d.z0 + rnd() * (d.z1 - d.z0);
        if (districtAt(x, z) !== d || !grid.free(x - 1.5, z - 1.5, x + 1.5, z + 1.5)) continue;
        grid.mark(x - 1, z - 1, x + 1, z + 1, 2);
        tree(T.at(x, z), x, z, { pit: false, kind: d.style === "park" && rnd() < 0.3 ? "tall" : d.style === "techpark" && rnd() < 0.4 ? "palm" : "round", scale: 0.85 + rnd() * 0.4 });
      }
    }
  }
  type Placer = (cx: number, cz: number, w: number, d: number, ang: number) => void;
  interface Spec { w: [number, number]; d: [number, number]; gap: number; space: number; fill: number; trees: boolean; place: Placer; inner: Placer }
  function makeFront(): Record<Style, Spec> { return {
    downtown: { w: [26, 40], d: [26, 36], gap: 0.12, space: 4, fill: 46, trees: false,
      place: (x, z, w, d, a) => rnd() < 0.85 ? tower(T.at(x, z), x, z, w - 2, d - 4, a, colliders) : plaza(x, z, w, d),
      inner: (x, z, w, d, a) => rnd() < 0.7 ? tower(T.at(x, z), x, z, w - 2, d - 4, a, colliders) : plaza(x, z, w, d) },
    bazaar: { w: [6, 14], d: [12, 20], gap: 0.08, space: 0.3, fill: 22, trees: false,
      place: (x, z, w, d, a) => building(T.at(x, z), x, z, w - 0.3, d, a, colliders),
      inner: (x, z, w, d, a) => building(T.at(x, z), x, z, w - 0.3, d, a, colliders, { shops: false }) },
    station: { w: [8, 16], d: [14, 22], gap: 0.1, space: 0.5, fill: 30, trees: true,
      place: (x, z, w, d, a) => building(T.at(x, z), x, z, w - 0.3, d, a, colliders, { style: rnd() < 0.5 ? "arched" : "brick" }),
      inner: (x, z, w, d, a) => building(T.at(x, z), x, z, w - 0.3, d, a, colliders, { shops: false }) },
    civic: { w: [36, 56], d: [34, 46], gap: 0.2, space: 6, fill: 60, trees: true,
      place: (x, z, w, d, a) => { lawn(x, z, w, d); civic(T.at(x, z), ...shift(x, z, a, -d * 0.15), w - 8, d * 0.5, a, colliders); },
      inner: (x, z, w, d, a) => rnd() < 0.5 ? civic(T.at(x, z), x, z, w - 8, d * 0.5, a, colliders) : lawn(x, z, w, d, true) },
    techpark: { w: [52, 80], d: [48, 66], gap: 0.12, space: 10, fill: 75, trees: true,
      place: (x, z, w, d, a) => { lawn(x, z, w, d); campus(T.at(x, z), ...shift(x, z, a, -d * 0.18), w * 0.72, d * 0.45, a, colliders); parkingLot(...shift(x, z, a, d * 0.33), w * 0.8, d * 0.24, a); },
      inner: (x, z, w, d, a) => rnd() < 0.55 ? campus(T.at(x, z), x, z, w * 0.7, d * 0.5, a, colliders) : rnd() < 0.5 ? parkingLot(x, z, w * 0.9, d * 0.6, a) : lawn(x, z, w, d, true) },
    industrial: { w: [36, 70], d: [40, 64], gap: 0.12, space: 8, fill: 70, trees: false,
      place: (x, z, w, d, a) => yard(x, z, w, d, a),
      inner: (x, z, w, d, a) => { const k = rnd(); if (k < 0.55) yard(x, z, w, d, a); else if (k < 0.8) containers(T.at(x, z), x, z, 3, Math.max(3, Math.floor(w / 6)), a, colliders); else { tank(T.at(x, z), x - 8, z, 5, colliders); tank(T.at(x, z), x + 8, z, 5, colliders); if (rnd() < 0.4) chimney(T.at(x, z), x, z + 12, colliders); } } },
    apartments: { w: [42, 60], d: [42, 56], gap: 0.15, space: 6, fill: 62, trees: true,
      place: (x, z, w, d, a) => society(x, z, w, d, a), inner: (x, z, w, d, a) => society(x, z, w, d, a) },
    suburban: { w: [10, 14], d: [18, 24], gap: 0.1, space: 0.4, fill: 24, trees: true,
      place: (x, z, w, d, a) => house(T.at(x, z), x, z, w, d, a, colliders), inner: (x, z, w, d, a) => house(T.at(x, z), x, z, w, d, a, colliders) },
    market: { w: [6, 10], d: [12, 16], gap: 0.1, space: 0.3, fill: 40, trees: true,
      place: (x, z, w, d, a) => { building(T.at(x, z), ...shift(x, z, a, -2), w - 0.3, d - 4, a, colliders, { floors: rnd() < 0.5 ? 0 : 1, style: rnd() < 0.5 ? "plaster" : "flat" }); if (rnd() < 0.5) stall(T.at(x, z), ...shift(x, z, a, d / 2 - 1.4), a, colliders); },
      inner: (x, z, _w, _d, a) => rnd() < 0.5 ? parkingLot(x, z, 30, 24, a) : (stall(T.at(x, z), x, z, a, colliders), stall(T.at(x, z), x + 4, z, a, colliders)) },
    park: { w: [20, 30], d: [20, 30], gap: 0.3, space: 8, fill: 18, trees: true,
      place: (x, z) => { for (let k = 0; k < 3; k++) tree(T.at(x, z), x + (rnd() - 0.5) * 14, z + (rnd() - 0.5) * 14, { pit: false, kind: rnd() < 0.3 ? "tall" : "round" }); },
      inner: (x, z, _w, _d, a) => { if (rnd() < 0.15) bench(T.at(x, z, true), x, z, a); else for (let k = 0; k < 2; k++) tree(T.at(x, z), x + (rnd() - 0.5) * 10, z + (rnd() - 0.5) * 10, { pit: false, kind: rnd() < 0.3 ? "tall" : "round" }); } },
  }; }
  function shift(x: number, z: number, ang: number, dz: number): [number, number] { return [x + Math.sin(ang) * dz, z + Math.cos(ang) * dz]; }
  function plaza(x: number, z: number, w: number, d: number) {
    const b = T.at(x, z); quadXZ(b, "paving", 0xe4ddd0, x - w / 2, z - d / 2, x + w / 2, z + d / 2, 0.01, 3);
    for (let k = 0; k < 4; k++) tree(b, x + (k % 2 ? 1 : -1) * w * 0.3, z + (k < 2 ? 1 : -1) * d * 0.3, { kind: "round" });
    bench(T.at(x, z, true), x, z, 0); bench(T.at(x, z, true), x, z + 3, Math.PI);
  }
  function lawn(x: number, z: number, w: number, d: number, trees = false) {
    const b = T.at(x, z); quadXZ(b, "grass", 0xd8e8b8, x - w / 2, z - d / 2, x + w / 2, z + d / 2, 0.008, 6);
    if (trees) for (let k = 0; k < 5; k++) tree(b, x + (rnd() - 0.5) * w * 0.8, z + (rnd() - 0.5) * d * 0.8, { pit: false });
    else for (let k = 0; k < 4; k++) bush(T.at(x, z, true), x + (rnd() - 0.5) * w * 0.9, z + (rnd() - 0.5) * d * 0.9, 1 + rnd());
  }
  function parkingLot(x: number, z: number, w: number, d: number, ang: number) {
    const b = T.at(x, z), f = new Frame(b, x, z, ang), bd = T.at(x, z, true);
    f.put("asphalt", new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2), 0xcfcfcf, 0, 0.012, 0);
    const rows = Math.max(1, Math.floor(d / 12));
    for (let r = 0; r < rows; r++) {
      const zr = -d / 2 + 6 + r * 12;
      for (let xb = -w / 2 + 1.5; xb < w / 2 - 2.6; xb += 2.7) {
        f.put("mark", new THREE.PlaneGeometry(0.1, 5).rotateX(-Math.PI / 2), W_, xb, 0.02, zr);
        if (rnd() < 0.55) { const [cx, cz] = f.w(xb + 1.35, zr); parkedCar(bd, cx, cz, ang + (rnd() < 0.5 ? 0 : Math.PI), colliders); }
      }
    }
  }
  function yard(x: number, z: number, w: number, d: number, ang: number) {
    const b = T.at(x, z), f = new Frame(b, x, z, ang);
    f.put("paving", new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2), 0x9c9e9b, 0, 0.01, 0);
    warehouse(b, ...shift(x, z, ang, -d * 0.12), w - 8, d * 0.55, ang, colliders);
    fence(new Frame(T.at(x, z, true), x, z, ang), w, d, 10);
    if (rnd() < 0.5) { const [cx, cz] = shift(x, z, ang, d * 0.36); containers(T.at(x, z), cx, cz, 1, 3, ang + Math.PI / 2, colliders); }
    if (rnd() < 0.15) chimney(b, ...(f.w(w * 0.35, -d * 0.35) as [number, number]), colliders);
  }
  function society(x: number, z: number, w: number, d: number, ang: number) {
    const b = T.at(x, z), f = new Frame(b, x, z, ang), tint = PLASTER[Math.floor(rnd() * PLASTER.length)];
    compound(new Frame(T.at(x, z, true), x, z, ang), w - 1, d - 1, 0xd8cfbf, 1.8, 6);
    const n = w > 50 ? 2 : 1;
    for (let k = 0; k < n; k++) { const ox = n === 2 ? (k ? 1 : -1) * w * 0.24 : 0, [cx, cz] = f.w(ox, -d * 0.12); aptTower(b, cx, cz, n === 2 ? w * 0.36 : w * 0.55, d * 0.42, ang, colliders); }
    for (let k = 0; k < 4; k++) { const [tx, tz] = f.w((rnd() - 0.5) * (w - 8), d / 2 - 4); tree(b, tx, tz, { pit: false }); }
    if (rnd() < 0.5) { const [px, pz] = f.w(-w / 2 + 6, d * 0.3); parkedCar(T.at(x, z, true), px, pz, ang + Math.PI / 2, colliders); }
    void tint;
  }
}

export function skyTexture() {
  return canvasTex(4, 256, (x, w, h) => {
    const g = x.createLinearGradient(0, 0, 0, h); g.addColorStop(0, "#5b8fd1"); g.addColorStop(0.55, "#a9c7e6"); g.addColorStop(1, "#dfe7ee");
    x.fillStyle = g; x.fillRect(0, 0, w, h);
  }, true, false);
}
