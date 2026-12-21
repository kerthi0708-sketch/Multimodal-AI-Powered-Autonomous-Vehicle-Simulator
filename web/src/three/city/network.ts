// Lane network built from city/layout.ts: lanes, junction approaches (stop / give-way / signal / roundabout lines),
// junction connectors (turning paths, roundabout paths) and the static HD map sent to the AI backend.
// Units: metres. World: x east, z south. Heading h: forward = (cos h, 0, -sin h). Left of travel = (fz, -fx) in (x, z).
// Keep left: a direction's lanes lie to the left of the centre line; lane idx 0 is the inner lane, n-1 the kerb lane.
import * as THREE from "three";
import { CORE_ROADS, JUNCTION_DEFS, RING_CORNER_R, ROAD_DEFS, halfWidth, type Control, type JunctionDef, type RoadDef } from "./layout";

// legacy constants of the original central grid (still exact there)
export const ROADS = [-120, 0, 120];
export const EXT = 240;
export const LANE_W = 3.5, HALF = 7.5, WALK = 3.5, KERB_H = 0.15;
export const STOP = 13.5;
export const CURVE_R = 60, CURVE_CZ = -60;
/** roundabout geometry: island radius, circulating lane centre radius and width, approach lane end distance */
export const RB = { island: 11.5, ring: 16.5, width: 7, entry: 25 };
export const WORLD = { x0: -1060, x1: 1060, z0: -580, z1: 700 };

export interface Arc { cx: number; cz: number; r: number; phi0: number; sgn: 1 | -1; ang: number }  // phi CCW in (x, -z)
export interface Lane {
  id: string; axis: 0 | 1; road: number; dir: 1 | -1; idx: number;
  heading: number; start: THREE.Vector2; fwd: THREE.Vector2; left: THREE.Vector2; length: number; width: number;
  seg: string; arc?: Arc; next?: Lane;
  rd: RoadDef; kmh: number; n: number;     // road, speed limit, lanes in this direction
  a0: number; a1: number;                  // extent along the road axis (min, max) of this lane piece
}
export interface Junction extends JunctionDef {
  hx: number; hz: number;                  // half size of the junction box along x and z
  arms: { E: boolean; W: boolean; N: boolean; S: boolean };
  approaches: Approach[]; connectors: Connector[];
}
export interface Approach { lane: Lane; jn: Junction; s: number; sc: number; control: Control }
export interface Connector {
  id: string; jn: Junction; from: Lane; sFrom: number; to: Lane; sTo: number;
  turn: "left" | "right" | "straight"; pts: THREE.Vector2[]; cum: number[]; length: number;
}
export interface Signal { jn: Junction; axis: 0 | 1; dir: 1 | -1; x: number; z: number; ry: number; far: boolean; i: number; j: number }
export interface Collider { cx: number; cz: number; hx: number; hz: number; h: number }

export const lanes: Lane[] = [];          // straight lanes
export const arcLanes: Lane[] = [];       // curves: central loops + outer ring corners
export const allLanes: Lane[] = [];
export const junctions: Junction[] = [];
export const connectors: Connector[] = [];
export const signals: Signal[] = [];
export const colliders: Collider[] = [];
export const roadById = new Map(ROAD_DEFS.map((r) => [r.id, r]));
const approachesByLane = new Map<Lane, Approach[]>();
const connectorsByLane = new Map<Lane, Connector[]>();

const V2 = (x: number, y: number) => new THREE.Vector2(x, y);
const wrapPi = (a: number) => ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
export const laneOffset = (r: RoadDef, idx: number) => r.median / 2 + r.w * (idx + 0.5);

// ---------------- lane geometry ----------------
export function lanePoint(l: Lane, s: number, offLeft = 0) {
  if (l.arc) {
    const a = l.arc, phi = a.phi0 + a.sgn * s / a.r, r = a.r - a.sgn * offLeft;
    return V2(a.cx + r * Math.cos(phi), a.cz - r * Math.sin(phi));
  }
  return V2(l.start.x + l.fwd.x * s + l.left.x * offLeft, l.start.y + l.fwd.y * s + l.left.y * offLeft);
}
export function laneHeading(l: Lane, s: number) { return l.arc ? l.arc.phi0 + l.arc.sgn * (s / l.arc.r + Math.PI / 2) : l.heading; }
export function laneLocal(l: Lane, x: number, z: number) {
  if (l.arc) {
    const a = l.arc, X = x - a.cx, Y = a.cz - z, r = Math.hypot(X, Y);
    const mid = a.phi0 + a.sgn * a.ang / 2, dphi = a.sgn * wrapPi(Math.atan2(Y, X) - mid) + a.ang / 2;
    return { s: dphi * a.r, offLeft: a.sgn * (a.r - r) };
  }
  const dx = x - l.start.x, dz = z - l.start.y;
  return { s: dx * l.fwd.x + dz * l.fwd.y, offLeft: dx * l.left.x + dz * l.left.y };
}
export function laneAt(x: number, z: number, heading?: number): Lane | null {
  let best: Lane | null = null, bd = 1e9;
  for (const l of allLanes) {
    if (!l.arc && (x < l.a0 - 8 || x > l.a1 + 8) && l.axis === 0) continue;
    if (!l.arc && (z < l.a0 - 8 || z > l.a1 + 8) && l.axis === 1) continue;
    const { s, offLeft } = laneLocal(l, x, z);
    if (s < 0 || s > l.length || Math.abs(offLeft) > l.width / 2) continue;
    if (heading !== undefined && Math.abs(wrapPi(heading - laneHeading(l, s))) > 1.2) continue;
    if (Math.abs(offLeft) < bd) { bd = Math.abs(offLeft); best = l; }
  }
  return best;
}
/** signal stop lines along a lane (traffic, signal logging): s, junction; legacy i / j kept for the central grid */
export function stopLines(l: Lane): { s: number; jn: Junction; i: number; j: number }[] {
  return (approachesByLane.get(l) ?? []).filter((a) => a.control === "signal").map((a) => ({ s: a.s, jn: a.jn, i: ROADS.indexOf(a.jn.x), j: ROADS.indexOf(a.jn.z) }));
}
/** every junction approach along a lane (signal / stop / give-way / roundabout / priority), sorted by s */
export const approaches = (l: Lane) => approachesByLane.get(l) ?? [];
/** turning / roundabout paths that leave a lane */
export const connectorsFrom = (l: Lane) => connectorsByLane.get(l) ?? [];
export function connectorPoint(c: Connector, u: number) {
  const k = Math.max(0, Math.min(c.cum.length - 2, upper(c.cum, u) - 1)), seg = c.cum[k + 1] - c.cum[k] || 1, t = Math.max(0, Math.min(1, (u - c.cum[k]) / seg));
  const a = c.pts[k], b = c.pts[k + 1];
  return { x: a.x + (b.x - a.x) * t, z: a.y + (b.y - a.y) * t, h: Math.atan2(-(b.y - a.y), b.x - a.x) };
}
function upper(arr: number[], v: number) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= v) lo = m + 1; else hi = m; } return lo; }

export function onRoad(x: number, z: number) {
  for (const j of junctions) if (j.type === "roundabout") {
    const d = Math.hypot(x - j.x, z - j.z);
    if (d < RB.island) return false;
    if (d <= RB.ring + RB.width / 2) return true;
  }
  for (const r of ROAD_DEFS) {
    const H = halfWidth(r), along = r.axis === 0 ? x : z, across = r.axis === 0 ? z : x;
    if (Math.abs(across - r.c) <= H && along >= r.a0 - 0.01 && along <= r.a1 + 0.01) return true;
  }
  if (Math.abs(x) >= EXT) { const rr = Math.hypot(Math.abs(x) - EXT, z - CURVE_CZ); if (rr >= CURVE_R - HALF && rr <= CURVE_R + HALF) return true; }
  for (const c of ringCorners) {
    const rr = Math.hypot(x - c.cx, z - c.cz);
    if (Math.abs(rr - RING_CORNER_R) <= c.H && (x - c.cx) * c.qx >= 0 && (z - c.cz) * c.qz >= 0) return true;
  }
  return false;
}
export function inIntersection(x: number, z: number, margin = 0) {
  for (const j of junctions) {
    if (j.type === "roundabout") { if (Math.hypot(x - j.x, z - j.z) < RB.ring + RB.width / 2 + margin) return true; continue; }
    if (j.kind !== "corner" && Math.abs(x - j.x) < j.hx + margin && Math.abs(z - j.z) < j.hz + margin) return true;
  }
  return false;
}
export function junctionAt(x: number, z: number, margin = 0) {
  return junctions.find((j) => j.kind !== "corner" && (j.type === "roundabout" ? Math.hypot(x - j.x, z - j.z) < RB.entry + margin
    : Math.abs(x - j.x) < j.hx + margin && Math.abs(z - j.z) < j.hz + margin)) ?? null;
}

// ---------------- signal phases (render state; the autopilot must perceive it by camera) ----------------
export const CYCLE = 30;
/** 0 red, 1 yellow, 2 green for the vehicles moving along `axis` at a signalised junction */
export function signalState(jn: Junction | null, axis: 0 | 1, t: number): 0 | 1 | 2 {
  const ox = jn ? jn.x : 0, oz = jn ? jn.z : 0;
  const i = ROADS.includes(ox) ? ROADS.indexOf(ox) : ox / 97, j = ROADS.includes(oz) ? ROADS.indexOf(oz) : oz / 89;
  const p = (((t + i * 7.3 + j * 4.1) % CYCLE) + CYCLE) % CYCLE, q = axis ? (p + CYCLE / 2) % CYCLE : p;
  return q < 10 ? 2 : q < 13 ? 1 : 0;              // 10 s green, 3 s amber, 2 s all-red before the cross street's green
}

// ---------------- build ----------------
interface Corner { cx: number; cz: number; qx: number; qz: number; H: number }
export const ringCorners: Corner[] = [];
/** extents of each road's lane pieces (split at roundabouts, trimmed at T-junction boxes and ring corners) */
export const roadPieces = new Map<string, [number, number][]>();

function trimmedExtent(r: RoadDef): [number, number] {
  let a0 = r.a0, a1 = r.a1;
  for (const j of JUNCTION_DEFS) {
    if (j.ew !== r && j.ns !== r) continue;
    const along = r.axis === 0 ? j.x : j.z, other = r.axis === 0 ? j.ns : j.ew;
    if (Math.abs(along - r.a0) > 0.01 && Math.abs(along - r.a1) > 0.01) continue;
    const cut = j.kind === "corner" ? RING_CORNER_R : j.type === "roundabout" ? RB.entry : halfWidth(other);
    if (Math.abs(along - r.a0) < 0.01) a0 = r.a0 + cut; else a1 = r.a1 - cut;
  }
  return [a0, a1];
}
function pieces(r: RoadDef): [number, number][] {
  const [a0, a1] = trimmedExtent(r);
  const cuts = JUNCTION_DEFS.filter((j) => j.type === "roundabout" && (j.ew === r || j.ns === r))
    .map((j) => (r.axis === 0 ? j.x : j.z)).filter((c) => c > a0 + 1 && c < a1 - 1).sort((a, b) => a - b);
  const out: [number, number][] = []; let a = a0;
  for (const c of cuts) { out.push([a, c - RB.entry]); a = c + RB.entry; }
  out.push([a, a1]);
  return out;
}

function makeStraight(r: RoadDef, dir: 1 | -1, idx: number, p0: number, p1: number, k: number): Lane {
  const fwd = r.axis === 0 ? V2(dir, 0) : V2(0, dir), left = V2(fwd.y, -fwd.x), off = laneOffset(r, idx);
  const startAlong = dir > 0 ? p0 : p1;
  const c = r.axis === 0 ? V2(startAlong, r.c) : V2(r.c, startAlong);
  const seg = `${r.axis ? "NS" : "EW"}${r.c}${dir > 0 ? "+" : "-"}${k ? String.fromCharCode(97 + k) : ""}`;
  return { id: `${seg}${idx}`, axis: r.axis, road: r.c, dir, idx, heading: Math.atan2(-fwd.y, fwd.x), start: c.add(left.clone().multiplyScalar(off)),
    fwd, left, length: p1 - p0, width: r.w, seg, rd: r, kmh: r.kmh, n: r.n, a0: p0, a1: p1 };
}
function arcLane(id: string, seg: string, cx: number, cz: number, r: number, phi0: number, sgn: 1 | -1, ang: number, rd: RoadDef, idx: number, kmh: number): Lane {
  const h0 = phi0 + sgn * Math.PI / 2, st = V2(cx + r * Math.cos(phi0), cz - r * Math.sin(phi0));
  return { id, axis: 0, road: 0, dir: 1, idx, heading: h0, start: st, fwd: V2(Math.cos(h0), -Math.sin(h0)), left: V2(-Math.sin(h0), -Math.cos(h0)),
    length: r * ang, width: rd.w, seg, arc: { cx, cz, r, phi0, sgn, ang }, rd, kmh, n: rd.n, a0: 0, a1: 0 };
}
/** lane of road `r`, direction `dir`, index `idx` whose piece covers coordinate `along` */
function laneOn(r: RoadDef, dir: 1 | -1, idx: number, along: number, tol = 0.5): Lane | undefined {
  return lanes.find((l) => l.rd === r && l.dir === dir && l.idx === idx && along >= l.a0 - tol && along <= l.a1 + tol);
}
const sAlong = (l: Lane, along: number) => (l.dir > 0 ? along - l.a0 : l.a1 - along);

function buildLanes() {
  lanes.length = 0; arcLanes.length = 0; ringCorners.length = 0; roadPieces.clear();
  for (const r of ROAD_DEFS) {
    const ps = pieces(r); roadPieces.set(r.id, ps);
    ps.forEach(([p0, p1], k) => { for (const dir of [1, -1] as const) for (let idx = 0; idx < r.n; idx++) lanes.push(makeStraight(r, dir, idx, p0, p1, k)); });
  }
  // central grid loops: 180-degree curves beyond both ends of Harbour Avenue (z = -120) and Marina Avenue (z = 0)
  const L = (id: string) => lanes.find((l) => l.id === id)!;
  const core = roadById.get("MAR")!;
  for (const [side, sgnX] of [["E", 1], ["W", -1]] as const) {
    const cx = sgnX * EXT, cz = CURVE_CZ;
    const turns: [string, string, 1 | -1, number][] = side === "E"
      ? [["EW0+", "EW-120-", 1, -Math.PI / 2], ["EW-120+", "EW0-", -1, Math.PI / 2]]
      : [["EW-120-", "EW0+", 1, Math.PI / 2], ["EW0-", "EW-120+", -1, -Math.PI / 2]];
    for (const [from, to, sgn, phi0] of turns) for (const idx of [0, 1]) {
      const off = idx === 0 ? 1.75 : 5.25, r = sgn > 0 ? CURVE_R - off : CURVE_R + off;
      const lane = arcLane(`C${side}${from}${idx}`, `C${side}${from}`, cx, cz, r, phi0, sgn, Math.PI, core, idx, 30);
      L(from + idx).next = lane; lane.next = L(to + idx);
      arcLanes.push(lane);
    }
  }
  // outer ring corners (90 degrees): the incoming lane continues onto the cross road through a curve
  for (const j of JUNCTION_DEFS.filter((q) => q.kind === "corner")) {
    const ew = j.ew, ns = j.ns, R = RING_CORNER_R;
    const ewEnd = Math.abs(j.x - ew.a1) < 0.01 ? 1 : -1;        // +1: the EW road reaches the corner going east
    const nsEnd = Math.abs(j.z - ns.a1) < 0.01 ? 1 : -1;        // +1: the NS road reaches the corner going south
    ringCorners.push({ cx: j.x - ewEnd * R, cz: j.z - nsEnd * R, qx: ewEnd, qz: nsEnd, H: halfWidth(ew) });
    // A: along EW towards the corner, then along NS away from it;  B: along NS towards the corner, then EW away
    for (const [inR, inDir, outR, outDir] of [[ew, ewEnd, ns, -nsEnd], [ns, nsEnd, ew, -ewEnd]] as [RoadDef, 1 | -1, RoadDef, 1 | -1][]) {
      const fIn = inR.axis === 0 ? V2(inDir, 0) : V2(0, inDir), fOut = outR.axis === 0 ? V2(outDir, 0) : V2(0, outDir);
      const C = V2(j.x - fIn.x * R + fOut.x * R, j.z - fIn.y * R + fOut.y * R);
      const cross = fIn.x * fOut.y - fIn.y * fOut.x;             // x-z cross product: > 0 = right turn (z points south)
      const sgn: 1 | -1 = cross > 0 ? -1 : 1;
      for (let idx = 0; idx < inR.n; idx++) {
        const lin = laneOn(inR, inDir, idx, inR.axis === 0 ? j.x - inDir * R : j.z - inDir * R, 1)!;
        const lout = laneOn(outR, outDir, idx, outR.axis === 0 ? j.x + outDir * R : j.z + outDir * R, 1)!;
        const E = lanePoint(lin, lin.length), rr = Math.hypot(E.x - C.x, E.y - C.y), phi0 = Math.atan2(-(E.y - C.y), E.x - C.x);
        const lane = arcLane(`K${j.id}${lin.seg}${idx}`, `K${j.id}${lin.seg}`, C.x, C.y, rr, phi0, sgn, Math.PI / 2, inR, idx, 40);
        lin.next = lane; lane.next = lout; arcLanes.push(lane);
      }
    }
  }
  allLanes.length = 0; allLanes.push(...lanes, ...arcLanes);
}

// ---------------- junctions: approaches and connectors ----------------
function bezier(p0: THREE.Vector2, p1: THREE.Vector2, p2: THREE.Vector2, p3: THREE.Vector2, n: number) {
  const out: THREE.Vector2[] = [];
  for (let k = 1; k <= n; k++) {
    const t = k / n, u = 1 - t;
    out.push(V2(u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x, u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y));
  }
  return out;
}
function finishConnector(c: Omit<Connector, "cum" | "length">): Connector {
  const cum = [0];
  for (let k = 1; k < c.pts.length; k++) cum.push(cum[k - 1] + c.pts[k].distanceTo(c.pts[k - 1]));
  return { ...c, cum, length: cum[cum.length - 1] };
}
type Arm = "E" | "W" | "N" | "S";
const ARM_DIR: Record<Arm, THREE.Vector2> = { E: V2(1, 0), W: V2(-1, 0), N: V2(0, -1), S: V2(0, 1) };
/** lanes arriving at junction j from arm `arm` (travelling towards the centre) and leaving through it */
function armLanes(j: Junction, arm: Arm, arriving: boolean): Lane[] {
  const r = arm === "E" || arm === "W" ? j.ew : j.ns, toward = ARM_DIR[arm].clone().negate();
  const dirArrive = (r.axis === 0 ? toward.x : toward.y) as 1 | -1, dir = (arriving ? dirArrive : -dirArrive) as 1 | -1;
  const along = r.axis === 0 ? j.x : j.z, side = r.axis === 0 ? ARM_DIR[arm].x : ARM_DIR[arm].y;
  const probe = along + side * (j.type === "roundabout" ? RB.entry + 2 : (r.axis === 0 ? j.hx : j.hz) + 2);
  const out: Lane[] = [];
  for (let idx = 0; idx < r.n; idx++) { const l = laneOn(r, dir, idx, probe, 3); if (l) out.push(l); }
  return out;
}

function buildJunctions() {
  junctions.length = 0; connectors.length = 0; approachesByLane.clear(); connectorsByLane.clear();
  for (const d of JUNCTION_DEFS) {
    const hx = halfWidth(d.ns), hz = halfWidth(d.ew);
    const has = (r: RoadDef, along: number, side: number) => (side > 0 ? r.a1 > along + 1 : r.a0 < along - 1);
    const j: Junction = { ...d, hx, hz, approaches: [], connectors: [],
      arms: { E: has(d.ew, d.x, 1), W: has(d.ew, d.x, -1), S: has(d.ns, d.z, 1), N: has(d.ns, d.z, -1) } };
    junctions.push(j);
    if (d.kind === "corner") continue;
    // approaches: every lane heading into the junction
    for (const arm of ["E", "W", "N", "S"] as Arm[]) {
      if (!j.arms[arm]) continue;
      for (const l of armLanes(j, arm, true)) {
        const along = l.axis === 0 ? j.x : j.z, sc = sAlong(l, along), H = l.axis === 0 ? hx : hz;
        const control: Control = j.type === "signal" ? "signal" : j.type === "roundabout" ? "roundabout" : l.axis === j.prioAxis ? "priority" : j.minor;
        const s = control === "roundabout" ? l.length - 0.3 : control === "signal" ? sc - (H + 6) : control === "priority" ? sc - H : sc - (H + 4);
        if (s <= 0) continue;
        const a: Approach = { lane: l, jn: j, s, sc, control };
        j.approaches.push(a);
        if (!approachesByLane.has(l)) approachesByLane.set(l, []);
        approachesByLane.get(l)!.push(a);
      }
    }
    // connectors
    const arms = (["E", "S", "W", "N"] as Arm[]).filter((a) => j.arms[a]);
    for (const inArm of arms) {
      const inL = armLanes(j, inArm, true); if (!inL.length) continue;
      const f = ARM_DIR[inArm].clone().negate(), left = V2(f.y, -f.x);
      for (const outArm of arms) {
        if (outArm === inArm) continue;
        const g = ARM_DIR[outArm], outL = armLanes(j, outArm, false); if (!outL.length) continue;
        const turn = g.dot(f) > 0.5 ? "straight" : g.dot(left) > 0.5 ? "left" : "right";
        if (j.type !== "roundabout") {
          if (turn === "straight") continue;                   // through lanes continue across the junction
          const a = turn === "left" ? inL[inL.length - 1] : inL[0], b = turn === "left" ? outL[outL.length - 1] : outL[0];
          j.connectors.push(turnConnector(j, a, b, turn, f, left, g));
        } else {
          const from = turn === "left" ? [inL[inL.length - 1]] : turn === "right" ? [inL[0]] : inL;
          for (const a of from) {
            const b = turn === "left" ? outL[outL.length - 1] : turn === "right" ? outL[0] : outL[Math.min(a.idx, outL.length - 1)];
            j.connectors.push(ringConnector(j, a, b, turn));
          }
        }
      }
    }
    for (const c of j.connectors) {
      connectors.push(c);
      if (!connectorsByLane.has(c.from)) connectorsByLane.set(c.from, []);
      connectorsByLane.get(c.from)!.push(c);
    }
  }
  for (const list of approachesByLane.values()) list.sort((a, b) => a.s - b.s);
}

/** 90-degree turn at a crossing / T junction: quarter circle tangent to both lane centre lines.
 *  Left (near side): starts before the crossed road and ends past the road it leaves. Right: crosses the oncoming lanes. */
function turnConnector(j: Junction, a: Lane, b: Lane, turn: "left" | "right", f: THREE.Vector2, left: THREE.Vector2, _g: THREE.Vector2): Connector {
  const C = V2(j.x, j.z), oIn = laneOffset(a.rd, a.idx), oOut = laneOffset(b.rd, b.idx);
  const hExit = a.axis === 0 ? j.hx : j.hz, hIn = a.axis === 0 ? j.hz : j.hx;   // half-widths of the road entered / left
  let O: THREE.Vector2, P0: THREE.Vector2, P1: THREE.Vector2, r: number;
  if (turn === "left") {
    r = Math.max(6, hExit - oOut + 2, hIn - oIn + 1);
    O = C.clone().addScaledVector(f, -(oOut + r)).addScaledVector(left, oIn + r);
    P0 = C.clone().addScaledVector(f, -(oOut + r)).addScaledVector(left, oIn);
    P1 = C.clone().addScaledVector(f, -oOut).addScaledVector(left, oIn + r);
  } else {
    r = Math.max(6, hExit + oOut, hIn + oIn);
    O = C.clone().addScaledVector(f, oOut - r).addScaledVector(left, oIn - r);
    P0 = C.clone().addScaledVector(f, oOut - r).addScaledVector(left, oIn);
    P1 = C.clone().addScaledVector(f, oOut).addScaledVector(left, oIn - r);
  }
  const a0 = Math.atan2(P0.y - O.y, P0.x - O.x), d = wrapPi(Math.atan2(P1.y - O.y, P1.x - O.x) - a0);
  const n = Math.max(8, Math.ceil((r * Math.abs(d)) / 0.8)), pts: THREE.Vector2[] = [];
  for (let k = 0; k <= n; k++) { const ph = a0 + (d * k) / n; pts.push(V2(O.x + r * Math.cos(ph), O.y + r * Math.sin(ph))); }
  const sFrom = laneLocal(a, P0.x, P0.y).s, sTo = laneLocal(b, P1.x, P1.y).s;
  return finishConnector({ id: `${j.id}:${a.id}>${b.id}`, jn: j, from: a, sFrom, to: b, sTo, turn, pts });
}
/** roundabout path: entry curve onto the clockwise ring (keep left), along the ring, exit curve onto the departure lane */
function ringConnector(j: Junction, a: Lane, b: Lane, turn: "left" | "right" | "straight"): Connector {
  const C = V2(j.x, j.z), R = RB.ring + (a.idx === a.n - 1 ? 1.3 : -1.3) * (a.n > 1 ? 1 : 0);
  const P0 = lanePoint(a, a.length), P1 = lanePoint(b, 0);
  const fa = a.fwd.clone(), fb = b.fwd.clone();
  // angles in (x, z) around the centre; clockwise seen from above (north up) = increasing atan2(z, x)
  const angIn = Math.atan2(P0.y - C.y, P0.x - C.x) + 0.5, angOut0 = Math.atan2(P1.y - C.y, P1.x - C.x) - 0.5;
  let angOut = angOut0; while (angOut < angIn + 0.2) angOut += 2 * Math.PI;
  const ringPt = (ph: number) => V2(C.x + R * Math.cos(ph), C.y + R * Math.sin(ph));
  const tang = (ph: number) => V2(-Math.sin(ph), Math.cos(ph));       // direction of increasing angle in (x, z)
  const A = ringPt(angIn), B = ringPt(angOut);
  const k0 = P0.distanceTo(A) * 0.5, k1 = P1.distanceTo(B) * 0.5;
  const pts = [P0, ...bezier(P0, P0.clone().addScaledVector(fa, k0), A.clone().addScaledVector(tang(angIn), -k0), A, 10)];
  const n = Math.max(2, Math.ceil(((angOut - angIn) * R) / 1.0));
  for (let k = 1; k <= n; k++) pts.push(ringPt(angIn + ((angOut - angIn) * k) / n));
  pts.push(...bezier(B, B.clone().addScaledVector(tang(angOut), k1), P1.clone().addScaledVector(fb, -k1), P1, 10));
  return finishConnector({ id: `${j.id}:${a.id}>${b.id}`, jn: j, from: a, sFrom: a.length, to: b, sTo: 0, turn, pts });
}

function buildSignals() {
  signals.length = 0;
  for (const j of junctions) {
    if (j.type !== "signal") continue;
    for (const a of j.approaches) {
      if (a.lane.idx !== a.lane.n - 1) continue;                         // one pair of heads per approach (kerb side)
      const l = a.lane, H = l.axis === 0 ? j.hx : j.hz, Hs = halfWidth(l.rd), f = l.fwd, left = l.left;
      for (const far of [false, true]) {
        const along = far ? H + 2.6 : -(H + 6.0);
        const x = j.x + f.x * along + left.x * (Hs + 0.9), z = j.z + f.y * along + left.y * (Hs + 0.9);
        signals.push({ jn: j, axis: l.axis, dir: l.dir, x, z, ry: Math.atan2(-f.x, -f.y), far, i: ROADS.indexOf(j.x), j: ROADS.indexOf(j.z) });
        colliders.push({ cx: x, cz: z, hx: 0.15, hz: 0.15, h: 5 });
      }
    }
  }
}

export function buildNetwork() {
  colliders.length = 0;
  buildLanes(); buildJunctions(); buildSignals();
}

// ---------------- static HD map for the AI backend ----------------
// World -> backend frame: X = x, Y = -z. Lanes of a segment are listed leftmost first (keep left: kerb lane first).
// v2 adds road names / speed limits, every junction approach with its control type, junction boxes and connector
// paths. Signal heads are static infrastructure positions (their state is NOT exported).
export function mapJson() {
  const segs = new Map<string, Lane[]>();
  for (const l of allLanes) { if (!segs.has(l.seg)) segs.set(l.seg, []); segs.get(l.seg)!.push(l); }
  const lane = (l: Lane) => l.arc
    ? { id: l.id, kind: "arc", width: l.width, length: l.length, center: [l.arc.cx, -l.arc.cz], radius: l.arc.r, phi0: l.arc.phi0, dir: l.arc.sgn, angle: l.arc.ang }
    : { id: l.id, kind: "straight", width: l.width, length: l.length, start: [l.start.x, -l.start.y], heading: l.heading };
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const out = [];
  for (const [id, ls] of segs) {
    ls.sort((a, b) => b.idx - a.idx);
    const l0 = ls[0];
    const aps = approaches(l0);
    const stops = aps.filter((a) => a.control === "signal").map((a) => ({
      s: a.s, centre: [a.jn.x, -a.jn.z], junction: a.jn.id, control: "signal",
      heads: signals.filter((g) => g.jn === a.jn && g.axis === l0.axis && g.dir === l0.dir).map((g) => [g.x, -g.z, 4.2 + KERB_H]) }));
    const controls = aps.map((a) => ({ s: r2(a.s), sc: r2(a.sc), centre: [a.jn.x, -a.jn.z], junction: a.jn.id, control: a.control }));
    out.push({ id, lanes: ls.map(lane), next: l0.next ? l0.next.seg : null, stops, controls,
      road: l0.rd.id, name: l0.rd.name, speed_kmh: l0.kmh, cls: l0.rd.cls });
  }
  return {
    version: 2, frame: "X=x, Y=-z", segments: out,
    junctions: junctions.filter((j) => j.kind !== "corner").map((j) => ({ id: j.id, name: j.name, centre: [j.x, -j.z], type: j.type,
      kind: j.kind, priority_axis: j.prioAxis, half: [j.hx, j.hz], ring: j.type === "roundabout" ? { radius: RB.ring, width: RB.width, island: RB.island } : null })),
    connectors: connectors.map((c) => ({ id: c.id, junction: c.jn.id, from: c.from.id, s_from: r2(c.sFrom), to: c.to.id, s_to: r2(c.sTo), turn: c.turn,
      pts: c.pts.filter((_, k) => k % 2 === 0 || k === c.pts.length - 1).map((p) => [r2(p.x), r2(-p.y)]) })),
  };
}
export { CORE_ROADS };
