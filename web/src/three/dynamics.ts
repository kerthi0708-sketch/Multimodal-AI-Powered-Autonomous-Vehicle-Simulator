// Ego vehicle physics. ONE model for manual and autopilot: both supply the same action
// {steer in [-1,1] (+ = left), throttleBrake in [-1,1] (+ throttle, - brake)} as in MetaDrive.
// Kinematic bicycle + steering-rate limit + friction-limited lateral acceleration + longitudinal forces.
import { WB } from "./petalCar";
import { colliders, onRoad } from "./street";
import { gearbox } from "./gearbox";

export type Gear = "P" | "R" | "N" | "D";
/** gear: requested gear (autopilot); the car only shifts at standstill (see shift()) */
export interface Action { steer: number; throttleBrake: number; gear?: Gear }
export interface Hit { kind: "vehicle" | "pedestrian" | "kerb" | "building"; speed: number; id?: number }

export class EgoDynamics {
  x = 0; z = 0; h = 0; v = 0; steer = 0;          // steer = road-wheel angle (rad); v signed (< 0 in reverse)
  gear: Gear = "D";
  acc = 0; latAcc = 0; pitch = 0; roll = 0; wheelSpin = 0;
  readonly maxSteer = 0.61;                        // 35 deg road-wheel angle
  readonly L = 4.24; readonly W = 1.78;
  odometer = 0;

  reset(x: number, z: number, h: number) { this.x = x; this.z = z; this.h = h; this.v = 0; this.steer = 0; this.acc = 0; this.gear = "D"; }

  /** select a gear: only at (near) standstill, like an automatic gearbox with a brake interlock */
  shift(g: Gear): boolean {
    if (g === this.gear) return true;
    if (Math.abs(this.v) > 0.3) return false;
    this.gear = g; this.v = 0; this.acc = 0; return true;
  }

  step(dt: number, a: Action, others: { x: number; z: number; h: number; hl: number; hw: number; id: number; kind?: "pedestrian" }[]): Hit | null {
    // steering actuator: first-order lag + rate limit (driver feel and autopilot share it)
    const target = Math.max(-1, Math.min(1, a.steer)) * this.maxSteer;
    const rate = 1.6; // rad/s road-wheel
    this.steer += Math.max(-rate * dt, Math.min(rate * dt, (target - this.steer) * Math.min(1, dt * 9)));
    // longitudinal: D drives forward, R backward (slower, lower ratio), N/P no drive (P also holds the car)
    const tb = Math.max(-1, Math.min(1, a.throttleBrake));
    const rev = this.gear === "R", driven = this.gear === "D" || rev;
    // forward: modern sports car, traction-limited 6.8 m/s^2 then power-limited (~160 W/kg): 0-100 km/h in about 4.5 s
    // at full pedal. The autopilot's throttle law tops out at 0.5 pedal, i.e. about 3.4 m/s^2 (brisk but comfortable).
    // Reverse is unchanged: slow, tops out near 13 km/h.
    const sp = Math.abs(this.v);
    const drive = tb <= 0 || !driven ? 0 : rev ? -tb * 2.2 * Math.max(0, 1 - sp / 3.6)
      : tb * Math.min(6.8, 160 / Math.max(sp, 1)) * gearbox.cut * Math.max(0, 1 - sp / 76);
    const brake = tb < 0 ? -tb * 9.0 : this.gear === "P" ? 9.0 : 0;
    const resist = 0.12 + 0.00045 * this.v * this.v;
    let acc = drive - Math.sign(this.v) * (brake + resist);
    if (Math.abs(this.v) <= 0.05 && drive === 0) { acc = 0; this.v = 0; }
    this.acc += (acc - this.acc) * Math.min(1, dt * 10);
    this.v += this.acc * dt;
    this.v = rev ? Math.min(0, this.v) : Math.max(0, this.v);         // brakes stop the car, they never reverse it
    // lateral: kinematic bicycle limited by tyre grip (understeer beyond ~0.85 g)
    let curv = Math.tan(this.steer) / WB;
    const aLatMax = 8.3;
    if (this.v * this.v * Math.abs(curv) > aLatMax) curv = Math.sign(curv) * aLatMax / Math.max(this.v * this.v, 1e-3);
    this.latAcc = this.v * this.v * curv;
    const nh = this.h + this.v * curv * dt;
    const nx = this.x + Math.cos(nh) * this.v * dt, nz = this.z - Math.sin(nh) * this.v * dt;
    // body motion for the driving feel
    this.pitch += (-this.acc * 0.006 - this.pitch) * Math.min(1, dt * 6);
    this.roll += (this.latAcc * 0.012 - this.roll) * Math.min(1, dt * 6);
    this.wheelSpin += (this.v * dt) / 0.335;
    const speed = Math.abs(this.v);
    // collisions: vehicles (oriented boxes), buildings/poles, kerbs (the car does not drive through them)
    for (const o of others) {
      if (obbOverlap(nx, nz, nh, this.L / 2, this.W / 2, o.x, o.z, o.h, o.hl, o.hw)) {
        const hit: Hit = { kind: o.kind ?? "vehicle", speed, id: o.id };
        this.v = 0; this.acc = 0; return hit;
      }
    }
    for (const c of colliders) {
      if (obbOverlap(nx, nz, nh, this.L / 2, this.W / 2, c.cx, c.cz, 0, c.hx, c.hz)) {
        const hit: Hit = { kind: "building", speed }; this.v = 0; this.acc = 0; return hit;
      }
    }
    const corners = [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([a1, b1]) => {
      const fx = Math.cos(nh), fz = -Math.sin(nh), lx = fz, lz = -fx;
      return [nx + fx * a1 * this.L / 2 + lx * b1 * this.W / 2, nz + fz * a1 * this.L / 2 + lz * b1 * this.W / 2];
    });
    if (corners.some(([cx, cz]) => !onRoad(cx, cz))) {
      const hit: Hit = { kind: "kerb", speed }; this.v = 0; this.acc = 0; return hit;
    }
    this.x = nx; this.z = nz; this.h = nh; this.odometer += speed * dt;
    return null;
  }
}

/** separating-axis test for two oriented rectangles in the x-z plane */
export function obbOverlap(ax: number, az: number, ah: number, ahl: number, ahw: number,
  bx: number, bz: number, bh: number, bhl: number, bhw: number): boolean {
  const axes = [[Math.cos(ah), -Math.sin(ah)], [Math.sin(ah), Math.cos(ah)], [Math.cos(bh), -Math.sin(bh)], [Math.sin(bh), Math.cos(bh)]];
  const dx = bx - ax, dz = bz - az;
  for (const [ux, uz] of axes) {
    const ra = ahl * Math.abs(Math.cos(ah) * ux - Math.sin(ah) * uz) + ahw * Math.abs(Math.sin(ah) * ux + Math.cos(ah) * uz);
    const rb = bhl * Math.abs(Math.cos(bh) * ux - Math.sin(bh) * uz) + bhw * Math.abs(Math.sin(bh) * ux + Math.cos(bh) * uz);
    if (Math.abs(dx * ux + dz * uz) > ra + rb) return false;
  }
  return true;
}
