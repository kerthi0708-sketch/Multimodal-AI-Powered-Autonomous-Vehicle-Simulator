// Instanced fleet of GLB vehicle models (web/public/assets/vehicles/manifest.json) + the lofted auto-rickshaw.
// One InstancedMesh per model part; visible instances are packed at the front every frame (count = used),
// so hidden vehicles cost nothing on the GPU. Body paint is tinted per instance where the model allows it.
import * as THREE from "three";
import { bakeVehicle, type BakedVehicle } from "./assets";
import { autoRickshaw, riderParts } from "./procedural";

export interface ManifestEntry { id: string; type: string; file: string; dims: number[]; tint: boolean; rider: boolean; yaw: number;
  title: string; author: string; license: string; source: string }
export interface FleetModel { key: string; type: string; v: BakedVehicle; tint: boolean; meshes: THREE.InstancedMesh[]; used: number }

export interface InstanceMotion {
  wheelSpin?: number;
  steer?: number;
  brake?: boolean;
  indL?: boolean;
  indR?: boolean;
  rev?: boolean;
  variant?: number;
}

export class GlbFleet {
  models: FleetModel[] = [];
  byType: Record<string, FleetModel[]> = {};
  meshes: THREE.InstancedMesh[] = [];
  private white = new THREE.Color(1, 1, 1);

  static async load(parent: THREE.Object3D, capacity = 80): Promise<GlbFleet> {
    const f = new GlbFleet();
    const manifest: ManifestEntry[] = await (await fetch("/assets/vehicles/manifest.json")).json();
    const baked = await Promise.all(manifest.map(async (m) => {
      const v = await bakeVehicle(m.id, `/assets/vehicles/${m.file}`, m.dims[0], m.yaw, m.dims);
      if (m.rider) v.parts.push(...riderParts(-0.28 * (m.dims[0] / 2), m.dims[2] * 0.62, 0.55));
      return { m, v };
    }));
    for (const { m, v } of baked) f.add(parent, m.id, m.type, v, m.tint, capacity);
    f.add(parent, "auto_rickshaw_proc", "auto_rickshaw", autoRickshaw(), true, capacity);
    return f;
  }

  private add(parent: THREE.Object3D, key: string, type: string, v: BakedVehicle, tint: boolean, capacity: number) {
    const meshes: THREE.InstancedMesh[] = [];
    v.parts.forEach((p, i) => {
      const mat = p.material.clone();
      const isBody = tint && i === v.bodyIndex;
      if (isBody) mat.color.set(0xffffff);            // instance colour becomes the paint
      const im = new THREE.InstancedMesh(p.geometry, mat, capacity);
      im.name = `${key}:${i}`; im.userData = { key, type, body: isBody };
      im.castShadow = true; im.receiveShadow = true; im.frustumCulled = false; im.count = 0;
      for (let k = 0; k < capacity; k++) im.setColorAt(k, this.white);
      parent.add(im); meshes.push(im); this.meshes.push(im);
    });
    const fm: FleetModel = { key, type, v, tint, meshes, used: 0 };
    this.models.push(fm); (this.byType[type] = this.byType[type] || []).push(fm);
  }

  begin() { for (const m of this.models) m.used = 0; }
  push(m: FleetModel, matrix: THREE.Matrix4, paint: THREE.Color | null, _motion?: InstanceMotion): number {
    const i = m.used++;
    if (i >= m.meshes[0].instanceMatrix.count) return -1;
    for (const im of m.meshes) { im.setMatrixAt(i, matrix); im.setColorAt(i, im.userData.body && paint ? paint : this.white); }
    return i;
  }
  commit() {
    for (const m of this.models) for (const im of m.meshes) {
      im.count = Math.min(m.used, im.instanceMatrix.count); im.instanceMatrix.needsUpdate = true;
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
    }
  }
}
