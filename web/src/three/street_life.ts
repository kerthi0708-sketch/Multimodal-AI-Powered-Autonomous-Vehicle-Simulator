// Procedural Indian street life (project-authored, no third-party assets):
//  - Roadside vendor pushcarts with striped canopies, produce baskets and vendors along footpaths
//  - Stray Indian cows (zebu hump, horns, wagging tail) gently idling or ambling near kerb edges
//  - Street dogs trotting along footpaths and pausing near vendors
//  - Cyclists with spinning wheels and pedaling riders cruising along kerb edges
// All entities are pooled, distance-culled, and provide physical LiDAR/collision boxes (animals = VRU).
import * as THREE from "three";
import { Batch, rnd } from "./kit";
import { ROAD_DEFS, halfWidth, districtAt, type RoadDef } from "./city/layout";
import { KERB_H, inIntersection, lanes, lanePoint, laneHeading, type Lane } from "./street";

const CANOPY_COLS = [0xd64531, 0x1e6091, 0x2f7d4f, 0xe09f3e, 0x8d3b72, 0x2b9348];
const SHIRT_COLS = [0x3d5a80, 0xbc4749, 0x2a9d8f, 0xe9c46a, 0x6d597a, 0xd97d25, 0xf2f2f0];
const COW_COLS = [0xefeae0, 0xe4d7c1, 0xb88b5a, 0xdcd6cb, 0x7b583a];
const DOG_COLS = [0xb07d4f, 0x7f5539, 0x3b3532, 0xd4a373, 0x5c4033];

interface Vendor { obj: THREE.Group; x: number; z: number; h: number }
interface Animal {
  kind: "cow" | "dog";
  obj: THREE.Group;
  tail: THREE.Object3D;
  legs: THREE.Object3D[];
  x: number; z: number; h: number;
  baseX: number; baseZ: number;
  dir: number; phase: number;
  moving: boolean; timer: number;
  speed: number;
  active: boolean;
}
interface Cyclist {
  obj: THREE.Group;
  fw: THREE.Object3D; rw: THREE.Object3D;
  pedal: THREE.Object3D;
  lane: Lane; s: number; offLeft: number; v: number; spin: number;
  x: number; z: number; h: number;
  active: boolean;
}

function makeVendorCart(canopyCol: number, shirtCol: number): THREE.Group {
  const g = new THREE.Group();
  const b = new Batch();
  // Wooden cart base & handle
  b.add("w", new THREE.BoxGeometry(1.75, 0.14, 0.95), 0x6b4f35, 0, 0.78, 0);
  b.add("w", new THREE.BoxGeometry(1.85, 0.18, 0.06), 0x583f29, 0, 0.88, 0.45);
  b.add("w", new THREE.BoxGeometry(1.85, 0.18, 0.06), 0x583f29, 0, 0.88, -0.45);
  b.add("w", new THREE.BoxGeometry(0.06, 0.18, 0.92), 0x583f29, 0.88, 0.88, 0);
  b.add("w", new THREE.BoxGeometry(0.06, 0.18, 0.92), 0x583f29, -0.88, 0.88, 0);
  // Spoked wheels + legs
  const wh = new THREE.CylinderGeometry(0.32, 0.32, 0.06, 14).rotateX(Math.PI / 2);
  for (const sz of [0.5, -0.5]) b.add("d", wh, 0x222326, 0, 0.32, sz);
  for (const sx of [-0.72, 0.72]) for (const sz of [-0.38, 0.38]) b.add("w", new THREE.CylinderGeometry(0.025, 0.025, 1.3, 6), 0x4a3624, sx, 1.48, sz);
  // Canopy roof (sloped tarpaulin)
  b.add("c", new THREE.BoxGeometry(2.1, 0.07, 1.35), canopyCol, 0, 2.15, 0, 0.08, 0, 0);
  b.add("c", new THREE.BoxGeometry(2.1, 0.2, 0.04), 0xf4f1ea, 0, 2.04, 0.66);
  // Produce baskets
  const fruits = [0xe76f51, 0x588157, 0xf4a261, 0xe9c46a, 0x9b2226];
  for (let i = 0; i < 4; i++) {
    const px = -0.55 + i * 0.37;
    b.add("w", new THREE.CylinderGeometry(0.16, 0.13, 0.12, 8), 0x8b6b43, px, 0.91, 0.12);
    b.add("f", new THREE.SphereGeometry(0.14, 8, 6, 0, Math.PI * 2, 0, Math.PI / 2), fruits[(i + Math.floor(rnd() * 3)) % fruits.length], px, 0.96, 0.12);
  }
  // Tea / water urn
  b.add("m", new THREE.CylinderGeometry(0.11, 0.12, 0.32, 10), 0xbcc2c9, 0.6, 1.0, -0.25);
  // Standing vendor beside cart
  b.add("v", new THREE.CapsuleGeometry(0.16, 0.45, 5, 10), shirtCol, 0, 1.18, -0.82);
  b.add("v", new THREE.CylinderGeometry(0.08, 0.09, 0.72, 8), 0x2c2f36, -0.09, 0.36, -0.82);
  b.add("v", new THREE.CylinderGeometry(0.08, 0.09, 0.72, 8), 0x2c2f36, 0.09, 0.36, -0.82);
  b.add("v", new THREE.SphereGeometry(0.12, 10, 8), 0x8d5a3b, 0, 1.66, -0.82);

  const mats: Record<string, THREE.Material> = {
    w: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 }),
    d: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }),
    c: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75 }),
    f: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 }),
    m: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.3, metalness: 0.85 }),
    v: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }),
  };
  b.build(g, mats);
  return g;
}

function makeCow(coatCol: number): { obj: THREE.Group; tail: THREE.Object3D; legs: THREE.Object3D[] } {
  const obj = new THREE.Group();
  const coat = new THREE.MeshStandardMaterial({ color: coatCol, roughness: 0.92 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x3b302a, roughness: 0.9 });
  const hornMat = new THREE.MeshStandardMaterial({ color: 0xcbc0ae, roughness: 0.65 });

  // Torso (forward = +x)
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.36, 1.15, 6, 12), coat);
  body.rotation.z = Math.PI / 2; body.position.set(0, 1.02, 0); body.castShadow = true; obj.add(body);
  // Characteristic Indian zebu hump
  const hump = new THREE.Mesh(new THREE.SphereGeometry(0.24, 10, 8), coat);
  hump.scale.set(0.95, 1.25, 0.85); hump.position.set(0.42, 1.42, 0); hump.castShadow = true; obj.add(hump);
  // Neck & head
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.24, 0.55, 8), coat);
  neck.rotation.z = -0.85; neck.position.set(0.84, 1.18, 0); neck.castShadow = true; obj.add(neck);
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.25, 0.24), coat);
  head.position.set(1.12, 1.24, 0); head.rotation.z = -0.25; head.castShadow = true; obj.add(head);
  const snout = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.16, 0.2), dark);
  snout.position.set(1.32, 1.18, 0); obj.add(snout);
  // Curved horns & drooping ears
  for (const s of [-1, 1]) {
    const horn = new THREE.Mesh(new THREE.ConeGeometry(0.032, 0.28, 6), hornMat);
    horn.position.set(1.04, 1.42, s * 0.11); horn.rotation.x = s * 0.35; horn.rotation.z = 0.25; obj.add(horn);
    const ear = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.18, 0.1), coat);
    ear.position.set(1.02, 1.26, s * 0.18); ear.rotation.x = s * 0.8; obj.add(ear);
  }
  // 4 legs pivoted at hip
  const legs: THREE.Object3D[] = [];
  const legGeo = new THREE.CylinderGeometry(0.07, 0.055, 0.78, 8);
  const hoofGeo = new THREE.CylinderGeometry(0.058, 0.062, 0.08, 8);
  for (const [lx, lz] of [[0.52, 0.2], [0.52, -0.2], [-0.52, 0.2], [-0.52, -0.2]]) {
    const p = new THREE.Group(); p.position.set(lx, 0.82, lz);
    const l = new THREE.Mesh(legGeo, coat); l.position.y = -0.39; l.castShadow = true; p.add(l);
    const h = new THREE.Mesh(hoofGeo, dark); h.position.y = -0.78; p.add(h);
    obj.add(p); legs.push(p);
  }
  // Tail
  const tail = new THREE.Group(); tail.position.set(-0.78, 1.12, 0);
  const tm = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.015, 0.65, 6), coat);
  tm.position.set(-0.08, -0.32, 0); tm.rotation.z = -0.22; tail.add(tm);
  const tuft = new THREE.Mesh(new THREE.SphereGeometry(0.045, 6, 6), dark);
  tuft.position.set(-0.15, -0.64, 0); tail.add(tuft);
  obj.add(tail);
  return { obj, tail, legs };
}

function makeDog(coatCol: number): { obj: THREE.Group; tail: THREE.Object3D; legs: THREE.Object3D[] } {
  const obj = new THREE.Group();
  const coat = new THREE.MeshStandardMaterial({ color: coatCol, roughness: 0.9 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x1e1a18, roughness: 0.9 });
  const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.125, 0.42, 5, 8), coat);
  body.rotation.z = Math.PI / 2; body.position.set(0, 0.4, 0); body.castShadow = true; obj.add(body);
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.14, 0.13), coat);
  head.position.set(0.32, 0.5, 0); obj.add(head);
  const snout = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.07, 0.08), dark);
  snout.position.set(0.42, 0.47, 0); obj.add(snout);
  for (const s of [-1, 1]) {
    const ear = new THREE.Mesh(new THREE.ConeGeometry(0.032, 0.09, 4), coat);
    ear.position.set(0.28, 0.6, s * 0.05); obj.add(ear);
  }
  const legs: THREE.Object3D[] = [];
  const legGeo = new THREE.CylinderGeometry(0.032, 0.025, 0.34, 6);
  for (const [lx, lz] of [[0.18, 0.075], [0.18, -0.075], [-0.18, 0.075], [-0.18, -0.075]]) {
    const p = new THREE.Group(); p.position.set(lx, 0.34, lz);
    const l = new THREE.Mesh(legGeo, coat); l.position.y = -0.17; l.castShadow = true; p.add(l);
    obj.add(p); legs.push(p);
  }
  const tail = new THREE.Group(); tail.position.set(-0.28, 0.45, 0);
  const tm = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.012, 0.24, 5), coat);
  tm.position.set(-0.07, 0.09, 0); tm.rotation.z = 0.7; tail.add(tm);
  obj.add(tail);
  return { obj, tail, legs };
}

function makeCyclist(shirtCol: number): { obj: THREE.Group; fw: THREE.Object3D; rw: THREE.Object3D; pedal: THREE.Object3D } {
  const obj = new THREE.Group();
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x22262b, roughness: 0.45, metalness: 0.7 });
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x151618, roughness: 0.85 });
  const cloth = new THREE.MeshStandardMaterial({ color: shirtCol, roughness: 0.85 });
  const pants = new THREE.MeshStandardMaterial({ color: 0x2c3038, roughness: 0.9 });
  const skin = new THREE.MeshStandardMaterial({ color: 0x8d5a3b, roughness: 0.8 });

  const mkWheel = (wx: number) => {
    const wg = new THREE.Group(); wg.position.set(wx, 0.34, 0);
    const tire = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.025, 6, 16), tireMat);
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.015, 0.015), frameMat);
    const bar2 = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.62, 0.015), frameMat);
    wg.add(tire, bar, bar2); obj.add(wg); return wg;
  };
  const fw = mkWheel(0.52), rw = mkWheel(-0.52);
  // Frame & handlebars
  const top = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.62, 6), frameMat);
  top.rotation.z = Math.PI / 2; top.position.set(0.02, 0.78, 0); obj.add(top);
  const fork = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.58, 6), frameMat);
  fork.rotation.z = 0.25; fork.position.set(0.42, 0.64, 0); obj.add(fork);
  const hbar = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.54, 6), frameMat);
  hbar.rotation.x = Math.PI / 2; hbar.position.set(0.36, 0.96, 0); obj.add(hbar);
  const seat = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.52, 6), frameMat);
  seat.position.set(-0.22, 0.62, 0); obj.add(seat);

  // Rider
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.145, 0.36, 5, 8), cloth);
  torso.position.set(-0.12, 1.18, 0); torso.rotation.z = -0.32; torso.castShadow = true; obj.add(torso);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.11, 10, 8), skin);
  head.position.set(0.03, 1.56, 0); head.castShadow = true; obj.add(head);
  for (const s of [-1, 1]) {
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.036, 0.52, 6), cloth);
    arm.position.set(0.18, 1.12, s * 0.2); arm.rotation.z = -1.05; obj.add(arm);
  }
  const pedal = new THREE.Group(); pedal.position.set(-0.08, 0.56, 0);
  for (const s of [-1, 1]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.048, 0.52, 6), pants);
    leg.position.set(s * 0.08, 0.14 + s * 0.06, s * 0.14); leg.rotation.z = s * 0.35; pedal.add(leg);
  }
  obj.add(pedal);
  return { obj, fw, rw, pedal };
}

export class StreetLife {
  group = new THREE.Group();
  vendors: Vendor[] = [];
  animals: Animal[] = [];
  cyclists: Cyclist[] = [];
  private simT = 0;

  constructor(parent: THREE.Object3D, density: "low" | "med" | "high" = "med") {
    this.group.name = "street_life";
    parent.add(this.group);

    // 1. Roadside vendor pushcarts along footpaths of bazaar/market/arterial/collector roads
    const vCount = density === "low" ? 10 : density === "med" ? 22 : 32;
    this.spawnVendors(vCount);

    // 2. Stray cows & street dogs
    const nCows = density === "low" ? 4 : density === "med" ? 8 : 12;
    const nDogs = density === "low" ? 5 : density === "med" ? 10 : 14;
    this.spawnAnimals(nCows, nDogs);

    // 3. Cyclists cruising along kerb edges
    const nCyc = density === "low" ? 8 : density === "med" ? 16 : 24;
    this.spawnCyclists(nCyc);
  }

  private spawnVendors(count: number) {
    const eligible: RoadDef[] = ROAD_DEFS.filter((r) => r.cls === "arterial" || r.cls === "collector");
    let guard = 0;
    while (this.vendors.length < count && guard++ < count * 30) {
      const r = eligible[Math.floor(rnd() * eligible.length)];
      const a = r.a0 + 30 + rnd() * Math.max(10, r.a1 - r.a0 - 60);
      const sgn = rnd() < 0.5 ? 1 : -1;
      const H = halfWidth(r);
      const off = sgn * (H + Math.min(r.walk, 3.2) - 0.9);
      const x = r.axis === 0 ? a : r.c + off;
      const z = r.axis === 0 ? r.c + off : a;
      if (inIntersection(x, z, 18)) continue;
      if (this.vendors.some((v) => Math.hypot(v.x - x, v.z - z) < 28)) continue;
      const st = districtAt(x, z).style;
      if (st === "park" || st === "techpark") continue;
      const obj = makeVendorCart(
        CANOPY_COLS[Math.floor(rnd() * CANOPY_COLS.length)],
        SHIRT_COLS[Math.floor(rnd() * SHIRT_COLS.length)],
      );
      const h = r.axis === 0 ? (sgn > 0 ? Math.PI : 0) : (sgn > 0 ? -Math.PI / 2 : Math.PI / 2);
      obj.position.set(x, KERB_H, z);
      obj.rotation.y = h;
      this.group.add(obj);
      this.vendors.push({ obj, x, z, h });
    }
  }

  private spawnAnimals(nCows: number, nDogs: number) {
    const roadList = ROAD_DEFS.filter((r) => r.cls !== "highway");
    for (let i = 0; i < nCows + nDogs; i++) {
      const kind: "cow" | "dog" = i < nCows ? "cow" : "dog";
      let x = 0, z = 0, h = 0;
      for (let k = 0; k < 40; k++) {
        const r = roadList[Math.floor(rnd() * roadList.length)];
        const a = r.a0 + 30 + rnd() * Math.max(10, r.a1 - r.a0 - 60);
        const sgn = rnd() < 0.5 ? 1 : -1;
        const H = halfWidth(r);
        // Cows hug kerb/edge slightly; dogs stick to footpath edge
        const off = sgn * (kind === "cow" ? H - 0.5 : H + 1.4);
        x = r.axis === 0 ? a : r.c + off;
        z = r.axis === 0 ? r.c + off : a;
        if (!inIntersection(x, z, 22)) {
          h = r.axis === 0 ? (sgn > 0 ? 0 : Math.PI) : (sgn > 0 ? -Math.PI / 2 : Math.PI / 2);
          break;
        }
      }
      const built = kind === "cow"
        ? makeCow(COW_COLS[Math.floor(rnd() * COW_COLS.length)])
        : makeDog(DOG_COLS[Math.floor(rnd() * DOG_COLS.length)]);
      built.obj.position.set(x, kind === "dog" ? KERB_H : 0, z);
      built.obj.rotation.y = h;
      this.group.add(built.obj);
      this.animals.push({
        kind, ...built, x, z, h, baseX: x, baseZ: z,
        dir: rnd() < 0.5 ? 1 : -1, phase: rnd() * 6.28,
        moving: rnd() < (kind === "cow" ? 0.35 : 0.6), timer: 3 + rnd() * 10,
        speed: kind === "cow" ? 0.65 + rnd() * 0.35 : 1.5 + rnd() * 0.7,
        active: true,
      });
    }
  }

  private spawnCyclists(count: number) {
    const kerbLanes = lanes.filter((l) => l.idx === l.n - 1 && l.rd.cls !== "highway" && l.length > 45);
    if (!kerbLanes.length) return;
    for (let i = 0; i < count; i++) {
      const lane = kerbLanes[Math.floor(rnd() * kerbLanes.length)];
      const s = 15 + rnd() * (lane.length - 30);
      const built = makeCyclist(SHIRT_COLS[Math.floor(rnd() * SHIRT_COLS.length)]);
      this.group.add(built.obj);
      const offLeft = lane.width * 0.5 - 0.55;
      const p = lanePoint(lane, s, offLeft), h = laneHeading(lane, s);
      built.obj.position.set(p.x, 0, p.y); built.obj.rotation.y = h;
      this.cyclists.push({
        ...built, lane, s, offLeft, v: 3.1 + rnd() * 1.4, spin: rnd() * 6.28,
        x: p.x, z: p.y, h, active: true,
      });
    }
  }

  step(dt: number, camPos: THREE.Vector3, maxDist = 135) {
    this.simT += dt;
    // Vendors distance culling
    for (let i = 0; i < this.vendors.length; i++) {
      const v = this.vendors[i];
      v.obj.visible = Math.hypot(v.x - camPos.x, v.z - camPos.z) < maxDist;
    }

    // Cows & dogs gentle idle/amble
    for (let i = 0; i < this.animals.length; i++) {
      const a = this.animals[i];
      if (!a.active) { a.obj.visible = false; continue; }
      a.timer -= dt;
      if (a.timer <= 0) {
        a.moving = !a.moving;
        a.timer = a.moving ? 4 + rnd() * 8 : 5 + rnd() * 12;
        if (rnd() < 0.45) { a.dir *= -1; a.h += Math.PI; }
      }
      if (a.moving) {
        const nx = a.x + Math.cos(a.h) * a.speed * dt;
        const nz = a.z - Math.sin(a.h) * a.speed * dt;
        // Keep meandering within ~14 m of its kerb zone
        if (Math.hypot(nx - a.baseX, nz - a.baseZ) < 14 && !inIntersection(nx, nz, 12)) {
          a.x = nx; a.z = nz;
        } else {
          a.h += Math.PI;
          a.moving = false; a.timer = 4;
        }
      }
      const near = Math.hypot(a.x - camPos.x, a.z - camPos.z) < maxDist;
      a.obj.visible = near;
      if (!near) continue;
      a.obj.position.set(a.x, a.kind === "dog" ? KERB_H : 0, a.z);
      a.obj.rotation.y = a.h;
      a.tail.rotation.x = Math.sin(this.simT * (a.kind === "dog" ? 8 : 2.2) + a.phase) * 0.25;
      if (a.moving) {
        const sw = Math.sin(this.simT * (a.kind === "dog" ? 9 : 3.2) + a.phase) * (a.kind === "dog" ? 0.42 : 0.24);
        a.legs[0].rotation.z = sw; a.legs[1].rotation.z = -sw; a.legs[2].rotation.z = -sw; a.legs[3].rotation.z = sw;
      } else {
        for (let j = 0; j < 4; j++) a.legs[j].rotation.z *= 0.85;
      }
    }

    // Cyclists along kerb lanes
    for (let i = 0; i < this.cyclists.length; i++) {
      const c = this.cyclists[i];
      if (!c.active) { c.obj.visible = false; continue; }
      c.s += c.v * dt;
      if (c.s > c.lane.length) {
        if (c.lane.next) { c.s -= c.lane.length; c.lane = c.lane.next; }
        else { c.s = 8; }
      }
      const pt = lanePoint(c.lane, c.s, c.offLeft);
      c.x = pt.x; c.z = pt.y; c.h = laneHeading(c.lane, c.s);
      c.spin += (c.v * dt) / 0.34;
      const near = Math.hypot(c.x - camPos.x, c.z - camPos.z) < maxDist + 25;
      c.obj.visible = near;
      if (!near) continue;
      c.obj.position.set(c.x, 0, c.z);
      c.obj.rotation.y = c.h;
      c.fw.rotation.z = -c.spin;
      c.rw.rotation.z = -c.spin;
      c.pedal.rotation.z = -c.spin * 0.55;
    }
  }

  /** Physical VRU boxes for LiDAR, collisions and NPC traffic yielding. */
  boxes(): { x: number; z: number; h: number; hl: number; hw: number; id: number; type: string; kind: "pedestrian" }[] {
    const out: { x: number; z: number; h: number; hl: number; hw: number; id: number; type: string; kind: "pedestrian" }[] = [];
    for (let i = 0; i < this.animals.length; i++) {
      const a = this.animals[i];
      if (!a.active) continue;
      out.push({
        x: a.x, z: a.z, h: a.h,
        hl: a.kind === "cow" ? 0.95 : 0.36,
        hw: a.kind === "cow" ? 0.38 : 0.18,
        id: 200000 + i, type: a.kind, kind: "pedestrian",
      });
    }
    for (let i = 0; i < this.cyclists.length; i++) {
      const c = this.cyclists[i];
      if (!c.active) continue;
      out.push({ x: c.x, z: c.z, h: c.h, hl: 0.85, hw: 0.32, id: 210000 + i, type: "bicycle", kind: "pedestrian" });
    }
    return out;
  }

  setAll(active: boolean) {
    for (const a of this.animals) { a.active = active; a.obj.visible = active; }
    for (const c of this.cyclists) { c.active = active; c.obj.visible = active; }
  }
}
