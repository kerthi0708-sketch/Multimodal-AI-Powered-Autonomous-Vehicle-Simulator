// Traffic: vehicles follow the lane graph with the Intelligent Driver Model, stop at red/amber stop lines,
// keep their distance from each other and from the player, continue onto successor lanes (circuit curves)
// and otherwise wrap around at the city edge (hidden by fog).
// Rendering: instanced GLB fleet (fleet.ts).
import * as THREE from "three";
import { allLanes, laneHeading, laneLocal, lanePoint, signalState, stopLines, type Lane } from "./street";
import { rnd } from "./kit";
import type { FleetModel, GlbFleet } from "./fleet";

export interface Car {
  id: number; type: string; model: FleetModel; lane: Lane; s: number; v: number; v0: number; L: number; W: number;
  paint: THREE.Color; inst: number; offLeft: number; x: number; z: number; h: number; visible: boolean;
  parked?: boolean;          // scenario obstacle: stays where it was placed (test scenarios only)
}
const MIX: [string, number][] = [["sedan", 0.22], ["hatchback", 0.22], ["suv", 0.12], ["auto_rickshaw", 0.14],
  ["motorcycle", 0.15], ["pickup", 0.05], ["truck", 0.05], ["bus", 0.05]];
const V0: Record<string, number> = { sedan: 12.5, hatchback: 12, suv: 12.5, pickup: 11.5, truck: 9, bus: 9.5, auto_rickshaw: 8.5, motorcycle: 12 };
// realistic colour mix (white / silver / grey dominate Indian roads)
export const PAINTS: Record<string, number[]> = {
  sedan: [0xf2f2f0, 0xf2f2f0, 0xb8bcc2, 0x8a8f96, 0x1c1d21, 0x6e1a1a, 0x1f3a5f, 0xc9c3b5],
  hatchback: [0xf2f2f0, 0xb8bcc2, 0xa11d1d, 0x23477a, 0x8a8f96, 0xd8d2c4, 0x2b2b2e],
  suv: [0xf2f2f0, 0x1c1d21, 0x8a8f96, 0x5a5f55, 0x7a1818, 0xb8bcc2],
  pickup: [0xf2f2f0, 0xb8bcc2, 0x8a8f96, 0x1c1d21],
  truck: [0xd9802b, 0x2f5fa5, 0xc4302b, 0xe0b52a, 0x3d7a3d, 0xf2f2f0],
  bus: [0xb8322a, 0x1f5fa8, 0xe8e6e0, 0x2f7d4f],
  auto_rickshaw: [0x2f6e2f, 0x2f6e2f, 0x15161a],
  motorcycle: [0x1c1d21, 0xa11d1d, 0x23477a, 0x8a8f96, 0xf2f2f0],
};

export function pickType(): string {
  let r = rnd();
  for (const [t, p] of MIX) { if ((r -= p) <= 0) return t; }
  return "sedan";
}

export class Traffic {
  cars: Car[] = [];
  private m = new THREE.Matrix4(); private q = new THREE.Quaternion(); private e = new THREE.Euler(); private p = new THREE.Vector3(); private sc = new THREE.Vector3(1, 1, 1);

  constructor(public fleet: GlbFleet, count: number) {
    let id = 0;
    for (const lane of allLanes) {
      let s = 10 + rnd() * 20;
      while (s < lane.length - 10 && this.cars.length < count) {
        const type = pickType(), models = fleet.byType[type];
        if (!models?.length) { s += 10; continue; }
        const model = models[Math.floor(rnd() * models.length)];
        const pal = PAINTS[type] || PAINTS.sedan;
        this.cars.push({ id: id++, type, model, lane, s, v: V0[type] * 0.6, v0: V0[type] * (0.85 + rnd() * 0.25),
          L: model.v.L, W: model.v.W, paint: new THREE.Color(pal[Math.floor(rnd() * pal.length)]), inst: -1,
          offLeft: type === "motorcycle" || type === "auto_rickshaw" ? 0.6 : (rnd() - 0.5) * 0.3, x: 0, z: 0, h: lane.heading, visible: true });
        s += 28 + rnd() * 45;
      }
    }
  }

  /** advance traffic; ego = player's car footprint for "stop for the player" */
  step(dt: number, t: number, ego: { x: number; z: number; h: number; L: number; W: number; v: number }, peds: { x: number; z: number }[] = []) {
    const byLane = new Map<Lane, Car[]>();
    for (const l of allLanes) byLane.set(l, []);
    for (const c of this.cars) if (c.visible) byLane.get(c.lane)!.push(c);     // hidden cars (staged scenarios) are frozen
    for (const list of byLane.values()) list.sort((a, b) => a.s - b.s);
    // the player's car body (corners), so drivers also stop for a car that is angled across / straddling their lane
    const fx = Math.cos(ego.h), fz = -Math.sin(ego.h), lx = fz, lz = -fx;
    const egoCorners = [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([a, b]) =>
      [ego.x + fx * a * ego.L / 2 + lx * b * ego.W / 2, ego.z + fz * a * ego.L / 2 + lz * b * ego.W / 2]);
    for (const [lane, list] of byLane) {
      if (!list.length) continue;
      const stops = stopLines(lane);
      const e = laneLocal(lane, ego.x, ego.z), egoLocal = { s: e.s, off: e.offLeft };
      // ego footprint in this lane's frame (bounding box of the corners): s range and lateral range
      let sMin = 1e9, sMax = -1e9, oMin = 1e9, oMax = -1e9;
      for (const [cx, cz] of egoCorners) {
        const q = laneLocal(lane, cx, cz);
        sMin = Math.min(sMin, q.s); sMax = Math.max(sMax, q.s); oMin = Math.min(oMin, q.offLeft); oMax = Math.max(oMax, q.offLeft);
      }
      const egoAlong = Math.max(0, ego.v * Math.cos(ego.h - laneHeading(lane, Math.min(Math.max(e.s, 0), lane.length))));
      const nextList = lane.next ? byLane.get(lane.next)! : null;
      // pedestrians on (or stepping into) this lane: drivers yield to them
      const pedS: number[] = [];
      for (const p of peds) { const q = laneLocal(lane, p.x, p.z); if (Math.abs(q.offLeft) < lane.width / 2 + 0.9 && q.s > 0 && q.s < lane.length) pedS.push(q.s); }
      for (let k = 0; k < list.length; k++) {
        const c = list[k];
        let gap: number, dv: number;
        if (k + 1 < list.length) { const lead = list[k + 1]; gap = lead.s - c.s - (lead.L + c.L) / 2; dv = c.v - lead.v; }
        else if (nextList) {        // leader on the successor lane (or free road)
          const lead = nextList[0];
          if (lead) { gap = lane.length - c.s + lead.s - (lead.L + c.L) / 2; dv = c.v - lead.v; } else { gap = 1e9; dv = 0; }
        } else if (list.length > 1) { const lead = list[0]; gap = lead.s + lane.length - c.s - (lead.L + c.L) / 2; dv = c.v - lead.v; }
        else { gap = 1e9; dv = 0; }
        if (Math.abs(egoLocal.off) < lane.width * 0.75) {
          const ge = egoLocal.s - c.s - (ego.L + c.L) / 2;
          if (ge > -1 && ge < gap) { gap = Math.max(ge, 0.1); dv = c.v; }
        }
        // any part of the player's car inside this car's path (its body width + 0.45 m) ahead of it
        if (oMax > c.offLeft - c.W / 2 - 0.45 && oMin < c.offLeft + c.W / 2 + 0.45 && sMax > c.s) {
          const ge = sMin - c.s - c.L / 2;
          if (ge > -c.L && ge < gap) { gap = Math.max(ge, 0.1); dv = c.v - egoAlong; }
        }
        for (const ps of pedS) {
          const g = ps - c.s - c.L / 2 - 1.5;
          if (g > -1 && g < 40 && g < gap) { gap = Math.max(g, 0.1); dv = c.v; }
        }
        for (const sl of stops) {
          const d = sl.s - (c.s + c.L / 2);
          if (d < -0.5 || d > 60) continue;
          const st = signalState(sl.i, sl.j, lane.axis, t);
          const canStop = (c.v * c.v) / (2 * 3.5) < d + 1;
          if (st === 0 || (st === 1 && canStop)) { if (d < gap) { gap = Math.max(d, 0.1); dv = c.v; } }
        }
        const a = 1.6, bc = 2.2, s0 = 2.2, T = 1.3, v0 = lane.arc ? Math.min(c.v0, 10) : c.v0;
        const sStar = s0 + Math.max(0, c.v * T + (c.v * dv) / (2 * Math.sqrt(a * bc)));
        const acc = c.parked ? -8 : a * (1 - Math.pow(c.v / v0, 4) - Math.pow(sStar / Math.max(gap, 0.1), 2));
        c.v = Math.max(0, c.v + Math.max(-8, acc) * dt);
        c.s += c.v * dt;
        if (c.s > lane.length) { c.s -= lane.length; if (lane.next) c.lane = lane.next; }
        const p = lanePoint(c.lane, c.s, c.offLeft);
        c.x = p.x; c.z = p.y; c.h = laneHeading(c.lane, c.s);
      }
    }
  }

  /** write instance matrices (visible vehicles packed; c.inst = instance index within its model) */
  sync(camPos: THREE.Vector3, maxDist = 260) {
    this.fleet.begin();
    for (const c of this.cars) {
      c.inst = -1;
      if (!c.visible || Math.hypot(c.x - camPos.x, c.z - camPos.z) > maxDist) continue;
      this.p.set(c.x, 0, c.z); this.q.setFromEuler(this.e.set(0, c.h, 0));
      this.m.compose(this.p, this.q, this.sc);
      c.inst = this.fleet.push(c.model, this.m, c.model.tint ? c.paint : null);
    }
    this.fleet.commit();
  }

  /** 2D oriented boxes for LiDAR / collisions */
  boxes(): { x: number; z: number; h: number; hl: number; hw: number; id: number; type: string }[] {
    return this.cars.filter((c) => c.visible).map((c) => ({ x: c.x, z: c.z, h: c.h, hl: c.L / 2, hw: c.W / 2, id: c.id, type: c.type }));
  }
}
