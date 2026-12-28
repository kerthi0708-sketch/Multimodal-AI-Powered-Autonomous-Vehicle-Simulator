// Virtual sensors on the ego car.
//  - AI camera: forward-facing RGB camera behind the windshield (same 60 deg x 36 deg FOV as the MetaDrive
//    pipeline), rendered into a linear HDR half-float target and converted with the EXACT SAME tone mapping
//    operator, live exposure, and sRGB transform as the screen. Ego car hidden via EGO_LAYER.
//  - LiDAR: 720 horizontal rays (0.5 deg), 50 m, ray 0 forward, counter-clockwise; analytic ray casts against
//    vehicle boxes, buildings and poles. Same normalised format as MetaDrive -> avsim.fusion reused as-is.
//  - Ground-truth ID pass (EVALUATION ONLY): renders vehicles/signal heads in unique flat colours for scoring.
import * as THREE from "three";
import { colliders } from "./street";

export const AI_W = 960, AI_H = 540, AI_HFOV = 60;
export const AI_VFOV = (2 * Math.atan(Math.tan((AI_HFOV / 2) * Math.PI / 180) * AI_H / AI_W) * 180) / Math.PI;
export const EGO_LAYER = 1;

function makeToneMapShader(hdrTex: THREE.Texture, exposure: number, tm: THREE.ToneMapping): THREE.ShaderMaterial {
  const fn =
    tm === THREE.AgXToneMapping
      ? "AgXToneMapping(c.rgb)"
      : tm === THREE.NeutralToneMapping
        ? "NeutralToneMapping(c.rgb)"
        : "ACESFilmicToneMapping(c.rgb)";
  return new THREE.ShaderMaterial({
    uniforms: { tDiffuse: { value: hdrTex }, toneMappingExposure: { value: exposure } },
    vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
      #include <tonemapping_pars_fragment>
      void main(){ vec4 c = texture2D(tDiffuse, vUv); c.rgb = ${fn}; gl_FragColor = sRGBTransferOETF(vec4(max(c.rgb, 0.0), 1.0)); }`,
    depthTest: false, depthWrite: false,
  });
}

export class AICamera {
  cam: THREE.PerspectiveCamera;
  private hdr: THREE.WebGLRenderTarget;
  out: THREE.WebGLRenderTarget;
  private quad: THREE.Mesh;
  private mat: THREE.ShaderMaterial;
  private qScene = new THREE.Scene();
  private qCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private pixels = new Uint8Array(AI_W * AI_H * 4);
  private worker = new Worker(new URL("./jpegworker.ts", import.meta.url), { type: "module" });
  private jobs = new Map<number, (b: Blob) => void>(); private jobId = 0;
  private activeTM: THREE.ToneMapping;
  lastMs = 0; lastReadMs = 0;

  constructor(private renderer: THREE.WebGLRenderer) {
    this.cam = new THREE.PerspectiveCamera(AI_VFOV, AI_W / AI_H, 0.3, 600);
    this.cam.layers.set(0);                              // never sees the ego car (layer 1)
    this.hdr = new THREE.WebGLRenderTarget(AI_W, AI_H, { type: THREE.HalfFloatType, samples: 4 });
    this.out = new THREE.WebGLRenderTarget(AI_W, AI_H, { type: THREE.UnsignedByteType });
    this.activeTM = renderer.toneMapping;
    this.mat = makeToneMapShader(this.hdr.texture, renderer.toneMappingExposure, this.activeTM);
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    this.qScene.add(this.quad);
    this.worker.onmessage = (e: MessageEvent<{ id: number; blob: Blob }>) => {
      const cb = this.jobs.get(e.data.id); this.jobs.delete(e.data.id); cb?.(e.data.blob);
    };
  }

  /** Sync live exposure and tone-mapping operator from renderer so AI camera == screen always. */
  syncToneMapping() {
    if (this.activeTM !== this.renderer.toneMapping) {
      this.activeTM = this.renderer.toneMapping;
      const old = this.mat;
      this.mat = makeToneMapShader(this.hdr.texture, this.renderer.toneMappingExposure, this.activeTM);
      this.quad.material = this.mat;
      old.dispose();
    } else {
      this.mat.uniforms.toneMappingExposure.value = this.renderer.toneMappingExposure;
    }
  }

  exposureCheck() {
    const aiExp = this.mat.uniforms.toneMappingExposure.value as number;
    const scrExp = this.renderer.toneMappingExposure;
    const tmMatch = this.activeTM === this.renderer.toneMapping;
    return {
      screenExposure: scrExp,
      aiExposure: aiExp,
      diff: Math.abs(scrExp - aiExp),
      toneMappingMatch: tmMatch,
      match: Math.abs(scrExp - aiExp) < 1e-6 && tmMatch,
      toneMapping: this.activeTM === THREE.AgXToneMapping ? "agx" : this.activeTM === THREE.NeutralToneMapping ? "neutral" : "aces",
    };
  }

  /** place the camera on the car: behind the windshield, centred, 1.32 m up, looking straight ahead */
  mount(car: THREE.Object3D) {
    car.updateMatrixWorld(true);
    const p = new THREE.Vector3(0.45, 1.32, 0).applyMatrix4(car.matrixWorld);
    const f = new THREE.Vector3(1, 0, 0).transformDirection(car.matrixWorld);
    this.cam.position.copy(p); this.cam.up.set(0, 1, 0);
    this.cam.lookAt(p.clone().add(new THREE.Vector3(f.x, 0, f.z).normalize()));
    this.cam.updateMatrixWorld(true);
  }

  render(scene: THREE.Scene) {
    const t0 = performance.now(), r = this.renderer, prev = r.getRenderTarget();
    const prevTM = r.toneMapping;
    // Always render scene into linear HDR target WITHOUT tone mapping, then apply TM + sRGB ONCE in qScene!
    this.syncToneMapping();
    r.toneMapping = THREE.NoToneMapping;
    r.setRenderTarget(this.hdr); r.render(scene, this.cam);
    r.setRenderTarget(this.out); r.render(this.qScene, this.qCam);
    r.toneMapping = prevTM;
    r.setRenderTarget(prev);
    this.lastMs = performance.now() - t0;
  }

  /** asynchronous GPU->CPU readback (no pipeline stall); returns top-down RGBA */
  async read(): Promise<Uint8Array> {
    const t0 = performance.now();
    await this.renderer.readRenderTargetPixelsAsync(this.out, 0, 0, AI_W, AI_H, this.pixels);
    this.lastReadMs = performance.now() - t0;
    return this.pixels;
  }

  /** JPEG encode on a worker thread (row flip + encode never wait for main-thread idle time) */
  jpeg(pixels: Uint8Array, quality = 0.85): Promise<Blob> {
    const id = ++this.jobId, px = pixels.slice().buffer;      // copy: the readback buffer is reused
    return new Promise<Blob>((res) => { this.jobs.set(id, res); this.worker.postMessage({ id, px, w: AI_W, h: AI_H, q: quality }, [px]); });
  }
}

// ---------------- LiDAR ----------------
export interface Box2 { x: number; z: number; h: number; hl: number; hw: number }
export class Lidar {
  readonly n = 720; readonly range = 50;
  cloud = new Float32Array(this.n);
  lastMs = 0;
  scan(ox: number, oz: number, heading: number, vehicles: Box2[]) {
    const t0 = performance.now();
    const fx = Math.cos(heading), fz = -Math.sin(heading), lx = fz, lz = -fx;
    const R = this.range + 15;
    const boxes: Box2[] = vehicles.filter((b) => Math.abs(b.x - ox) < R && Math.abs(b.z - oz) < R);
    for (const c of colliders) if (Math.abs(c.cx - ox) < R + c.hx && Math.abs(c.cz - oz) < R + c.hz) boxes.push({ x: c.cx, z: c.cz, h: 0, hl: c.hx, hw: c.hz });
    for (let i = 0; i < this.n; i++) {
      const a = (i * 2 * Math.PI) / this.n, ca = Math.cos(a), sa = Math.sin(a);
      const dx = ca * fx + sa * lx, dz = ca * fz + sa * lz;
      let best = this.range;
      for (const b of boxes) { const t = rayBox(ox, oz, dx, dz, b); if (t > 0 && t < best) best = t; }
      this.cloud[i] = best / this.range;
    }
    this.lastMs = performance.now() - t0;
    return this.cloud;
  }
}
function rayBox(ox: number, oz: number, dx: number, dz: number, b: Box2): number {
  const c = Math.cos(b.h), s = Math.sin(b.h);
  const rx = ox - b.x, rz = oz - b.z;
  const px = rx * c - rz * s, pz = rx * s + rz * c;
  const ux = dx * c - dz * s, uz = dx * s + dz * c;
  let tmin = -Infinity, tmax = Infinity;
  for (const [p, u, h] of [[px, ux, b.hl], [pz, uz, b.hw]]) {
    if (Math.abs(u) < 1e-9) { if (Math.abs(p) > h) return -1; continue; }
    let t1 = (-h - p) / u, t2 = (h - p) / u; if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2); if (tmin > tmax) return -1;
  }
  return tmin > 0 ? tmin : -1;
}

// ---------------- ground-truth ID pass (evaluation only) ----------------
export function idColor(id: number) { return new THREE.Color().setRGB(((id + 1) & 255) / 255, (((id + 1) >> 8) & 255) / 255, 0.5, THREE.LinearSRGBColorSpace); }
export function decodeId(r: number, g: number, b: number) { return b > 100 && b < 155 ? r + (g << 8) - 1 : -1; }
