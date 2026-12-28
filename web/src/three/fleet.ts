// Instanced fleet of GLB vehicle models (web/public/assets/vehicles/manifest.json) + the lofted auto-rickshaw.
// One InstancedMesh per body part, separated wheel part, optional pillion rider (motorcycles), and cargo load
// (pickups/trucks). Visible instances are packed at the front every frame (count = used), so hidden vehicles
// cost nothing on the GPU. Body paint is tinted with subtle dirt weathering per instance.
// Also provides instanced day/night brake lights, blinking indicators, reverse lights, and Indian number plates.
import * as THREE from "three";
import { bakeVehicle, type BakedVehicle } from "./assets";
import { autoRickshaw, cargoLoadPart, pillionPart, riderParts } from "./procedural";

export interface ManifestEntry {
  id: string; type: string; file: string; dims: number[]; tint: boolean; rider: boolean; yaw: number;
  title: string; author: string; license: string; source: string;
}
export interface InstanceMotion {
  wheelSpin?: number;
  steer?: number;
  brake?: boolean;
  indL?: boolean;
  indR?: boolean;
  rev?: boolean;
  variant?: number;
  groundMatrix?: THREE.Matrix4;   // flat ground-level pose (y=0, yaw only) so wheels stay planted!
}
interface WheelInst {
  cx: number; cy: number; cz: number; front: boolean;
  meshes: THREE.InstancedMesh[];
}
export interface FleetModel {
  key: string; type: string; v: BakedVehicle; tint: boolean;
  meshes: THREE.InstancedMesh[];          // all instanced meshes (body + wheels + extras) for ID pass
  bodyMeshes: THREE.InstancedMesh[];
  wheels: WheelInst[];
  pillion?: THREE.InstancedMesh;
  load?: THREE.InstancedMesh;
  used: number;
  maxDist: number;                        // triangle-budget LOD cap for ultra-heavy GLBs
}

const PILLION_COLS = [0x3d5a80, 0x9b2226, 0x2a9d8f, 0xe9c46a, 0x6d597a, 0xd4a373, 0x2b2d42];
const TARP_COLS = [0x1f5fa8, 0x2f7d4f, 0xd97d25, 0xc9b38c, 0x455a64];
const DUST_COL = new THREE.Color(0x8e806a);

export class GlbFleet {
  models: FleetModel[] = [];
  byType: Record<string, FleetModel[]> = {};
  meshes: THREE.InstancedMesh[] = [];
  private white = new THREE.Color(1, 1, 1);
  private tmpC = new THREE.Color();
  private tmpM = new THREE.Matrix4();
  private tmpL = new THREE.Matrix4();
  private tmpQ = new THREE.Quaternion();
  private tmpE = new THREE.Euler();
  private tmpP = new THREE.Vector3();
  private tmpS = new THREE.Vector3(1, 1, 1);
  private zeroM = new THREE.Matrix4().makeScale(0, 0, 0);

  static async load(parent: THREE.Object3D, capacity = 80, quality: "low" | "med" | "high" = "med"): Promise<GlbFleet> {
    const f = new GlbFleet();
    const manifest: ManifestEntry[] = await (await fetch("/assets/vehicles/manifest.json")).json();
    const baked = await Promise.all(manifest.map(async (m) => {
      const v = await bakeVehicle(m.id, `/assets/vehicles/${m.file}`, m.dims[0], m.yaw, m.dims);
      if (m.rider) v.parts.push(...riderParts(-0.28 * (m.dims[0] / 2), m.dims[2] * 0.62, 0.55));
      return { m, v };
    }));
    const heavyCap = quality === "low" ? 55 : quality === "med" ? 90 : 160;
    for (const { m, v } of baked) {
      f.add(parent, m.id, m.type, v, m.tint, capacity, v.tris > 15000 ? heavyCap : 260, m.rider);
    }
    f.add(parent, "auto_rickshaw_proc", "auto_rickshaw", autoRickshaw(), true, capacity, 260, false);
    return f;
  }

  private add(parent: THREE.Object3D, key: string, type: string, v: BakedVehicle, tint: boolean, capacity: number, maxDist: number, isRider: boolean) {
    const meshes: THREE.InstancedMesh[] = [], bodyMeshes: THREE.InstancedMesh[] = [];
    v.parts.forEach((p, i) => {
      const isBody = tint && i === v.bodyIndex;
      const isGlass = p.material.transparent || /glass|window/i.test(p.material.name || "") || (p.material.roughness < 0.15 && p.material.metalness > 0.4);
      let mat: THREE.Material;
      if (isBody) {
        // Clearcoat automotive paint for crisp outdoor sky reflections
        const pm = new THREE.MeshPhysicalMaterial({
          color: 0xffffff,
          roughness: type === "truck" || type === "auto_rickshaw" ? 0.44 : 0.28,
          metalness: type === "truck" || type === "auto_rickshaw" ? 0.1 : 0.24,
          clearcoat: type === "truck" || type === "bus" ? 0.45 : 0.9,
          clearcoatRoughness: 0.12,
          vertexColors: p.material.vertexColors,
          side: p.material.side,
        });
        mat = pm;
      } else if (isGlass) {
        const gm = new THREE.MeshPhysicalMaterial({
          color: p.material.color,
          map: p.material.map,
          roughness: 0.05,
          metalness: 0.65,
          clearcoat: 1.0,
          clearcoatRoughness: 0.04,
          transparent: p.material.transparent,
          opacity: p.material.opacity,
          vertexColors: p.material.vertexColors,
          side: p.material.side,
        });
        mat = gm;
      } else {
        mat = p.material.clone();
      }
      const im = new THREE.InstancedMesh(p.geometry, mat, capacity);
      im.name = `${key}:${i}`; im.userData = { key, type, body: isBody };
      im.castShadow = true; im.receiveShadow = true; im.frustumCulled = false; im.count = 0;
      for (let k = 0; k < capacity; k++) im.setColorAt(k, this.white);
      parent.add(im); meshes.push(im); bodyMeshes.push(im); this.meshes.push(im);
    });

    const wheels: WheelInst[] = [];
    v.wheels.forEach((w, wi) => {
      const wm: THREE.InstancedMesh[] = [];
      w.parts.forEach((wp, pi) => {
        const im = new THREE.InstancedMesh(wp.geometry, wp.material.clone(), capacity);
        im.name = `${key}:w${wi}_${pi}`; im.userData = { key, type, body: false, wheel: true };
        im.castShadow = false; im.receiveShadow = true; im.frustumCulled = false; im.count = 0;
        for (let k = 0; k < capacity; k++) im.setColorAt(k, this.white);
        parent.add(im); meshes.push(im); wm.push(im); this.meshes.push(im);
      });
      wheels.push({ cx: w.cx, cy: w.cy, cz: w.cz, front: w.front, meshes: wm });
    });

    let pillion: THREE.InstancedMesh | undefined;
    if (isRider && type === "motorcycle") {
      const pp = pillionPart(-0.28 * (v.L / 2), v.H * 0.62);
      pillion = new THREE.InstancedMesh(pp.geometry, pp.material, capacity);
      pillion.name = `${key}:pillion`; pillion.userData = { key, type, body: false };
      pillion.castShadow = true; pillion.receiveShadow = true; pillion.frustumCulled = false; pillion.count = 0;
      for (let k = 0; k < capacity; k++) pillion.setColorAt(k, this.white);
      parent.add(pillion); meshes.push(pillion); this.meshes.push(pillion);
    }

    let load: THREE.InstancedMesh | undefined;
    if (type === "pickup") {
      const lp = cargoLoadPart(v.L, v.W, v.H);
      load = new THREE.InstancedMesh(lp.geometry, lp.material, capacity);
      load.name = `${key}:load`; load.userData = { key, type, body: false };
      load.castShadow = true; load.receiveShadow = true; load.frustumCulled = false; load.count = 0;
      for (let k = 0; k < capacity; k++) load.setColorAt(k, this.white);
      parent.add(load); meshes.push(load); this.meshes.push(load);
    }

    const fm: FleetModel = { key, type, v, tint, meshes, bodyMeshes, wheels, pillion, load, used: 0, maxDist };
    this.models.push(fm); (this.byType[type] = this.byType[type] || []).push(fm);
  }

  begin() { for (const m of this.models) m.used = 0; }

  push(m: FleetModel, matrix: THREE.Matrix4, paint: THREE.Color | null, motion?: InstanceMotion): number {
    const i = m.used++;
    if (i >= m.bodyMeshes[0].instanceMatrix.count) return -1;
    const var_ = motion?.variant ?? 0;

    // Paint + subtle dirt/dust weathering for older vehicles
    let useCol = this.white;
    if (paint) {
      this.tmpC.copy(paint);
      const dirtAmt = var_ > 0.62 ? (var_ - 0.62) * (m.type === "truck" || m.type === "auto_rickshaw" ? 0.55 : 0.32) : 0;
      if (dirtAmt > 0) this.tmpC.lerp(DUST_COL, dirtAmt);
      useCol = this.tmpC;
    }

    for (let k = 0; k < m.bodyMeshes.length; k++) {
      const im = m.bodyMeshes[k];
      im.setMatrixAt(i, matrix);
      im.setColorAt(i, im.userData.body && paint ? useCol : this.white);
    }

    // Separated wheels stay grounded on y = 0, spin from wheelSpin, front wheels steer!
    if (m.wheels.length) {
      const baseM = motion?.groundMatrix ?? matrix;
      const spin = -(motion?.wheelSpin ?? 0);
      const steer = motion?.steer ?? 0;
      for (let wi = 0; wi < m.wheels.length; wi++) {
        const w = m.wheels[wi];
        this.tmpP.set(w.cx, w.cy, w.cz);
        this.tmpQ.setFromEuler(this.tmpE.set(0, w.front ? steer : 0, spin, "YXZ"));
        this.tmpL.compose(this.tmpP, this.tmpQ, this.tmpS);
        this.tmpM.multiplyMatrices(baseM, this.tmpL);
        for (let k = 0; k < w.meshes.length; k++) {
          w.meshes[k].setMatrixAt(i, this.tmpM);
          w.meshes[k].setColorAt(i, this.white);
        }
      }
    }

    // Optional pillion passenger (~45% of motorcycles)
    if (m.pillion) {
      if (var_ > 0.55) {
        m.pillion.setMatrixAt(i, matrix);
        this.tmpC.setHex(PILLION_COLS[Math.floor(var_ * 100) % PILLION_COLS.length]);
        m.pillion.setColorAt(i, this.tmpC);
      } else {
        m.pillion.setMatrixAt(i, this.zeroM);
      }
    }

    // Optional tarpaulin cargo load (~55% of pickups/trucks)
    if (m.load) {
      if (var_ > 0.45) {
        m.load.setMatrixAt(i, matrix);
        this.tmpC.setHex(TARP_COLS[Math.floor(var_ * 100) % TARP_COLS.length]);
        m.load.setColorAt(i, this.tmpC);
      } else {
        m.load.setMatrixAt(i, this.zeroM);
      }
    }
    return i;
  }

  commit() {
    for (const m of this.models) for (const im of m.meshes) {
      im.count = Math.min(m.used, im.instanceMatrix.count);
      im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
    }
  }
}

/** Instanced day/night brake lights, blinking indicators, reverse lights & Indian number plates. */
export class VehicleExtras {
  private brake: THREE.InstancedMesh;
  private ind: THREE.InstancedMesh;
  private rev: THREE.InstancedMesh;
  private plateW: THREE.InstancedMesh;
  private plateY: THREE.InstancedMesh;
  private m = new THREE.Matrix4(); private q = new THREE.Quaternion();
  private e = new THREE.Euler(); private p = new THREE.Vector3(); private s = new THREE.Vector3();

  constructor(scene: THREE.Scene, maxCars: number) {
    const glowTex = (() => {
      const c = document.createElement("canvas"); c.width = c.height = 32;
      const x = c.getContext("2d")!;
      const g = x.createRadialGradient(16, 16, 2, 16, 16, 16);
      g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.55, "rgba(255,255,255,0.65)"); g.addColorStop(1, "rgba(255,255,255,0)");
      x.fillStyle = g; x.fillRect(0, 0, 32, 32);
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
    })();
    const quad = new THREE.PlaneGeometry(1, 1).rotateY(-Math.PI / 2); // faces -x (rear)
    const makeLight = (col: number, mult: number) => new THREE.MeshBasicMaterial({
      map: glowTex, color: new THREE.Color(col).multiplyScalar(mult), transparent: true,
      opacity: 0.95, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, side: THREE.DoubleSide,
    });
    this.brake = new THREE.InstancedMesh(quad, makeLight(0xff1e14, 1.8), maxCars * 2);
    this.ind = new THREE.InstancedMesh(quad, makeLight(0xffa600, 1.6), maxCars * 4);
    this.rev = new THREE.InstancedMesh(quad, makeLight(0xf0f4ff, 1.4), maxCars * 2);

    const makePlateTex = (bg: string, fg: string, txt: string) => {
      const c = document.createElement("canvas"); c.width = 128; c.height = 32;
      const x = c.getContext("2d")!;
      x.fillStyle = bg; x.fillRect(0, 0, 128, 32);
      x.strokeStyle = "#14161a"; x.lineWidth = 3; x.strokeRect(1.5, 1.5, 125, 29);
      x.fillStyle = "#1f4f8b"; x.fillRect(3, 3, 12, 26); // IND blue strip
      x.fillStyle = fg; x.font = "bold 15px monospace"; x.textAlign = "center"; x.textBaseline = "middle";
      x.fillText(txt, 70, 17);
      const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
    };
    const pGeo = new THREE.PlaneGeometry(0.46, 0.12).rotateY(Math.PI / 2);
    this.plateW = new THREE.InstancedMesh(pGeo, new THREE.MeshStandardMaterial({ map: makePlateTex("#f4f4f0", "#14161a", "TN 09 AB 4821"), roughness: 0.5, side: THREE.DoubleSide }), maxCars * 2);
    this.plateY = new THREE.InstancedMesh(pGeo, new THREE.MeshStandardMaterial({ map: makePlateTex("#f2c218", "#14161a", "TN 01 T 7294"), roughness: 0.5, side: THREE.DoubleSide }), maxCars * 2);

    for (const im of [this.brake, this.ind, this.rev, this.plateW, this.plateY]) {
      im.frustumCulled = false; im.count = 0; im.renderOrder = 3; scene.add(im);
    }
  }

  update(
    cars: {
      x: number; z: number; h: number; L: number; W: number; visible: boolean; type: string;
      braking: boolean; reversing: boolean; indicator: -1 | 0 | 1; hazard: boolean;
      pitch: number; roll: number; lean: number;
    }[],
    ex: number, ez: number, simT: number,
  ) {
    const blink = Math.floor(simT * 2.4) % 2 === 0;
    let nb = 0, ni = 0, nr = 0, npw = 0, npy = 0;
    for (let k = 0; k < cars.length; k++) {
      const c = cars[k];
      if (!c.visible) continue;
      const dist = Math.hypot(c.x - ex, c.z - ez);
      if (dist > 140) continue;

      const fx = Math.cos(c.h), fz = -Math.sin(c.h), lx = fz, lz = -fx;
      this.q.setFromEuler(this.e.set(c.roll + c.lean, c.h, c.pitch));
      const one = c.type === "motorcycle";
      const hw = one ? 0 : c.W * 0.5 - 0.28;
      const rearY = c.type === "bus" || c.type === "truck" ? 1.0 : c.type === "auto_rickshaw" ? 0.72 : 0.86;
      const rearD = c.L * 0.5 + 0.04;

      // Brake lights (day & night!)
      if (c.braking && nb + 2 <= this.brake.instanceMatrix.count) {
        const sz = one ? 0.28 : 0.42;
        this.s.set(sz, sz * 0.68, sz);
        for (const side of one ? [0] : [-1, 1]) {
          this.p.set(c.x - fx * rearD + lx * side * hw, rearY, c.z - fz * rearD + lz * side * hw);
          this.brake.setMatrixAt(nb++, this.m.compose(this.p, this.q, this.s));
        }
      }

      // Blinking indicators (front + rear)
      if (blink && (c.hazard || c.indicator !== 0) && ni + 4 <= this.ind.instanceMatrix.count) {
        const sides = c.hazard ? [-1, 1] : [c.indicator];
        const sz = one ? 0.22 : 0.3;
        this.s.set(sz, sz * 0.75, sz);
        for (const side of sides) {
          const lat = side * (one ? 0.22 : c.W * 0.5 - 0.22);
          this.p.set(c.x - fx * (rearD + 0.02) + lx * lat, rearY - 0.08, c.z - fz * (rearD + 0.02) + lz * lat);
          this.ind.setMatrixAt(ni++, this.m.compose(this.p, this.q, this.s));
          this.p.set(c.x + fx * (rearD + 0.02) + lx * lat, rearY - 0.14, c.z + fz * (rearD + 0.02) + lz * lat);
          this.ind.setMatrixAt(ni++, this.m.compose(this.p, this.q, this.s));
        }
      }

      // Reverse lights
      if (c.reversing && !one && nr + 2 <= this.rev.instanceMatrix.count) {
        this.s.set(0.28, 0.2, 0.28);
        for (const side of [-0.55, 0.55]) {
          this.p.set(c.x - fx * rearD + lx * side * hw, rearY - 0.06, c.z - fz * rearD + lz * side * hw);
          this.rev.setMatrixAt(nr++, this.m.compose(this.p, this.q, this.s));
        }
      }

      // Indian number plates (within 70 m: commercial yellow for auto/truck/bus/taxi, white for private cars)
      if (dist < 70 && !one) {
        const comm = c.type === "auto_rickshaw" || c.type === "truck" || c.type === "bus" || c.type === "pickup";
        const target = comm ? this.plateY : this.plateW;
        const pY = c.type === "bus" || c.type === "truck" ? 0.72 : c.type === "auto_rickshaw" ? 0.48 : 0.46;
        this.s.set(1, 1, 1);
        const fD = c.L * 0.5 + 0.03;
        if (comm ? npy + 2 <= target.instanceMatrix.count : npw + 2 <= target.instanceMatrix.count) {
          this.p.set(c.x - fx * fD, pY, c.z - fz * fD);
          if (comm) target.setMatrixAt(npy++, this.m.compose(this.p, this.q, this.s));
          else target.setMatrixAt(npw++, this.m.compose(this.p, this.q, this.s));
          this.p.set(c.x + fx * fD, pY, c.z + fz * fD);
          if (comm) target.setMatrixAt(npy++, this.m.compose(this.p, this.q, this.s));
          else target.setMatrixAt(npw++, this.m.compose(this.p, this.q, this.s));
        }
      }
    }
    this.brake.count = nb; this.ind.count = ni; this.rev.count = nr;
    this.plateW.count = npw; this.plateY.count = npy;
    for (const im of [this.brake, this.ind, this.rev, this.plateW, this.plateY]) im.instanceMatrix.needsUpdate = true;
  }
}
