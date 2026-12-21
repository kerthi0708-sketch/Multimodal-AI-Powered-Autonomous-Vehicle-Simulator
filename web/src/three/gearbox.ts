// Sports-car drivetrain model: 7-speed dual-clutch gearbox and engine speed. The selector (P/R/N/D) stays in
// dynamics.ts; this decides which of the 7 ratios D uses, the engine rpm, and the short torque interruption of a
// shift. The rev counter, the engine sound and the vehicle's acceleration all read this one model.
export const IDLE = 850, REDLINE = 7600;
const RATIOS = [3.55, 2.45, 1.82, 1.42, 1.15, 0.95, 0.79], FINAL = 3.9, REV_RATIO = 3.2, WHEEL_R = 0.335;
const SHIFT_S = 0.16;                                     // dual-clutch shift: torque dip, no gap

export class Gearbox {
  gear = 1;                                               // 1..7 in D
  rpm = IDLE;                                             // engine speed (smoothed)
  load = 0;                                               // pedal 0..1
  cut = 1;                                                // torque factor during a shift (1 = full)
  shifts = 0;                                             // counter: +1 per shift (sound listens to it)
  lastShift: "up" | "down" | null = null;
  private t = 9;                                          // seconds since the last shift
  private hold = 0;                                       // no new shift right after one

  /** v in m/s (signed), throttle 0..1, brake 0..1, selector P/R/N/D, engine running */
  step(dt: number, v: number, throttle: number, brake: number, sel: string, on: boolean) {
    this.t += dt; this.hold = Math.max(0, this.hold - dt);
    this.load += (throttle - this.load) * Math.min(1, dt * 12);
    const wheelRpm = (Math.abs(v) / WHEEL_R) * 9.549;
    let want: number;
    if (!on) { want = 0; this.gear = 1; }
    else if (sel === "D") {
      const r = (g: number) => wheelRpm * RATIOS[g - 1] * FINAL;
      // shift points follow the pedal: short-shift when cruising, rev out under full throttle; kick-down / braking downshifts
      const up = 2300 + this.load * 4900, down = 1250 + this.load * 2700 + (brake > 0.2 ? 600 : 0);
      if (this.hold === 0) {
        if (this.gear < 7 && r(this.gear) > Math.min(up, REDLINE - 200) && r(this.gear + 1) > 1500) this.shift(1);
        else if (this.gear > 1 && r(this.gear) < down && r(this.gear - 1) < REDLINE - 500) this.shift(-1);
      }
      if (Math.abs(v) < 0.5) this.gear = 1;
      const geared = r(this.gear), launch = IDLE + this.load * 2600 * Math.max(0, 1 - Math.abs(v) / 8);   // clutch slip while pulling away
      want = Math.max(IDLE, geared, launch);
    } else if (sel === "R") want = Math.max(IDLE + this.load * 1600, wheelRpm * REV_RATIO * FINAL);
    else want = IDLE + this.load * 5800;                  // P / N: free revving
    // during a shift the engine speed swings to the new ratio quickly; otherwise it follows load fast (sports throttle)
    const tau = !on ? 0.35 : this.t < SHIFT_S ? 0.05 : 0.09;
    this.rpm += (Math.min(REDLINE, want) - this.rpm) * (1 - Math.exp(-dt / tau));
    this.cut = this.t < SHIFT_S && this.lastShift === "up" ? 0.45 + 0.55 * (this.t / SHIFT_S) : 1;
  }
  private shift(d: 1 | -1) {
    this.gear += d; this.t = 0; this.hold = d > 0 ? 0.6 : 0.35; this.shifts++; this.lastShift = d > 0 ? "up" : "down";
  }
}
export const gearbox = new Gearbox();
