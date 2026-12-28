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

    // Smooth wet road reflections
    const asp = M.asphalt as THREE.MeshStandardMaterial | undefined;
    if (asp) asp.roughness = 0.88 - w * 0.64;
    const pav = M.paving as THREE.MeshStandardMaterial | undefined;
    if (pav) pav.roughness = 0.9 - w * 0.54;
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

/** Instanced soft contact-shadow discs under every traffic vehicle (1 draw call, zero shadow-map cost). */
export class ContactShadows {
  private mesh: THREE.InstancedMesh;
  private m = new THREE.Matrix4(); private q = new THREE.Quaternion();
  private e = new THREE.Euler(); private p = new THREE.Vector3(); private s = new THREE.Vector3();

  constructor(scene: THREE.Scene, maxCars: number) {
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
    this.mesh = new THREE.InstancedMesh(geo, mat, maxCars);
    this.mesh.frustumCulled = false; this.mesh.count = 0; this.mesh.renderOrder = 1;
    scene.add(this.mesh);
  }

  update(cars: { x: number; z: number; h: number; L: number; W: number; visible: boolean }[], ex: number, ez: number, night: number) {
    (this.mesh.material as THREE.MeshBasicMaterial).opacity = 0.85 - night * 0.35;
    let n = 0;
    for (let i = 0; i < cars.length && n < this.mesh.instanceMatrix.count; i++) {
      const c = cars[i];
      if (!c.visible || Math.abs(c.x - ex) > 110 || Math.abs(c.z - ez) > 110) continue;
      this.p.set(c.x, 0.015, c.z);
      this.q.setFromEuler(this.e.set(0, c.h, 0));
      this.s.set(c.L * 1.18, 1, c.W * 1.28);
      this.mesh.setMatrixAt(n++, this.m.compose(this.p, this.q, this.s));
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
  }
}
