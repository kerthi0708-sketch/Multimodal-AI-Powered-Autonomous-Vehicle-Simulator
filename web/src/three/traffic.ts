// Traffic: vehicles follow the lane graph with the Intelligent Driver Model, stop at red/amber stop lines,
// keep their distance from each other and from the player, and wrap around at the city edge (hidden by fog).
// Rendering is instanced for both visual styles (procedural realistic / PetalBot stylised).
import * as THREE from "three";
import { carParts } from "./petalCar";
import { lanes, lanePoint, signalState, stopLines, type Lane } from "./street";
import { SPEC, PAINTS, buildFleet, type Fleet, type VType, VTYPES } from "./vehicles";
import { rnd } from "./kit";

export type Style = "real" | "petal";
export interface Car {
  id: number; type: VType; lane: Lane; s: number; v: number; v0: number; L: number; W: number;
  paint: THREE.Color; slot: number; inst: number; offLeft: number; x: number; z: number; h: number; visible: boolean;
}
const MIX: [VType, number][] = [["sedan", 0.27], ["hatchback", 0.24], ["suv", 0.14], ["auto_rickshaw", 0.13],
  ["motorcycle", 0.12], ["truck", 0.05], ["bus", 0.05]];
const V0: Record<VType, number> = { sedan: 12.5, hatchback: 12, suv: 12.5, truck: 9, bus: 9.5, auto_rickshaw: 8.5, motorcycle: 12 };

export function pickType(): VType {
  let r = rnd();
  for (const [t, p] of MIX) { if ((r -= p) <= 0) return t; }
  return "sedan";
}

export class Traffic {
  cars: Car[] = [];
  fleet: Fleet;
  petal: THREE.InstancedMesh[] = [];
  style: Style = "real";
  private hidden = new THREE.Matrix4().makeScale(0, 0, 0);
  private m = new THREE.Matrix4(); private q = new THREE.Quaternion(); private e = new THREE.Euler(); private p = new THREE.Vector3(); private sc = new THREE.Vector3(1, 1, 1);

  constructor(parent: THREE.Object3D, count: number) {
    const cap = Object.fromEntries(VTYPES.map((t) => [t, count])) as Record<VType, number>;
    this.fleet = buildFleet(cap, parent);
    const pp = carParts();
    const body = new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.38, metalness: 0.25, clearcoat: 1, clearcoatRoughness: 0.05 });
    const dark = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6 });
    const lights = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
    for (const [g, m, name] of [[pp.body, body, "body"], [pp.dark, dark, "dark"], [pp.lights, lights, "lights"]] as [THREE.BufferGeometry, THREE.Material, string][]) {
      const im = new THREE.InstancedMesh(g, m, count); im.name = `petal:${name}`; im.userData = { part: name, vtype: "petal" };
      im.castShadow = name !== "lights"; im.receiveShadow = true; im.frustumCulled = false;
      for (let i = 0; i < count; i++) { im.setMatrixAt(i, this.hidden); im.setColorAt(i, new THREE.Color(1, 1, 1)); }
      parent.add(im); this.petal.push(im);
    }
    // populate lanes (keep a gap around the player's start area)
    const usedSlots: Record<string, number> = {};
    let id = 0;
    for (const lane of lanes) {
      let s = 10 + rnd() * 20;
      while (s < lane.length - 10 && this.cars.length < count) {
        const type = pickType(), S = SPEC[type];
        const slot = usedSlots[type] = (usedSlots[type] ?? -1) + 1;
        if (slot >= count) break;
        const paint = new THREE.Color(PAINTS[type][Math.floor(rnd() * PAINTS[type].length)]);
        this.cars.push({ id: id++, type, lane, s, inst: -1, v: V0[type] * 0.6, v0: V0[type] * (0.85 + rnd() * 0.25), L: S.L, W: S.W, paint, slot,
          offLeft: type === "motorcycle" || type === "auto_rickshaw" ? 0.6 : (rnd() - 0.5) * 0.3, x: 0, z: 0, h: lane.heading, visible: true });
        s += 28 + rnd() * 45;
      }
    }
  }

  /** advance traffic; ego = player's car footprint for "stop for the player" */
  step(dt: number, t: number, ego: { x: number; z: number; L: number }) {
    const byLane = new Map<Lane, Car[]>();
    for (const c of this.cars) { if (!byLane.has(c.lane)) byLane.set(c.lane, []); byLane.get(c.lane)!.push(c); }
    for (const [lane, list] of byLane) {
      list.sort((a, b) => a.s - b.s);
      const stops = stopLines(lane);
      const egoLocal = { s: (ego.x - lane.start.x) * lane.fwd.x + (ego.z - lane.start.y) * lane.fwd.y,
        off: (ego.x - lane.start.x) * lane.left.x + (ego.z - lane.start.y) * lane.left.y };
      for (let k = 0; k < list.length; k++) {
        const c = list[k], lead = list[(k + 1) % list.length];
        let gap = ((lead.s - c.s + lane.length) % lane.length) - (lead.L + c.L) / 2;
        let dv = c.v - lead.v;
        if (list.length === 1) { gap = 1e9; dv = 0; }
        // the player's car in this lane ahead
        if (Math.abs(egoLocal.off) < lane.width * 0.75) {
          const ge = egoLocal.s - c.s - (ego.L + c.L) / 2;
          if (ge > -1 && ge < gap) { gap = Math.max(ge, 0.1); dv = c.v; }
        }
        // signals: red always stops; amber stops if it can stop comfortably
        for (const sl of stops) {
          const d = sl.s - (c.s + c.L / 2);
          if (d < -0.5 || d > 60) continue;
          const st = signalState(sl.i, sl.j, lane.axis, t);
          const canStop = c.v * c.v / (2 * 3.5) < d + 1;
          if (st === 0 || (st === 1 && canStop)) { if (d < gap) { gap = Math.max(d, 0.1); dv = c.v; } }
        }
        // IDM
        const a = 1.6, bc = 2.2, s0 = 2.2, T = 1.3;
        const sStar = s0 + Math.max(0, c.v * T + (c.v * dv) / (2 * Math.sqrt(a * bc)));
        const acc = a * (1 - Math.pow(c.v / c.v0, 4) - Math.pow(sStar / Math.max(gap, 0.1), 2));
        c.v = Math.max(0, c.v + Math.max(-8, acc) * dt);
        c.s += c.v * dt;
        if (c.s > lane.length) c.s -= lane.length;
        const p = lanePoint(lane, c.s, c.offLeft);
        c.x = p.x; c.z = p.y; c.h = lane.heading;
      }
    }
  }

  setStyle(s: Style) { this.style = s; }

  /** write instance matrices for the active style (visible vehicles packed; c.inst = instance index) */
  sync(camPos: THREE.Vector3, maxDist = 260) {
    const real = this.style === "real";
    let petalN = 0;
    this.fleet.begin();
    for (const c of this.cars) {
      c.inst = -1;
      if (!c.visible || Math.hypot(c.x - camPos.x, c.z - camPos.z) > maxDist) continue;
      this.p.set(c.x, 0, c.z); this.q.setFromEuler(this.e.set(0, c.h, 0));
      this.m.compose(this.p, this.q, this.sc);
      if (real) c.inst = this.fleet.push(c.type, this.m, c.paint);
      else {
        // PetalBot style: one car shape for every vehicle (that is the reference's traffic model)
        for (const im of this.petal) { im.setMatrixAt(petalN, this.m); if (im.userData.part === "body") im.setColorAt(petalN, c.paint); }
        c.inst = petalN++;
      }
    }
    for (const im of this.petal) { im.count = real ? 0 : petalN; im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true; }
    if (!real) this.fleet.begin();
    this.fleet.commit();
  }

  /** 2D oriented boxes for LiDAR / collisions */
  boxes(): { x: number; z: number; h: number; hl: number; hw: number; id: number; type: VType }[] {
    return this.cars.filter((c) => c.visible).map((c) => ({ x: c.x, z: c.z, h: c.h, hl: c.L / 2, hw: c.W / 2, id: c.id, type: c.type }));
  }
}
