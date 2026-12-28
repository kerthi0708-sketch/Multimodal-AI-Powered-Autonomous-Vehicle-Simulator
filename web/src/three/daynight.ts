// Day and night from the local system clock (or a manual time for testing): sun / moon position, sky, fog,
// ambient and sun light, exposure, street lights (lamp heads, light pools on the road, a few real point
// lights around the car), lit building windows and shop signs, vehicle head / tail light glows, and the
// player's automatic headlights. Everything is interpolated continuously from the solar elevation, and a
// manual time change is eased over a few seconds, so lighting never jumps.
import * as THREE from "three";
import { Sky } from "three/examples/jsm/objects/Sky.js";

export interface DayNightDeps {
  scene: THREE.Scene; renderer: THREE.WebGLRenderer; sky: Sky; sunLight: THREE.DirectionalLight; hemi: THREE.HemisphereLight;
  fog: THREE.Fog; lampMat: THREE.MeshBasicMaterial; poolMat: THREE.MeshBasicMaterial; windowMats: THREE.MeshStandardMaterial[];
  signMats: THREE.MeshStandardMaterial[]; lamps: { x: number; z: number; hx: number; hz: number }[];
}
const C = (h: number) => new THREE.Color(h);
const lerpC = (a: THREE.Color, b: THREE.Color, t: number, out = new THREE.Color()) => out.copy(a).lerp(b, THREE.MathUtils.clamp(t, 0, 1));
const smooth = (a: number, b: number, x: number) => { const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

const DAY = { fog: C(0xcfd9e2), hemiSky: C(0xdfe9f5), hemiGnd: C(0x5d5a52), sun: C(0xfff2df) };
const DUSK = { fog: C(0xc9a58a), sun: C(0xffa25a), hemiSky: C(0xc8a8a0) };
const NIGHT = { fog: C(0x101826), hemiSky: C(0x31415e), hemiGnd: C(0x16161c), moon: C(0x9fb6ff), bg: C(0x0b1220) };

/** solar elevation (deg) and azimuth (rad, three.js spherical theta) for a local hour (simple tropical model) */
export function solar(hour: number): { elev: number; az: number } {
  const rise = 6.1, set = 18.4, noonElev = 72;
  const dayFrac = (hour - rise) / (set - rise);
  let elev: number;
  if (dayFrac >= 0 && dayFrac <= 1) elev = noonElev * Math.sin(Math.PI * dayFrac);
  else { const nf = ((hour - set + 24) % 24) / (24 - (set - rise)); elev = -40 * Math.sin(Math.PI * nf); }
  const az = THREE.MathUtils.degToRad(80 + 200 * THREE.MathUtils.clamp(dayFrac, -0.2, 1.2));   // east -> south -> west
  return { elev, az };
}

export class DayNight {
  mode: "auto" | "manual" = "auto";
  hour = 12;                         // displayed / applied hour
  private target = 12;
  night = 0;                         // 0 day .. 1 night (for other systems: headlights, glows)
  private applied = -99;
  private sunDir = new THREE.Vector3();
  private points: THREE.PointLight[] = [];
  private pointT = 0;
  private bgColor = new THREE.Color();
  private pmrem: THREE.PMREMGenerator;
  private envScene = new THREE.Scene();
  private envSky: Sky;
  private envGround: THREE.Mesh;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private lastEnvElev = -999;
  private lastEnvWet = -1;
  private wetness = 0;
  onChange: ((hour: number, mode: "auto" | "manual") => void) | null = null;

  constructor(private d: DayNightDeps, pointLights = 4) {
    this.pmrem = new THREE.PMREMGenerator(d.renderer);
    this.pmrem.compileEquirectangularShader();
    this.envSky = new Sky();
    this.envSky.scale.setScalar(100);
    this.envScene.add(this.envSky);
    this.envGround = new THREE.Mesh(
      new THREE.SphereGeometry(90, 12, 8, 0, Math.PI * 2, Math.PI * 0.5, Math.PI * 0.5),
      new THREE.MeshBasicMaterial({ color: 0x55524c, side: THREE.BackSide }),
    );
    this.envScene.add(this.envGround);
    for (let i = 0; i < pointLights; i++) {
      const p = new THREE.PointLight(0xffd296, 0, 32, 1.8); p.position.set(0, 7.6, 0); d.scene.add(p); this.points.push(p);
    }
    const q = new URLSearchParams(location.search).get("time");
    if (q != null && Number.isFinite(Number(q))) this.setManual(Number(q), true);
    else { this.hour = this.target = DayNight.clock(); }
  }
  static clock() { const t = new Date(); return t.getHours() + t.getMinutes() / 60 + t.getSeconds() / 3600; }
  setManual(hour: number, instant = false) {
    this.mode = "manual"; this.target = ((hour % 24) + 24) % 24; if (instant) this.hour = this.target;
    this.onChange?.(this.target, this.mode);
  }
  setAuto() { this.mode = "auto"; this.target = DayNight.clock(); this.onChange?.(this.target, this.mode); }
  get sun() { return this.sunDir; }

  /** call every frame */
  update(dt: number, egoX: number, egoZ: number, wetness = 0) {
    this.wetness = wetness;
    if (this.mode === "auto") this.target = DayNight.clock();
    // ease towards the target along the shorter way round the clock (manual changes: ~4 s)
    let diff = this.target - this.hour; if (diff > 12) diff -= 24; if (diff < -12) diff += 24;
    if (Math.abs(diff) > 1e-4) this.hour = (this.hour + diff * Math.min(1, dt * (this.mode === "auto" ? 5 : 0.9)) + 24) % 24;
    if (Math.abs(this.hour - this.applied) > 0.003 || Math.abs(wetness - this.lastEnvWet) > 0.3) this.apply();
    // a few real lights at the street lamps nearest to the car (night only)
    this.pointT -= dt;
    if (this.pointT <= 0) {
      this.pointT = 0.4;
      const on = this.night > 0.05;
      const near = on ? this.d.lamps.map((l) => [Math.hypot(l.hx - egoX, l.hz - egoZ), l] as const).filter(([dd]) => dd < 90).sort((a, b) => a[0] - b[0]).slice(0, this.points.length) : [];
      this.points.forEach((p, i) => {
        const l = near[i]?.[1];
        p.intensity = l ? 20 * this.night : 0; p.visible = !!l;
        if (l) p.position.set(l.hx, 7.4, l.hz);
      });
    }
  }

  private apply() {
    this.applied = this.hour;
    const { elev, az } = solar(this.hour);
    const d = this.d;
    const day = smooth(-7, 10, elev);                   // 0 night .. 1 day
    const golden = smooth(22, 2, elev) * smooth(-6, 2, elev); // low sun: warm colours
    this.night = 1 - smooth(-6, 4, elev);
    // sun / moon direction (moon: opposite azimuth, fixed 35 deg altitude at night)
    if (elev > -3) this.sunDir.setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - Math.max(elev, 2)), az);
    else this.sunDir.setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - 35), az + Math.PI);
    Object.assign(d.sky.material.uniforms.sunPosition.value, new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - elev), az));
    d.sky.material.uniforms.turbidity.value = 4 + golden * 5 + this.wetness * 4.5;
    d.sky.material.uniforms.rayleigh.value = 1.1 + golden * 1.6 - this.wetness * 0.4;
    d.sky.visible = elev > -9;
    this.bgColor.copy(NIGHT.bg); d.scene.background = d.sky.visible ? null : this.bgColor;
    // Regenerate outdoor sky environment reflections when solar elevation or weather changes noticeably
    if (Math.abs(elev - this.lastEnvElev) > 4.0 || Math.abs(this.wetness - this.lastEnvWet) > 0.3) {
      this.lastEnvElev = elev;
      this.lastEnvWet = this.wetness;
      this.envSky.visible = elev > -9;
      Object.assign(this.envSky.material.uniforms.sunPosition.value, d.sky.material.uniforms.sunPosition.value);
      this.envSky.material.uniforms.turbidity.value = d.sky.material.uniforms.turbidity.value;
      this.envSky.material.uniforms.rayleigh.value = d.sky.material.uniforms.rayleigh.value;
      this.envScene.background = this.envSky.visible ? null : this.bgColor;
      (this.envGround.material as THREE.MeshBasicMaterial).color.copy(d.hemi.groundColor);
      const nextRT = this.pmrem.fromScene(this.envScene, 0.02);
      d.scene.environment = nextRT.texture;
      if (this.envRT) this.envRT.dispose();
      this.envRT = nextRT;
    }
    // lights
    const sunCol = lerpC(DAY.sun, DUSK.sun, golden);
    if (elev > -3) { d.sunLight.color.copy(sunCol); d.sunLight.intensity = 2.6 * smooth(-3, 14, elev); }
    else { d.sunLight.color.copy(NIGHT.moon); d.sunLight.intensity = 0.55; }
    d.hemi.intensity = 0.58 + 0.38 * day;                 // night floor keeps wet road and vehicles visible to camera + YOLO
    lerpC(NIGHT.hemiSky, lerpC(DAY.hemiSky, DUSK.hemiSky, golden), day, d.hemi.color);
    lerpC(NIGHT.hemiGnd, DAY.hemiGnd, day, d.hemi.groundColor);
    d.scene.environmentIntensity = 0.36 + 0.24 * day;
    lerpC(NIGHT.fog, lerpC(DAY.fog, DUSK.fog, golden), day, d.fog.color);
    d.renderer.toneMappingExposure = 0.85 + 0.35 * this.night;
    // street lights, windows, shop signs
    const n = this.night;
    d.lampMat.color.setRGB(0.54 + n * 2.6, 0.54 + n * 2.3, 0.5 + n * 1.7);
    d.poolMat.opacity = 0.5 * smooth(0.15, 0.85, n);
    for (const m of d.windowMats) m.emissiveIntensity = 0.7 * smooth(0.1, 0.8, n);
    for (const m of d.signMats) m.emissiveIntensity = 0.55 * smooth(0.2, 0.9, n);
    this.onChange?.(this.hour, this.mode);
  }
}

/** additive head / tail light glows for the instanced traffic fleet (night only; 4 quads per vehicle) */
export class VehicleGlow {
  private head: THREE.InstancedMesh; private tail: THREE.InstancedMesh;
  private m = new THREE.Matrix4(); private q = new THREE.Quaternion(); private e = new THREE.Euler(); private p = new THREE.Vector3(); private s = new THREE.Vector3();
  constructor(scene: THREE.Scene, max: number) {
    const tex = (() => {
      const c = document.createElement("canvas"); c.width = c.height = 64; const x = c.getContext("2d")!;
      const g = x.createRadialGradient(32, 32, 2, 32, 32, 32); g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.25, "rgba(255,255,255,.55)"); g.addColorStop(1, "rgba(255,255,255,0)");
      x.fillStyle = g; x.fillRect(0, 0, 64, 64); const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
    })();
    const mk = (col: number) => new THREE.MeshBasicMaterial({ map: tex, color: col, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    const geo = new THREE.PlaneGeometry(1, 1).rotateY(Math.PI / 2);               // faces +x (vehicle forward in local frame)
    this.head = new THREE.InstancedMesh(geo, mk(0xfff4dc), max * 2); this.tail = new THREE.InstancedMesh(geo.clone().rotateY(Math.PI), mk(0xff2a1a), max * 2);
    for (const im of [this.head, this.tail]) { im.frustumCulled = false; im.count = 0; im.renderOrder = 2; scene.add(im); }
  }
  update(cars: { x: number; z: number; h: number; L: number; W: number; visible: boolean; type: string }[], ex: number, ez: number, night: number) {
    if (night < 0.05) { this.head.count = this.tail.count = 0; return; }
    let nh = 0, nt = 0;
    (this.head.material as THREE.MeshBasicMaterial).opacity = (this.tail.material as THREE.MeshBasicMaterial).opacity = Math.min(1, night * 1.3);
    for (const c of cars) {
      if (!c.visible || Math.abs(c.x - ex) > 180 || Math.abs(c.z - ez) > 180) continue;
      const one = c.type === "motorcycle", hw = one ? 0 : c.W / 2 - 0.3, size = one ? 0.55 : 0.7;
      this.q.setFromEuler(this.e.set(0, c.h, 0));
      const fx = Math.cos(c.h), fz = -Math.sin(c.h), lx = fz, lz = -fx;
      for (const side of one ? [0] : [-1, 1]) {
        this.s.set(size, size * 0.8, size);
        this.p.set(c.x + fx * (c.L / 2 + 0.05) + lx * side * hw, 0.75, c.z + fz * (c.L / 2 + 0.05) + lz * side * hw);
        this.head.setMatrixAt(nh++, this.m.compose(this.p, this.q, this.s));
        this.s.set(size * 0.75, size * 0.6, size * 0.75);
        this.p.set(c.x - fx * (c.L / 2 + 0.05) + lx * side * hw, 0.85, c.z - fz * (c.L / 2 + 0.05) + lz * side * hw);
        this.tail.setMatrixAt(nt++, this.m.compose(this.p, this.q, this.s));
      }
    }
    this.head.count = nh; this.tail.count = nt;
    this.head.instanceMatrix.needsUpdate = this.tail.instanceMatrix.needsUpdate = true;
  }
}
