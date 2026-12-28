// Weather & grounding realism:
//  - Optional rain (off by default, since it affects detection): animated rain streaks around camera,
//    smoothly lowered wet asphalt/paving roughness for specular reflections, roadside puddles, and
//    twin articulated windshield wipers in driver (FPV) view (hidden from the AI camera via EGO_LAYER).
//  - Instanced soft contact-shadow discs under every traffic vehicle within 110 m (1 draw call, zero
//    shadow-map cost, works at q=low/med/high and dusk/night).
import * as THREE from "three";
import { M, rnd } from "./kit";
import { ROAD_DEFS, halfWidth } from "./city/layout";
import { EGO_LAYER } from "./sensors";

export class Weather {
  enabled = false;
  wetness = 0;               // smoothly interpolated 0 (dry) .. 1 (wet)
  private rainLines: THREE.LineSegments;
  private rainPos: Float32Array;
  private puddles: THREE.InstancedMesh;
  private puddleMat: THREE.MeshStandardMaterial;
  private wiperGroup = new THREE.Group();
  private wipers: THREE.Object3D[] = [];
  private wiperPhase = 0;
  private readonly dropCount = 900;
  private readonly boxW = 46;
  private readonly boxH = 22;

  constructor(scene: THREE.Scene, carTilt: THREE.Object3D, startRain = false) {
    this.enabled = startRain;
    this.wetness = startRain ? 1 : 0;

    // 1. Pooled rain streak lines centered on camera
    this.rainPos = new Float32Array(this.dropCount * 6);
    for (let i = 0; i < this.dropCount; i++) {
      const x = (rnd() - 0.5) * this.boxW;
      const y = rnd() * this.boxH;
      const z = (rnd() - 0.5) * this.boxW;
      const o = i * 6;
      this.rainPos[o] = x; this.rainPos[o + 1] = y; this.rainPos[o + 2] = z;
      this.rainPos[o + 3] = x - 0.08; this.rainPos[o + 4] = y - 1.1; this.rainPos[o + 5] = z;
    }
    const rGeo = new THREE.BufferGeometry();
    rGeo.setAttribute("position", new THREE.BufferAttribute(this.rainPos, 3));
    const rMat = new THREE.LineBasicMaterial({ color: 0xcfe2f5, transparent: true, opacity: 0.38, depthWrite: false });
    this.rainLines = new THREE.LineSegments(rGeo, rMat);
    this.rainLines.frustumCulled = false;
    this.rainLines.visible = startRain;
    scene.add(this.rainLines);

    // 2. Roadside puddles along kerbs (subtle dark sheen dry, mirror-like wet)
    const puddleTex = (() => {
      const c = document.createElement("canvas"); c.width = c.height = 128;
      const x = c.getContext("2d")!;
      const g = x.createRadialGradient(64, 64, 10, 64, 64, 60);
      g.addColorStop(0, "rgba(255,255,255,0.95)"); g.addColorStop(0.65, "rgba(255,255,255,0.55)"); g.addColorStop(1, "rgba(255,255,255,0)");
      x.fillStyle = g; x.fillRect(0, 0, 128, 128);
      const t = new THREE.CanvasTexture(c); return t;
    })();
    this.puddleMat = new THREE.MeshStandardMaterial({
      color: 0x1c2530, alphaMap: puddleTex, transparent: true, opacity: 0.0,
      roughness: 0.06, metalness: 0.85, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
    });
    const pGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const maxPuddles = 160;
    this.puddles = new THREE.InstancedMesh(pGeo, this.puddleMat, maxPuddles);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), s = new THREE.Vector3();
    let idx = 0;
    for (const r of ROAD_DEFS) {
      if (idx >= maxPuddles) break;
      const H = halfWidth(r), step = 68;
      for (let a = r.a0 + 30; a < r.a1 - 30 && idx < maxPuddles; a += step + rnd() * 35) {
        const sgn = rnd() < 0.5 ? 1 : -1;
        const off = sgn * (H - 1.4 - rnd() * 1.2);
        p.set(r.axis === 0 ? a : r.c + off, 0.009, r.axis === 0 ? r.c + off : a);
        q.setFromEuler(e.set(0, rnd() * 0.4, 0));
        const len = 3.2 + rnd() * 4.5, wid = 1.6 + rnd() * 1.6;
        s.set(r.axis === 0 ? len : wid, 1, r.axis === 0 ? wid : len);
        this.puddles.setMatrixAt(idx++, m.compose(p, q, s));
      }
    }
    this.puddles.count = idx;
    this.puddles.instanceMatrix.needsUpdate = true;
    this.puddles.receiveShadow = true;
    scene.add(this.puddles);

    // 3. Articulated twin windshield wipers in FPV (EGO_LAYER so hidden from AI camera)
    const bladeMat = new THREE.MeshStandardMaterial({ color: 0x121417, roughness: 0.5, metalness: 0.6 });
    for (const wz of [-0.36, 0.14]) {
      const piv = new THREE.Group();
      piv.position.set(0.76, 0.87, wz);
      piv.rotation.z = -0.35;
      const arm = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.54, 0.018), bladeMat);
      arm.position.set(0, 0.25, 0);
      piv.add(arm);
      this.wiperGroup.add(piv);
      this.wipers.push(piv);
    }
    this.wiperGroup.traverse((o) => o.layers.set(EGO_LAYER));
    this.wiperGroup.visible = startRain;
    carTilt.add(this.wiperGroup);
  }

  setRain(on: boolean) {
    this.enabled = on;
  }

  update(dt: number, camPos: THREE.Vector3, isFpv: boolean) {
    const target = this.enabled ? 1 : 0;
    this.wetness += (target - this.wetness) * Math.min(1, dt * 1.2);
    const w = this.wetness;

    // Smooth wet road reflections (wet asphalt ~0.38, avoids looking like ice)
    const asp = M.asphalt as THREE.MeshStandardMaterial | undefined;
    if (asp) asp.roughness = 0.88 - w * 0.5;
    const pav = M.paving as THREE.MeshStandardMaterial | undefined;
    if (pav) pav.roughness = 0.9 - w * 0.44;
    this.puddleMat.opacity = 0.14 + w * 0.58; // subtle oil/damp patches even dry, mirror puddles when wet

    // Falling rain streaks
    this.rainLines.visible = w > 0.04;
    if (this.rainLines.visible) {
      (this.rainLines.material as THREE.LineBasicMaterial).opacity = 0.36 * w;
      this.rainLines.position.set(camPos.x, 0, camPos.z);
      const fall = 19 * dt;
      const pos = this.rainPos;
      for (let i = 0; i < this.dropCount; i++) {
        const o = i * 6;
        let y = pos[o + 1] - fall;
        if (y < 0) y += this.boxH;
        pos[o + 1] = y;
        pos[o + 4] = y - 1.1;
      }
      (this.rainLines.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    }

    // Windshield wipers in driver view
    this.wiperGroup.visible = w > 0.08 && isFpv;
    if (this.wiperGroup.visible) {
      this.wiperPhase += dt * 4.2;
      const ang = -0.35 + (Math.sin(this.wiperPhase) * 0.5 + 0.5) * 1.28;
      this.wipers[0].rotation.x = ang;
      this.wipers[1].rotation.x = ang;
    }
  }
}

/** Instanced soft contact-shadow discs under every traffic vehicle, pedestrian & animal (1 draw call). */
export class ContactShadows {
  private mesh: THREE.InstancedMesh;
  private m = new THREE.Matrix4(); private q = new THREE.Quaternion();
  private e = new THREE.Euler(); private p = new THREE.Vector3(); private s = new THREE.Vector3();

  constructor(scene: THREE.Scene, maxItems: number) {
    const tex = (() => {
      const c = document.createElement("canvas"); c.width = c.height = 64;
      const x = c.getContext("2d")!;
      const g = x.createRadialGradient(32, 32, 4, 32, 32, 31);
      g.addColorStop(0, "rgba(0,0,0,0.58)"); g.addColorStop(0.6, "rgba(0,0,0,0.32)"); g.addColorStop(1, "rgba(0,0,0,0)");
      x.fillStyle = g; x.fillRect(0, 0, 64, 64);
      return new THREE.CanvasTexture(c);
    })();
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: tex, transparent: true, depthWrite: false, opacity: 0.9,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    this.mesh = new THREE.InstancedMesh(geo, mat, maxItems + 120);
    this.mesh.frustumCulled = false; this.mesh.count = 0; this.mesh.renderOrder = 1;
    scene.add(this.mesh);
  }

  update(
    cars: { x: number; z: number; h: number; L: number; W: number; visible: boolean }[],
    ex: number, ez: number, night: number,
    vrus: { x: number; z: number; visible?: boolean; obj?: THREE.Object3D; kind?: string }[] = [],
  ) {
    (this.mesh.material as THREE.MeshBasicMaterial).opacity = 0.85 - night * 0.35;
    let n = 0;
    const cap = this.mesh.instanceMatrix.count;
    for (let i = 0; i < cars.length && n < cap; i++) {
      const c = cars[i];
      if (!c.visible || Math.abs(c.x - ex) > 110 || Math.abs(c.z - ez) > 110) continue;
      this.p.set(c.x, 0.015, c.z);
      this.q.setFromEuler(this.e.set(0, c.h, 0));
      this.s.set(c.L * 1.18, 1, c.W * 1.28);
      this.mesh.setMatrixAt(n++, this.m.compose(this.p, this.q, this.s));
    }
    this.q.identity();
    for (let i = 0; i < vrus.length && n < cap; i++) {
      const v = vrus[i];
      if (v.visible === false || Math.abs(v.x - ex) > 75 || Math.abs(v.z - ez) > 75) continue;
      const y = v.obj ? v.obj.position.y + 0.012 : 0.012;
      const r = v.kind === "cow" ? 1.55 : v.kind === "dog" ? 0.65 : 0.72;
      this.p.set(v.x, y, v.z);
      this.s.set(r, 1, r);
      this.mesh.setMatrixAt(n++, this.m.compose(this.p, this.q, this.s));
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}

/** Pooled tyre rain-spray & dry road dust particles trailing behind moving vehicles (1 draw call). */
export class VehicleSpray {
  private pts: THREE.Points;
  private pos: Float32Array;
  private vel: Float32Array;
  private age: Float32Array;
  private maxAge: Float32Array;
  private mat: THREE.PointsMaterial;
  private cursor = 0;
  private readonly count = 260;

  constructor(scene: THREE.Scene) {
    this.pos = new Float32Array(this.count * 3);
    this.vel = new Float32Array(this.count * 3);
    this.age = new Float32Array(this.count);
    this.maxAge = new Float32Array(this.count);
    for (let i = 0; i < this.count; i++) {
      this.pos[i * 3 + 1] = -999;
      this.age[i] = 99;
      this.maxAge[i] = 1;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(this.pos, 3));
    const tex = (() => {
      const c = document.createElement("canvas"); c.width = c.height = 32;
      const x = c.getContext("2d")!;
      const gr = x.createRadialGradient(16, 16, 1, 16, 16, 15);
      gr.addColorStop(0, "rgba(255,255,255,0.65)"); gr.addColorStop(1, "rgba(255,255,255,0)");
      x.fillStyle = gr; x.fillRect(0, 0, 32, 32);
      return new THREE.CanvasTexture(c);
    })();
    this.mat = new THREE.PointsMaterial({
      map: tex, color: 0xd0d8e0, size: 1.15, transparent: true, opacity: 0.28,
      depthWrite: false, sizeAttenuation: true,
    });
    this.pts = new THREE.Points(g, this.mat);
    this.pts.frustumCulled = false;
    scene.add(this.pts);
  }

  private emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number) {
    const i = this.cursor; this.cursor = (this.cursor + 1) % this.count;
    const o = i * 3;
    this.pos[o] = x; this.pos[o + 1] = y; this.pos[o + 2] = z;
    this.vel[o] = vx; this.vel[o + 1] = vy; this.vel[o + 2] = vz;
    this.age[i] = 0; this.maxAge[i] = life;
  }

  update(dt: number, cars: { x: number; z: number; h: number; L: number; W: number; v: number; visible: boolean; type: string }[], ex: number, ez: number, wetness: number) {
    const wet = wetness > 0.2;
    this.mat.color.setHex(wet ? 0xdbe8f5 : 0xc2b298);
    this.mat.opacity = wet ? 0.34 * wetness : 0.14;
    this.mat.size = wet ? 1.25 : 0.95;

    for (let i = 0; i < cars.length; i++) {
      const c = cars[i];
      if (!c.visible || c.v < (wet ? 4.5 : 7.5)) continue;
      if (Math.abs(c.x - ex) > 90 || Math.abs(c.z - ez) > 90) continue;
      const isHeavy = c.type === "bus" || c.type === "truck";
      if (rnd() > (wet ? 0.45 : isHeavy ? 0.25 : 0.05)) continue;
      const fx = Math.cos(c.h), fz = -Math.sin(c.h), lx = fz, lz = -fx;
      const side = (rnd() < 0.5 ? -1 : 1) * (c.W * 0.42);
      this.emit(
        c.x - fx * (c.L * 0.48) + lx * side,
        0.22,
        c.z - fz * (c.L * 0.48) + lz * side,
        -fx * (c.v * 0.15) + (rnd() - 0.5) * 0.6,
        wet ? 0.65 + rnd() * 0.6 : 0.35 + rnd() * 0.35,
        -fz * (c.v * 0.15) + (rnd() - 0.5) * 0.6,
        wet ? 0.65 : 0.85,
      );
    }

    for (let i = 0; i < this.count; i++) {
      if (this.age[i] >= this.maxAge[i]) continue;
      this.age[i] += dt;
      const o = i * 3;
      if (this.age[i] >= this.maxAge[i]) { this.pos[o + 1] = -999; continue; }
      this.pos[o] += this.vel[o] * dt;
      this.pos[o + 1] += this.vel[o + 1] * dt;
      this.pos[o + 2] += this.vel[o + 2] * dt;
      this.vel[o + 1] -= 0.45 * dt;
    }
    (this.pts.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }
}
