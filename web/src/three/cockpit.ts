// Cockpit systems: render-to-texture mirrors (interior rear-view + both wing mirrors) and the two dashboard displays
// (instrument cluster, centre navigation/status screen). Mirrors and displays show only simulator data the driver
// would have (own speed, mode, map); they are not part of the perception pipeline.
import * as THREE from "three";
import type { PlayerCar } from "./petalCar";
import { drawMap } from "./nav/mapdraw";
import type { NavSnap } from "./nav/nav";
import { cabinPrepare, setDash } from "./cabin";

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
    cabinPrepare(r);
    const t0 = performance.now();
    const m = this.k % 2 === 0 ? this.rear : this.k % 4 === 1 ? this.left : this.right; this.k++;
    r.setRenderTarget(m.rt); r.render(scene, m.cam); r.setRenderTarget(null);
    this.lastMs = performance.now() - t0;
  }
}

// ---------------- instrument cluster: painted by cabin/cluster.ts at display rate from this state ----------------
const CY = "#3dd6f5", DIM = "#6f7a86";
export function drawCluster(_c: HTMLCanvasElement, s: DashState) { setDash(s); }

// ---------------- centre display: heading-up navigation map + status (640 x 400) ----------------
export function drawCentre(c: HTMLCanvasElement, ego: { x: number; z: number; h: number }, s: DashState, nv?: NavSnap) {
  const x = c.getContext("2d")!, W = c.width, H = c.height, sc = 1.6;    // px per metre
  // heading-up: the car's heading points to the top of the screen (ego drawn at 68 % height)
  const rot = -(Math.PI / 2 - ego.h), ahead = (H * 0.18) / sc;
  const view = { cx: ego.x + Math.cos(ego.h) * ahead, cz: ego.z - Math.sin(ego.h) * ahead, scale: sc, rot };
  const active = nv && nv.phase === "active" ? nv : null;
  drawMap(x, W, H, view, { route: active?.route ?? null, at: active?.at ?? 0, dest: nv?.dest ?? null, labels: true, compact: true });
  if (active?.route) {                                                    // next manoeuvre banner
    const m = active.route.maneuvers[active.nextIdx];
    if (m) {
      x.fillStyle = "rgba(36,100,216,.92)"; x.fillRect(0, 44, W, 46);
      x.fillStyle = "#fff"; x.font = "bold 24px Arial"; x.textAlign = "left";
      const d = m.at - active.at; x.fillText(d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${Math.max(0, Math.round(d / 10) * 10)} m`, 16, 76);
      x.font = "20px Arial"; x.fillText(m.text.slice(0, 44), 130, 76);
    }
  }
  // ego arrow
  x.fillStyle = CY; x.beginPath(); x.moveTo(W / 2, H * 0.68 - 16); x.lineTo(W / 2 + 11, H * 0.68 + 12); x.lineTo(W / 2, H * 0.68 + 6); x.lineTo(W / 2 - 11, H * 0.68 + 12); x.fill();
  // status bars
  x.fillStyle = "rgba(8,11,15,.85)"; x.fillRect(0, 0, W, 44); x.fillRect(0, H - 48, W, 48);
  if (active?.route) {
    const eta = new Date(Date.now() + active.remainingS * 1000);
    x.fillStyle = "#cfe0ff"; x.font = "20px Arial"; x.textAlign = "center";
    x.fillText(`${String(eta.getHours()).padStart(2, "0")}:${String(eta.getMinutes()).padStart(2, "0")} · ${(active.remaining / 1000).toFixed(1)} km`, W / 2, H - 17);
  }
  x.fillStyle = "#d5dbe2"; x.font = "bold 22px Arial"; x.textAlign = "left"; x.fillText(s.mode === "AUTOPILOT" ? "AUTOPILOT ENGAGED" : "MANUAL DRIVING", 16, 30);
  x.textAlign = "right"; x.fillStyle = DIM; x.font = "20px Arial"; const d = new Date(); x.fillText(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`, W - 16, 30);
  x.textAlign = "left"; x.fillStyle = "#9fb0c0"; x.font = "20px Arial"; x.fillText(s.aiStatus, 16, H - 17);
  x.textAlign = "right"; x.fillText(`${Math.round(s.kmh)} km/h`, W - 16, H - 17);
  const cmp = ["E", "NE", "N", "NW", "W", "SW", "S", "SE"][Math.round((((ego.h % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) / (Math.PI / 4)) % 8];
  x.textAlign = "center"; x.fillStyle = "#d5dbe2"; x.font = "bold 22px Arial"; x.fillText(cmp, W / 2, 30);
}
