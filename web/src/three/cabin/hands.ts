// Driver's arms: rigged, skinned, textured hands (assets/cockpit/driver_hands.glb, built from the CC0 MakeHuman body by
// scripts/build_driver_hands.py). Finger poses were solved against the real rim; here the arms follow them:
//  - each hand holds a point of the rim and travels with it; when it would leave its comfortable range it lets go,
//    moves back and takes a new grip (hand-over-hand steering), never both hands at once;
//  - two-bone IK (shoulder, elbow, wrist) with the forearm twist spread along the forearm like radius and ulna;
//  - the left hand leaves the wheel for the start button and the gear selector (right-hand drive).
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { SHIFT_KNOB, SHOULDER, START_BTN, WHEEL, rimR } from "./layout";

type Pose = Record<string, [number, number, number]>;
interface Extras { poses: Record<string, Pose>; wristInGrip: number[]; knobInWrist: number[]; indexTipInWrist: number[]; palmInWrist: number[]; fingersInWrist: number[] }
const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const ease = (t: number) => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
const basis = (a: THREE.Vector3, b: THREE.Vector3) => {      // orthonormal frame from a (exact) and b (approximate)
  const x = a.clone().normalize(), z = x.clone().cross(b).normalize(), y = z.clone().cross(x);
  return new THREE.Matrix4().makeBasis(x, y, z);
};
/** rotation that carries the local pair (la, lb) onto the target pair (ta, tb) */
const align = (ta: THREE.Vector3, tb: THREE.Vector3, la: THREE.Vector3, lb: THREE.Vector3) =>
  new THREE.Quaternion().setFromRotationMatrix(basis(ta, tb).multiply(basis(la, lb).transpose()));
const FINGERS = [1, 2, 3, 4, 5].flatMap((i) => [1, 2, 3].map((k) => `finger${i}-${k}`));
const ZERO: [number, number, number] = [0, 0, 0];

interface Target { p: THREE.Vector3; q: THREE.Quaternion }
export type ReachKind = "start" | "shift";
interface Reach { kind: ReachKind; t: number; hold: number; pressed: boolean; onPress?: () => void }

class Arm {
  bones: Record<string, THREE.Bone> = {}; rest: Record<string, THREE.Quaternion> = {};
  hingeU = V(); hingeL = V(); l1 = 0.254; l2 = 0.262;
  pose: Pose = {}; aw: number; home: number; lo: number; hi: number;
  regrip: { t: number; d: number; from: number; to: number } | null = null; still = 0; reach: Reach | null = null; roll = 0;
  constructor(public s: 1 | -1, root: THREE.Object3D, private ex: Extras) {
    const suf = s > 0 ? "_R" : "_L"; root.updateMatrixWorld(true);
    root.traverse((o) => { if ((o as THREE.Bone).isBone && o.name.endsWith(suf)) { const n = o.name.slice(0, -2); this.bones[n] = o as THREE.Bone; this.rest[n] = o.quaternion.clone(); } });
    const y = V(0, 1, 0), u = this.bones.upperarm, l = this.bones.lowerarm01, qu = u.getWorldQuaternion(new THREE.Quaternion()), ql = l.getWorldQuaternion(new THREE.Quaternion());
    const h = y.clone().applyQuaternion(qu).cross(y.clone().applyQuaternion(ql)).normalize();     // elbow hinge of the bind pose
    this.hingeU = h.clone().applyQuaternion(qu.invert()); this.hingeL = h.clone().applyQuaternion(ql.invert());
    this.l1 = l.position.length(); this.l2 = this.bones.lowerarm02.position.length() + this.bones.wrist.position.length();
    this.home = s > 0 ? 0.4 : Math.PI - 0.4; this.aw = this.home;
    [this.lo, this.hi] = s > 0 ? [this.home - 1.2, this.home + 1.35] : [this.home - 1.35, this.home + 1.2];
    this.pose = structuredClone(ex.poses.grip);
  }
  /** wrist transform for a grip at world rim angle w; column = steering column frame in cabin space */
  rim(w: number, aw: number, column: THREE.Matrix4, lift: number, shoulder: THREE.Vector3): Target {
    const s = this.s, R = rimR(aw), c = Math.cos(w), n = Math.sin(w);
    const pos = V(0, R * n, R * c), N = V(0, -n, -c), F = V(1, 0, 0), T = s > 0 ? V(0, c, -n) : V(0, -c, n);
    const g = new THREE.Matrix4().makeBasis(T, N, F).setPosition(pos); g.premultiply(column);
    const wig = new THREE.Matrix4().fromArray(this.ex.wristInGrip).transpose();
    // roll about the rim so that the back of the hand follows the forearm
    const inG = shoulder.clone().applyMatrix4(g.clone().invert()), w0 = V().setFromMatrixPosition(wig);
    let roll = Math.atan2(inG.z, inG.y) - Math.atan2(w0.z, w0.y); roll = Math.atan2(Math.sin(roll), Math.cos(roll));
    this.roll = roll = THREE.MathUtils.clamp(roll * 0.55, -0.55, 0.55);
    const m = g.clone().multiply(new THREE.Matrix4().makeTranslation(0, -0.035 * lift, -0.030 * lift)).multiply(new THREE.Matrix4().makeRotationX(roll)).multiply(wig);
    if (s > 0) m.multiply(new THREE.Matrix4().makeScale(-1, 1, 1));
    return { p: V().setFromMatrixPosition(m), q: new THREE.Quaternion().setFromRotationMatrix(m) };
  }
  point(kind: ReachKind, push: number): Target {
    const v3 = (a: number[]) => V(a[0], a[1], a[2]), fl = v3(this.ex.fingersInWrist), pl = v3(this.ex.palmInWrist);
    if (kind === "start") {
      const q = align(V(0.80, -0.52, -0.30), V(-0.42, -0.85, 0.1), fl, pl);
      return { q, p: START_BTN.clone().add(V(-0.012 + 0.012 * push, 0.008 - 0.008 * push, 0)).sub(v3(this.ex.indexTipInWrist).applyQuaternion(q)) };
    }
    const q = align(V(0.86, -0.30, -0.42), V(-0.25, -0.95, 0.15), fl, pl);
    return { q, p: SHIFT_KNOB.clone().add(V(-0.02 * push, 0, 0)).sub(v3(this.ex.knobInWrist).applyQuaternion(q)) };
  }
  solve(t: Target, shoulder: THREE.Vector3) {
    const y = V(0, 1, 0), D = t.p.clone().sub(shoulder); let d = D.length(); const max = (this.l1 + this.l2) * 0.998;
    const S = shoulder.clone(); if (d > max) { S.add(D.clone().multiplyScalar((d - max) / d)); d = max; D.setLength(max); }       // the shoulder leans in, the arm never stretches
    const dir = D.clone().normalize(), a = (this.l1 ** 2 - this.l2 ** 2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, this.l1 ** 2 - a * a));
    const pole = V(-0.25, -1, this.s * 0.62); pole.addScaledVector(dir, -pole.dot(dir)).normalize();
    const E = S.clone().addScaledVector(dir, a).addScaledVector(pole, h), du = E.clone().sub(S).normalize(), dl = t.p.clone().sub(E).normalize();
    const hinge = du.clone().cross(dl).normalize();
    const qu = align(du, hinge, y, this.hingeU), ql = align(dl, hinge, y, this.hingeL), B = this.bones, R = this.rest;
    B.upperarm.position.copy(S); B.upperarm.quaternion.copy(qu);
    // forearm twist: total rotation of the wrist about the forearm axis relative to the elbow hinge
    const restW = ql.clone().multiply(R.lowerarm02).multiply(R.wrist), rel = restW.clone().invert().multiply(t.q);
    const tw = 2 * Math.atan2(rel.y, rel.w), twist = Math.atan2(Math.sin(tw), Math.cos(tw));
    const q1 = ql.clone().multiply(new THREE.Quaternion().setFromAxisAngle(y, twist * 0.3));
    B.lowerarm01.quaternion.copy(qu.clone().invert().multiply(q1));
    B.lowerarm02.quaternion.copy(R.lowerarm02).multiply(new THREE.Quaternion().setFromAxisAngle(y, twist * 0.45));
    const q2 = q1.clone().multiply(B.lowerarm02.quaternion);
    B.wrist.quaternion.copy(q2.invert().multiply(t.q));
  }
  private e = new THREE.Euler(0, 0, 0, "ZYX"); private q = new THREE.Quaternion();
  applyFingers(time: number) {                                       // the right arm's joint frames are mirrored: spread and twist change sign
    for (const n of FINGERS) {
      const p = this.pose[n] ?? ZERO, i = n.charCodeAt(6) * 1.7 + n.charCodeAt(8) * 0.6 + this.s;
      const idle = n[6] === "1" ? 0 : 0.010 * (Math.sin(time * 0.9 + i) - 1) + 0.006 * (Math.sin(time * 2.3 + i * 2.1) - 1);      // only ever relaxes the grip, the thumb stays put: nothing sinks into the rim
      this.bones[n].quaternion.copy(this.rest[n]).multiply(this.q.setFromEuler(this.e.set(p[0] + idle, -this.s * p[2], -this.s * p[1])));
    }
  }
  blend(a: Pose, b: Pose, k: number) {
    for (const n of FINGERS) { const p = a[n] ?? ZERO, q = b[n] ?? ZERO; this.pose[n] = [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k, p[2] + (q[2] - p[2]) * k]; }
  }
}

export class DriverArms {
  group = new THREE.Group(); ready = false; arms: Arm[] = []; private ex!: Extras; private phi = 0; private time = 0;
  private column = new THREE.Matrix4().compose(WHEEL.pos, new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, WHEEL.tilt)), V(1, 1, 1));
  /** knob travel of the gear selector and start-button travel, read by the interior */
  lever = 0; button = 0; private next: Reach | null = null;
  async load(url: string, layer: number, tune: (m: THREE.MeshStandardMaterial, name: string) => void) {
    const g = await new GLTFLoader().loadAsync(url); this.ex = g.scene.userData as Extras;
    g.scene.traverse((o) => {
      o.layers.set(layer); const m = o as THREE.SkinnedMesh; if (!m.isSkinnedMesh) return;
      m.frustumCulled = false; m.castShadow = false; m.receiveShadow = true; tune(m.material as THREE.MeshStandardMaterial, m.name.split("_")[0]);
    });
    this.arms = [new Arm(-1, g.scene, this.ex), new Arm(1, g.scene, this.ex)];
    this.group.add(g.scene); this.ready = true;
  }
  busy() { return !!this.arms[0]?.reach; }
  /** send the left hand to the start button / gear selector; onPress fires on contact */
  reach(kind: ReachKind, hold: number, onPress?: () => void) {
    const l = this.arms[0]; if (!l) { onPress?.(); return; }
    const r: Reach = { kind, t: 0, hold, pressed: false, onPress };
    if (l.reach) { if (l.reach.kind !== kind || l.reach.pressed) this.next = r; return; }
    l.reach = r; l.regrip = null;
  }
  /** phi = steering-wheel rotation (wheel.rotation.x); brace 0..1 = extra grip tension */
  update(dt: number, phi: number, brace: number) {
    if (!this.ready) return;
    this.time += dt; const rate = Math.abs(phi - this.phi) / Math.max(dt, 1e-3); this.phi = phi; this.lever = 0; this.button = 0;
    const breath = 0.0025 * Math.sin(this.time * 1.5), P = this.ex.poses;
    this.arms.forEach((a, i) => {
      const other = this.arms[1 - i], sh = V(SHOULDER.x, SHOULDER.y + breath, WHEEL.pos.z + a.s * SHOULDER.dz);
      let w = a.aw - phi; const free = !other.regrip && !other.reach;
      if (a.reach) a.still = 0;
      else if (a.regrip) {
        const g = a.regrip; g.t += dt / g.d; const k = ease(g.t); w = g.from + (g.to - g.from) * k; a.aw = w + phi; if (g.t >= 1) a.regrip = null;
      } else {
        const out = w < a.lo || w > a.hi; a.still = rate < 0.25 && Math.abs(w - a.home) > 0.3 ? a.still + dt : 0;
        if (out && free) a.regrip = { t: 0, d: THREE.MathUtils.clamp(0.36 - rate * 0.035, 0.2, 0.36), from: w, to: a.home };
        else if (a.still > 0.9 && free) { a.regrip = { t: 0, d: 0.5, from: w, to: a.home }; a.still = 0; }
        else if (out) { w = THREE.MathUtils.clamp(w, a.lo, a.hi); a.aw = w + phi; }                 // the rim slides through the hand
      }
      const lift = a.regrip ? Math.sin(Math.PI * Math.min(1, a.regrip.t)) : 0;
      let tg = a.rim(w, a.aw, this.column, lift, sh);
      if (lift > 0) a.blend(P.grip, P.open, Math.min(1, lift * 1.15)); else a.blend(P.grip, P.grip, 0);
      if (!lift && brace > 0.01) for (const n of FINGERS) if (n.endsWith("-2") && n[6] !== "1") a.pose[n][0] += 0.015 * brace;
      if (a.reach) {
        const r = a.reach, go = 0.42, back = 0.5, t = (r.t += dt);
        const k = t < go ? ease(t / go) : t < go + r.hold ? 1 : 1 - ease((t - go - r.hold) / back);
        const push = t < go ? 0 : t < go + r.hold ? Math.min(1, (t - go) / 0.08) : Math.max(0, 1 - (t - go - r.hold) / 0.1);
        if (t >= go && !r.pressed) { r.pressed = true; r.onPress?.(); }
        a.aw = a.home + phi; tg = a.rim(a.home, a.aw, this.column, Math.sin(Math.PI * Math.min(1, k * 1.4)) * (k < 0.7 ? 1 : 0), sh);
        const pt = a.point(r.kind, push); tg.p.lerp(pt.p, k); tg.p.y += 0.035 * Math.sin(Math.PI * k); tg.p.x -= 0.05 * Math.sin(Math.PI * k); tg.q.slerp(pt.q, k);
        const goal = r.kind === "start" ? P.press : P.knob;
        if (k < 0.45) a.blend(P.grip, P.open, ease(k / 0.35)); else a.blend(P.open, goal, ease((k - 0.45) / 0.5));
        if (r.kind === "shift") this.lever = push; else this.button = push;
        if (t > go + r.hold + back) { a.reach = this.next; this.next = null; }
      }
      a.solve(tg, sh); a.applyFingers(this.time);
    });
  }
}
