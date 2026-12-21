// Cabin geometry: wrap-around dashboard, hooded instrument binnacle, centre display and console, turbine air vents, door
// cards, bucket seats, pedals, headliner trim. Right-hand drive. Everything static is merged into one mesh per material.
import * as THREE from "three";
import { Kit, plate, profile, rbox, sstep, surf, tube, xf, type P3 } from "./geo";
import { SHIFT_KNOB, START_BTN, WHEEL } from "./layout";

const ZW = 0.748, RED = 0xb5261a, DARKT = 0x120c08;
export const CLUSTER = { x: 0.600, y: 0.994, z: WHEEL.pos.z, w: 0.330, h: 0.116, tilt: -0.16 };
export const DISPLAY = { x: 0.578, y: 0.966, z: -0.045, w: 0.28, h: 0.175, tilt: -0.2, yaw: 0.14 };

const edge = (z: number) => Math.min(1, Math.abs(z) / ZW);
const topP = profile([[1.0, 0.944], [0.86, 0.968], [0.72, 0.970], [0.652, 0.957], [0.625, 0.928], [0.632, 0.898], [0.655, 0.890]]);
const lowP = profile([[0.655, 0.800], [0.616, 0.796], [0.600, 0.766], [0.606, 0.712], [0.645, 0.632], [0.720, 0.530], [0.800, 0.440]]);
/** plan-view sweep of the dash: the ends wrap towards the occupants, the windscreen edge follows the glass */
const bow = (z: number) => -0.055 * edge(z) ** 3.2;
const dashTop = (z: number, t: number): P3 => { const [x, y] = topP(t), k = 1 - sstep(0, 0.45, t); return [x + bow(z) * (1 - k) + k * (0.045 * (1 - edge(z) ** 2) - 0.012), y - 0.012 * edge(z) ** 4, z]; };
const dashLow = (z: number, t: number): P3 => { const [x, y] = lowP(t); return [x + bow(z), y, z]; };
const band = (z: number, t: number): P3 => [0.640 + bow(z) + 0.010 * Math.sin(t * Math.PI) - 0.004 * t, 0.892 - 0.090 * t, z];

function vent(k: Kit, x: number, y: number, z: number, r: number) {
  const ax = (g: THREE.BufferGeometry) => g.rotateY(-Math.PI / 2);
  k.add("metal", ax(new THREE.TorusGeometry(r, 0.0048, 14, 56)), [x - 0.006, y, z]).add("plastic", ax(new THREE.CylinderGeometry(r, r * 0.86, 0.045, 48, 1, true).rotateX(Math.PI / 2)), [x + 0.016, y, z]);
  k.add("dark", ax(new THREE.TorusGeometry(r * 0.80, 0.0016, 8, 48)), [x - 0.001, y, z]).add("plastic", ax(new THREE.CircleGeometry(r, 40)), [x + 0.034, y, z]);
  for (let i = 0; i < 11; i++) { const b = new THREE.BoxGeometry(0.0016, r * 0.78, 0.0125); b.rotateY(0.7); b.translate(0, r * 0.52, 0); b.rotateX((i / 11) * Math.PI * 2); k.add("gloss", b, [x + 0.004, y, z]); }
  k.add("metal", new THREE.CylinderGeometry(r * 0.24, r * 0.28, 0.018, 32).rotateZ(Math.PI / 2), [x - 0.002, y, z]).add("red", ax(new THREE.TorusGeometry(r * 0.17, 0.0013, 8, 28)), [x - 0.0112, y, z]);
}

/** one door card: x from a (rear) to b (front), side s; w = inner surface */
function doorCard(k: Kit, s: number, a: number, b: number, armrest: boolean) {
  const X = (u: number) => a + (b - a) * u, n = Math.round((b - a) / 0.03);
  const up = profile([[0.796, 0.972], [0.768, 0.976], [0.748, 0.958], [0.752, 0.925], [0.764, 0.905]]), mid = profile([[0.764, 0.905], [0.770, 0.86], [0.772, 0.80], [0.766, 0.765]]), low = profile([[0.760, 0.690], [0.772, 0.62], [0.775, 0.48], [0.770, 0.28]]);
  const line = (p: (t: number) => [number, number], t: number, off = 0): P3[] => Array.from({ length: 24 }, (_, i) => { const [z, y] = p(t); return [X(i / 23), y, s * (z - off)]; });
  k.add("suede", surf(n, 18, (u, v) => { const [z, y] = up(v); return [X(u), y, s * z]; })).add("tan", surf(n, 14, (u, v) => { const [z, y] = mid(v); return [X(u), y, s * z]; }));
  k.add("black", surf(n, 16, (u, v) => { const [z, y] = low(v); return [X(u), y, s * z]; })).add("metal", tube(line(mid, 0.0, 0.002), 0.0022, 24, 8));
  k.stitch(line(up, 0.62, 0.0006), RED).stitch(line(mid, 0.14, 0.0006), DARKT);
  if (!armrest) { k.add("black", surf(n, 8, (u, v) => [X(u), 0.765 - 0.075 * v, s * (0.766 - 0.006 * v)])); return; }
  // sculpted armrest with a padded top, carbon flank and an alloy pull
  const arm = (u: number) => 0.052 * sstep(0, 0.16, u) * (1 - 0.78 * sstep(0.66, 1, u)), Y = (u: number) => 0.742 + 0.030 * sstep(0.55, 1, u);
  k.add("black", surf(n, 14, (u, v) => { const w = arm(u), q = v * Math.PI * 0.5; return [X(u), Y(u) - 0.020 * (1 - Math.cos(q)) + 0.022 * (1 - v), s * (0.768 - w * Math.sin(q))]; }));
  k.add("carbon", surf(n, 6, (u, v) => [X(u), Y(u) - 0.020 - 0.045 * v, s * (0.768 - arm(u) * (1 - 0.82 * v * v))]));
  k.stitch(Array.from({ length: 30 }, (_, i): P3 => { const u = 0.05 + 0.9 * i / 29; return [X(u), Y(u) + 0.0068, s * (0.768 - arm(u) * 0.62)]; }), RED);
  const h0 = X(0.60), h1 = X(0.80); k.add("metal", tube([[h0, 0.815, s * 0.770], [h0 + 0.012, 0.822, s * 0.735], [(h0 + h1) / 2, 0.832, s * 0.728], [h1 - 0.012, 0.838, s * 0.735], [h1, 0.840, s * 0.770]], 0.0062, 40, 12));
  // speaker and window switches
  const sx = X(0.82); k.add("metal", new THREE.TorusGeometry(0.068, 0.003, 10, 48), [sx, 0.52, s * 0.772]).add("plastic", new THREE.CircleGeometry(0.067, 40), [sx, 0.52, s * 0.7705], [0, s > 0 ? Math.PI : 0, 0]);
  for (let i = 0; i < 3; i++) k.add("gloss", rbox(0.022, 0.006, 0.014, 0.002), [X(0.50) + i * 0.028, Y(0.5) + 0.0105, s * 0.745]);
}

function seat(k: Kit, z0: number) {
  const sp = profile([[0.02, 0.46], [0.0, 0.505], [-0.10, 0.515], [-0.30, 0.480], [-0.44, 0.480], [-0.505, 0.540], [-0.555, 0.70], [-0.610, 0.90], [-0.655, 1.04], [-0.690, 1.14], [-0.715, 1.215], [-0.735, 1.235]]);
  const W = (t: number) => 0.255 - 0.015 * sstep(0.45, 0.7, t) - 0.145 * sstep(0.80, 0.93, t), bol = (t: number) => 0.075 * (1 - sstep(0.80, 0.9, t));
  const nrmAt = (t: number) => { const [a, b] = sp(Math.max(0, t - 0.01)), [c, d] = sp(Math.min(1, t + 0.01)), l = Math.hypot(c - a, d - b) || 1; return [(d - b) / l, -(c - a) / l]; };
  const pt = (t: number, w: number, off = 0): P3 => { const [x, y] = sp(t), [nx, ny] = nrmAt(t), e = Math.abs(w), h = bol(t) * sstep(0.52, 0.86, e) - 0.10 * sstep(0.9, 1, e) + off - 0.004; return [x + nx * h, y + ny * h, z0 + w * W(t)]; };
  k.add("black", surf(60, 12, (u, v) => pt(u, 0.55 + 0.45 * v))).add("black", surf(60, 12, (u, v) => pt(u, -1 + 0.45 * v)));
  const ribs = (t: number) => 0.0045 * Math.abs(Math.sin(t * 60)) ** 0.5 * (1 - sstep(0.74, 0.78, t));
  k.add("tan", surf(150, 10, (u, v) => pt(u, -0.55 + 1.1 * v, ribs(u) * (1 - Math.abs(2 * v - 1) ** 6))));
  for (const w of [0.56, -0.56]) k.stitch(Array.from({ length: 50 }, (_, i) => pt(0.04 + 0.76 * i / 49, w, 0.002)), RED);
  k.add("carbon", surf(40, 14, (u, v) => { const t = 0.40 + 0.6 * u, a = v * 2 - 1, p = pt(t, a * 0.98, -0.06 - 0.030 * (1 - a * a)); return p; }));                     // shell
  k.add("plastic", rbox(0.42, 0.05, 0.36, 0.01), [-0.24, 0.335, z0]).add("plastic", rbox(0.36, 0.10, 0.40, 0.03), [-0.24, 0.405, z0]);
}

export interface InteriorKits { fixed: Kit; door: Kit; glow: P3[][]; doorGlow: P3[][] }
export function interiorKits(): InteriorKits {
  const k = new Kit(), Z = (u: number) => -ZW + 2 * ZW * u, along = (f: (z: number) => P3, n = 60, a = -0.735, b = 0.735): P3[] => Array.from({ length: n }, (_, i) => f(a + (b - a) * i / (n - 1)));
  // ---- dashboard: Alcantara top roll, carbon band with a lit seam, leather knee roll
  k.add("suede", surf(84, 40, (u, v) => dashTop(Z(u), v))).add("carbon", surf(84, 8, (u, v) => band(Z(u), v))).add("tan", surf(84, 32, (u, v) => dashLow(Z(u), v)));
  k.add("metal", tube(along((z) => { const p = dashLow(z, 0.035); return [p[0] - 0.001, p[1] + 0.004, z]; }), 0.0026, 90, 8));
  k.stitch(along((z) => { const p = dashTop(z, 0.665); return [p[0] - 0.0005, p[1] + 0.0008, z]; }), RED).stitch(along((z) => { const p = dashTop(z, 0.69); return [p[0] - 0.0008, p[1] + 0.0004, z]; }), RED);
  k.stitch(along((z) => { const p = dashLow(z, 0.13); return [p[0] - 0.0012, p[1] + 0.0003, z]; }), DARKT);
  k.add("plastic", surf(40, 2, (u, v) => { const z = -0.62 + 1.24 * u; return [0.965 + 0.03 * (1 - edge(z) ** 2) - 0.022 * v, 0.9535 + 0.002 * v, z]; }));                                   // defroster slot
  // glovebox shut lines on the passenger side
  for (const z of [-0.60, -0.17]) k.add("plastic", tube([dashLow(z, 0.20), dashLow(z, 0.42), dashLow(z, 0.60)].map((p): P3 => [p[0] - 0.0004, p[1], p[2]]), 0.0011, 20, 6));
  k.add("metal", rbox(0.006, 0.010, 0.07, 0.002), [0.602, 0.742, -0.385]);
  // ---- instrument binnacle: squircle hood, stitched lip, recessed screen surround
  const TA = Math.PI, hood = (u: number, v: number, g = 0): P3 => {
    const c = Math.cos(v * TA), s = Math.sin(v * TA), hw = 0.194 - 0.032 * u - g, h = 0.151 * (1 - 0.72 * u ** 1.6) - g, e = 0.5;
    return [0.552 + 0.26 * u - 0.018 * (1 - Math.abs(s)) * (1 - u) * -1, 0.926 + h * Math.abs(s) ** e, CLUSTER.z + Math.sign(c) * Math.abs(c) ** e * hw]; };
  k.add("suede", surf(20, 64, (u, v) => hood(u, v))).add("plastic", surf(8, 64, (u, v) => hood(0.28 * u, v, 0.010)));
  const lip = Array.from({ length: 49 }, (_, i) => hood(0, i / 48, 0.005)); k.add("black", tube(lip, 0.0064, 120, 12));
  k.stitch(Array.from({ length: 60 }, (_, i) => { const p = hood(0.10, 0.03 + 0.94 * i / 59, -0.0006); return p; }), RED);
  k.add("gloss", rbox(0.012, 0.142, 0.362, 0.006), [CLUSTER.x + 0.0095, CLUSTER.y, CLUSTER.z], [0, 0, CLUSTER.tilt]);
  // ---- centre display: thin glass slab in an alloy frame
  const dg = (g: THREE.BufferGeometry) => { g.rotateZ(DISPLAY.tilt); g.rotateY(DISPLAY.yaw); return g.translate(DISPLAY.x, DISPLAY.y, DISPLAY.z); };
  k.add("gloss", dg(rbox(0.010, DISPLAY.h + 0.018, DISPLAY.w + 0.018, 0.0045).translate(0.0064, 0, 0))).add("metal", dg(rbox(0.009, DISPLAY.h + 0.024, DISPLAY.w + 0.024, 0.0045).translate(0.0086, 0, 0))).add("plastic", dg(rbox(0.07, 0.06, 0.12, 0.012).translate(0.046, -0.03, 0)));
  // ---- air vents
  vent(k, 0.608, 0.848, -0.612, 0.041); vent(k, 0.600, 0.848, 0.664, 0.041);
  const cv = (z: number, w: number) => { k.add("metal", plate([[-w / 2, -0.0155], [w / 2, -0.0155], [w / 2, 0.0155], [-w / 2, 0.0155]], 0.004, 0.0015, [[[-w / 2 + 0.004, -0.0115], [-w / 2 + 0.004, 0.0115], [w / 2 - 0.004, 0.0115], [w / 2 - 0.004, -0.0115]]]), [0.630, 0.826, z]);
    for (let i = 0; i < 4; i++) k.add("gloss", rbox(0.016, 0.0014, w - 0.008, 0.0006, 1), [0.636, 0.8175 + i * 0.0058, z], [0, 0, 0.3]); for (let i = 1; i < 6; i++) k.add("plastic", new THREE.BoxGeometry(0.008, 0.023, 0.0014), [0.644, 0.826, z - w / 2 + (i * w) / 6]); };
  cv(-0.116, 0.128); cv(0.026, 0.128);
  // ---- start button: machined ring, red anodised cap (the cap itself moves, see cabin/index.ts)
  k.add("metal", new THREE.TorusGeometry(0.0205, 0.0032, 12, 44).rotateY(Math.PI / 2), [START_BTN.x + 0.010, START_BTN.y, START_BTN.z]).add("gloss", new THREE.CylinderGeometry(0.0195, 0.021, 0.034, 40).rotateZ(Math.PI / 2), [START_BTN.x + 0.026, START_BTN.y, START_BTN.z]);
  // ---- centre console
  const cp = profile([[0.645, 0.768], [0.560, 0.736], [0.455, 0.704], [0.300, 0.668], [0.120, 0.640], [-0.02, 0.648], [-0.12, 0.690], [-0.22, 0.700], [-0.46, 0.694], [-0.52, 0.660]]), cw = (u: number) => 0.126 - 0.012 * sstep(0, 0.35, u);
  const cs = (u: number, v: number): P3 => { const [x, y] = cp(u), w = cw(u), a = v * 2 - 1, e = Math.abs(a); const z = e < 0.62 ? (a / 0.62) * (w - 0.020) : Math.sign(a) * (w - 0.020 + 0.020 * Math.sin(Math.min(1, (e - 0.62) / 0.14) * Math.PI / 2)); const dy = e < 0.62 ? 0 : e < 0.76 ? 0.020 * (1 - Math.cos((e - 0.62) / 0.14 * Math.PI / 2)) : 0.020 + ((e - 0.76) / 0.24) * (y - 0.02 - 0.27); return [x, y - dy, z]; };
  k.add("black", surf(70, 50, cs));
  for (const s of [1, -1]) k.stitch(Array.from({ length: 60 }, (_, i) => { const p = cs(0.06 + 0.9 * i / 59, 0.5 + s * 0.345); return [p[0], p[1] + 0.0008, p[2]] as P3; }), RED);
  k.add("carbon", surf(50, 10, (u, v) => { const [x, y] = cp(0.05 + 0.52 * u), w = cw(0.05 + 0.52 * u) - 0.030; return [x - 0.0012, y + 0.0030, (v * 2 - 1) * w]; }));
  for (const s of [1, -1]) k.add("metal", tube(Array.from({ length: 40 }, (_, i) => { const t = 0.05 + 0.52 * i / 39, [x, y] = cp(t); return [x - 0.001, y + 0.0028, s * (cw(t) - 0.030)] as P3; }), 0.0018, 60, 8));
  k.add("tan", surf(30, 24, (u, v) => { const t = 0.70 + 0.27 * u, [x, y] = cp(t), a = v * 2 - 1, r = Math.sqrt(Math.max(0, 1 - Math.abs(a) ** 5)) * Math.sqrt(Math.max(0, 1 - Math.abs(2 * u - 1) ** 7)); return [x, y + 0.026 * r, a * (cw(t) - 0.006)]; }));      // padded armrest
  // console controls: toggle row and rotary controller
  const on = (t: number, z: number, g: THREE.BufferGeometry, m: "metal" | "gloss" | "dark" | "red", h = 0.004) => { const [x, y] = cp(t), [x2, y2] = cp(t + 0.01); const a = Math.atan2(y - y2, x - x2); g.rotateZ(a); k.add(m, g, [x - Math.sin(a) * h, y + Math.cos(a) * h, z]); };
  for (let i = 0; i < 5; i++) { on(0.125, -0.080 + i * 0.019, rbox(0.022, 0.007, 0.0145, 0.002), i === 2 ? "red" : "metal", 0.0075); on(0.125, -0.080 + i * 0.019, rbox(0.030, 0.003, 0.0178, 0.001), "gloss", 0.0035); }
  on(0.40, 0.0, new THREE.CylinderGeometry(0.024, 0.026, 0.018, 48), "metal", 0.011); on(0.40, 0.0, new THREE.CylinderGeometry(0.021, 0.0225, 0.020, 48), "gloss", 0.0125);
  for (const s of [-1, 1]) for (let i = 0; i < 3; i++) on(0.365 + i * 0.035, s * 0.052, rbox(0.018, 0.005, 0.022, 0.002), "gloss", 0.005);
  // gear selector gate (the lever moves, see cabin/index.ts)
  on(0.262, SHIFT_KNOB.z, rbox(0.092, 0.006, 0.044, 0.003), "dark", 0.0045); on(0.262, SHIFT_KNOB.z, rbox(0.080, 0.008, 0.032, 0.003), "gloss", 0.005);
  // ---- steering column shroud and stalks
  const C = new THREE.Matrix4().compose(WHEEL.pos, new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, WHEEL.tilt)), new THREE.Vector3(1, 1, 1));
  k.add("plastic", rbox(0.17, 0.086, 0.104, 0.026, 5).translate(0.155, -0.012, 0).applyMatrix4(C));
  for (const s of [1, -1]) k.add("plastic", tube([[0.078, 0.004, s * 0.045], [0.076, 0.012, s * 0.10], [0.070, 0.020, s * 0.158]], 0.0062, 24, 12).applyMatrix4(C)).add("dark", new THREE.CylinderGeometry(0.0074, 0.0074, 0.026, 18).rotateX(Math.PI / 2).translate(0.070, 0.0205, s * 0.168).applyMatrix4(C));
  // ---- doors: fixed left card, right rear quarter; the driver's door card moves with the door
  doorCard(k, -1, -0.32, 0.715, true); doorCard(k, -1, -1.62, -0.335, false); doorCard(k, 1, -1.62, -0.315, false);
  for (const s of [1, -1]) k.add("suede", surf(6, 24, (u, v) => [-0.352 + 0.075 * u, 0.28 + 0.70 * v, s * (0.7645 - 0.012 * Math.sin(Math.PI * u))]));                 // B-pillar trim over the shut line
  const dk = new Kit(); doorCard(dk, 1, -0.292, 0.715, true);
  // ---- seats, rear bench, floor, pedals
  seat(k, 0.39); seat(k, -0.39);
  const bench = profile([[-0.86, 0.36], [-0.88, 0.47], [-1.00, 0.50], [-1.20, 0.46], [-1.30, 0.56], [-1.42, 0.86], [-1.47, 0.97], [-1.60, 0.985]]);
  k.add("black", surf(40, 40, (u, v) => { const [x, y] = bench(v), z = -0.66 + 1.32 * u; return [x, y - 0.03 * Math.exp(-((z / 0.07) ** 2)), z]; }));
  k.add("carpet", surf(8, 8, (u, v) => [-1.6 + 2.45 * u, 0.275, -0.78 + 1.56 * v])).add("carpet", surf(6, 8, (u, v) => [0.85 + 0.10 * u, 0.275 + 0.60 * u, -0.76 + 1.52 * v]));
  [[0.255, 0.43, 0.05, 0.085], [0.34, 0.43, 0.075, 0.065], [0.455, 0.40, 0.046, 0.13]].forEach(([z, y, w, h]) => { k.add("metal", rbox(0.008, h, w, 0.003), [0.80, y, z], [0, 0, -0.55]); for (let i = -1; i < 2; i++) k.add("plastic", rbox(0.004, 0.006, w * 0.72, 0.002), [0.7965 + i * 0.0115, y + i * h * 0.26, z], [0, 0, -0.55]); });
  for (const s of [1, -1]) k.add("carpet", surf(10, 14, (u, v) => [0.60 + 0.36 * u, 0.275 + 0.62 * v, s * (0.774 - 0.085 * u)]));              // kick panels: close the footwell against the body shell
  k.add("plastic", surf(24, 3, (u, v) => [0.637 + bow(-0.745 + 1.49 * u) + 0.18 * v, 0.801 - 0.02 * v, -0.745 + 1.49 * u]));
  // ---- headliner trim: visors, overhead console, grab handles
  for (const z of [0.31, -0.31]) k.add("liner", rbox(0.15, 0.015, 0.33, 0.006), [0.185, 1.432, z], [0, 0, -0.13]);
  k.add("plastic", rbox(0.15, 0.022, 0.13, 0.009), [0.10, 1.452, 0]); for (const z of [-0.03, 0.03]) k.add("gloss", rbox(0.05, 0.006, 0.034, 0.002), [0.10, 1.440, z]);
  // ---- lit seams: under the dash roll and along the door cards
  const glow = [along((z) => { const p = band(z, 0.012); return [p[0] - 0.0012, p[1] - 0.002, z]; }, 60, -0.74, 0.74), Array.from({ length: 20 }, (_, i): P3 => [-0.30 + 0.95 * i / 19, 0.7645, -0.7655])];
  return { fixed: k, door: dk, glow, doorGlow: [Array.from({ length: 20 }, (_, i): P3 => [-0.27 + 0.92 * i / 19, 0.7645, 0.7655])] };
}
export const mirrorHousing = () => { const k = new Kit(); k.add("gloss", rbox(0.020, 0.072, 0.252, 0.010, 5), [0.0, 0, 0]).add("metal", rbox(0.006, 0.0655, 0.2425, 0.003, 4), [-0.0118, 0, 0]); return k; };
export { xf };
