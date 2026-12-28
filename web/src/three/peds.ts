// Pedestrian traffic: animated CC0 characters (Quaternius, web/public/assets/pedestrians, see LICENSES.md)
// walking footpaths across the WHOLE city (pooled around the player with LOD).
// Features:
//  - Full-city footpath graph built dynamically from ROAD_DEFS & JUNCTION_DEFS
//  - Smooth heading turns, side-by-side walking pairs (groups), waiting near bus stops / corners
//  - Signal-synced zebra crossings + occasional careful jaywalking (off in test scenarios)
//  - LOD: skeletal animation throttled beyond 60 m, culled beyond 115 m
// Pedestrians are physical: LiDAR targets, collision boxes for the player, and obstacles NPC traffic yields to.
// Nothing here is sent to the AI stack: the autopilot must see them with the camera and LiDAR.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/examples/jsm/utils/SkeletonUtils.js";
import { KERB_H, CYCLE, junctions, signalState } from "./street";
import { ROAD_DEFS, halfWidth } from "./city/layout";
import { rnd } from "./kit";
import { lerpAngle } from "./traffic_model";

interface PedModel { scene: THREE.Object3D; walk: THREE.AnimationClip; idle: THREE.AnimationClip; scale: number; file: string }
interface Node { key: string; x: number; z: number; edges: Edge[]; crossJ?: { jn: (typeof junctions)[number]; axis: 0 | 1 } }
interface Edge { to: Node; cross: null | { jn: (typeof junctions)[number]; axis: 0 | 1 } }
export interface ScriptedWalk { x0: number; z0: number; dx: number; dz: number; dist: number; speed: number; trigger: (ego: { x: number; z: number }) => boolean; started: boolean; done: number }
export interface Ped {
  id: number; model: PedModel; obj: THREE.Object3D; mixer: THREE.AnimationMixer; walk: THREE.AnimationAction; idle: THREE.AnimationAction;
  from: Node | null; to: Node | null; prev: Node | null; edge: Edge | null; d: number; len: number; speed: number; lat: number;
  x: number; z: number; h: number; moving: boolean; visible: boolean; active: boolean; script?: ScriptedWalk;
  waitT: number; frameIdx: number; pairOff: number;
}

function redElapsed(jn: (typeof junctions)[number], axis: 0 | 1, t: number): number | null {
  const st = signalState(jn, axis, t);
  if (st !== 0) return null;
  // Rough remaining check: keep crossing allowed cleanly near the start of red
  const p = (((t + jn.x * 0.01 + jn.z * 0.01) % CYCLE) + CYCLE) % CYCLE;
  return p % 15;
}

export class Pedestrians {
  peds: Ped[] = [];
  nodes: Node[] = [];
  models: PedModel[] = [];
  group = new THREE.Group();
  scenarioActive = false;
  jaywalkRate = 0.008;
  private frameCounter = 0;

  static async load(parent: THREE.Object3D, count: number): Promise<Pedestrians> {
    const p = new Pedestrians();
    const manifest: { file: string }[] = await (await fetch("/assets/pedestrians/manifest.json")).json();
    const loader = new GLTFLoader();
    for (const m of manifest) {
      const g = await loader.loadAsync(`/assets/pedestrians/${m.file}`);
      const walk = g.animations.find((a) => /(^|\|)(Female_|Man_)?Walk$/.test(a.name));
      const idle = g.animations.find((a) => /(^|\|)(Female_|Man_)?(Idle|Idle_Neutral|Standing)$/.test(a.name));
      if (!walk || !idle) continue;
      const box = new THREE.Box3().setFromObject(g.scene), h = box.max.y - box.min.y;
      p.models.push({ scene: g.scene, walk, idle, scale: 1 / Math.max(h, 1e-3), file: m.file });
    }
    p.buildFullCityGraph();
    for (let k = 0; k < count; k++) p.spawn(k);
    parent.add(p.group);
    return p;
  }

  /** Build footpath nodes & zebra crossings across every junction of the entire city map. */
  private buildFullCityGraph() {
    const map = new Map<string, Node>();
    const addNode = (key: string, x: number, z: number): Node => {
      let n = map.get(key);
      if (!n) { n = { key, x, z, edges: [] }; map.set(key, n); this.nodes.push(n); }
      return n;
    };
    const link = (a: Node, b: Node, cross: Edge["cross"] = null) => {
      if (a === b) return;
      if (!a.edges.some((e) => e.to === b)) a.edges.push({ to: b, cross });
      if (!b.edges.some((e) => e.to === a)) b.edges.push({ to: a, cross });
    };

    const byKey = (jid: string, sx: number, sz: number) => `${jid}:${sx},${sz}`;
    // Junction corner nodes on footpaths
    for (const j of junctions) {
      if (j.kind === "corner" || j.type === "roundabout") continue;
      const ox = j.hx + Math.min(j.ns.walk, 3.0) * 0.55;
      const oz = j.hz + Math.min(j.ew.walk, 3.0) * 0.55;
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        addNode(byKey(j.id, sx, sz), j.x + sx * ox, j.z + sz * oz);
      }
      // Crossings across E-W and N-S arms
      for (const sx of [-1, 1]) {
        const a = map.get(byKey(j.id, sx, -1)), b = map.get(byKey(j.id, sx, 1));
        if (a && b) link(a, b, { jn: j, axis: 0 });
      }
      for (const sz of [-1, 1]) {
        const a = map.get(byKey(j.id, -1, sz)), b = map.get(byKey(j.id, 1, sz));
        if (a && b) link(a, b, { jn: j, axis: 1 });
      }
    }

    // Connect adjacent junctions along every road (both sides of the road)
    for (const r of ROAD_DEFS) {
      const js = junctions
        .filter((j) => j.kind !== "corner" && j.type !== "roundabout" && (r.axis === 0 ? j.ew === r : j.ns === r))
        .sort((a, b) => (r.axis === 0 ? a.x - b.x : a.z - b.z));
      for (let i = 0; i + 1 < js.length; i++) {
        const j0 = js[i], j1 = js[i + 1];
        for (const side of [-1, 1]) {
          const n0 = r.axis === 0 ? map.get(byKey(j0.id, 1, side)) : map.get(byKey(j0.id, side, 1));
          const n1 = r.axis === 0 ? map.get(byKey(j1.id, -1, side)) : map.get(byKey(j1.id, side, -1));
          if (n0 && n1) link(n0, n1, null);
        }
      }
    }
  }

  private pickNearNode(cx: number, cz: number, r0 = 15, r1 = 135): Node {
    const near: Node[] = [];
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      if (!n.edges.some((e) => !e.cross)) continue;
      const d = Math.hypot(n.x - cx, n.z - cz);
      if (d >= r0 && d <= r1) near.push(n);
    }
    const pool = near.length ? near : this.nodes;
    return pool[Math.floor(rnd() * pool.length)];
  }

  private spawn(id: number) {
    const model = this.models[id % this.models.length];
    const obj = SkeletonUtils.clone(model.scene);
    const s = model.scale * (1.58 + rnd() * 0.27);
    obj.scale.setScalar(s);
    obj.updateMatrixWorld(true);
    obj.traverse((o) => {
      const m = o as THREE.SkinnedMesh; if (!(m as THREE.Mesh).isMesh) return;
      m.castShadow = true; m.frustumCulled = true;
      if (m.isSkinnedMesh) { m.computeBoundingSphere(); m.boundingSphere!.radius *= 1.6; }
      else { m.geometry.computeBoundingSphere(); }
    });
    const mixer = new THREE.AnimationMixer(obj);
    const walk = mixer.clipAction(model.walk), idle = mixer.clipAction(model.idle);
    walk.play(); idle.play(); idle.weight = 0;
    walk.time = rnd() * model.walk.duration;
    const from = this.pickNearNode(0, 0, 15, 190);
    const edges = from.edges.filter((e) => !e.cross);
    const edge = edges.length ? edges[Math.floor(rnd() * edges.length)] : from.edges[0];
    const pairOff = rnd() < 0.28 ? (rnd() < 0.5 ? 0.55 : -0.55) : 0; // group walking offset
    const ped: Ped = {
      id: 100000 + id, model, obj, mixer, walk, idle, from, to: edge.to, prev: null, edge,
      d: 0, len: 1, speed: 1.12 + rnd() * 0.42, lat: (rnd() - 0.5) * 0.9 + pairOff,
      x: from.x, z: from.z, h: 0, moving: true, visible: true, active: true,
      waitT: rnd() < 0.14 ? 3 + rnd() * 8 : 0, frameIdx: id % 3, pairOff,
    };
    ped.len = Math.hypot(edge.to.x - from.x, edge.to.z - from.z);
    ped.d = rnd() * ped.len;
    this.group.add(obj); this.peds.push(ped);
  }

  private nextEdge(p: Ped, t: number): Edge | null {
    const at = p.from!;
    let opts = at.edges.filter((e) => e.to !== p.prev);
    if (!opts.length) opts = at.edges;
    const pick = opts[Math.floor(rnd() * opts.length)];
    if (pick.cross) {
      // Signal-synced crossing (or occasional careful jaywalk when not in a scenario)
      if (pick.cross.jn.type === "signal") {
        const el = redElapsed(pick.cross.jn, pick.cross.axis, t);
        if (el === null && (this.scenarioActive || rnd() > this.jaywalkRate)) return null;
      } else if (this.scenarioActive) {
        return null;
      }
    }
    return pick;
  }

  step(dt: number, t: number, ego: { x: number; z: number }, cam: THREE.Vector3, maxDist = 90) {
    this.frameCounter++;
    for (let i = 0; i < this.peds.length; i++) {
      const p = this.peds[i];
      if (!p.active) { p.obj.visible = false; continue; }
      let moving = false;
      let targetH = p.h;

      if (p.script) {
        const s = p.script;
        if (!s.started && s.trigger(ego)) s.started = true;
        if (s.started && s.done < s.dist) { s.done = Math.min(s.dist, s.done + s.speed * dt); moving = true; }
        p.x = s.x0 + s.dx * s.done; p.z = s.z0 + s.dz * s.done; targetH = Math.atan2(-s.dz, s.dx);
      } else {
        // Pool/recycle pedestrians far from player anywhere across the whole city
        if (Math.hypot(p.x - ego.x, p.z - ego.z) > 160 && Math.hypot(p.x - cam.x, p.z - cam.z) > 125) {
          const n = this.pickNearNode(ego.x, ego.z, 55, 130);
          const es = n.edges.filter((e) => !e.cross);
          if (es.length) {
            p.from = n; p.edge = es[Math.floor(rnd() * es.length)]; p.to = p.edge.to;
            p.len = Math.hypot(p.to.x - p.from.x, p.to.z - p.from.z); p.d = 0;
            p.x = n.x; p.z = n.z;
          }
        }
        if (p.waitT > 0) {
          p.waitT -= dt;
        } else if (p.edge) {
          const spd = p.edge.cross ? Math.max(p.speed, 1.55) : p.speed;
          p.d += spd * dt; moving = true;
          if (p.d >= p.len) {
            p.prev = p.from; p.from = p.to; p.d = 0; p.edge = null;
            if (rnd() < 0.12) p.waitT = 2 + rnd() * 6; // pause at corner / wait for bus
          }
        }
        if (!p.edge && p.waitT <= 0 && p.from) {
          const e = this.nextEdge(p, t);
          if (e) { p.edge = e; p.to = e.to; p.len = Math.max(0.5, Math.hypot(e.to.x - p.from.x, e.to.z - p.from.z)); p.d = 0; }
        }
        if (p.edge && p.from && p.to) {
          const ux = (p.to.x - p.from.x) / p.len, uz = (p.to.z - p.from.z) / p.len, lx = uz, lz = -ux;
          const lat = p.edge.cross ? p.lat * 0.55 : p.lat;
          p.x = p.from.x + ux * p.d + lx * lat; p.z = p.from.z + uz * p.d + lz * lat;
          targetH = Math.atan2(-uz, ux);
        } else if (p.from) {
          p.x = p.from.x; p.z = p.from.z;
        }
      }

      // Smooth turning (no instant corner snap)
      p.h = p.script ? targetH : lerpAngle(p.h, targetH, Math.min(1, dt * 8));
      p.moving = moving;
      const distCam = Math.hypot(p.x - cam.x, p.z - cam.z);
      const near = distCam < maxDist;
      p.visible = near; p.obj.visible = near;
      if (!near) continue;

      const onRoadNow = this.onCarriageway(p.x, p.z);
      p.obj.position.set(p.x, onRoadNow ? 0 : KERB_H, p.z);
      p.obj.rotation.y = p.h + Math.PI / 2;
      // Disable shadow casting for distant pedestrians (big draw-call/GPU savings)
      const castSh = distCam < 38;
      if (p.obj.userData.castSh !== castSh) {
        p.obj.userData.castSh = castSh;
        p.obj.traverse((o) => { if ((o as THREE.Mesh).isMesh) o.castShadow = castSh; });
      }
      // Animation LOD: full rate < 60 m, every 3rd frame 60..90 m; stride matched to ground speed so feet don't slide
      if (distCam < 60 || (this.frameCounter + p.frameIdx) % 3 === 0) {
        const w = moving ? 1 : 0;
        const stepDt = distCam < 60 ? dt : dt * 3;
        const groundSpd = moving ? (p.script ? p.script.speed : p.edge?.cross ? Math.max(p.speed, 1.55) : p.speed) : 0;
        p.walk.weight += (w - p.walk.weight) * Math.min(1, stepDt * 6);
        p.idle.weight = 1 - p.walk.weight;
        p.walk.timeScale = moving ? Math.max(0.55, Math.min(1.65, groundSpd / 1.25)) : 1;
        p.mixer.update(stepDt);
      }
    }
  }

  private onCarriageway(x: number, z: number): boolean {
    for (let i = 0; i < ROAD_DEFS.length; i++) {
      const r = ROAD_DEFS[i];
      const H = halfWidth(r);
      const along = r.axis === 0 ? x : z, across = r.axis === 0 ? z : x;
      if (Math.abs(across - r.c) < H && along >= r.a0 - 2 && along <= r.a1 + 2) return true;
    }
    return false;
  }

  boxes(): { x: number; z: number; h: number; hl: number; hw: number; id: number; type: string; kind: "pedestrian" }[] {
    const out: { x: number; z: number; h: number; hl: number; hw: number; id: number; type: string; kind: "pedestrian" }[] = [];
    for (let i = 0; i < this.peds.length; i++) {
      const p = this.peds[i];
      if (!p.active) continue;
      out.push({ x: p.x, z: p.z, h: p.h, hl: 0.22, hw: 0.28, id: p.id, type: "pedestrian", kind: "pedestrian" });
    }
    return out;
  }

  setAll(active: boolean) {
    for (const p of this.peds) {
      p.active = active; p.script = undefined;
      if (active && !p.edge) p.from = this.nodes[Math.floor(rnd() * this.nodes.length)];
    }
  }

  script(k: number, w: Omit<ScriptedWalk, "started" | "done">) {
    const p = this.peds[k % this.peds.length];
    p.active = true; p.edge = null; p.script = { ...w, started: false, done: 0 };
    p.x = w.x0; p.z = w.z0;
    return p;
  }
}
