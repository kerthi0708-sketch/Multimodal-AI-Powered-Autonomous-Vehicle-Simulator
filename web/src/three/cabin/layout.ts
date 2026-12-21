// Cabin layout shared by the interior, the steering wheel and the driver's arms. Car-body space: +x forward, +y up,
// +z the driver's (right-hand) side; metres. The driver's eye is at (-0.2, 1.21, 0.37) (main.ts).
import * as THREE from "three";

export const WHEEL = { pos: new THREE.Vector3(0.365, 0.945, 0.37), tilt: -0.36, R: 0.178, tube: 0.0172 };
/** start button on the centre console / gear selector knob: the driver's left hand reaches both */
export const START_BTN = new THREE.Vector3(0.600, 0.824, 0.122);
export const SHIFT_KNOB = new THREE.Vector3(0.455, 0.788, 0.030);
export const SHOULDER = { x: -0.17, y: 0.985, dz: 0.185 };

/** rim radius in wheel coordinates (a = 0 at 3 o'clock, +90 deg at 12): round with a flat bottom */
export function rimR(a: number) {
  const d = Math.sin(a) * -1, flat = 0.152;                  // flat chord 152 mm below the centre
  if (d <= 0) return WHEEL.R;
  const r = flat / d; if (r >= WHEEL.R * 1.06) return WHEEL.R;
  const k = THREE.MathUtils.smoothstep(r, WHEEL.R * 0.94, WHEEL.R * 1.06);          // rounded corner between arc and chord
  return THREE.MathUtils.lerp(Math.min(r, WHEEL.R), WHEEL.R, k);
}
