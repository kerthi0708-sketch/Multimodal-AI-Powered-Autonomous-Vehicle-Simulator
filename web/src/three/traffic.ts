// Traffic: vehicles follow the lane graph with the Intelligent Driver Model. At each junction a driver picks a
// way (straight on, or a turning / roundabout path), obeys the junction control (signals; stop signs: full stop,
// then go when clear; give-way and roundabouts: yield to priority / circulating traffic), keeps its distance
// from other vehicles and from the player, yields to pedestrians, and continues onto successor lanes.
// The fleet is kept around the player: cars far away are moved to free lanes 200-400 m from the player
// (out of sight in the fog). Rendering: instanced GLB fleet (fleet.ts).
import * as THREE from "three";
import { allLanes, lanes, laneHeading, laneLocal, lanePoint, signalState, approaches, connectorsFrom, connectorPoint,
  RB, type Lane, type Connector, type Junction, type Approach } from "./street";
import { rnd } from "./kit";
import type { FleetModel, GlbFleet } from "./fleet";

export interface Car {
  id: number; type: string; model: FleetModel; lane: Lane; s: number; v: number; v0: number; L: number; W: number;
  paint: THREE.Color; inst: number; offLeft: number; x: number; z: number; h: number; visible: boolean;
  parked?: boolean;          // scenario obstacle: stays where it was placed (test scenarios only)
  conn: Connector | null;    // on a junction path (u = distance along it)
  u: number;
  plan?: { jn: Junction; conn: Connector | null };   // decision for the next junction (null conn = straight on)
  cleared: Junction | null;  // junction this car has been released into (stop / give-way done)
  waitT: number;             // time stopped at a stop line
  prevLane: Lane;            // to detect lanes set from outside (scenarios)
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
const KEEP_R = 470, SPAWN_R0 = 200, SPAWN_R1 = 400;

export class Traffic {
  cars: Car[] = [];
  private ego = { x: 1e9, z: 1e9, h: 0, L: 4.5, W: 1.8, v: 0 };
  centre = { x: 0, z: 0 };
  private m = new THREE.Matrix4(); private q = new THREE.Quaternion(); private e = new THREE.Euler(); private p = new THREE.Vector3(); private sc = new THREE.Vector3(1, 1, 1);
  private respawnT = 0;

  constructor(public fleet: GlbFleet, count: number) {
    let id = 0, guard = 0;
    while (this.cars.length < count && guard++ < count * 40) {
      const type = pickType(), models = fleet.byType[type];
      if (!models?.length) continue;
      const spot = this.freeSpot(0, 430, 30);
      if (!spot) continue;
      const model = models[Math.floor(rnd() * models.length)], pal = PAINTS[type] || PAINTS.sedan;
      const c: Car = { id: id++, type, model, lane: spot.lane, s: spot.s, v: V0[type] * 0.6, v0: V0[type] * (0.85 + rnd() * 0.25),
        L: model.v.L, W: model.v.W, paint: new THREE.Color(pal[Math.floor(rnd() * pal.length)]), inst: -1,
        offLeft: type === "motorcycle" || type === "auto_rickshaw" ? 0.6 : (rnd() - 0.5) * 0.3, x: 0, z: 0, h: spot.lane.heading, visible: true,
        conn: null, u: 0, cleared: null, waitT: 0, prevLane: spot.lane };
      this.place(c); this.cars.push(c);
    }
  }

  /** a random lane position at distance r0..r1 from the centre with no car within `gap` m */
  private freeSpot(r0: number, r1: number, gap: number): { lane: Lane; s: number } | null {
    for (let k = 0; k < 40; k++) {
      const lane = lanes[Math.floor(rnd() * lanes.length)], s = 15 + rnd() * Math.max(1, lane.length - 30);
      const p = lanePoint(lane, s), d = Math.hypot(p.x - this.centre.x, p.y - this.centre.z);
      if (d < r0 || d > r1) continue;
      if (approaches(lane).some((a) => Math.abs(a.s - s) < 25)) continue;          // not right at a junction
      if (this.cars.some((c) => Math.hypot(c.x - p.x, c.z - p.y) < gap)) continue;
      return { lane, s };
    }
    return null;
  }
  private place(c: Car) {
    if (c.conn) { const q = connectorPoint(c.conn, c.u); c.x = q.x; c.z = q.z; c.h = q.h; return; }
    const p = lanePoint(c.lane, c.s, c.offLeft); c.x = p.x; c.z = p.y; c.h = laneHeading(c.lane, c.s);
  }

  /** advance traffic; ego = player's car footprint for "stop for the player" */
  step(dt: number, t: number, ego: { x: number; z: number; h: number; L: number; W: number; v: number }, peds: { x: number; z: number }[] = []) {
    this.centre = { x: ego.x, z: ego.z }; this.ego = ego;
    const byLane = new Map<Lane, Car[]>(), byConn = new Map<Connector, Car[]>();
    for (const c of this.cars) {
      if (c.lane !== c.prevLane) { c.conn = null; c.plan = undefined; c.cleared = null; }   // moved by a scenario
      if (!c.visible) continue;                                                              // hidden: frozen
      if (c.parked) c.conn = null;
      if (c.conn) { if (!byConn.has(c.conn)) byConn.set(c.conn, []); byConn.get(c.conn)!.push(c); }
      else { if (!byLane.has(c.lane)) byLane.set(c.lane, []); byLane.get(c.lane)!.push(c); }
    }
    for (const list of byLane.values()) list.sort((a, b) => a.s - b.s);
    for (const list of byConn.values()) list.sort((a, b) => a.u - b.u);
    const fx = Math.cos(ego.h), fz = -Math.sin(ego.h), lx = fz, lz = -fx;
    const egoCorners = [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([a, b]) =>
      [ego.x + fx * a * ego.L / 2 + lx * b * ego.W / 2, ego.z + fz * a * ego.L / 2 + lz * b * ego.W / 2]);
    const visible = this.cars.filter((c) => c.visible);
    // first car on a lane at or after s (for leaders across lanes / connectors)
    const firstAfter = (lane: Lane, s: number) => (byLane.get(lane) ?? []).find((q) => q.s >= s) ?? null;

    for (const c of visible) {
      if (c.parked) { c.v = 0; this.place(c); c.prevLane = c.lane; continue; }
      let gap = 1e9, dv = 0;
      const lead = (g: number, v: number) => { if (g < gap) { gap = Math.max(g, 0.1); dv = c.v - v; } };
      const hold = (d: number) => lead(d + 1.8, 0);           // IDM keeps s0 = 2.2 m: stop ~0.4 m before the line
      if (c.conn) {
        // ---- on a junction path ----
        const cn = c.conn, list = byConn.get(cn)!, k = list.indexOf(c);
        if (k + 1 < list.length) { const o = list[k + 1]; lead(o.u - c.u - (o.L + c.L) / 2, o.v); }
        const o = firstAfter(cn.to, cn.sTo); if (o) lead(cn.length - c.u + o.s - cn.sTo - (o.L + c.L) / 2, o.v);
        // anything physically ahead on the path (other paths crossing, the player, pedestrians)
        for (let d = 3; d <= 15; d += 3) {
          const pt = connectorPoint(cn, Math.min(cn.length, c.u + d));
          if (Math.hypot(pt.x - ego.x, pt.z - ego.z) < 2.6) { lead(d - c.L / 2 - 1.5, 0); break; }
          if (peds.some((p) => Math.hypot(p.x - pt.x, p.z - pt.z) < 1.8)) { hold(d - c.L / 2 - 1.5); break; }
          if (d <= 9 && visible.some((q) => q !== c && q.conn !== cn && Math.hypot(q.x - pt.x, q.z - pt.z) < 2.0 && this.ahead(c, q))) { lead(d - c.L / 2 - 1.2, 0); break; }
        }
      } else {
        // ---- on a lane ----
        const lane = c.lane, list = byLane.get(lane)!, k = list.indexOf(c);
        const ap = approaches(lane).find((a) => a.s > c.s + c.L / 2 - 2.5) ?? null;
        if (ap && (!c.plan || c.plan.jn !== ap.jn)) c.plan = { jn: ap.jn, conn: this.choose(lane, ap) };
        const plan = c.plan && ap && c.plan.jn === ap.jn ? c.plan : null;
        const turnAt = plan?.conn ? plan.conn.sFrom : Infinity;
        if (k + 1 < list.length) { const o = list[k + 1]; if (o.s - o.L / 2 < turnAt + 2) lead(o.s - c.s - (o.L + c.L) / 2, o.v); }
        if (plan?.conn) {                                                     // leader on the turning path
          const pl = byConn.get(plan.conn); if (pl?.length) lead(plan.conn.sFrom - c.s + pl[0].u - (pl[0].L + c.L) / 2, pl[0].v);
        } else if (k + 1 >= list.length && lane.next) {
          const o = (byLane.get(lane.next) ?? [])[0]; if (o) lead(lane.length - c.s + o.s - (o.L + c.L) / 2, o.v);
        }
        // the player's car: on this lane, or any part of its body inside this car's path ahead
        let sMin = 1e9, sMax = -1e9, oMin = 1e9, oMax = -1e9;
        for (const [cx, cz] of egoCorners) {
          const q = laneLocal(lane, cx, cz);
          sMin = Math.min(sMin, q.s); sMax = Math.max(sMax, q.s); oMin = Math.min(oMin, q.offLeft); oMax = Math.max(oMax, q.offLeft);
        }
        if (oMax > c.offLeft - c.W / 2 - 0.45 && oMin < c.offLeft + c.W / 2 + 0.45 && sMax > c.s && sMin - c.s < 80) {
          const egoAlong = Math.max(0, ego.v * Math.cos(ego.h - laneHeading(lane, Math.min(Math.max(c.s, 0), lane.length))));
          const ge = sMin - c.s - c.L / 2; if (ge > -c.L) lead(ge, egoAlong);
        }
        for (const p of peds) {
          const q = laneLocal(lane, p.x, p.z);
          if (Math.abs(q.offLeft) < lane.width / 2 + 0.9) { const g = q.s - c.s - c.L / 2 - 1.5; if (g > -1 && g < 40) hold(g); }
        }
        if (ap) {
          // the player's car inside the junction box ahead (e.g. turning across this lane): wait at the line
          const j = ap.jn, d = ap.s - (c.s + c.L / 2);
          const egoIn = Math.abs(ego.x - j.x) < j.hx + 2 && Math.abs(ego.z - j.z) < j.hz + 2;
          if (egoIn && d > 1 && d < 45 && (c.v * c.v) / (2 * 6) < d + 2) hold(d);
          this.control(c, ap, plan?.conn ?? null, t, dt, hold, visible, byLane, byConn);
        }
      }
      // ---- IDM ----
      const a = 1.6, bc = 2.2, s0 = 2.2, T = 1.3;
      const v0 = c.conn ? Math.min(c.v0, c.conn.jn.type === "roundabout" ? 7.5 : 8.5) : c.lane.arc ? Math.min(c.v0, 10) : Math.min(c.v0, c.lane.kmh / 3.6 + 1);
      const sStar = s0 + Math.max(0, c.v * T + (c.v * dv) / (2 * Math.sqrt(a * bc)));
      const acc = a * (1 - Math.pow(c.v / v0, 4) - Math.pow(sStar / Math.max(gap, 0.1), 2));
      c.v = Math.max(0, c.v + Math.max(-8, acc) * dt);
      // ---- move ----
      const ds = c.v * dt;
      if (c.conn) {
        c.u += ds;
        if (c.u >= c.conn.length) { const cn = c.conn; c.lane = cn.to; c.s = cn.sTo + (c.u - cn.length); c.conn = null; c.plan = undefined; c.cleared = null; }
      } else {
        c.s += ds;
        const pc = c.plan?.conn;
        if (pc && c.s >= pc.sFrom) { c.conn = pc; c.u = c.s - pc.sFrom; c.plan = undefined; }
        else if (c.s > c.lane.length) {
          if (c.lane.next) { c.s -= c.lane.length; c.lane = c.lane.next; c.plan = undefined; c.cleared = null; }
          else this.respawn(c);                                              // lane end with no way on (should not happen)
        }
      }
      this.place(c); c.prevLane = c.lane;
    }
    // keep the fleet around the player
    this.respawnT -= dt;
    if (this.respawnT <= 0) {
      this.respawnT = 0.5;
      for (const c of visible) if (!c.parked && Math.hypot(c.x - ego.x, c.z - ego.z) > KEEP_R) this.respawn(c);
    }
  }

  private respawn(c: Car) {
    const spot = this.freeSpot(SPAWN_R0, SPAWN_R1, 25) ?? this.freeSpot(120, 460, 20);
    if (!spot) return;
    Object.assign(c, { lane: spot.lane, s: spot.s, conn: null, u: 0, plan: undefined, cleared: null, waitT: 0, v: c.v0 * 0.7, prevLane: spot.lane });
    this.place(c);
  }
  private ahead(c: Car, q: Car) { return (q.x - c.x) * Math.cos(c.h) - (q.z - c.z) * Math.sin(c.h) > 0; }

  /** way at the next junction: straight on where the lane continues, otherwise / sometimes a turning path */
  private choose(lane: Lane, ap: Approach): Connector | null {
    const cs = connectorsFrom(lane).filter((cn) => cn.jn === ap.jn);
    const through = ap.control !== "roundabout" && ap.sc + 12 < lane.length;
    if (!cs.length) return null;
    if (through && rnd() < 0.62) return null;
    return cs[Math.floor(rnd() * cs.length)];
  }

  /** junction control for a car approaching `ap` (stop constraint via hold) */
  private control(c: Car, ap: Approach, conn: Connector | null, t: number, dt: number, hold: (d: number) => void,
    cars: Car[], byLane: Map<Lane, Car[]>, byConn: Map<Connector, Car[]>) {
    const d = ap.s - (c.s + c.L / 2), j = ap.jn;
    if (d > 60 || d < -2 || c.cleared === j) return;
    if (ap.control === "signal") {
      const st = signalState(j, c.lane.axis, t), canStop = (c.v * c.v) / (2 * 3.5) < d + 1;
      if (st === 0 || (st === 1 && canStop)) hold(d);
      else if (conn?.turn === "right" && d < 6 && this.oncoming(c, j, cars)) hold(d);
      return;
    }
    if (ap.control === "priority") {
      if (conn?.turn === "right" && d < 6 && this.oncoming(c, j, cars)) hold(d);
      else if (d < 1) c.cleared = j;
      return;
    }
    const boxBusy = j.type !== "roundabout" && (cars.some((q) => q !== c && Math.abs(q.x - j.x) < j.hx + 0.5 && Math.abs(q.z - j.z) < j.hz + 0.5)
      || (Math.abs(this.ego.x - j.x) < j.hx + 1 && Math.abs(this.ego.z - j.z) < j.hz + 1));
    if (ap.control === "stop") {
      if (d < 1.6 && c.v < 0.3) c.waitT += dt; else if (d > 4) c.waitT = 0;
      if (c.waitT > 1.0 && !boxBusy && !this.priorityTraffic(c, j, cars)) { c.cleared = j; c.waitT = 0; return; }
      hold(d);
      return;
    }
    if (ap.control === "give_way") {
      if (d < 14 && !boxBusy && !this.priorityTraffic(c, j, cars) && !(conn?.turn === "right" && this.oncoming(c, j, cars))) { c.cleared = j; return; }
      hold(d);
      return;
    }
    // roundabout: give way to traffic circulating towards this entry
    if (d < 12) {
      const ent = lanePoint(c.lane, c.lane.length), a0 = Math.atan2(ent.y - j.z, ent.x - j.x);
      const busy = cars.some((q) => {
        if (q === c) return false;
        const r = Math.hypot(q.x - j.x, q.z - j.z);
        if (r > RB.ring + RB.width / 2 + 2 || r < RB.ring - RB.width / 2 - 1.5) return Math.hypot(q.x - ent.x, q.z - ent.y) < 5 && q.conn?.jn === j;
        let da = a0 - Math.atan2(q.z - j.z, q.x - j.x); da = ((da % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        return da < 1.9 && q.conn?.jn === j;                                  // upstream (clockwise before the entry)
      });
      if (!busy) { c.cleared = j; return; }
    }
    hold(d);
    void byLane; void byConn;
  }
  /** the player's car driving along road `rd` towards junction `j` (dir: +1/-1 along the road axis, 0 = either);
   *  true when it is within `near` m of the box or reaches it within `horizon` s */
  private egoApproaching(rd: { axis: 0 | 1; c: number; n: number; w: number }, j: Junction, dir: 0 | 1 | -1, horizon: number, near: number) {
    const e = this.ego, ca = rd.axis === 0 ? Math.cos(e.h) : -Math.sin(e.h);
    if (Math.abs(ca) < 0.6) return false;                                        // not driving along this road
    const lat = rd.axis === 0 ? e.z - rd.c : e.x - rd.c;
    if (Math.abs(lat) > rd.n * rd.w + 1.5) return false;
    const eDir = ca > 0 ? 1 : -1; if (dir && eDir !== dir) return false;
    const sc = rd.axis === 0 ? j.x : j.z, along = rd.axis === 0 ? e.x : e.z, H = rd.axis === 0 ? j.hx : j.hz;
    const dd = (sc - along) * eDir, v = Math.max(0, e.v * Math.abs(ca));
    return dd > -H && (dd < near + H || (v > 0.5 && dd / v < horizon && dd < 95));
  }
  /** vehicles on the priority road approaching the junction (within ~4.5 s or 12 m) */
  private priorityTraffic(c: Car, j: Junction, cars: Car[]) {
    const prd = j.prioAxis === 0 ? j.ew : j.ns;
    // the player's car gets a wider margin than AI traffic: a car pulling out from a stop line needs ~5 s to clear the box
    if (prd && this.egoApproaching(prd, j, 0, 7.0, 20)) return true;
    return cars.some((q) => {
      if (q === c || q.conn || q.lane.axis !== j.prioAxis || q.lane.rd !== (j.prioAxis === 0 ? j.ew : j.ns)) return false;
      const sc = (j.prioAxis === 0 ? j.x : j.z), along = j.prioAxis === 0 ? q.x : q.z, dd = (sc - along) * q.lane.dir;
      const H = j.prioAxis === 0 ? j.hx : j.hz;
      return dd > -H && (dd < 12 + H || (q.v > 0.5 && dd / q.v < 4.5 && dd < 70));
    });
  }
  /** oncoming vehicles that a right turn would cross */
  private oncoming(c: Car, j: Junction, cars: Car[]) {
    if (this.egoApproaching(c.lane.rd, j, (-c.lane.dir) as 1 | -1, 6.5, 12)) return true;
    return cars.some((q) => {
      if (q === c || q.conn || q.lane.rd !== c.lane.rd || q.lane.dir === c.lane.dir) return false;
      const sc = c.lane.axis === 0 ? j.x : j.z, along = c.lane.axis === 0 ? q.x : q.z, dd = (sc - along) * q.lane.dir;
      const H = c.lane.axis === 0 ? j.hx : j.hz;
      return dd > -H && (dd < 8 + H || (q.v > 0.5 && dd / q.v < 5.5 && dd < 60));
    });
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
export { allLanes };
