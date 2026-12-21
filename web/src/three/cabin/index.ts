// Sports-car cabin: builds the interior, steering wheel and driver's arms into the player car and animates them.
// Integration is one-way: it reads the vehicle state that main.ts already publishes (window.__avsim.status(), the
// steering-wheel rotation and the dashboard state) and only moves cabin visuals. Physics, commands, sensors and the AI
// pipeline are untouched; everything is on EGO_LAYER, so the AI camera and the mirrors never render it.
import * as THREE from "three";
import type { DashState } from "../cockpit";
import { EGO_LAYER } from "../sensors";
import { paintClimate, paintCluster, type ClusterView } from "./cluster";
import { EngineModel, EngineSound, STARTER } from "./engine";
import { clamp01, sstep, tube } from "./geo";
import { DriverArms } from "./hands";
import { CLUSTER, DISPLAY, interiorKits, mirrorHousing } from "./interior";
import { SHIFT_KNOB, START_BTN, WHEEL } from "./layout";
import { cabinEnvironment, cabinMaterials, cabinMats, clothTextures, envRotation, reg } from "./materials";
import { wheelKit } from "./wheel";

interface Status { ignition: boolean; speed_kmh: number; gear: string; headlights: boolean; indicator: "left" | "right" | null }
type Screen = { canvas: HTMLCanvasElement; tex: THREE.CanvasTexture };
const BOOT_END = 3.2;
let current: Cabin | null = null;
/** cockpit.ts hands over the 5 Hz dashboard state and, once per driver-view frame, the renderer */
export const setDash = (s: DashState) => { if (current) current.dash = s; };
export const cabinPrepare = (r: THREE.WebGLRenderer) => current?.prepare(r);

/** group whose matrix update is the per-frame hook: it runs after main.ts set the wheel angle and before the car is drawn */
class Rig extends THREE.Group { tick: (() => void) | null = null; override updateMatrixWorld(force?: boolean) { this.tick?.(); super.updateMatrixWorld(force); } }

export class Cabin {
  static get active() { return current; }
  rig = new Rig(); wheel = new THREE.Group(); hands = new THREE.Group(); cluster: Screen; centre: Screen; arms = new DriverArms();
  dash: DashState | null = null; engine = new EngineModel(); private sound = new EngineSound(new URLSearchParams(location.search).get("sound") !== "0");
  private column = new THREE.Group(); private lever = new THREE.Group(); private cap = new THREE.Group(); private glow: THREE.MeshBasicMaterial[] = []; private screens: THREE.MeshBasicMaterial[] = [];
  private btnGlow!: THREE.MeshBasicMaterial; private last = performance.now(); private lastPaint = 0; private on = false; private gear = ""; private power = 0; private since = 99; private kick = 0; private kmh = 0; private lat = 0; private lastPhi = 0;
  private time = 0; private shown = ""; private env: THREE.Texture | null = null; private bakeMeshes: THREE.Mesh[] = []; private known = false;
  /** lab hook: state source and manual clock */
  status: () => Status | null = () => (window as unknown as { __avsim?: { status?: () => Status } }).__avsim?.status?.() ?? null; manual = false;

  constructor(public tilt: THREE.Group, door: THREE.Group, doorAt: THREE.Vector3) {
    current = this; tilt.add(this.rig);
    const mats = cabinMats(), thread = reg(new THREE.MeshStandardMaterial({ roughness: 0.75 })), k = interiorKits();
    this.bakeMeshes.push(...k.fixed.build(this.rig, mats, thread, "cabin"));
    const dg = new THREE.Group(); dg.position.copy(doorAt).negate(); door.add(dg); this.bakeMeshes.push(...k.door.build(dg, mats, thread, "door"));
    this.column.position.copy(WHEEL.pos); this.column.rotation.z = WHEEL.tilt; this.rig.add(this.column); this.column.add(this.wheel); this.bakeMeshes.push(...wheelKit().build(this.wheel, mats, thread, "wheel"));
    const line = (p: [number, number, number][], parent: THREE.Object3D) => { const m = new THREE.MeshBasicMaterial({ color: 0, toneMapped: true }); this.glow.push(m); parent.add(new THREE.Mesh(tube(p, 0.0016, 80, 6), m)); };
    k.glow.forEach((p) => line(p, this.rig)); k.doorGlow.forEach((p) => line(p, dg));
    // displays
    const screen = (w: number, h: number): Screen => { const c = document.createElement("canvas"); c.width = w; c.height = h; const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return { canvas: c, tex: t }; };
    this.cluster = screen(1024, 360); this.centre = screen(640, 400); const clim = screen(768, 96); paintClimate(clim.canvas);
    const face = (s: Screen, w: number, h: number, x: number, y: number, z: number, tilt_: number, yaw: number) => {
      const m = new THREE.MeshBasicMaterial({ map: s.tex, color: 0 }), g = new THREE.PlaneGeometry(w, h).rotateY(-Math.PI / 2).rotateZ(tilt_).rotateY(yaw), q = new THREE.Mesh(g, m); q.position.set(x, y, z); this.rig.add(q); this.screens.push(m); };
    face(this.cluster, CLUSTER.w, CLUSTER.h, CLUSTER.x + 0.0025, CLUSTER.y, CLUSTER.z, CLUSTER.tilt, 0);
    face(this.centre, DISPLAY.w, DISPLAY.h, DISPLAY.x + 0.0006, DISPLAY.y, DISPLAY.z, DISPLAY.tilt, DISPLAY.yaw);
    face(clim, 0.184, 0.023, 0.5965, 0.782, -0.045, -0.06, 0);
    // start button cap with a lit legend
    const lg = screen(256, 256), x = lg.canvas.getContext("2d")!; x.fillStyle = "#000"; x.fillRect(0, 0, 256, 256); x.strokeStyle = "#fff"; x.lineWidth = 9; x.beginPath(); x.arc(128, 128, 112, 0, 7); x.stroke();
    x.fillStyle = "#fff"; x.textAlign = "center"; x.font = "700 40px Arial"; x.fillText("ENGINE", 128, 112); x.font = "700 52px Arial"; x.fillText("START", 128, 164); x.font = "700 30px Arial"; x.fillText("STOP", 128, 202);
    const capM = reg(new THREE.MeshStandardMaterial({ color: 0x8e0f0a, metalness: 0.55, roughness: 0.3 })); this.cap.position.copy(START_BTN); this.rig.add(this.cap);
    this.cap.add(new THREE.Mesh(new THREE.CylinderGeometry(0.0172, 0.0178, 0.012, 44).rotateZ(Math.PI / 2).translate(0.006, 0, 0), capM));
    this.btnGlow = new THREE.MeshBasicMaterial({ map: lg.tex, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }); this.cap.add(new THREE.Mesh(new THREE.CircleGeometry(0.0166, 40).rotateY(-Math.PI / 2).translate(-0.0004, 0, 0), this.btnGlow));
    // gear selector: alloy stem, leather knob with a metal cap
    this.lever.position.set(SHIFT_KNOB.x + 0.012, SHIFT_KNOB.y - 0.092, SHIFT_KNOB.z); this.rig.add(this.lever);
    const metal = reg(new THREE.MeshStandardMaterial({ color: 0xc4c7cc, metalness: 1, roughness: 0.26 })), knob = reg(new THREE.MeshStandardMaterial({ color: 0x17171a, roughness: 0.5 }));
    this.lever.add(new THREE.Mesh(new THREE.CylinderGeometry(0.0062, 0.0078, 0.085, 20).translate(-0.006, 0.042, 0), metal), new THREE.Mesh(new THREE.SphereGeometry(0.0255, 36, 26).scale(1, 0.96, 1).translate(-0.012, 0.092, 0), knob), new THREE.Mesh(new THREE.TorusGeometry(0.0205, 0.0016, 10, 40).rotateX(Math.PI / 2).translate(-0.012, 0.107, 0), metal));
    const boot = new THREE.Mesh(new THREE.CylinderGeometry(0.010, 0.024, 0.026, 24, 4).translate(-0.002, 0.012, 0), knob); this.lever.add(boot);
    // arms
    this.rig.add(this.hands); this.hands.add(this.arms.group);
    void this.arms.load("/assets/cockpit/driver_hands.glb", EGO_LAYER, (m, name) => {
      reg(m); m.envMapIntensity = 0.75; if (this.env) m.envMap = this.env;
      if (name === "sleeve") { Object.assign(m, clothTextures()); m.color.set(0x3a4a62); m.roughness = 1.25; m.normalScale.set(0.9, 0.9); m.side = THREE.DoubleSide; } m.needsUpdate = true;
    });
    this.rig.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) m.receiveShadow = !(m.material as THREE.MeshBasicMaterial).isMeshBasicMaterial; });
    void this.loadBake(); this.rig.tick = () => { if (!this.manual) { const n = performance.now(), dt = (n - this.last) / 1000; if (dt > 0.003) { this.last = n; this.step(Math.min(dt, 0.05)); } } };
  }
  /** interior mirror shell, mounted by petalCar.ts around the functional glass */
  static mirror(parent: THREE.Object3D) { if (current) current.bakeMeshes.push(...mirrorHousing().build(parent, cabinMats(), new THREE.MeshBasicMaterial(), "mirror")); }
  bakeList() { return this.bakeMeshes.filter((m) => m.userData.bake); }
  private async loadBake() {
    try {
      const r = await fetch("/assets/cockpit/cabin_ao.bin"); if (!r.ok) return; const b = new Uint8Array(await r.arrayBuffer()), l = this.bakeList(), n = l.reduce((a, m) => a + m.geometry.attributes.position.count, 0);
      if (b.length !== n) { console.warn(`cabin_ao.bin is for another geometry (${b.length} / ${n}): bake again in cockpit-lab.html`); return; }
      let o = 0; for (const m of l) { const a = m.geometry.attributes.ao as THREE.BufferAttribute; (a.array as Uint8Array).set(b.subarray(o, o + a.count)); a.needsUpdate = true; o += a.count; }
    } catch { /* the uniform default stays */ }
  }
  prepare(r: THREE.WebGLRenderer) { if (this.env) return; this.env = cabinEnvironment(r); for (const m of cabinMaterials) { m.envMap = this.env; m.needsUpdate = true; } }

  step(dt: number) {
    this.time += dt; const s = this.status(), d = this.dash; if (!s) return;
    const car = this.tilt.parent; if (car) envRotation.y = car.rotation.y;
    // ---- ignition edge, gear edge
    if (s.ignition !== this.on) { this.on = s.ignition; if (this.on) { this.since = 0; this.arms.reach("start", STARTER - 0.42); } }
    if (s.gear !== this.gear) { if (this.known && s.ignition && (this.since > 0.2 || this.arms.busy())) this.arms.reach("shift", 0.22); this.gear = s.gear; } this.known = true;
    this.since += dt; const t = this.since, thr = d ? d.throttle : 0;
    this.kmh += (s.speed_kmh - this.kmh) * (1 - Math.exp(-dt * 14));
    const before = this.engine.t; this.engine.step(dt, this.on, s.speed_kmh, s.gear, thr); this.sound.update(this.engine, this.on, thr);
    if (this.on && before < STARTER && this.engine.t >= STARTER) this.kick = 1;                                      // the engine catches
    // ---- illumination: cluster first, then displays, then the seams run outwards
    this.power = this.on ? clamp01(t / 0.5) : Math.max(0, this.power - dt / 0.7); const flick = this.on && t < STARTER ? 1 - 0.18 * Math.max(0, Math.sin(t * 46)) : 1;   // voltage dip while cranking
    this.screens[0].color.setScalar(0.95 * Math.max(this.power, 0.02) * flick); this.screens[1].color.setScalar(0.85 * (this.on ? sstep(0.7, 1.7, t) : this.power)); this.screens[2].color.setScalar(this.on ? sstep(1.0, 1.6, t) * 0.9 : this.power);
    const amb = this.on ? sstep(0.5, 2.0, t) * (1 + 0.5 * Math.exp(-(((t - 1.25) / 0.35) ** 2))) : this.power, night = s.headlights ? 1.35 : 1; for (const g of this.glow) g.color.setRGB(1.25 * amb * night, 0.10 * amb * night, 0.035 * amb * night);
    this.btnGlow.color.setScalar(this.on ? 0.55 + (t < BOOT_END ? 0.5 * Math.abs(Math.sin(t * 5)) : 0) : 0.28 + 0.22 * Math.sin(this.time * 2.4));
    // ---- engine movement: rocking on the catch, fine idle tremor, all sub-millimetre except the first kick
    this.kick = Math.max(0, this.kick - dt / 0.55); const run = this.on ? (this.engine.t < STARTER ? 0.8 : 0.28 + this.engine.rpm / 14000) : 0, n = this.time, tremor = run * (Math.sin(n * 71) + 0.6 * Math.sin(n * 113 + 1)) * 0.00016, rock = this.kick ** 2 * Math.sin((1 - this.kick) * 21) * 0.0034;
    this.tilt.position.set(0, tremor + rock, rock * 0.6); this.column.position.copy(WHEEL.pos).add(new THREE.Vector3(0, tremor * 1.3, tremor * 0.7));
    // ---- arms, lever, button
    const phi = this.wheel.rotation.x; this.lat += (Math.min(1, Math.abs(phi - this.lastPhi) / Math.max(dt, 1e-3) / 3) - this.lat) * Math.min(1, dt * 6); this.lastPhi = phi;
    this.arms.update(dt, phi, this.lat); const pos = s.gear === "R" ? 0.16 : s.gear === "D" ? -0.12 : s.gear === "N" ? 0.02 : 0.08;
    this.lever.rotation.z += (pos + 0.05 * this.arms.lever - this.lever.rotation.z) * Math.min(1, dt * 14); this.cap.position.x = START_BTN.x + 0.005 * this.arms.button;
    // ---- cluster: repainted (and uploaded, the costly part) only when something it shows has changed; 30 Hz during the
    // start-up sweep, at most 20 Hz afterwards
    const boot = this.on && t < BOOT_END, now = this.time * 1000; if (d && now - this.lastPaint > (boot ? 33 : 50)) {
      const sweep = boot ? Math.min(sstep(0.45, 1.15, t), 1 - sstep(1.25, 1.95, t)) : 0, blink = this.time % 0.7 < 0.38;
      const v: ClusterView = { ...d, kmh: this.kmh, gear: s.gear, power: this.power, sweep, boot: boot ? t : 99, rpm: this.engine.rpm, indicator: s.indicator, lights: s.headlights, blink, ignition: this.on };
      const key = boot ? String(now) : [Math.round(this.kmh * 2), Math.round(this.engine.rpm / 40), s.gear, d.mode, d.accSetKmh, d.alert, d.alertLevel, s.indicator && blink, s.headlights, Math.round(d.throttle * 25), Math.round(d.brake * 25),
        Math.round(this.power * 50), Math.round(d.odoKm * 10), new Date().getMinutes()].join("|");
      if (key !== this.shown) { paintCluster(this.cluster.canvas, v); this.cluster.tex.needsUpdate = true; this.shown = key; } this.lastPaint = now;
    }
  }
}
