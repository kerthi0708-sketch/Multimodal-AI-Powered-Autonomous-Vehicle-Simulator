// Traffic behaviour primitives: chaos presets, seeded driver profiles, road/time density weights,
// fast zero-allocation 2D spatial hash, and zero-allocation oriented-box overlap tests.
// Pure logic, no Three.js scene dependencies (so deterministic tests stay easy).

export type ChaosLevel = "calm" | "normal" | "chaotic";

export interface ChaosParams {
  headwayMul: number;        // multiplier on driver desired time headway
  speedMul: number;          // multiplier on desired speed
  laneChangeRate: number;    // MOBIL incentive divisor / willingness
  filterChance: number;      // two-wheeler lateral gap filtering aggressiveness (0..1)
  amberRunBias: number;      // probability bias to run late amber
  kerbStopRate: number;      // rate of auto-rickshaw passenger stops / bus stops
  hornRate: number;          // probability per event when blocked / cut in
  wrongWayRate: number;      // chance a residential two-wheeler spawns wrong-way on side kerb
  breakdownRate: number;     // rare breakdown rate per minute per eligible vehicle
  suddenBrakeRate: number;   // rare sudden-brake event rate
  yieldWaitS: number;        // seconds before an impatient driver creeps through an unsignalled gap
}

export const CHAOS_PRESETS: Record<ChaosLevel, ChaosParams> = {
  calm: {
    headwayMul: 1.25, speedMul: 0.92, laneChangeRate: 0.5, filterChance: 0.25,
    amberRunBias: 0.05, kerbStopRate: 0.35, hornRate: 0.15, wrongWayRate: 0.0,
    breakdownRate: 0.01, suddenBrakeRate: 0.01, yieldWaitS: 9.0,
  },
  normal: {
    headwayMul: 0.95, speedMul: 1.0, laneChangeRate: 1.0, filterChance: 0.72,
    amberRunBias: 0.22, kerbStopRate: 0.75, hornRate: 0.55, wrongWayRate: 0.03,
    breakdownRate: 0.03, suddenBrakeRate: 0.04, yieldWaitS: 5.5,
  },
  chaotic: {
    headwayMul: 0.72, speedMul: 1.12, laneChangeRate: 1.65, filterChance: 0.95,
    amberRunBias: 0.45, kerbStopRate: 1.15, hornRate: 0.9, wrongWayRate: 0.08,
    breakdownRate: 0.06, suddenBrakeRate: 0.08, yieldWaitS: 3.0,
  },
};

export interface VehiclePhysicsSpec {
  massKg: number;            // base kerb mass (kg)
  loadKgMax: number;         // random payload range (kg)
  powerW: number;            // effective drive power (W)
  maxAccel: number;          // traction-limited peak acceleration (m/s^2)
  maxDecel: number;          // dry peak braking deceleration (m/s^2)
  cornerGripG: number;       // lateral grip limit (g) dry
  minTurnR: number;          // minimum turning radius (m)
  wheelbase: number;         // effective wheelbase (m)
  springK: number;           // suspension pitch/roll spring stiffness
  springD: number;           // suspension damping
  maxJerk: number;           // longitudinal jerk limit (m/s^3)
  maxSteerRate: number;      // steering rate limit (rad/s)
}

export const VEHICLE_PHYSICS: Record<string, VehiclePhysicsSpec> = {
  motorcycle:    { massKg: 150,   loadKgMax: 150,  powerW: 11000,  maxAccel: 3.6, maxDecel: 7.4, cornerGripG: 0.45, minTurnR: 3.2,  wheelbase: 1.32, springK: 36, springD: 7.2, maxJerk: 8.5, maxSteerRate: 2.2 },
  auto_rickshaw: { massKg: 380,   loadKgMax: 240,  powerW: 7800,   maxAccel: 2.0, maxDecel: 5.4, cornerGripG: 0.30, minTurnR: 2.9,  wheelbase: 1.80, springK: 28, springD: 5.8, maxJerk: 5.2, maxSteerRate: 1.8 },
  hatchback:     { massKg: 1020,  loadKgMax: 320,  powerW: 52000,  maxAccel: 2.9, maxDecel: 7.8, cornerGripG: 0.44, minTurnR: 5.0,  wheelbase: 2.52, springK: 26, springD: 6.2, maxJerk: 6.2, maxSteerRate: 1.55 },
  sedan:         { massKg: 1280,  loadKgMax: 380,  powerW: 68000,  maxAccel: 3.1, maxDecel: 8.0, cornerGripG: 0.45, minTurnR: 5.3,  wheelbase: 2.68, springK: 24, springD: 5.8, maxJerk: 5.8, maxSteerRate: 1.45 },
  suv:           { massKg: 1820,  loadKgMax: 520,  powerW: 92000,  maxAccel: 2.7, maxDecel: 7.2, cornerGripG: 0.36, minTurnR: 5.9,  wheelbase: 2.82, springK: 20, springD: 5.0, maxJerk: 5.2, maxSteerRate: 1.35 },
  pickup:        { massKg: 1950,  loadKgMax: 950,  powerW: 85000,  maxAccel: 2.3, maxDecel: 6.5, cornerGripG: 0.32, minTurnR: 6.5,  wheelbase: 3.10, springK: 19, springD: 4.8, maxJerk: 4.6, maxSteerRate: 1.25 },
  truck:         { massKg: 6200,  loadKgMax: 5800, powerW: 165000, maxAccel: 1.15, maxDecel: 4.8, cornerGripG: 0.24, minTurnR: 9.8,  wheelbase: 4.60, springK: 14, springD: 4.0, maxJerk: 2.8, maxSteerRate: 0.90 },
  bus:           { massKg: 9200,  loadKgMax: 3600, powerW: 190000, maxAccel: 1.25, maxDecel: 5.0, cornerGripG: 0.25, minTurnR: 10.6, wheelbase: 5.40, springK: 13, springD: 3.8, maxJerk: 3.0, maxSteerRate: 0.85 },
};

export interface DriverProfile {
  speedMul: number;       // 0.78..1.25
  headwayT: number;       // desired time headway (s)
  accel: number;          // max comfortable accel (m/s^2)
  comfDecel: number;      // comfortable braking (m/s^2)
  minGap: number;         // standstill bumper gap s0 (m)
  patience: number;       // 0 (impatient) .. 1 (very patient)
  reactionS: number;      // reaction / update interval (s)
  compliance: number;     // 0 (rule-breaker) .. 1 (strictly compliant)
  politeness: number;     // MOBIL politeness factor (0..0.6)
}

export function makeDriverProfile(type: string, r: () => number): DriverProfile {
  const two = type === "motorcycle";
  const auto = type === "auto_rickshaw";
  const heavy = type === "truck" || type === "bus";
  const baseT = two ? 0.7 : auto ? 0.9 : heavy ? 1.55 : 1.15;
  const baseA = two ? 2.4 : auto ? 1.45 : heavy ? 1.05 : 1.7;
  const baseB = two ? 3.0 : auto ? 2.4 : heavy ? 1.9 : 2.5;
  const baseS0 = two ? 0.95 : auto ? 1.35 : heavy ? 2.6 : 1.85;
  return {
    speedMul: two ? 0.92 + r() * 0.36 : auto ? 0.78 + r() * 0.28 : heavy ? 0.75 + r() * 0.22 : 0.84 + r() * 0.34,
    headwayT: baseT + r() * (two ? 0.55 : heavy ? 0.65 : 0.75),
    accel: baseA * (0.85 + r() * 0.35),
    comfDecel: baseB * (0.85 + r() * 0.3),
    minGap: baseS0 + r() * 0.5,
    patience: r(),
    reactionS: 0.2 + r() * 0.5,
    compliance: Math.min(1, Math.max(0.15, (two ? 0.25 : auto ? 0.35 : heavy ? 0.55 : 0.45) + r() * 0.55)),
    politeness: two ? r() * 0.2 : auto ? r() * 0.25 : heavy ? 0.25 + r() * 0.35 : 0.1 + r() * 0.4,
  };
}

/** Road-class density weight (more vehicles on arterials & highways, fewer on residential lanes). */
export const ROAD_WEIGHT: Record<string, number> = {
  arterial: 3.0,
  highway: 2.3,
  collector: 1.55,
  residential: 0.55,
};

/** Time-of-day traffic multiplier: morning/evening peaks busy, late night quiet. */
export function timeDensityMul(hour: number): number {
  const h = ((hour % 24) + 24) % 24;
  if (h >= 7.5 && h <= 10.5) return 1.25;
  if (h >= 17 && h <= 20.5) return 1.3;
  if (h >= 22.5 || h < 5.5) return 0.38;
  if (h >= 5.5 && h < 7.5) return 0.7;
  if (h > 20.5 && h < 22.5) return 0.8;
  return 1.0;
}

/** Zero-allocation 2D spatial hash for neighbor queries (fixed cell size, reused integer lists). */
export class SpatialHash<T extends { x: number; z: number; visible: boolean }> {
  private buckets = new Map<number, T[]>();
  private pool: T[][] = [];
  private active: T[][] = [];

  constructor(private cellSize = 20) {}

  clear() {
    for (let i = 0; i < this.active.length; i++) {
      const b = this.active[i];
      b.length = 0;
      this.pool.push(b);
    }
    this.active.length = 0;
    this.buckets.clear();
  }

  private key(cx: number, cz: number): number {
    return ((cx + 512) & 0x3ff) | (((cz + 512) & 0x3ff) << 10);
  }

  insert(item: T) {
    const cx = Math.floor(item.x / this.cellSize);
    const cz = Math.floor(item.z / this.cellSize);
    const k = this.key(cx, cz);
    let b = this.buckets.get(k);
    if (!b) {
      b = this.pool.pop() ?? [];
      this.buckets.set(k, b);
      this.active.push(b);
    }
    b.push(item);
  }

  rebuild(items: T[]) {
    this.clear();
    for (let i = 0; i < items.length; i++) {
      if (items[i].visible) this.insert(items[i]);
    }
  }

  /** Visits every item in cells overlapping [x-r, x+r] x [z-r, z+r]. Zero allocations. */
  query(x: number, z: number, r: number, fn: (item: T) => void) {
    const cs = this.cellSize;
    const x0 = Math.floor((x - r) / cs);
    const x1 = Math.floor((x + r) / cs);
    const z0 = Math.floor((z - r) / cs);
    const z1 = Math.floor((z + r) / cs);
    for (let cz = z0; cz <= z1; cz++) {
      for (let cx = x0; cx <= x1; cx++) {
        const b = this.buckets.get(this.key(cx, cz));
        if (!b) continue;
        for (let i = 0; i < b.length; i++) fn(b[i]);
      }
    }
  }

  /** Fills `out` (cleared first) with items in cells overlapping [x-r, x+r] x [z-r, z+r]. */
  gather(x: number, z: number, r: number, out: T[]) {
    out.length = 0;
    const cs = this.cellSize;
    const x0 = Math.floor((x - r) / cs);
    const x1 = Math.floor((x + r) / cs);
    const z0 = Math.floor((z - r) / cs);
    const z1 = Math.floor((z + r) / cs);
    for (let cz = z0; cz <= z1; cz++) {
      for (let cx = x0; cx <= x1; cx++) {
        const b = this.buckets.get(this.key(cx, cz));
        if (!b) continue;
        for (let i = 0; i < b.length; i++) out.push(b[i]);
      }
    }
  }
}

/** Zero-allocation 2D SAT overlap test for oriented bounding boxes (forward = (cos h, -sin h)). */
export function obbOverlap2D(
  ax: number, az: number, ah: number, ahl: number, ahw: number,
  bx: number, bz: number, bh: number, bhl: number, bhw: number,
  pad = 0,
): boolean {
  const dx = bx - ax, dz = bz - az;
  const maxR = ahl + ahw + bhl + bhw + pad * 2;
  if (dx * dx + dz * dz > maxR * maxR) return false;
  const ac = Math.cos(ah), as_ = Math.sin(ah);
  const bc = Math.cos(bh), bs_ = Math.sin(bh);
  const afx = ac, afz = -as_, alx = -as_, alz = -ac;
  const bfx = bc, bfz = -bs_, blx = -bs_, blz = -bc;
  const hlA = ahl + pad, hwA = ahw + pad, hlB = bhl + pad, hwB = bhw + pad;
  // Test all 4 separating axes
  let ra: number, rb: number, t: number;
  // Axis: af
  t = Math.abs(dx * afx + dz * afz);
  rb = hlB * Math.abs(bfx * afx + bfz * afz) + hwB * Math.abs(blx * afx + blz * afz);
  if (t > hlA + rb) return false;
  // Axis: al
  t = Math.abs(dx * alx + dz * alz);
  rb = hlB * Math.abs(bfx * alx + bfz * alz) + hwB * Math.abs(blx * alx + blz * alz);
  if (t > hwA + rb) return false;
  // Axis: bf
  t = Math.abs(dx * bfx + dz * bfz);
  ra = hlA * Math.abs(afx * bfx + afz * bfz) + hwA * Math.abs(alx * bfx + alz * bfz);
  if (t > ra + hlB) return false;
  // Axis: bl
  t = Math.abs(dx * blx + dz * blz);
  ra = hlA * Math.abs(afx * blx + afz * blz) + hwA * Math.abs(alx * blx + alz * blz);
  if (t > ra + hwB) return false;
  return true;
}

/** Normalized angle difference in [-PI, PI]. */
export function wrapAngle(a: number): number {
  let d = (a + Math.PI) % (Math.PI * 2);
  if (d < 0) d += Math.PI * 2;
  return d - Math.PI;
}

export function lerpAngle(a: number, b: number, t: number): number {
  return a + wrapAngle(b - a) * t;
}
