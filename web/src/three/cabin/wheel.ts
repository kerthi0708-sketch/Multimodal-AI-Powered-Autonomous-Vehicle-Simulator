// Flat-bottom sports steering wheel: leather / Alcantara rim with perforated grips and hand stitching, carbon-backed
// alloy spokes, airbag pad, thumb controls, drive-mode dial and carbon shift paddles. Local frame of the spinning group:
// rim in the y-z plane, +x away from the driver.
import * as THREE from "three";
import { Kit, plate, rbox, surf, type P3 } from "./geo";
import { WHEEL, rimR } from "./layout";

export function wheelKit(): Kit {
  const k = new Kit(), TAU = Math.PI * 2;
  const rim = (a: number, b: number, n: number, r = WHEEL.tube) => surf(n, 20, (u, v) => {
    const t = a + (b - a) * u, R = rimR(t), q = v * TAU, bump = 1 + 0.05 * Math.max(0, Math.cos(q - Math.PI)) ;      // slightly fuller on the inside for the thumbs
    const rr = R + Math.cos(q) * r * bump; return [Math.sin(q) * r * 1.02, Math.sin(t) * rr, Math.cos(t) * rr];
  });
  const d = Math.PI / 180;
  // Alcantara top and bottom, perforated leather where the hands go, red centre mark at 12 o'clock
  k.add("perf", rim(-28 * d, 52 * d, 40)).add("perf", rim(128 * d, 208 * d, 40));
  k.add("suede", rim(52 * d, 87.6 * d, 18)).add("suede", rim(92.4 * d, 128 * d, 18)).add("red", rim(87.6 * d, 92.4 * d, 4, WHEEL.tube + 0.0002)).add("suede", rim(208 * d, 332 * d, 72));
  for (const s of [52, 128, 208, 332]) {                         // leather joints: thin rings across the rim section
    const t = s * d, R = rimR(t), g = new THREE.TorusGeometry(WHEEL.tube + 0.0002, 0.0011, 8, 28);              // torus axis z -> rim tangent
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, Math.cos(t), -Math.sin(t))));
    k.add("black", g, [0, Math.sin(t) * R, Math.cos(t) * R]);
  }
  const seam: P3[] = []; for (let i = 0; i <= 160; i++) { const t = (i / 160) * TAU, R = rimR(t) - WHEEL.tube * 0.985; seam.push([-0.006, Math.sin(t) * R, Math.cos(t) * R]); }
  k.stitch(seam, 0xb5261a, 0.0062, 0.0044);
  // spokes (drawn in z, y)
  const side = (s: number): [number, number][] => [[0.045, 0.024], [0.085, 0.015], [0.135, 0.016], [0.164, 0.026], [0.168, 0.004], [0.166, -0.022], [0.135, -0.026], [0.085, -0.036], [0.045, -0.046]].map(([z, y]) => [z * s, y]);
  for (const s of [1, -1]) {
    const o = s > 0 ? side(s) : side(s).reverse();
    k.add("dark", plate(o, 0.010, 0.002), [0.018, 0, 0]);
    const inset: [number, number][] = [[0.062, 0.013], [0.088, 0.008], [0.140, 0.009], [0.150, 0.0], [0.140, -0.017], [0.090, -0.026], [0.062, -0.033]].map(([z, y]) => [z * s, y]);
    k.add("gloss", plate(s > 0 ? inset : inset.reverse(), 0.003, 0.0012), [0.0072, 0, 0]);
    // thumb controls
    for (const [z, y, w, h] of [[0.082, -0.002, 0.016, 0.010], [0.104, -0.001, 0.016, 0.010], [0.126, -0.002, 0.016, 0.010], [0.093, -0.017, 0.017, 0.009]] as const) k.add("plastic", rbox(0.004, h, w, 0.0018), [0.0016, y, z * s]);
    k.add("metal", new THREE.CylinderGeometry(0.0052, 0.0052, 0.011, 18).rotateX(Math.PI / 2), [0.0012, -0.015, 0.120 * s]);
    // lower split spokes
    const low: [number, number][] = [[0.018, -0.050], [0.036, -0.050], [0.047, -0.146], [0.030, -0.146]].map(([z, y]) => [z * s, y]);
    k.add("metal", plate(s > 0 ? low.reverse() : low, 0.006, 0.0018), [0.016, 0, 0]);
    // carbon shift paddles behind the rim
    const pad: [number, number][] = [[0.070, 0.004], [0.105, 0.020], [0.142, 0.072], [0.151, 0.068], [0.153, 0.020], [0.146, -0.030], [0.105, -0.020]].map(([z, y]) => [z * s, y]);
    k.add("carbon", plate(s > 0 ? pad.reverse() : pad, 0.0028, 0.0008), [0.046, 0, 0]);
    k.add("dark", rbox(0.03, 0.02, 0.03, 0.004), [0.034, -0.004, 0.072 * s]);
  }
  // airbag pad: soft rounded shield, domed, with a stitched border and a plain metal ring (no maker's badge)
  const pad = (th: number, g: number): [number, number] => { const c = Math.cos(th), s = Math.sin(th), e = 0.62; const z = Math.sign(c) * Math.abs(c) ** e * 0.061 * g * (1 - 0.16 * Math.max(0, -s)), y = Math.sign(s) * Math.abs(s) ** e * 0.054 * g - 0.008; return [z, y]; };
  k.add("black", surf(14, 72, (u, v) => { const [z, y] = pad(v * TAU, Math.min(1, u * 1.08)), q = Math.min(1, u * 1.08), dome = 0.017 * Math.sqrt(Math.max(0, 1 - q ** 5)); return [u > 0.93 ? 0.012 + (u - 0.93) * 0.16 : 0.012 - dome, y, z]; }));
  const ring: P3[] = []; for (let i = 0; i <= 72; i++) { const [z, y] = pad((i / 72) * TAU, 0.86); ring.push([0.0005, y, z]); } k.stitch(ring, 0xb5261a, 0.0062, 0.0044);
  k.add("metal", new THREE.TorusGeometry(0.0135, 0.0016, 10, 40).rotateY(Math.PI / 2), [-0.0046, -0.004, 0]).add("gloss", new THREE.CylinderGeometry(0.0125, 0.0125, 0.0014, 32).rotateZ(Math.PI / 2), [-0.0046, -0.004, 0]);
  // drive-mode dial on the lower right
  k.add("red", new THREE.CylinderGeometry(0.0115, 0.0125, 0.011, 28).rotateZ(Math.PI / 2), [0.006, -0.062, 0.046]).add("metal", rbox(0.004, 0.018, 0.0035, 0.0012), [-0.001, -0.062, 0.046]);
  k.add("dark", new THREE.CylinderGeometry(0.040, 0.030, 0.05, 32).rotateZ(Math.PI / 2), [0.045, 0, 0]);
  return k;
}
