// Cockpit systems: render-to-texture mirrors (interior rear-view + both wing mirrors) and the two dashboard displays
// (instrument cluster, centre navigation/status screen). Mirrors and displays show only simulator data the driver
// would have (own speed, mode, map); they are not part of the perception pipeline.
import * as THREE from "three";
import type { PlayerCar } from "./petalCar";
import { ROADS, HALF, EXT, colliders } from "./street";

export interface DashState {
  kmh: number; gear: string; mode: "MANUAL" | "AUTOPILOT"; accSetKmh: number | null; throttle: number; brake: number;
  alert: string | null; alertLevel: 0 | 1 | 2; odoKm: number; steerDeg: number; aiStatus: string;
}

// ---------------- mirrors ----------------
interface MirrorCam { cam: THREE.PerspectiveCamera; rt: THREE.WebGLRenderTarget }
export class Mirrors {
  rear: MirrorCam; left: MirrorCam; right: MirrorCam; private k = 0; lastMs = 0;
  constructor(car: PlayerCar) {
    const make = (w: number, h: number, vfov: number, pos: number[], yaw: number, parent: THREE.Object3D, glass: THREE.Mesh): MirrorCam => {
      const rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 2 });
      rt.texture.wrapS = THREE.RepeatWrapping; rt.texture.repeat.set(-1, 1); rt.texture.offset.set(1, 0);   // mirror image
      const cam = new THREE.PerspectiveCamera(vfov, w / h, 0.3, 220);
      cam.position.set(pos[0], pos[1], pos[2]); cam.rotation.set(0, Math.PI / 2 + yaw, 0); parent.add(cam);
      cam.layers.set(0);                                     // world + traffic only; the ego body is on EGO_LAYER
      const m = glass.material as THREE.MeshBasicMaterial; m.map = rt.texture; m.color.setRGB(0.92, 0.94, 0.96); m.needsUpdate = true;
      return { cam, rt };
    };
    this.rear = make(512, 128, 11, [-1.1, 1.32, 0], 0, car.tilt, car.mirrors.rear);
    this.left = make(256, 160, 19, [0.72, 1.0, -1.0], -0.2, car.tilt, car.mirrors.left);
    this.right = make(256, 160, 19, [0.72, 1.0, 1.0], 0.2, car.tilt, car.mirrors.right);
  }
  /** Rear-view every other frame, wing mirrors alternate on the remaining frames (~30 / 15 / 15 Hz at 60 FPS). */
  update(r: THREE.WebGLRenderer, scene: THREE.Scene) {
    const t0 = performance.now();
    const m = this.k % 2 === 0 ? this.rear : this.k % 4 === 1 ? this.left : this.right; this.k++;
    r.setRenderTarget(m.rt); r.render(scene, m.cam); r.setRenderTarget(null);
    this.lastMs = performance.now() - t0;
  }
}

// ---------------- instrument cluster (1024 x 342) ----------------
const CY = "#3dd6f5", DIM = "#6f7a86";
function dial(x: CanvasRenderingContext2D, cx: number, cy: number, R: number, v: number, vmax: number, major: number, label: string, col: string) {
  const a0 = Math.PI * 0.75, sweep = Math.PI * 1.5, ang = (t: number) => a0 + sweep * Math.max(0, Math.min(1, t));
  x.lineCap = "round";
  x.strokeStyle = "#16202a"; x.lineWidth = 14; x.beginPath(); x.arc(cx, cy, R, a0, a0 + sweep); x.stroke();
  x.strokeStyle = col; x.lineWidth = 14; x.beginPath(); x.arc(cx, cy, R, a0, ang(v / vmax)); x.stroke();
  for (let t = 0; t <= vmax + 0.01; t += major / 2) {
    const a = ang(t / vmax), big = Math.abs(t / major - Math.round(t / major)) < 0.01;
    x.strokeStyle = big ? "#c9d1da" : "#56606b"; x.lineWidth = big ? 4 : 2;
    x.beginPath(); x.moveTo(cx + Math.cos(a) * (R - 22), cy + Math.sin(a) * (R - 22)); x.lineTo(cx + Math.cos(a) * (R - (big ? 40 : 32)), cy + Math.sin(a) * (R - (big ? 40 : 32))); x.stroke();
    if (big) { x.fillStyle = "#aeb7c2"; x.font = "22px Arial"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(String(Math.round(t)), cx + Math.cos(a) * (R - 62), cy + Math.sin(a) * (R - 62)); }
  }
  const a = ang(v / vmax);
  x.strokeStyle = "#ff3b30"; x.lineWidth = 5; x.beginPath(); x.moveTo(cx + Math.cos(a) * 26, cy + Math.sin(a) * 26); x.lineTo(cx + Math.cos(a) * (R - 18), cy + Math.sin(a) * (R - 18)); x.stroke();
  x.fillStyle = "#0b0f14"; x.beginPath(); x.arc(cx, cy, 24, 0, 7); x.fill();
  x.fillStyle = DIM; x.font = "20px Arial"; x.textAlign = "center"; x.fillText(label, cx, cy + R * 0.62);
}
export function drawCluster(c: HTMLCanvasElement, s: DashState) {
  const x = c.getContext("2d")!, W = c.width, H = c.height;
  const bg = x.createRadialGradient(W / 2, H / 2, 40, W / 2, H / 2, W * 0.6); bg.addColorStop(0, "#0d131a"); bg.addColorStop(1, "#05070a");
  x.fillStyle = bg; x.fillRect(0, 0, W, H);
  dial(x, 180, 178, 150, s.kmh, 160, 20, "km/h", CY);
  const pwr = Math.max(0, s.throttle) * 100, regen = s.brake * 100;
  dial(x, 844, 178, 150, pwr, 100, 25, "POWER %", "#3bd17a");
  if (regen > 1) { x.strokeStyle = "#f5a623"; x.lineWidth = 14; x.beginPath(); x.arc(844, 178, 150, Math.PI * 0.75 - Math.PI * 0.4 * (regen / 100), Math.PI * 0.75); x.stroke(); }
  // centre column: big digital speed at the top (visible through the upper half of the steering wheel)
  x.textAlign = "center"; x.textBaseline = "alphabetic";
  x.fillStyle = "#fff"; x.font = "bold 96px Arial"; x.fillText(String(Math.round(s.kmh)), 512, 104);
  x.fillStyle = DIM; x.font = "22px Arial"; x.fillText("km/h", 512, 132);
  const ap = s.mode === "AUTOPILOT";
  ["P", "R", "N", "D"].forEach((g, i) => { x.fillStyle = g === s.gear ? "#3bd17a" : "#3a4652"; x.font = g === s.gear ? "bold 40px Arial" : "bold 28px Arial"; x.fillText(g, 437 + i * 50, 178); });
  x.fillStyle = ap ? "rgba(61,214,245,.18)" : "rgba(255,255,255,.07)"; x.fillRect(402, 192, 220, 36);
  x.fillStyle = ap ? CY : "#d5dbe2"; x.font = "bold 24px Arial"; x.fillText(s.mode, 512, 219);
  x.font = "22px Arial"; x.fillStyle = s.accSetKmh != null ? CY : "#3a4652"; x.fillText(s.accSetKmh != null ? `ACC ${Math.round(s.accSetKmh)} km/h` : "ACC --", 512, 256);
  if (s.alert) {
    x.fillStyle = s.alertLevel === 2 ? "#ff3b30" : "#f5a623"; x.fillRect(372, 8, 280, 50);
    x.fillStyle = "#0b0f14"; x.font = "bold 30px Arial"; x.fillText(s.alert, 512, 44);
  }
  x.fillStyle = DIM; x.font = "20px Arial"; x.fillText(`ODO ${s.odoKm.toFixed(1)} km`, 512, 284);
  const d = new Date(); x.fillText(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}   31°C`, 512, 312);
  x.fillStyle = "#1a242e"; x.fillRect(452, 266, 120, 8); x.fillStyle = "#3bd17a"; x.fillRect(452, 266, 120 * 0.78, 8);
}

// ---------------- centre display: heading-up map + status (640 x 400) ----------------
let blocks: { cx: number; cz: number; hx: number; hz: number }[] | null = null;
export function drawCentre(c: HTMLCanvasElement, ego: { x: number; z: number; h: number }, s: DashState) {
  const x = c.getContext("2d")!, W = c.width, H = c.height, sc = 2.2;    // px per metre
  if (!blocks) blocks = colliders.filter((q) => q.h > 4 && q.hx > 2 && q.hz > 2);
  x.fillStyle = "#1b222a"; x.fillRect(0, 0, W, H);
  x.save(); x.translate(W / 2, H * 0.68); x.rotate(-(Math.PI / 2 - ego.h)); x.scale(sc, sc); x.translate(-ego.x, -ego.z);
  x.fillStyle = "#2a333d"; for (const q of blocks) if (Math.abs(q.cx - ego.x) < 220 && Math.abs(q.cz - ego.z) < 220) x.fillRect(q.cx - q.hx, q.cz - q.hz, q.hx * 2, q.hz * 2);
  x.fillStyle = "#4d5967"; for (const r of ROADS) { x.fillRect(-EXT, r - HALF, 2 * EXT, 2 * HALF); x.fillRect(r - HALF, -EXT, 2 * HALF, 2 * EXT); }
  x.strokeStyle = "#d9ad1f"; x.lineWidth = 0.5; x.beginPath();
  for (const r of ROADS) { x.moveTo(-EXT, r); x.lineTo(EXT, r); x.moveTo(r, -EXT); x.lineTo(r, EXT); } x.stroke();
  x.restore();
  // ego arrow
  x.fillStyle = CY; x.beginPath(); x.moveTo(W / 2, H * 0.68 - 16); x.lineTo(W / 2 + 11, H * 0.68 + 12); x.lineTo(W / 2, H * 0.68 + 6); x.lineTo(W / 2 - 11, H * 0.68 + 12); x.fill();
  // status bars
  x.fillStyle = "rgba(8,11,15,.85)"; x.fillRect(0, 0, W, 44); x.fillRect(0, H - 48, W, 48);
  x.fillStyle = "#d5dbe2"; x.font = "bold 22px Arial"; x.textAlign = "left"; x.fillText(s.mode === "AUTOPILOT" ? "AUTOPILOT ENGAGED" : "MANUAL DRIVING", 16, 30);
  x.textAlign = "right"; x.fillStyle = DIM; x.font = "20px Arial"; const d = new Date(); x.fillText(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`, W - 16, 30);
  x.textAlign = "left"; x.fillStyle = "#9fb0c0"; x.font = "20px Arial"; x.fillText(s.aiStatus, 16, H - 17);
  x.textAlign = "right"; x.fillText(`${Math.round(s.kmh)} km/h`, W - 16, H - 17);
  const cmp = ["E", "NE", "N", "NW", "W", "SW", "S", "SE"][Math.round((((ego.h % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (Math.PI / 4)) % 8];
  x.textAlign = "center"; x.fillStyle = "#d5dbe2"; x.font = "bold 22px Arial"; x.fillText(cmp, W / 2, 30);
}
