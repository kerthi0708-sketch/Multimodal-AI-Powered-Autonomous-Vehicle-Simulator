// Traffic: lifelike Indian mixed traffic on a fixed 30 Hz timestep with render interpolation.
// Features:
//  - Seeded driver profiles (speed, headway, accel, braking, patience, reaction delay, compliance, politeness)
//  - Continuous lateral movement, MOBIL-style lane changes & overtaking with indicators and smooth transitions
//  - Two-wheeler gap filtering & red-light front gathering; auto-rickshaw passenger stops; bus stop pulls
//  - Kerbside parked vehicles on wide-shoulder roads; unsignalled junction creeping & negotiation
//  - Spatial horn events on blocks/cut-ins; rare events (late amber, sudden brake, breakdown, wrong-way 2W)
//  - Road-class & time-of-day density concentrated within ~150 m; out-of-view spawn/despawn (no popping)
//  - Spatial hash broad phase (no all-pairs loops), deadlock yielding, and strict zero NPC-to-NPC overlap guard
// Rendering: instanced GLB fleet (fleet.ts). Visual pose (x,z,h) is shared with LiDAR, collision boxes & ID pass.
import * as THREE from "three";
import {
  allLanes, lanes, laneHeading, laneLocal, lanePoint, signalState, approaches, connectorsFrom, connectorPoint,
  RB, type Lane, type Connector, type Junction, type Approach,
} from "./street";
import { rnd } from "./kit";
import type { FleetModel, GlbFleet } from "./fleet";
import {
  CHAOS_PRESETS, makeDriverProfile, ROAD_WEIGHT, timeDensityMul, SpatialHash, obbOverlap2D, wrapAngle, lerpAngle,
  VEHICLE_PHYSICS, type ChaosLevel, type DriverProfile,
} from "./traffic_model";

export type { ChaosLevel };

export interface Car {
  id: number; type: string; model: FleetModel; lane: Lane; s: number; v: number; v0: number; L: number; W: number;
  paint: THREE.Color; inst: number; offLeft: number; x: number; z: number; h: number; visible: boolean;
  parked?: boolean;          // scenario obstacle or kerb-parked vehicle: stays where placed
  kerbParked?: boolean;      // ambient kerb-parked vehicle (may be recycled out of view)
  conn: Connector | null;    // on a junction path (u = distance along it)
  u: number;
  plan?: { jn: Junction; conn: Connector | null };
  cleared: Junction | null;
  waitT: number;             // time stopped at a stop / give-way line
  prevLane: Lane;            // to detect lanes set from outside (scenarios)
  // Phase 1 behaviour state
  profile: DriverProfile;
  targetOff: number;
  latVel: number;
  lcCooldown: number;
  lcBlend: number;           // decaying world-lateral blend after lane switch (zero snap)
  indicator: -1 | 0 | 1;     // -1 right, 0 off, 1 left (in keep-left frame: +offLeft is left)
  hazard: boolean;
  kerbStopT: number;         // remaining pause for auto pickup / bus stop / sudden brake
  kerbCooldown: number;
  suddenBrakeT: number;      // remaining brief hard-braking event
  breakdownT: number;        // remaining breakdown stall duration
  wrongWay: boolean;         // rare quiet-residential wrong-way two-wheeler
  stuckT: number;            // deadlock timer (stationary without legal reason)
  hornCooldown: number;
  amberCommit: Junction | null;
  reactT: number;            // reaction-delay timer
  // Previous step pose for render interpolation
  px: number; pz: number; ph: number;
  // Physics target pose (latest fixed step)
  tx: number; tz: number; th: number;
  // Phase 2/5 motion, physics & lighting state
  accel: number;
  prevAccel: number;
  massKg: number;
  braking: boolean;
  reversing: boolean;
  steerAngle: number;
  wheelSpin: number;
  pitch: number;
  pitchVel: number;
  roll: number;
  rollVel: number;
  lean: number;
  leanVel: number;
  vibPhase: number;
  variant: number;           // per-instance seed 0..1 (dirt, plate, load, pillion)
}

const MIX: [string, number][] = [
  ["sedan", 0.18], ["hatchback", 0.19], ["suv", 0.11], ["auto_rickshaw", 0.17],
  ["motorcycle", 0.21], ["pickup", 0.04], ["truck", 0.05], ["bus", 0.05],
];
const V0: Record<string, number> = {
  sedan: 12.2, hatchback: 11.8, suv: 12.2, pickup: 11.2, truck: 8.8, bus: 9.2, auto_rickshaw: 8.4, motorcycle: 11.8,
};
export const PAINTS: Record<string, number[]> = {
  sedan: [0xf2f2f0, 0xf2f2f0, 0xb8bcc2, 0x8a8f96, 0x1c1d21, 0x6e1a1a, 0x1f3a5f, 0xc9c3b5, 0x455a64],
  hatchback: [0xf2f2f0, 0xb8bcc2, 0xa11d1d, 0x23477a, 0x8a8f96, 0xd8d2c4, 0x2b2b2e, 0xd97d25, 0x3b6e5c],
  suv: [0xf2f2f0, 0x1c1d21, 0x8a8f96, 0x5a5f55, 0x7a1818, 0xb8bcc2, 0x2d3e50],
  pickup: [0xf2f2f0, 0xb8bcc2, 0x8a8f96, 0x1c1d21, 0x5c4033],
  truck: [0xd9802b, 0x2f5fa5, 0xc4302b, 0xe0b52a, 0x3d7a3d, 0xf2f2f0, 0x1e7a8c],
  bus: [0xb8322a, 0x1f5fa8, 0xe8e6e0, 0x2f7d4f, 0xd67c1e],
  auto_rickshaw: [0x2f6e2f, 0x2f6e2f, 0x255d25, 0x15161a],
  motorcycle: [0x1c1d21, 0xa11d1d, 0x23477a, 0x8a8f96, 0xf2f2f0, 0x2e2e34, 0xd96b1f],
};

export function pickType(): string {
  let r = rnd();
  for (const [t, p] of MIX) { if ((r -= p) <= 0) return t; }
  return "sedan";
}

const FIXED_DT = 1 / 30;
const SPAWN_R0 = 46, SPAWN_R1 = 160, KEEP_R = 225;

export interface HornEvent { x: number; z: number; pitch: number; duration: number; kind: "bike" | "auto" | "car" | "heavy" }

export class Traffic {
  cars: Car[] = [];
  chaos: ChaosLevel = "normal";
  hour = 13;
  wetness = 0;                  // 0 dry .. 1 wet rain (extends braking & reduces corner grip)
  scenarioActive = false;       // disables rare ambient events & respawning during isolated test scenarios
  onHorn: ((e: HornEvent) => void) | null = null;
  targetCount: number;
  private maxCount: number;
  private ego = { x: 1e9, z: 1e9, h: 0, L: 4.5, W: 1.8, v: 0 };
  private camFwd = { x: 1, z: 0 };
  centre = { x: 0, z: 0 };
  private m = new THREE.Matrix4(); private gm = new THREE.Matrix4(); private q = new THREE.Quaternion(); private gq = new THREE.Quaternion();
  private e = new THREE.Euler(); private p = new THREE.Vector3(); private gp = new THREE.Vector3(); private sc = new THREE.Vector3(1, 1, 1);
  private accum = 0;
  private respawnT = 0;
  private hash = new SpatialHash<Car>(20);
  private adjMap = new Map<Lane, (Lane | null)[]>();
  private byLane = new Map<Lane, Car[]>();
  private byConn = new Map<Connector, Car[]>();
  private nearBuf: Car[] = [];
  private pedBuf: { x: number; z: number }[] = [];
  private overlapEvents = 0;
  private hornEvents = 0;
  private deadlockYields = 0;
  private maxStuckS = 0;
  private simClock = 0;
  private respawnCount = 0;
  private laneChanges = 0;
  private kerbStops = 0;

  // Weighted lane pool biased by road class for natural arterial/highway density
  private weightedLanes: Lane[] = [];

  constructor(public fleet: GlbFleet, count: number, chaos: ChaosLevel = "normal") {
    this.chaos = chaos;
    this.targetCount = count;
    this.maxCount = count;
    this.buildLaneTables();

    const kerbTarget = Math.max(0, Math.floor(count * 0.08));
    let id = 0, parkedMade = 0, guard = 0;
    while (this.cars.length < count && guard++ < count * 50) {
      const makeParked = parkedMade < kerbTarget && guard < count * 3;
      const type = makeParked
        ? (["sedan", "hatchback", "suv", "pickup", "auto_rickshaw"][Math.floor(rnd() * 5)])
        : pickType();
      const models = fleet.byType[type];
      if (!models?.length) continue;
      const spot = makeParked
        ? this.freeKerbSpot(20, 480, 12)
        : this.freeSpot(8, 225, type === "motorcycle" ? 6 : 9.5, false);
      if (!spot) continue;
      if (makeParked) parkedMade++;
      const model = models[Math.floor(rnd() * models.length)], pal = PAINTS[type] || PAINTS.sedan;
      const profile = makeDriverProfile(type, rnd);
      const v0 = V0[type] * profile.speedMul;
      const offLeft = makeParked
        ? spot.lane.width / 2 + Math.min(spot.lane.rd.park, 2.2) * 0.55 - model.v.W * 0.15
        : this.defaultLaneOffset(type, spot.lane);
      const c: Car = {
        id: id++, type, model, lane: spot.lane, s: spot.s, v: makeParked ? 0 : v0 * 0.55, v0,
        L: model.v.L, W: model.v.W, paint: new THREE.Color(pal[Math.floor(rnd() * pal.length)]), inst: -1,
        offLeft, x: 0, z: 0, h: spot.lane.heading, visible: true,
        parked: makeParked, kerbParked: makeParked,
        conn: null, u: 0, cleared: null, waitT: 0, prevLane: spot.lane,
        profile, targetOff: offLeft, latVel: 0, lcCooldown: 1 + rnd() * 5, lcBlend: 0,
        indicator: 0, hazard: false, kerbStopT: 0, kerbCooldown: 10 + rnd() * 25,
        suddenBrakeT: 0, breakdownT: 0, wrongWay: false, stuckT: 0, hornCooldown: 2 + rnd() * 6,
        amberCommit: null, reactT: rnd() * profile.reactionS,
        px: 0, pz: 0, ph: spot.lane.heading, tx: 0, tz: 0, th: spot.lane.heading,
        accel: 0, prevAccel: 0,
        massKg: (VEHICLE_PHYSICS[type] ?? VEHICLE_PHYSICS.sedan).massKg + rnd() * (VEHICLE_PHYSICS[type] ?? VEHICLE_PHYSICS.sedan).loadKgMax,
        braking: false, reversing: false, steerAngle: 0, wheelSpin: rnd() * 6.28,
        pitch: 0, pitchVel: 0, roll: 0, rollVel: 0, lean: 0, leanVel: 0, vibPhase: rnd() * 100, variant: rnd(),
      };
      this.placePhys(c);
      c.px = c.tx = c.x; c.pz = c.tz = c.z; c.ph = c.th = c.h;
      this.cars.push(c);
      this.hash.insert(c);
    }
  }

  private buildLaneTables() {
    this.adjMap.clear();
    this.weightedLanes.length = 0;
    for (const l of lanes) {
      const w = Math.max(1, Math.round((ROAD_WEIGHT[l.rd.cls] ?? 1) * 2));
      for (let k = 0; k < w; k++) this.weightedLanes.push(l);
      // Adjacent lanes: same road, direction, and piece [a0, a1]
      const leftAdj = lanes.find((q) => q.rd === l.rd && q.dir === l.dir && q.a0 === l.a0 && q.a1 === l.a1 && q.idx === l.idx + 1) ?? null;
      const rightAdj = lanes.find((q) => q.rd === l.rd && q.dir === l.dir && q.a0 === l.a0 && q.a1 === l.a1 && q.idx === l.idx - 1) ?? null;
      this.adjMap.set(l, [rightAdj, leftAdj]); // [0] = inner/right (-offLeft), [1] = kerb/left (+offLeft)
    }
  }

  private defaultLaneOffset(type: string, lane: Lane): number {
    if (type === "motorcycle") return (rnd() < 0.55 ? 0.85 : -0.65) + (rnd() - 0.5) * 0.35;
    if (type === "auto_rickshaw") return 0.45 + (rnd() - 0.5) * 0.35;
    if (type === "bus") return lane.idx === lane.n - 1 ? 0.25 : 0;
    return (rnd() - 0.5) * 0.28;
  }

  setChaos(level: ChaosLevel) {
    if (CHAOS_PRESETS[level]) this.chaos = level;
  }

  setHour(hour: number) {
    this.hour = hour;
  }

  setCameraForward(fx: number, fz: number) {
    const l = Math.hypot(fx, fz);
    if (l > 1e-4) { this.camFwd.x = fx / l; this.camFwd.z = fz / l; }
  }

  /** Out-of-view check so spawning/despawning never pops in front of the player. */
  private isInView(x: number, z: number, marginCos = 0.25): boolean {
    const dx = x - this.ego.x, dz = z - this.ego.z;
    const d = Math.hypot(dx, dz);
    if (d < 42) return true; // always too close to pop
    if (d > 165) return false; // lost in distance/fog/buildings
    const dot = (dx * this.camFwd.x + dz * this.camFwd.z) / d;
    return dot > marginCos;
  }

  /** Random lane position near the player biased by road class. */
  private freeSpot(r0: number, r1: number, gap: number, requireOutOfView = true): { lane: Lane; s: number } | null {
    const pool = this.weightedLanes.length ? this.weightedLanes : lanes;
    const cx = this.centre.x, cz = this.centre.z, rMax = r1 + 40;
    const near: Lane[] = [];
    for (let i = 0; i < pool.length; i++) {
      const l = pool[i];
      if (l.length < 24) continue;
      // Fast axis-aligned distance check to segment
      const d = l.axis === 0
        ? Math.hypot(Math.max(l.a0 - cx, 0, cx - l.a1), l.road - cz)
        : Math.hypot(l.road - cx, Math.max(l.a0 - cz, 0, cz - l.a1));
      if (d <= rMax) near.push(l);
    }
    const use = near.length ? near : pool;
    for (let k = 0; k < 80; k++) {
      const lane = use[Math.floor(rnd() * use.length)];
      if (lane.length < 24) continue;
      const s = 8 + rnd() * (lane.length - 16);
      const p = lanePoint(lane, s);
      const d = Math.hypot(p.x - cx, p.y - cz);
      if (d < r0 || d > r1) continue;
      if (requireOutOfView && this.isInView(p.x, p.y, 0.35)) continue;
      if (approaches(lane).some((a) => Math.abs(a.s - s) < 10)) continue;
      const hd = laneHeading(lane, s);
      let blocked = false;
      this.hash.query(p.x, p.y, gap + 12, (c) => {
        if (blocked) return;
        if (obbOverlap2D(p.x, p.y, hd, 5.5, 1.35, c.x, c.z, c.h, c.L * 0.5, c.W * 0.5, 2.2)) blocked = true;
      });
      if (!blocked && Math.hypot(p.x - this.ego.x, p.y - this.ego.z) > 14) return { lane, s };
    }
    return null;
  }

  private freeKerbSpot(r0: number, r1: number, gap: number): { lane: Lane; s: number } | null {
    const kerbLanes = lanes.filter((l) => l.idx === l.n - 1 && l.rd.park >= 2.0 && l.length > 45);
    if (!kerbLanes.length) return null;
    for (let k = 0; k < 64; k++) {
      const lane = kerbLanes[Math.floor(rnd() * kerbLanes.length)];
      const s = 18 + rnd() * (lane.length - 36);
      const p = lanePoint(lane, s, lane.width / 2 + 0.8);
      const d = Math.hypot(p.x - this.centre.x, p.y - this.centre.z);
      if (d < r0 || d > r1) continue;
      if (approaches(lane).some((a) => Math.abs(a.s - s) < 22)) continue;
      const hd = laneHeading(lane, s);
      let blocked = false;
      this.hash.query(p.x, p.y, gap + 10, (c) => {
        if (blocked) return;
        if (obbOverlap2D(p.x, p.y, hd, 3.2, 1.2, c.x, c.z, c.h, c.L * 0.5, c.W * 0.5, 2.5)) blocked = true;
      });
      if (!blocked) return { lane, s };
    }
    return null;
  }

  private placePhys(c: Car) {
    if (c.conn) {
      const q = connectorPoint(c.conn, c.u);
      c.tx = q.x; c.tz = q.z; c.th = q.h;
      return;
    }
    const baseOff = c.offLeft + c.lcBlend;
    const p = lanePoint(c.lane, c.s, baseOff);
    c.tx = p.x; c.tz = p.y;
    const baseH = c.wrongWay ? wrapAngle(laneHeading(c.lane, c.s) + Math.PI) : laneHeading(c.lane, c.s);
    const latTilt = c.v > 0.8 ? Math.max(-0.28, Math.min(0.28, c.latVel / Math.max(c.v, 2.5))) : 0;
    c.th = wrapAngle(baseH + latTilt);
  }

  /** Advance traffic using a fixed 30 Hz timestep + smooth render interpolation. */
  step(dt: number, t: number, ego: { x: number; z: number; h: number; L: number; W: number; v: number }, peds: { x: number; z: number }[] = []) {
    this.centre.x = ego.x; this.centre.z = ego.z;
    this.ego = ego;
    this.pedBuf = peds;

    // Detect external lane moves (test scenarios) before stepping
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      if (c.lane !== c.prevLane) {
        c.conn = null; c.plan = undefined; c.cleared = null; c.lcBlend = 0; c.latVel = 0; c.stuckT = 0;
        c.wrongWay = false; c.breakdownT = 0; c.kerbStopT = 0; c.suddenBrakeT = 0; c.hazard = false;
        this.placePhys(c);
        c.px = c.x = c.tx; c.pz = c.z = c.tz; c.ph = c.h = c.th;
        c.prevLane = c.lane;
      }
    }

    const clampedDt = Math.min(0.15, Math.max(0, dt));
    this.accum += clampedDt;
    while (this.accum >= FIXED_DT) {
      this.accum -= FIXED_DT;
      this.simClock += FIXED_DT;
      this.fixedStep(FIXED_DT, t);
    }

    // Interpolate display/sensor pose so visual, LiDAR, collisions and ID pass match 1:1
    const alpha = Math.min(1, this.accum / FIXED_DT);
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      if (!c.visible) continue;
      if (c.parked) {
        c.x = c.tx; c.z = c.tz; c.h = c.th;
        continue;
      }
      // Skip interpolation on large jumps (respawns/teleports)
      if ((c.tx - c.px) * (c.tx - c.px) + (c.tz - c.pz) * (c.tz - c.pz) > 16) {
        c.x = c.tx; c.z = c.tz; c.h = c.th;
      } else {
        c.x = c.px + (c.tx - c.px) * alpha;
        c.z = c.pz + (c.tz - c.pz) * alpha;
        c.h = lerpAngle(c.ph, c.th, alpha);
      }
    }
  }

  private emitHorn(c: Car, kind: HornEvent["kind"]) {
    if (c.hornCooldown > 0) return;
    const ch = CHAOS_PRESETS[this.chaos];
    if (rnd() > ch.hornRate) { c.hornCooldown = 2.0 + rnd() * 2.0; return; }
    c.hornCooldown = 4.5 + rnd() * 7.0;
    this.hornEvents++;
    if (this.onHorn) {
      const pitch = kind === "bike" ? 560 + rnd() * 120 : kind === "auto" ? 460 + rnd() * 80 : kind === "heavy" ? 210 + rnd() * 55 : 380 + rnd() * 70;
      this.onHorn({ x: c.x, z: c.z, pitch, duration: 0.18 + rnd() * 0.3, kind });
    }
  }

  private fixedStep(dt: number, t: number) {
    const ch = CHAOS_PRESETS[this.chaos];
    const ego = this.ego;
    const peds = this.pedBuf;
    const byLane = this.byLane, byConn = this.byConn;
    for (const arr of byLane.values()) arr.length = 0;
    for (const arr of byConn.values()) arr.length = 0;

    // Save previous poses & rebuild spatial hash
    this.hash.clear();
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      if (!c.visible) continue;
      c.px = c.tx; c.pz = c.tz; c.ph = c.th;
      this.hash.insert(c);
      if (c.parked) { c.conn = null; c.v = 0; c.accel = 0; c.braking = false; }
      if (c.conn) {
        let arr = byConn.get(c.conn); if (!arr) { arr = []; byConn.set(c.conn, arr); }
        arr.push(c);
      } else {
        let arr = byLane.get(c.lane); if (!arr) { arr = []; byLane.set(c.lane, arr); }
        arr.push(c);
      }
    }
    for (const arr of byLane.values()) if (arr.length > 1) arr.sort((a, b) => a.s - b.s);
    for (const arr of byConn.values()) if (arr.length > 1) arr.sort((a, b) => a.u - b.u);

    const fx = Math.cos(ego.h), fz = -Math.sin(ego.h), lx = fz, lz = -fx;
    const egoC0x = ego.x + fx * ego.L / 2 + lx * ego.W / 2, egoC0z = ego.z + fz * ego.L / 2 + lz * ego.W / 2;
    const egoC1x = ego.x + fx * ego.L / 2 - lx * ego.W / 2, egoC1z = ego.z + fz * ego.L / 2 - lz * ego.W / 2;
    const egoC2x = ego.x - fx * ego.L / 2 + lx * ego.W / 2, egoC2z = ego.z - fz * ego.L / 2 + lz * ego.W / 2;
    const egoC3x = ego.x - fx * ego.L / 2 - lx * ego.W / 2, egoC3z = ego.z - fz * ego.L / 2 - lz * ego.W / 2;

    const firstAfter = (lane: Lane, s: number): Car | null => {
      const arr = byLane.get(lane);
      if (!arr) return null;
      for (let i = 0; i < arr.length; i++) if (arr[i].s >= s && !arr[i].wrongWay) return arr[i];
      return null;
    };

    const twoWheelHorn = (type: string): HornEvent["kind"] =>
      type === "motorcycle" ? "bike" : type === "auto_rickshaw" ? "auto" : type === "truck" || type === "bus" ? "heavy" : "car";

    for (let ci = 0; ci < this.cars.length; ci++) {
      const c = this.cars[ci];
      if (!c.visible) continue;
      if (c.hornCooldown > 0) c.hornCooldown -= dt;
      if (c.lcCooldown > 0) c.lcCooldown -= dt;
      if (c.kerbCooldown > 0) c.kerbCooldown -= dt;
      if (c.parked) {
        c.v = 0; c.accel = 0; c.braking = false; c.indicator = 0; c.hazard = false;
        this.placePhys(c);
        c.prevLane = c.lane;
        continue;
      }

      // Rare ambient events (never in isolated test scenarios)
      if (!this.scenarioActive && !c.conn) {
        if (c.breakdownT > 0) {
          c.breakdownT -= dt; c.hazard = true; c.v = Math.max(0, c.v - 3.5 * dt); c.braking = true;
          if (c.breakdownT <= 0) c.hazard = false;
        } else if (c.suddenBrakeT > 0) {
          c.suddenBrakeT -= dt;
        } else if (c.kerbStopT > 0) {
          c.kerbStopT -= dt;
          if (c.kerbStopT <= 0) { c.hazard = false; c.indicator = 0; }
        } else if (rnd() < (ch.breakdownRate / 60) * dt && c.lane.idx === c.lane.n - 1 && (c.type === "sedan" || c.type === "hatchback" || c.type === "auto_rickshaw") && Math.hypot(c.tx - ego.x, c.tz - ego.z) > 28) {
          c.breakdownT = 18 + rnd() * 22; c.hazard = true; c.targetOff = c.lane.width / 2 - c.W * 0.35;
        } else if (rnd() < (ch.suddenBrakeRate / 60) * dt && c.v > 5.5) {
          c.suddenBrakeT = 0.8 + rnd() * 1.1;
        }
      }

      // Decay smooth lateral blend from lane change
      if (Math.abs(c.lcBlend) > 0.005) {
        c.lcBlend *= Math.exp(-3.4 * dt);
        if (Math.abs(c.lcBlend) < 0.01) c.lcBlend = 0;
      }

      const pr = c.profile;
      const s0 = pr.minGap * (c.type === "motorcycle" ? 0.85 : 1.0);
      const T = pr.headwayT * ch.headwayMul;
      const aMax = pr.accel;
      const bComf = pr.comfDecel;

      let gap = 1e9, dv = 0, blockedBy: Car | null = null, atRed = false, holdDist = 1e9;
      const lead = (g: number, v: number, who: Car | null = null) => {
        if (g < gap) { gap = Math.max(g, 0.05); dv = c.v - v; blockedBy = who; }
      };
      const hold = (d: number) => {
        if (d < holdDist) holdDist = d;
        lead(d + s0 * 0.82, 0, null);
      };

      const isTwo = c.type === "motorcycle";
      const isAuto = c.type === "auto_rickshaw";
      const isBus = c.type === "bus";

      if (c.breakdownT > 0 || c.suddenBrakeT > 0 || c.kerbStopT > 0) {
        hold(c.suddenBrakeT > 0 ? 1.5 : 0.4);
      }

      if (c.wrongWay) {
        // Rare residential wrong-way two-wheeler: hugs far kerb, moves slowly, yields to oncoming
        c.targetOff = c.lane.width / 2 - 0.5;
        this.hash.gather(c.tx, c.tz, 24, this.nearBuf);
        for (let i = 0; i < this.nearBuf.length; i++) {
          const q = this.nearBuf[i]; if (q === c || q.parked) continue;
          const dx = q.tx - c.tx, dz = q.tz - c.tz;
          const fwdD = dx * Math.cos(c.th) - dz * Math.sin(c.th);
          const latD = Math.abs(dx * (-Math.sin(c.th)) - dz * Math.cos(c.th));
          if (fwdD > 0 && fwdD < 20 && latD < (c.W + q.W) * 0.5 + 0.55) {
            lead(fwdD - (c.L + q.L) / 2, 0, q);
            this.emitHorn(c, "bike");
          }
        }
        // Also yield to ego
        {
          const dx = ego.x - c.tx, dz = ego.z - c.tz;
          const fwdD = dx * Math.cos(c.th) - dz * Math.sin(c.th);
          const latD = Math.abs(dx * (-Math.sin(c.th)) - dz * Math.cos(c.th));
          if (fwdD > 0 && fwdD < 24 && latD < (c.W + ego.W) * 0.5 + 0.6) lead(fwdD - (c.L + ego.L) / 2, 0, null);
        }
      } else if (c.conn) {
        // ---- on a junction path ----
        const cn = c.conn, arr = byConn.get(cn)!;
        const k = arr.indexOf(c);
        c.indicator = cn.turn === "left" ? 1 : cn.turn === "right" ? -1 : 0;
        if (k >= 0 && k + 1 < arr.length) {
          const o = arr[k + 1];
          lead(o.u - c.u - (o.L + c.L) / 2, o.v, o);
        }
        const oNext = firstAfter(cn.to, cn.sTo);
        if (oNext) lead(cn.length - c.u + oNext.s - cn.sTo - (oNext.L + c.L) / 2, oNext.v, oNext);

        // Check crossing vehicles, ego and pedestrians ahead along the connector via spatial hash
        this.hash.gather(c.tx, c.tz, 18, this.nearBuf);
        for (let d = 2.5; d <= 14; d += 2.8) {
          const pt = connectorPoint(cn, Math.min(cn.length, c.u + d));
          if (Math.hypot(pt.x - ego.x, pt.z - ego.z) < (ego.W + c.W) * 0.5 + 1.0) {
            lead(d - c.L / 2 - 1.4, 0, null); break;
          }
          let pedHit = false;
          for (let j = 0; j < peds.length; j++) {
            if (Math.hypot(peds[j].x - pt.x, peds[j].z - pt.z) < 1.7) { hold(d - c.L / 2 - 1.3); pedHit = true; break; }
          }
          if (pedHit) break;
          if (d <= 10) {
            let crossHit = false;
            for (let i = 0; i < this.nearBuf.length; i++) {
              const q = this.nearBuf[i];
              if (q === c || q.conn === cn) continue;
              const dd = Math.hypot(q.tx - pt.x, q.tz - pt.z);
              if (dd < (q.W + c.W) * 0.5 + 0.85 && this.ahead(c, q)) {
                lead(d - c.L / 2 - 1.1, Math.min(q.v, 0), q);
                crossHit = true; break;
              }
            }
            if (crossHit) break;
          }
        }
      } else {
        // ---- on a lane ----
        const lane = c.lane, arr = byLane.get(lane)!;
        const k = arr.indexOf(c);
        const aps = approaches(lane);
        let ap: Approach | null = null;
        for (let i = 0; i < aps.length; i++) {
          if (aps[i].s > c.s + c.L / 2 - 2.5) { ap = aps[i]; break; }
        }
        if (ap && (!c.plan || c.plan.jn !== ap.jn)) c.plan = { jn: ap.jn, conn: this.choose(c, lane, ap) };
        const plan = c.plan && ap && c.plan.jn === ap.jn ? c.plan : null;
        const turnAt = plan?.conn ? plan.conn.sFrom : Infinity;

        // Signal indicator for upcoming junction turn
        if (plan?.conn && ap && ap.s - c.s < 32 && c.kerbStopT <= 0) {
          c.indicator = plan.conn.turn === "left" ? 1 : plan.conn.turn === "right" ? -1 : 0;
        } else if (Math.abs(c.lcBlend) < 0.12 && c.kerbStopT <= 0) {
          c.indicator = 0;
        }

        // Leader detection (lateral-aware so two-wheelers can filter past wide gaps!)
        let leaderCar: Car | null = null;
        if (k >= 0) {
          for (let j = k + 1; j < arr.length; j++) {
            const o = arr[j];
            if (o.s - o.L / 2 >= turnAt + 2) break;
            if (o.wrongWay) continue;
            const latSep = Math.abs((o.offLeft + o.lcBlend) - (c.offLeft + c.lcBlend));
            const minLat = (o.W + c.W) * 0.5 + (isTwo ? 0.25 : 0.42);
            if (latSep < minLat) {
              const g = o.s - c.s - (o.L + c.L) / 2;
              if (g > -c.L * 0.3) {
                lead(g, o.v, o);
                leaderCar = o;
                break;
              }
            }
          }
        }
        // Check vehicles from adjacent lane that are encroaching laterally into our path
        const adjs = this.adjMap.get(lane);
        if (adjs) {
          for (let ai = 0; ai < 2; ai++) {
            const al = adjs[ai]; if (!al) continue;
            const alArr = byLane.get(al); if (!alArr) continue;
            const sideSign = ai === 1 ? 1 : -1;
            for (let j = 0; j < alArr.length; j++) {
              const o = alArr[j];
              if (o.s < c.s - 2 || o.s > c.s + 38) continue;
              const oRel = (o.offLeft + o.lcBlend) + sideSign * lane.width;
              if (Math.abs(oRel - (c.offLeft + c.lcBlend)) < (o.W + c.W) * 0.5 + 0.3) {
                lead(o.s - c.s - (o.L + c.L) / 2, o.v, o);
              }
            }
          }
        }

        if (plan?.conn) {
          const pl = byConn.get(plan.conn);
          if (pl?.length) lead(plan.conn.sFrom - c.s + pl[0].u - (pl[0].L + c.L) / 2, pl[0].v, pl[0]);
        } else if (!leaderCar && lane.next) {
          const o = firstAfter(lane.next, 0);
          if (o) {
            const latSep = Math.abs(o.offLeft - c.offLeft);
            if (latSep < (o.W + c.W) * 0.5 + 0.38) lead(lane.length - c.s + o.s - (o.L + c.L) / 2, o.v, o);
          }
        }

        // Player car footprint in lane coordinates
        {
          let sMin = 1e9, sMax = -1e9, oMin = 1e9, oMax = -1e9;
          const q0 = laneLocal(lane, egoC0x, egoC0z), q1 = laneLocal(lane, egoC1x, egoC1z);
          const q2 = laneLocal(lane, egoC2x, egoC2z), q3 = laneLocal(lane, egoC3x, egoC3z);
          sMin = Math.min(q0.s, q1.s, q2.s, q3.s); sMax = Math.max(q0.s, q1.s, q2.s, q3.s);
          oMin = Math.min(q0.offLeft, q1.offLeft, q2.offLeft, q3.offLeft);
          oMax = Math.max(q0.offLeft, q1.offLeft, q2.offLeft, q3.offLeft);
          const myOff = c.offLeft + c.lcBlend;
          if (oMax > myOff - c.W / 2 - 0.45 && oMin < myOff + c.W / 2 + 0.45 && sMax > c.s && sMin - c.s < 75) {
            const egoAlong = Math.max(0, ego.v * Math.cos(ego.h - laneHeading(lane, Math.min(Math.max(c.s, 0), lane.length))));
            const ge = sMin - c.s - c.L / 2;
            if (ge > -c.L) lead(ge, egoAlong, null);
          }
        }

        // Pedestrians & animals near our lane corridor
        for (let i = 0; i < peds.length; i++) {
          const pd = peds[i];
          if (Math.abs(pd.x - c.tx) > 42 || Math.abs(pd.z - c.tz) > 42) continue;
          const q = laneLocal(lane, pd.x, pd.z);
          if (Math.abs(q.offLeft) < lane.width / 2 + 0.9) {
            const g = q.s - c.s - c.L / 2 - 1.5;
            if (g > -1 && g < 36) hold(g);
          }
        }

        // Junction control
        if (ap) {
          const j = ap.jn, d = ap.s - (c.s + c.L / 2);
          const egoIn = Math.abs(ego.x - j.x) < j.hx + 2 && Math.abs(ego.z - j.z) < j.hz + 2;
          if (egoIn && d > 1 && d < 42 && (c.v * c.v) / (2 * 6) < d + 2) hold(d);
          const sigRes = this.control(c, ap, plan?.conn ?? null, t, dt, hold, ch);
          if (sigRes === "red") atRed = true;
        }

        // ---- Auto-rickshaw passenger stops & bus stops ----
        if (!this.scenarioActive && c.kerbStopT <= 0 && c.kerbCooldown <= 0 && lane.idx === lane.n - 1 && (!ap || ap.s - c.s > 26)) {
          if (isAuto && rnd() < 0.08 * ch.kerbStopRate * dt) {
            c.kerbStopT = 3.2 + rnd() * 3.5; c.kerbCooldown = 28 + rnd() * 30;
            c.indicator = 1; c.hazard = true; c.targetOff = lane.width / 2 - c.W * 0.4;
            this.kerbStops++;
          } else if (isBus && rnd() < 0.055 * ch.kerbStopRate * dt) {
            c.kerbStopT = 4.5 + rnd() * 4.5; c.kerbCooldown = 36 + rnd() * 40;
            c.indicator = 1; c.targetOff = lane.width / 2 - c.W * 0.45;
            this.kerbStops++;
          }
        }

        // ---- Two-wheeler gap filtering & front gathering at red lights ----
        if (isTwo && c.kerbStopT <= 0 && c.breakdownT <= 0) {
          const wantFilter = (atRed || (leaderCar && leaderCar.v < 4.5)) && rnd() < ch.filterChance;
          if (wantFilter && c.lcCooldown <= 0) {
            const best = this.findFilterOffset(c, lane, arr);
            if (best !== null && Math.abs(best - c.targetOff) > 0.2) {
              c.targetOff = best;
              c.lcCooldown = 0.7 + rnd() * 0.9;
            }
          } else if (!atRed && !leaderCar && c.v > 6 && Math.abs(c.targetOff) > 1.2) {
            c.targetOff = 0.75;
          }
        }

        // ---- MOBIL-style lane change & overtaking ----
        if (!isTwo && !plan?.conn && c.lcCooldown <= 0 && c.kerbStopT <= 0 && c.breakdownT <= 0 && lane.n >= 2 && (!ap || ap.s - c.s > 28)) {
          if (leaderCar && (leaderCar.v < c.v0 * 0.78 || leaderCar.kerbStopT > 0 || leaderCar.breakdownT > 0 || leaderCar.parked)) {
            this.tryLaneChange(c, lane, gap, dv, ch, byLane);
          } else if (isBus && lane.idx !== lane.n - 1 && rnd() < 0.15 * dt) {
            this.tryLaneChange(c, lane, gap, dv, ch, byLane, 1); // buses prefer kerb lane
          }
        }

        // ---- Horns when blocked behind a kerb stop / breakdown / slow leader ----
        const blk = blockedBy as Car | null;
        if (blk && c.v < 1.2 && !atRed && !ap && (blk.kerbStopT > 0 || blk.breakdownT > 0 || (blk.parked && !c.parked))) {
          this.emitHorn(c, twoWheelHorn(c.type));
        }
        // Cut-in horn
        if (leaderCar && leaderCar.v < c.v - 3.5 && gap < 6.5 && !atRed) {
          this.emitHorn(c, twoWheelHorn(c.type));
        }
      }

      // ---- Smooth continuous lateral motion (overlap-checked) ----
      const prevOff = c.offLeft;
      const maxLatOff = Math.max(0.2, c.lane.width * 0.5 - c.W * 0.44 + (isTwo ? 0.55 : 0.08));
      const clampedTarget = THREE.MathUtils.clamp(c.targetOff, -maxLatOff, maxLatOff);
      const latErr = clampedTarget - c.offLeft;
      const maxLatSpeed = isTwo ? 2.1 : isAuto ? 1.35 : 1.05;
      const wantLatV = THREE.MathUtils.clamp(latErr * 2.4, -maxLatSpeed, maxLatSpeed);
      c.latVel += (wantLatV - c.latVel) * Math.min(1, dt * 6.5);
      if (!c.conn) c.offLeft += c.latVel * dt;

      // ---- IDM + vehicle-physics longitudinal dynamics (mass/load, wet grip, corner grip, jerk limit) ----
      const pSpec = VEHICLE_PHYSICS[c.type] ?? VEHICLE_PHYSICS.sedan;
      const grip = 1.0 - this.wetness * 0.38; // wet asphalt increases stopping distance & lowers cornering grip
      const pwrAccel = Math.min(pSpec.maxAccel, pSpec.powerW / (c.massKg * Math.max(c.v, 2.8)));
      const aEff = Math.min(aMax, pwrAccel);
      const bEff = Math.min(bComf, pSpec.maxDecel * grip * 0.55);
      // Curvature grip-limited speed (heavy buses/trucks slow more in turns and roundabouts)
      const turnR = c.conn ? Math.max(pSpec.minTurnR, c.conn.jn.type === "roundabout" ? 16 : 9) : c.lane.arc ? c.lane.arc.r : 999;
      const cornerCap = Math.sqrt(Math.max(1.5, grip * pSpec.cornerGripG * 9.81 * turnR));
      const speedCap = c.conn
        ? Math.min(c.v0 * ch.speedMul, cornerCap, c.conn.jn.type === "roundabout" ? 8.0 : 9.0)
        : c.wrongWay
          ? Math.min(4.8, c.v0 * 0.45)
          : c.lane.arc
            ? Math.min(c.v0 * ch.speedMul, cornerCap, 10.5)
            : Math.min(c.v0 * ch.speedMul, c.lane.kmh / 3.6 + 1.8);
      const v0 = Math.max(2.0, speedCap);
      const sStar = s0 + Math.max(0, c.v * T + (c.v * dv) / (2 * Math.sqrt(Math.max(0.2, aEff * bEff))));
      const freeTerm = 1 - Math.pow(c.v / v0, 4);
      const intTerm = Math.pow(sStar / Math.max(gap, 0.08), 2);
      const rawAcc = aEff * (freeTerm - intTerm);
      const minDecel = -pSpec.maxDecel * grip;
      const clampedAcc = c.suddenBrakeT > 0 ? Math.max(minDecel, Math.min(-3.0 * grip, rawAcc)) : Math.max(minDecel, Math.min(pwrAccel, rawAcc));
      // Limit longitudinal jerk for organic starts & stops (emergency hard braking bypasses softly)
      const maxDA = (clampedAcc < -4.5 ? pSpec.maxJerk * 2.2 : pSpec.maxJerk) * dt;
      const acc = c.prevAccel + THREE.MathUtils.clamp(clampedAcc - c.prevAccel, -maxDA, maxDA);
      c.prevAccel = acc;
      c.accel = acc;
      c.v = Math.max(0, c.v + acc * dt);
      c.braking = (acc < -1.15 && c.v > 0.35) || (c.v < 0.25 && (atRed || c.kerbStopT > 0 || holdDist < 4));
      c.reversing = false;

      // ---- Deadlock detection & legal yielding resolution ----
      const legallyWaiting = atRed || c.parked || c.kerbStopT > 0 || c.breakdownT > 0 || c.suddenBrakeT > 0;
      if (c.v < 0.25 && !legallyWaiting) {
        c.stuckT += dt;
        if (c.stuckT > this.maxStuckS) this.maxStuckS = c.stuckT;
        if (c.stuckT > 14 && c.lane) {
          const aps = approaches(c.lane);
          const ap = aps.find((a) => a.s > c.s - 2 && a.s - c.s < 20);
          if (ap && ap.control !== "signal") {
            c.cleared = ap.jn;
            c.stuckT = 0;
            this.deadlockYields++;
            this.emitHorn(c, twoWheelHorn(c.type));
          } else if (c.stuckT > 28 && !this.scenarioActive && !this.isInView(c.tx, c.tz, 0.1)) {
            this.respawn(c);
            continue;
          }
        }
      } else {
        c.stuckT = Math.max(0, c.stuckT - dt * 2);
      }

      // ---- Advance along lane or connector with speculative zero-overlap guard ----
      const prevLane = c.lane, prevS = c.s, prevConn = c.conn, prevU = c.u, prevPlan = c.plan;
      const prevTx = c.tx, prevTz = c.tz, prevTh = c.th, prevBlend = c.lcBlend;
      const ds = c.v * dt * (c.wrongWay ? -1 : 1);
      let respawned = false;
      if (c.conn) {
        c.u += Math.abs(ds);
        if (c.u >= c.conn.length) {
          const cn = c.conn;
          c.lane = cn.to; c.s = cn.sTo + (c.u - cn.length);
          c.conn = null; c.plan = undefined; c.cleared = null; c.indicator = 0;
          c.offLeft = this.defaultLaneOffset(c.type, c.lane); c.targetOff = c.offLeft;
        }
      } else {
        c.s += ds;
        if (c.wrongWay && c.s < 6) {
          this.respawn(c); continue;
        }
        const pc = c.plan?.conn;
        if (!c.wrongWay && pc && c.s >= pc.sFrom) {
          c.conn = pc; c.u = c.s - pc.sFrom; c.plan = undefined; c.offLeft = 0; c.targetOff = 0; c.lcBlend = 0;
        } else if (c.s > c.lane.length) {
          if (c.lane.next) {
            c.s -= c.lane.length; c.lane = c.lane.next; c.plan = undefined; c.cleared = null; c.amberCommit = null;
          } else {
            this.respawn(c); respawned = true;
          }
        }
      }
      if (respawned) continue;

      this.placePhys(c);

      // Speculative OBB overlap check against spatial hash: if move would touch another car, hold previous position!
      this.hash.gather(c.tx, c.tz, Math.max(c.L, 12) + 4, this.nearBuf);
      let hitNew = false;
      for (let i = 0; i < this.nearBuf.length; i++) {
        const q = this.nearBuf[i];
        if (q === c) continue;
        if (obbOverlap2D(c.tx, c.tz, c.th, c.L * 0.5, c.W * 0.5, q.tx, q.tz, q.th, q.L * 0.5, q.W * 0.5, 0.08)) {
          // Only block if this move actually created or worsened overlap
          const was = obbOverlap2D(prevTx, prevTz, prevTh, c.L * 0.5, c.W * 0.5, q.tx, q.tz, q.th, q.L * 0.5, q.W * 0.5, 0.08);
          if (!was) { hitNew = true; break; }
          const dNew = (c.tx - q.tx) * (c.tx - q.tx) + (c.tz - q.tz) * (c.tz - q.tz);
          const dOld = (prevTx - q.tx) * (prevTx - q.tx) + (prevTz - q.tz) * (prevTz - q.tz);
          if (dNew < dOld) { hitNew = true; break; }
        }
      }
      if (hitNew) {
        c.lane = prevLane; c.s = prevS; c.conn = prevConn; c.u = prevU; c.plan = prevPlan;
        c.offLeft = prevOff; c.latVel = 0; c.lcBlend = prevBlend;
        c.tx = prevTx; c.tz = prevTz; c.th = prevTh;
        c.v = 0; c.braking = true; c.accel = -3.0;
        this.overlapEvents++;
      }

      // Update wheel spin, steering-rate-limited angle & damped-spring chassis motion (Sections 3 & 5)
      const wr = c.type === "motorcycle" ? 0.31 : c.type === "auto_rickshaw" ? 0.22 : c.type === "bus" || c.type === "truck" ? 0.5 : 0.34;
      c.wheelSpin += (c.v * dt) / wr;
      const dH = wrapAngle(c.th - prevTh);
      const yawRate = dt > 1e-4 ? dH / dt : 0;
      const wantSteer = THREE.MathUtils.clamp((yawRate * pSpec.wheelbase) / Math.max(c.v, 2.5), -0.52, 0.52);
      const maxDS = pSpec.maxSteerRate * dt;
      c.steerAngle += THREE.MathUtils.clamp(wantSteer - c.steerAngle, -maxDS, maxDS);

      // Damped harmonic springs: dip under braking, rebound & settle after stopping!
      const wantPitch = THREE.MathUtils.clamp(-c.accel * (c.type === "bus" || c.type === "truck" ? 0.011 : 0.014), -0.075, 0.06);
      const latAcc = c.v * yawRate;
      const wantRoll = THREE.MathUtils.clamp(latAcc * (c.type === "bus" || c.type === "truck" ? 0.015 : 0.011), -0.1, 0.1);
      const wantLean = isTwo ? THREE.MathUtils.clamp(latAcc * 0.036, -0.34, 0.34) : 0;
      const sk = pSpec.springK, sd = pSpec.springD;
      c.pitchVel += ((wantPitch - c.pitch) * sk - c.pitchVel * sd) * dt;
      c.pitch += c.pitchVel * dt;
      c.rollVel += ((wantRoll - c.roll) * sk - c.rollVel * sd) * dt;
      c.roll += c.rollVel * dt;
      c.leanVel += ((wantLean - c.lean) * (sk * 1.1) - c.leanVel * (sd * 1.1)) * dt;
      c.lean += c.leanVel * dt;
      c.prevLane = c.lane;
    }

    // ---- Overlap prevention pass disabled when speculative guard holds ----
    // (resolveOverlaps only checks parked-vs-spawned leftovers via spatial hash without fighting c.s)
    // ---- Keep traffic concentrated around player, respecting time-of-day density ----
    this.respawnT -= dt;
    if (this.respawnT <= 0 && !this.scenarioActive) {
      this.respawnT = 0.45;
      const tod = timeDensityMul(this.hour);
      const wantActive = Math.max(20, Math.min(this.maxCount, Math.round(this.targetCount * tod)));
      let activeCount = 0;
      for (let i = 0; i < this.cars.length; i++) if (this.cars[i].visible) activeCount++;

      for (let i = 0; i < this.cars.length; i++) {
        const c = this.cars[i];
        if (!c.visible) {
          if (activeCount < wantActive) {
            if (this.trySpawnInto(c)) activeCount++;
          }
          continue;
        }
        const dist = Math.hypot(c.tx - ego.x, c.tz - ego.z);
        if (dist > KEEP_R && !this.isInView(c.tx, c.tz, 0.25)) {
          if (activeCount > wantActive) {
            c.visible = false; activeCount--;
          } else {
            this.respawn(c);
          }
        }
      }
    }
  }

  /** Pick a safe lateral gap slot for a filtering two-wheeler on the current lane. */
  private findFilterOffset(c: Car, lane: Lane, arr: Car[]): number | null {
    const candidates = [lane.width * 0.42, -lane.width * 0.42, 0.0, lane.width * 0.58];
    let best: number | null = null, bestScore = -1e9;
    for (const off of candidates) {
      let clear = true, minFwd = 30;
      for (let i = 0; i < arr.length; i++) {
        const o = arr[i];
        if (o === c) continue;
        const ds = o.s - c.s;
        if (ds < -c.L - 0.5 || ds > 22) continue;
        const dLat = Math.abs(o.offLeft - off);
        if (dLat < (o.W + c.W) * 0.5 + 0.38) {
          if (ds < (o.L + c.L) * 0.5 + 0.6) { clear = false; break; }
          minFwd = Math.min(minFwd, ds);
        }
      }
      if (!clear) continue;
      // Prefer moving left/kerb side slightly (keep-left convention) and closer to target
      const score = minFwd - Math.abs(off - c.offLeft) * 1.4 + (off > 0 ? 0.5 : 0);
      if (score > bestScore) { bestScore = score; best = off; }
    }
    return best;
  }

  /** MOBIL-style lane change evaluation between adjacent lanes of the same road direction. */
  private tryLaneChange(c: Car, lane: Lane, curGap: number, curDv: number, ch: typeof CHAOS_PRESETS["normal"], byLane: Map<Lane, Car[]>, forceSide?: 0 | 1) {
    const adjs = this.adjMap.get(lane);
    if (!adjs) return;
    const sides: (0 | 1)[] = forceSide !== undefined ? [forceSide] : [0, 1]; // prefer inner/right overtake, then left
    for (const side of sides) {
      const target = adjs[side];
      if (!target) continue;
      const tArr = byLane.get(target);
      let front: Car | null = null, rear: Car | null = null;
      if (tArr) {
        for (let i = 0; i < tArr.length; i++) {
          const o = tArr[i];
          if (o.s >= c.s) { front = o; break; }
          rear = o;
        }
      }
      const fGap = front ? front.s - c.s - (front.L + c.L) * 0.5 : 999;
      const rGap = rear ? c.s - rear.s - (rear.L + c.L) * 0.5 : 999;
      // Safety criterion: adequate front & rear gap, plus ego check
      const minFront = Math.max(4.5, c.v * 0.7);
      const minRear = Math.max(4.5, (rear ? rear.v : 0) * 0.9);
      if (fGap < minFront || rGap < minRear) continue;
      // Check player car and physical OBB clearance in target lane
      const qEgo = laneLocal(target, this.ego.x, this.ego.z);
      if (Math.abs(qEgo.offLeft) < target.width * 0.55 + 0.8 && Math.abs(qEgo.s - c.s) < 12) continue;
      const tOff = this.defaultLaneOffset(c.type, target);
      const tPt = lanePoint(target, c.s, tOff), tH = laneHeading(target, c.s);
      let hitAdj = false;
      this.hash.query(tPt.x, tPt.y, Math.max(c.L, 12) + 4, (o) => {
        if (hitAdj || o === c) return;
        if (obbOverlap2D(tPt.x, tPt.y, tH, c.L * 0.5, c.W * 0.5, o.tx, o.tz, o.th, o.L * 0.5, o.W * 0.5, 1.0)) hitAdj = true;
      });
      if (hitAdj) continue;
      // Incentive criterion: target lane clearly faster / more open
      const fSpeed = front ? front.v : c.v0;
      const gain = fGap - curGap + (fSpeed - (c.v - curDv)) * 2.5;
      const thresh = (4.5 / Math.max(0.25, ch.laneChangeRate)) * (0.6 + c.profile.politeness);
      if (forceSide === undefined && gain < thresh) continue;

      // Execute smooth lane change: offset lcBlend so world position doesn't snap!
      const sideSign = side === 1 ? 1 : -1;
      const oldOff = c.offLeft + c.lcBlend;
      c.lane = target;
      c.prevLane = target;
      c.plan = undefined;
      c.indicator = side === 1 ? 1 : -1;
      c.offLeft = this.defaultLaneOffset(c.type, target);
      c.targetOff = c.offLeft;
      c.lcBlend = oldOff - sideSign * target.width - c.offLeft;
      c.lcCooldown = 3.5 + rnd() * 4.0;
      this.laneChanges++;
      return;
    }
  }

  private trySpawnInto(c: Car): boolean {
    const spot = this.freeSpot(SPAWN_R0, SPAWN_R1, 14, true);
    if (!spot) return false;
    c.visible = true;
    c.parked = c.kerbParked ?? false;
    c.lane = spot.lane; c.s = spot.s; c.conn = null; c.u = 0; c.plan = undefined; c.cleared = null;
    c.waitT = 0; c.stuckT = 0; c.lcBlend = 0; c.latVel = 0; c.indicator = 0; c.hazard = false;
    c.kerbStopT = 0; c.breakdownT = 0; c.suddenBrakeT = 0; c.amberCommit = null;
    c.wrongWay = !this.scenarioActive && c.type === "motorcycle" && spot.lane.rd.cls === "residential" && rnd() < CHAOS_PRESETS[this.chaos].wrongWayRate;
    c.offLeft = c.wrongWay ? spot.lane.width / 2 - 0.5 : this.defaultLaneOffset(c.type, spot.lane);
    c.targetOff = c.offLeft;
    c.v = c.wrongWay ? 3.2 : c.v0 * 0.6;
    this.placePhys(c);
    c.px = c.x = c.tx; c.pz = c.z = c.tz; c.ph = c.h = c.th;
    c.prevLane = c.lane;
    this.respawnCount++;
    return true;
  }

  private respawn(c: Car) {
    if (c.parked && !c.kerbParked) return;
    if (c.kerbParked) {
      const kSpot = this.freeKerbSpot(SPAWN_R0, SPAWN_R1 + 20, 12);
      if (kSpot) {
        c.lane = kSpot.lane; c.s = kSpot.s; c.offLeft = kSpot.lane.width / 2 + Math.min(kSpot.lane.rd.park, 2.2) * 0.55 - c.W * 0.15;
        c.targetOff = c.offLeft; c.v = 0; c.conn = null; c.plan = undefined; c.cleared = null;
        this.placePhys(c); c.px = c.x = c.tx; c.pz = c.z = c.tz; c.ph = c.h = c.th; c.prevLane = c.lane;
        this.respawnCount++;
      }
      return;
    }
    const spot = this.freeSpot(SPAWN_R0, SPAWN_R1, 14, true) ?? this.freeSpot(90, 220, 12, false);
    if (!spot) return;
    const ch = CHAOS_PRESETS[this.chaos];
    c.lane = spot.lane; c.s = spot.s; c.conn = null; c.u = 0; c.plan = undefined; c.cleared = null;
    c.waitT = 0; c.stuckT = 0; c.lcBlend = 0; c.latVel = 0; c.indicator = 0; c.hazard = false;
    c.kerbStopT = 0; c.breakdownT = 0; c.suddenBrakeT = 0; c.amberCommit = null;
    c.wrongWay = !this.scenarioActive && c.type === "motorcycle" && spot.lane.rd.cls === "residential" && rnd() < ch.wrongWayRate;
    c.offLeft = c.wrongWay ? spot.lane.width / 2 - 0.5 : this.defaultLaneOffset(c.type, spot.lane);
    c.targetOff = c.offLeft;
    c.v = c.wrongWay ? 3.2 : c.v0 * 0.6;
    this.placePhys(c);
    c.px = c.x = c.tx; c.pz = c.z = c.tz; c.ph = c.h = c.th; c.prevLane = c.lane;
    this.respawnCount++;
  }

  private ahead(c: Car, q: Car) { return (q.tx - c.tx) * Math.cos(c.th) - (q.tz - c.tz) * Math.sin(c.th) > 0; }

  private choose(c: Car, lane: Lane, ap: Approach): Connector | null {
    const cs = connectorsFrom(lane).filter((cn) => cn.jn === ap.jn);
    const through = ap.control !== "roundabout" && ap.sc + 12 < lane.length;
    if (!cs.length) return null;
    if (through && rnd() < (c.type === "bus" ? 0.78 : 0.6)) return null;
    return cs[Math.floor(rnd() * cs.length)];
  }

  /** Junction control for a car approaching `ap`. Returns "red" when stopped by a signal. */
  private control(
    c: Car, ap: Approach, conn: Connector | null, t: number, dt: number,
    hold: (d: number) => void, ch: typeof CHAOS_PRESETS["normal"],
  ): "red" | "go" {
    const d = ap.s - (c.s + c.L / 2), j = ap.jn;
    if (d > 58 || d < -2.5 || c.cleared === j) return "go";

    if (ap.control === "signal") {
      const st = signalState(j, c.lane.axis, t);
      const canStop = (c.v * c.v) / (2 * 3.6) < d + 1.0;
      if (st === 0) {
        hold(c.type === "motorcycle" ? d - 0.6 : d); // two-wheelers gather closer to the front
        return "red";
      }
      if (st === 1) {
        if (c.amberCommit === j) return "go";
        // Low-compliance drivers sometimes run late amber
        const runChance = (1 - c.profile.compliance) * ch.amberRunBias;
        if (!canStop || (d < 16 && c.v > 4.5 && !this.scenarioActive && rnd() < runChance)) {
          c.amberCommit = j;
          return "go";
        }
        hold(d);
        return "red";
      }
      if (conn?.turn === "right" && d < 6 && this.oncoming(c, j)) { hold(d); return "red"; }
      return "go";
    }

    if (ap.control === "priority") {
      if (conn?.turn === "right" && d < 6 && this.oncoming(c, j)) { hold(d); return "red"; }
      else if (d < 1) c.cleared = j;
      return "go";
    }

    // Spatial hash query for junction box occupancy
    let boxBusy = Math.abs(this.ego.x - j.x) < j.hx + 1 && Math.abs(this.ego.z - j.z) < j.hz + 1;
    if (!boxBusy && j.type !== "roundabout") {
      this.hash.query(j.x, j.z, Math.max(j.hx, j.hz) + 2, (q) => {
        if (q !== c && Math.abs(q.tx - j.x) < j.hx + 0.5 && Math.abs(q.tz - j.z) < j.hz + 0.5) boxBusy = true;
      });
    }

    const yieldDeadline = ch.yieldWaitS * (0.65 + c.profile.patience * 0.9);
    if (ap.control === "stop") {
      if (d < 2.2 && c.v < 0.4) c.waitT += dt; else if (d > 4.5) c.waitT = 0;
      const prio = this.priorityTraffic(c, j, c.waitT > yieldDeadline);
      if ((c.waitT > 0.9 || (c.waitT > yieldDeadline && !boxBusy)) && !boxBusy && !prio) {
        c.cleared = j; c.waitT = 0; return "go";
      }
      // Impatient drivers creep slightly forward at unsignalled junctions
      const creep = c.waitT > 1.8 && c.profile.patience < 0.55 && !boxBusy ? Math.min(1.1, (c.waitT - 1.8) * 0.35) : 0;
      hold(d - creep);
      return "go";
    }
    if (ap.control === "give_way") {
      if (d < 14 && c.v < 0.5) c.waitT += dt;
      const prio = this.priorityTraffic(c, j, c.waitT > yieldDeadline);
      if (d < 14 && !boxBusy && !prio && !(conn?.turn === "right" && this.oncoming(c, j))) {
        c.cleared = j; c.waitT = 0; return "go";
      }
      const creep = c.waitT > 1.5 && c.profile.patience < 0.6 && !boxBusy ? Math.min(1.0, (c.waitT - 1.5) * 0.3) : 0;
      hold(d - creep);
      return "go";
    }
    // Roundabout: yield to upstream circulating traffic
    if (d < 12) {
      const ent = lanePoint(c.lane, c.lane.length), a0 = Math.atan2(ent.y - j.z, ent.x - j.x);
      let busy = false;
      this.hash.query(j.x, j.z, RB.entry + 4, (q) => {
        if (busy || q === c || q.conn?.jn !== j) return;
        const r = Math.hypot(q.tx - j.x, q.tz - j.z);
        if (r > RB.ring + RB.width / 2 + 2 || r < RB.ring - RB.width / 2 - 1.5) {
          if (Math.hypot(q.tx - ent.x, q.tz - ent.y) < 5) busy = true;
          return;
        }
        let da = a0 - Math.atan2(q.tz - j.z, q.tx - j.x);
        da = ((da % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        if (da < 1.8) busy = true;
      });
      if (!busy) { c.cleared = j; return "go"; }
    }
    hold(d);
    return "go";
  }

  private egoApproaching(rd: { axis: 0 | 1; c: number; n: number; w: number }, j: Junction, dir: 0 | 1 | -1, horizon: number, near: number) {
    const e = this.ego, ca = rd.axis === 0 ? Math.cos(e.h) : -Math.sin(e.h);
    if (Math.abs(ca) < 0.6) return false;
    const lat = rd.axis === 0 ? e.z - rd.c : e.x - rd.c;
    if (Math.abs(lat) > rd.n * rd.w + 1.8) return false;
    const eDir = ca > 0 ? 1 : -1; if (dir && eDir !== dir) return false;
    const sc = rd.axis === 0 ? j.x : j.z, along = rd.axis === 0 ? e.x : e.z, H = rd.axis === 0 ? j.hx : j.hz;
    const dd = (sc - along) * eDir, v = Math.max(0, e.v * Math.abs(ca));
    return dd > -H && (dd < near + H || (v > 0.5 && dd / v < horizon && dd < 95));
  }

  private priorityTraffic(c: Car, j: Junction, negotiated = false) {
    const prd = j.prioAxis === 0 ? j.ew : j.ns;
    // Ego always receives full conservative safety margin
    if (prd && this.egoApproaching(prd, j, 0, 7.0, 20)) return true;
    const H = j.prioAxis === 0 ? j.hx : j.hz;
    const horizon = negotiated ? 2.6 : 4.2;
    const nearDist = negotiated ? 8 : 12;
    let busy = false;
    this.hash.query(j.x, j.z, 72, (q) => {
      if (busy || q === c || q.conn || q.parked || q.lane.axis !== j.prioAxis || q.lane.rd !== prd) return;
      const sc = j.prioAxis === 0 ? j.x : j.z, along = j.prioAxis === 0 ? q.tx : q.tz;
      const dd = (sc - along) * q.lane.dir;
      if (dd > -H && (dd < nearDist + H || (q.v > 0.5 && dd / q.v < horizon && dd < 70))) busy = true;
    });
    return busy;
  }

  private oncoming(c: Car, j: Junction) {
    if (this.egoApproaching(c.lane.rd, j, (-c.lane.dir) as 1 | -1, 6.5, 12)) return true;
    const H = c.lane.axis === 0 ? j.hx : j.hz;
    let busy = false;
    this.hash.query(j.x, j.z, 62, (q) => {
      if (busy || q === c || q.conn || q.parked || q.lane.rd !== c.lane.rd || q.lane.dir === c.lane.dir) return;
      const sc = c.lane.axis === 0 ? j.x : j.z, along = c.lane.axis === 0 ? q.tx : q.tz;
      const dd = (sc - along) * c.lane.dir;
      if (dd > -H && (dd < 8 + H || (q.v > 0.5 && dd / q.v < 5.0 && dd < 58))) busy = true;
    });
    return busy;
  }

  /** Write instance matrices (visible vehicles packed; c.inst = instance index within its model). */
  sync(camPos: THREE.Vector3, maxDist = 260) {
    this.fleet.begin();
    const blink = Math.floor(this.simClock * 2.4) % 2 === 0;
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      c.inst = -1;
      if (!c.visible) continue;
      const dist = Math.hypot(c.x - camPos.x, c.z - camPos.z);
      if (maxDist < 1e6 && dist > Math.min(maxDist, c.model.maxDist)) continue;
      // Ground-level flat matrix so separated wheels stay planted on y = 0
      this.gp.set(c.x, 0, c.z);
      this.gq.setFromEuler(this.e.set(0, c.h, 0));
      this.gm.compose(this.gp, this.gq, this.sc);
      // Body matrix adds pitch (braking/accel), roll (turns), two-wheeler lean, and subtle road vibration
      const vib = c.parked || c.v < 0.5 ? 0 : Math.sin(this.simClock * (14 + c.v * 0.9) + c.vibPhase) * 0.004;
      this.p.set(c.x, vib, c.z);
      this.q.setFromEuler(this.e.set(c.roll + c.lean, c.h, c.pitch));
      this.m.compose(this.p, this.q, this.sc);
      c.inst = this.fleet.push(c.model, this.m, c.model.tint ? c.paint : null, {
        wheelSpin: c.wheelSpin,
        steer: c.steerAngle,
        brake: c.braking,
        indL: blink && (c.hazard || c.indicator === 1),
        indR: blink && (c.hazard || c.indicator === -1),
        rev: c.reversing,
        variant: c.variant,
        groundMatrix: this.gm,
      });
    }
    this.fleet.commit();
  }

  /** 2D oriented boxes for LiDAR / collisions (matches rendered c.x, c.z, c.h exactly). */
  boxes(): { x: number; z: number; h: number; hl: number; hw: number; id: number; type: string }[] {
    const out: { x: number; z: number; h: number; hl: number; hw: number; id: number; type: string }[] = [];
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      if (!c.visible) continue;
      out.push({ x: c.x, z: c.z, h: c.h, hl: c.L / 2, hw: c.W / 2, id: c.id, type: c.type });
    }
    return out;
  }

  /** Diagnostics for benchmarking & 10-minute soak checks. */
  statsNear(distM = 100) {
    let visible = 0, within = 0, moving = 0, parked = 0, stuckOver90 = 0, stuckNow = 0;
    let maxStuck = 0;
    for (let i = 0; i < this.cars.length; i++) {
      const c = this.cars[i];
      if (!c.visible) continue;
      visible++;
      if (c.parked) parked++;
      else if (c.v > 0.5) moving++;
      if (Math.hypot(c.x - this.ego.x, c.z - this.ego.z) <= distM) within++;
      if (c.stuckT > maxStuck) maxStuck = c.stuckT;
      if (c.stuckT > 20) stuckNow++;
      if (c.stuckT > 90) stuckOver90++;
    }
    return {
      total: this.cars.length, visible, within, moving, parked,
      chaos: this.chaos, hour: Math.round(this.hour * 100) / 100,
      overlapsNow: this.countOverlaps(), overlapCorrections: this.overlapEvents,
      deadlockYields: this.deadlockYields, laneChanges: this.laneChanges,
      kerbStops: this.kerbStops, horns: this.hornEvents, respawns: this.respawnCount,
      stuckNow, stuckOver90, maxStuckS: Math.round(Math.max(this.maxStuckS, maxStuck) * 10) / 10,
    };
  }

  countOverlaps(pad = -0.05): number {
    let n = 0;
    this.hash.clear();
    for (let i = 0; i < this.cars.length; i++) if (this.cars[i].visible) this.hash.insert(this.cars[i]);
    for (let i = 0; i < this.cars.length; i++) {
      const a = this.cars[i]; if (!a.visible) continue;
      this.hash.gather(a.x, a.z, 14, this.nearBuf);
      for (let j = 0; j < this.nearBuf.length; j++) {
        const b = this.nearBuf[j];
        if (b.id <= a.id) continue;
        if (a.parked && b.parked) continue;
        if (obbOverlap2D(a.x, a.z, a.h, a.L * 0.5, a.W * 0.5, b.x, b.z, b.h, b.L * 0.5, b.W * 0.5, pad)) n++;
      }
    }
    return n;
  }
}

export { allLanes };
