// Pedestrian traffic: animated CC0 characters (Quaternius, web/public/assets/pedestrians, see LICENSES.md) walking
// the footpaths of the 3 x 3 junction grid and crossing on the zebra crossings only at the start of the red phase
// of the road they cross (they finish before it turns green). Scenario pedestrians (tests) step into the road.
// Pedestrians are physical: LiDAR targets, collision boxes for the player, and obstacles NPC traffic yields to.
// Nothing here is sent to the AI stack: the autopilot must see them with the camera and LiDAR.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/examples/jsm/utils/SkeletonUtils.js";
import { ROADS, KERB_H, CYCLE } from "./street";
import { rnd } from "./kit";

const NODE = 10.0;                     // corner node offset from the junction centre (on the footpath, inside the zebra band)
interface PedModel { scene: THREE.Object3D; walk: THREE.AnimationClip; idle: THREE.AnimationClip; scale: number; file: string }
interface Node { key: string; ix: number; iz: number; sx: number; sz: number; x: number; z: number; edges: Edge[] }
interface Edge { to: Node; cross: null | { i: number; j: number; axis: 0 | 1 } }
export interface ScriptedWalk { x0: number; z0: number; dx: number; dz: number; dist: number; speed: number; trigger: (ego: { x: number; z: number }) => boolean; started: boolean; done: number }
export interface Ped {
  id: number; model: PedModel; obj: THREE.Object3D; mixer: THREE.AnimationMixer; walk: THREE.AnimationAction; idle: THREE.AnimationAction;
  from: Node | null; to: Node | null; prev: Node | null; edge: Edge | null; d: number; len: number; speed: number; lat: number;
  x: number; z: number; h: number; moving: boolean; visible: boolean; active: boolean; script?: ScriptedWalk;
}

/** seconds since the vehicles on `axis` at junction (i, j) turned red (null if not red); mirrors street.signalState */
function redElapsed(i: number, j: number, axis: 0 | 1, t: number): number | null {
  const p = (t + i * 7.3 + j * 4.1) % CYCLE, q = axis ? (p + CYCLE / 2) % CYCLE : p;
  return q >= 14 ? q - 14 : null;
}

export class Pedestrians {
  peds: Ped[] = [];
  nodes: Node[] = [];
  models: PedModel[] = [];
  group = new THREE.Group();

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
    p.buildGraph();
    for (let k = 0; k < count; k++) p.spawn(k);
    parent.add(p.group);
    return p;
  }

  private buildGraph() {
    const key = (ix: number, iz: number, sx: number, sz: number) => `${ix},${iz},${sx},${sz}`;
    const map = new Map<string, Node>();
    for (let ix = 0; ix < ROADS.length; ix++) for (let iz = 0; iz < ROADS.length; iz++) for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const n: Node = { key: key(ix, iz, sx, sz), ix, iz, sx, sz, x: ROADS[ix] + sx * NODE, z: ROADS[iz] + sz * NODE, edges: [] };
      map.set(n.key, n); this.nodes.push(n);
    }
    for (const n of this.nodes) {
      const add = (k: string, cross: Edge["cross"]) => { const to = map.get(k); if (to) n.edges.push({ to, cross }); };
      add(key(n.ix + n.sx, n.iz, -n.sx, n.sz), null);                       // footpath along the E-W road
      add(key(n.ix, n.iz + n.sz, n.sx, -n.sz), null);                       // footpath along the N-S road
      add(key(n.ix, n.iz, n.sx, -n.sz), { i: n.ix, j: n.iz, axis: 0 });     // zebra across the E-W road
      add(key(n.ix, n.iz, -n.sx, n.sz), { i: n.ix, j: n.iz, axis: 1 });     // zebra across the N-S road
    }
  }

  private spawn(id: number) {
    const model = this.models[id % this.models.length];
    const obj = SkeletonUtils.clone(model.scene);
    const s = model.scale * (1.58 + rnd() * 0.27);
    obj.scale.setScalar(s);
    // frustum culling with a generous bind-pose sphere (walk/idle stay close to the bind pose): off-screen
    // pedestrians are skipped in the main, AI-camera and shadow passes instead of being skinned every pass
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
    const starts = this.nodes.filter((n) => n.edges.some((e) => !e.cross));     // grid-edge corners only have crossings
    const from = starts[Math.floor(rnd() * starts.length)];
    const edges = from.edges.filter((e) => !e.cross);
    const edge = edges[Math.floor(rnd() * edges.length)];
    const ped: Ped = { id: 100000 + id, model, obj, mixer, walk, idle, from, to: edge.to, prev: null, edge, d: 0, len: 1, speed: 1.15 + rnd() * 0.35,
      lat: (rnd() - 0.5) * 1.2, x: from.x, z: from.z, h: 0, moving: true, visible: true, active: true };
    ped.len = Math.hypot(edge.to.x - from.x, edge.to.z - from.z); ped.d = rnd() * ped.len;
    this.group.add(obj); this.peds.push(ped);
  }

  private nextEdge(p: Ped, t: number): Edge | null {
    const at = p.from!;
    const back = (e: Edge) => e.to === p.prev;
    let opts = at.edges.filter((e) => !back(e));
    if (!opts.length) opts = at.edges;
    const pick = opts[Math.floor(rnd() * opts.length)];
    if (pick.cross) {
      const el = redElapsed(pick.cross.i, pick.cross.j, pick.cross.axis, t);
      if (el === null || el > 3.5) return null;                      // wait at the kerb for the next pedestrian phase
    }
    return pick;
  }

  /** advance all pedestrians; ego = player position (scripted pedestrians trigger on it) */
  step(dt: number, t: number, ego: { x: number; z: number }, cam: THREE.Vector3, maxDist = 110) {
    for (const p of this.peds) {
      if (!p.active) { p.obj.visible = false; continue; }
      let moving = false;
      if (p.script) {
        const s = p.script;
        if (!s.started && s.trigger(ego)) s.started = true;
        if (s.started && s.done < s.dist) { s.done = Math.min(s.dist, s.done + s.speed * dt); moving = true; }
        p.x = s.x0 + s.dx * s.done; p.z = s.z0 + s.dz * s.done; p.h = Math.atan2(-s.dz, s.dx);
      } else if (p.edge) {
        const spd = p.edge.cross ? Math.max(p.speed, 1.55) : p.speed;
        p.d += spd * dt; moving = true;
        if (p.d >= p.len) {
          p.prev = p.from; p.from = p.to; p.d = 0; p.edge = null;
        }
      }
      if (!p.script && !p.edge) {
        const e = this.nextEdge(p, t);
        if (e) { p.edge = e; p.to = e.to; p.len = Math.hypot(e.to.x - p.from!.x, e.to.z - p.from!.z); p.d = 0; }
      }
      if (!p.script && p.edge && p.from && p.to) {
        const ux = (p.to.x - p.from.x) / p.len, uz = (p.to.z - p.from.z) / p.len, lx = uz, lz = -ux;
        const lat = p.edge.cross ? p.lat * 0.8 : p.lat;
        p.x = p.from.x + ux * p.d + lx * lat; p.z = p.from.z + uz * p.d + lz * lat; p.h = Math.atan2(-uz, ux);
      } else if (!p.script && p.from) { p.x = p.from.x; p.z = p.from.z; }
      p.moving = moving;
      const near = Math.hypot(p.x - cam.x, p.z - cam.z) < maxDist;
      p.visible = near; p.obj.visible = near;
      if (!near) continue;
      const onRoadNow = this.onCarriageway(p.x, p.z);
      p.obj.position.set(p.x, onRoadNow ? 0 : KERB_H, p.z); p.obj.rotation.y = p.h + Math.PI / 2;     // models face +Z
      const w = moving ? 1 : 0;
      p.walk.weight += (w - p.walk.weight) * Math.min(1, dt * 8); p.idle.weight = 1 - p.walk.weight;
      p.walk.timeScale = moving ? (p.script ? p.script.speed : p.speed) / 1.3 : 1;
      p.mixer.update(dt);
    }
  }

  private onCarriageway(x: number, z: number) {
    for (const c of ROADS) if (Math.abs(z - c) < 7.5 || Math.abs(x - c) < 7.5) return true;
    return false;
  }

  /** oriented boxes (LiDAR targets / collisions / NPC yielding) of active pedestrians */
  boxes(): { x: number; z: number; h: number; hl: number; hw: number; id: number; type: string; kind: "pedestrian" }[] {
    return this.peds.filter((p) => p.active).map((p) => ({ x: p.x, z: p.z, h: p.h, hl: 0.22, hw: 0.28, id: p.id, type: "pedestrian", kind: "pedestrian" as const }));
  }

  setAll(active: boolean) { for (const p of this.peds) { p.active = active; p.script = undefined; if (active && !p.edge) { p.from = this.nodes[Math.floor(rnd() * this.nodes.length)]; } } }

  /** scenario pedestrian: stands at (x0, z0) and walks `dist` m along (dx, dz) once trigger(ego) fires */
  script(k: number, w: Omit<ScriptedWalk, "started" | "done">) {
    const p = this.peds[k % this.peds.length];
    p.active = true; p.edge = null; p.script = { ...w, started: false, done: 0 };
    p.x = w.x0; p.z = w.z0;
    return p;
  }
}
