// Navigation route planning on the city lane graph (browser side; the backend follows the result).
// Shortest expected time over lanes (driving at ~85 % of the speed limit), junction paths (turns and
// roundabouts, with a delay per junction control), straight passes through controlled junctions and lane
// changes (between parallel lanes of one road direction, 35 m long). Output: legs for the backend route
// follower, a polyline for the map, distance / ETA and the manoeuvre list.
import * as THREE from "three";
import { allLanes, lanes, connectorsFrom, approaches, lanePoint, laneLocal, laneHeading, type Lane, type Connector } from "../city/network";

export interface Leg { seg: string; lane: string; s_end: number; exit: { conn?: string; next?: true; dest?: true } }
export interface Maneuver { kind: "depart" | "left" | "right" | "straight" | "roundabout" | "lane" | "arrive"; at: number; text: string; road: string; x: number; z: number; exitNo?: number }
export interface Route {
  id: string; legs: Leg[]; pts: THREE.Vector2[]; cum: number[]; length: number; eta_s: number; maneuvers: Maneuver[];
  dest: { lane: Lane; s: number; x: number; z: number; name: string };
}
const LC = 35, LC_COST = 4;
const DELAY: Record<string, number> = { signal: 14, stop: 7, give_way: 3, roundabout: 4, priority: 0 };
// expected cruising speed: the speed limit capped at a typical autopilot set speed, minus acceleration / traffic losses
const speed = (l: Lane) => Math.max(4, (Math.min(l.kmh, 45) / 3.6) * 0.72);
const seq = { n: 0 };

interface Node { lane: Lane; s: number; kind: "start" | "arr" | "lc" }
interface Edge { type: "along" | "conn" | "next" | "lc"; from: Node; to: Node; conn?: Connector }

/** destination candidates: kerb lane of each road direction near the point (straight lanes, not at junctions) */
export function destCandidates(x: number, z: number, maxD = 30): { lane: Lane; s: number; d: number }[] {
  const bySeg = new Map<string, { lane: Lane; s: number; d: number }>();
  for (const l of lanes) {
    if (l.arc || l.length < 40) continue;
    const q = laneLocal(l, x, z);
    if (Math.abs(q.offLeft) > maxD + l.width || q.s < -maxD || q.s > l.length + maxD) continue;
    // nearest stopping point on the lane: away from the lane ends and from junctions (22 m from the centre)
    const bad = (s: number) => s < 10 || s > l.length - 10 || approaches(l).some((a) => Math.abs(a.sc - s) < 22);
    let s = Math.max(10, Math.min(l.length - 10, q.s));
    if (bad(s)) {
      const opts = approaches(l).flatMap((a) => [a.sc - 22.5, a.sc + 22.5]).concat([10, l.length - 10]).filter((t) => !bad(t));
      if (!opts.length) continue;
      s = opts.reduce((b, t) => (Math.abs(t - q.s) < Math.abs(b - q.s) ? t : b));
    }
    const p = lanePoint(l, s), d = Math.hypot(p.x - x, p.y - z);
    if (d > maxD + l.width) continue;
    const cur = bySeg.get(l.seg);
    if (!cur || l.idx > cur.lane.idx || (l.idx === cur.lane.idx && d < cur.d)) bySeg.set(l.seg, { lane: l, s, d });
  }
  return [...bySeg.values()].sort((a, b) => a.d - b.d).slice(0, 2);
}

export function planRoute(from: { lane: Lane; s: number }, to: { x: number; z: number; name?: string }): Route | null {
  let dests = destCandidates(to.x, to.z);
  for (const r of [70, 140, 260]) if (!dests.length) dests = destCandidates(to.x, to.z, r);   // place inside a block: nearest road
  if (!dests.length) return null;
  const destOn = new Map(dests.map((d) => [d.lane, d.s]));
  const key = (n: Node) => `${n.lane.id}@${n.s.toFixed(1)}`;
  const dist = new Map<string, number>(), prev = new Map<string, Edge>(), nodes = new Map<string, Node>();
  const heap: [number, string][] = [];
  const push = (n: Node, c: number, e: Edge | null) => {
    const k = key(n);
    if (c >= (dist.get(k) ?? Infinity)) return;
    dist.set(k, c); nodes.set(k, n); if (e) prev.set(k, e); else prev.delete(k);
    heap.push([c, k]); let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
  };
  const pop = (): [number, string] => {
    const top = heap[0], last = heap.pop()!;
    if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } }
    return top;
  };
  const start: Node = { lane: from.lane, s: from.s, kind: "start" };
  push(start, 0, null);
  let goal: string | null = null;
  let guard = 0;
  while (heap.length && guard++ < 200000) {
    const [c, k] = pop();
    if (c > (dist.get(k) ?? Infinity)) continue;
    const n = nodes.get(k)!;
    const l = n.lane;
    if ((n as Node & { dest?: boolean }).dest) { goal = k; break; }
    const v = speed(l);
    // along the lane to every point of interest ahead (junction path starts, destination, lane end)
    const passPenalty = (s0: number, s1: number) => approaches(l).filter((a) => a.s > s0 && a.s <= s1 && a.control !== "roundabout")
      .reduce((p, a) => p + DELAY[a.control] * 0.6, 0);
    for (const cn of connectorsFrom(l)) {
      if (cn.sFrom < n.s - 0.01) continue;
      const cost = c + (cn.sFrom - n.s) / v + passPenalty(n.s, cn.sFrom - 0.5);
      const ap = approaches(l).find((a) => a.jn === cn.jn);
      const cc = cost + cn.length / 5.5 + 4 + (ap ? DELAY[ap.control] : 0) + (cn.turn === "right" ? 3 : cn.turn === "left" ? 1 : 0);   // slow-down + re-acceleration
      push({ lane: cn.to, s: cn.sTo, kind: "arr" }, cc, { type: "conn", from: n, to: { lane: cn.to, s: cn.sTo, kind: "arr" }, conn: cn });
    }
    const ds = destOn.get(l);
    if (ds !== undefined && ds > n.s + 0.5) {
      const dn = { lane: l, s: ds, kind: "arr" as const, dest: true };
      push(dn, c + (ds - n.s) / v + passPenalty(n.s, ds), { type: "along", from: n, to: dn });
    }
    if (l.next) push({ lane: l.next, s: 0, kind: "arr" }, c + (l.length - n.s) / v + passPenalty(n.s, l.length), { type: "next", from: n, to: { lane: l.next, s: 0, kind: "arr" } });
    // lane change to a parallel lane (only right after arriving / starting, so chains stay short)
    if (n.kind !== "lc") for (const o of lanes) {
      if (o === l || o.seg !== l.seg || Math.abs(o.idx - l.idx) !== 1 || n.s + LC + 5 > o.length) continue;
      if (approaches(l).some((a) => a.sc > n.s && a.sc < n.s + LC + 8)) continue;   // no lane change across a junction
      const to2: Node = { lane: o, s: n.s + LC, kind: "lc" };
      push(to2, c + LC / v + LC_COST, { type: "lc", from: n, to: to2 });
    }
  }
  if (!goal) return null;
  // walk back
  const edges: Edge[] = [];
  for (let k = goal; prev.has(k);) { const e = prev.get(k)!; edges.unshift(e); k = key(e.from); }
  const destNode = nodes.get(goal)!;
  return assemble(from, edges, destNode, dist.get(goal)!, to.name ?? "Dropped pin");
}

function assemble(from: { lane: Lane; s: number }, edges: Edge[], dn: Node, cost: number, name: string): Route {
  const legs: Leg[] = [];
  const pts: THREE.Vector2[] = [];
  const addPt = (x: number, z: number) => { const p = pts[pts.length - 1]; if (!p || Math.hypot(p.x - x, p.y - z) > 0.4) pts.push(new THREE.Vector2(x, z)); };
  const lanePts = (l: Lane, s0: number, s1: number) => { for (let s = s0; s < s1; s += 4) { const p = lanePoint(l, s); addPt(p.x, p.y); } const p = lanePoint(l, s1); addPt(p.x, p.y); };
  const man: Maneuver[] = [];
  const len = () => { let t = 0; for (let i = 1; i < pts.length; i++) t += pts[i].distanceTo(pts[i - 1]); return t; };
  let cur = from.lane, s = from.s;
  { const p = lanePoint(cur, s); man.push({ kind: "depart", at: 0, text: `Head along ${cur.rd.name}`, road: cur.rd.name, x: p.x, z: p.y }); }
  for (const e of edges) {
    if (e.type === "along") { lanePts(cur, s, e.to.s); s = e.to.s; }
    else if (e.type === "lc") {
      lanePts(cur, s, e.from.s);
      cur = e.to.lane; s = e.to.s;
    } else if (e.type === "next") {
      lanePts(cur, s, cur.length);
      legs.push({ seg: cur.seg, lane: cur.id, s_end: cur.length, exit: { next: true } });
      cur = e.to.lane; s = 0;
    } else if (e.type === "conn") {
      const cn = e.conn!;
      lanePts(cur, s, cn.sFrom);
      legs.push({ seg: cur.seg, lane: cn.from.id, s_end: cn.sFrom, exit: { conn: cn.id } });
      const at = len(), p0 = cn.pts[0];
      const onto = cn.to.rd.name;
      if (cn.jn.type === "roundabout") {
        const exitNo = cn.turn === "left" ? 1 : cn.turn === "straight" ? 2 : 3;
        man.push({ kind: "roundabout", at, exitNo, text: `At ${cn.jn.name}, take the ${["", "1st", "2nd", "3rd"][exitNo]} exit onto ${onto}`, road: onto, x: p0.x, z: p0.y });
      } else man.push({ kind: cn.turn === "left" ? "left" : "right", at, text: `Turn ${cn.turn} onto ${onto}`, road: onto, x: p0.x, z: p0.y });
      for (const q of cn.pts) addPt(q.x, q.y);
      cur = cn.to; s = cn.sTo;
    }
  }
  // the lane change edges move to the parallel lane: the last lane of each leg is the one recorded in legs
  legs.push({ seg: cur.seg, lane: cur.id, s_end: dn.s, exit: { dest: true } });
  const dp = lanePoint(dn.lane, dn.s);
  const length = len();
  man.push({ kind: "arrive", at: length, text: `Arrive at ${name}`, road: dn.lane.rd.name, x: dp.x, z: dp.y });
  const cum = [0]; for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + pts[i].distanceTo(pts[i - 1]));
  return { id: `r${++seq.n}-${Date.now() % 100000}`, legs, pts, cum, length, eta_s: cost, maneuvers: man, dest: { lane: dn.lane, s: dn.s, x: dp.x, z: dp.y, name } };
}

/** where the car is on the lane graph (lane matching its heading) */
export function locateOnGraph(x: number, z: number, h: number, strict = false): { lane: Lane; s: number } | null {
  let best: { lane: Lane; s: number } | null = null, bd = 1e9;
  for (const l of allLanes) {
    const q = laneLocal(l, x, z);
    if (q.s < -1 || q.s > l.length + 1) continue;
    const herr = Math.abs(Math.atan2(Math.sin(h - laneHeading(l, Math.max(0, Math.min(l.length, q.s)))), Math.cos(h - laneHeading(l, Math.max(0, Math.min(l.length, q.s))))));
    if (herr > (strict ? 0.35 : 1.0)) continue;
    if (strict && Math.abs(q.offLeft) > l.width / 2 + 0.6) continue;      // reroute only from a clean lane position (not mid-junction / mid-manoeuvre)
    const d = Math.abs(q.offLeft) + herr * 2;
    if (Math.abs(q.offLeft) < l.width / 2 + 2.5 && d < bd) { bd = d; best = { lane: l, s: Math.max(0, Math.min(l.length - 0.5, q.s)) }; }
  }
  return best;
}

/** distance of a point from the route polyline and the route distance at the closest point */
export function routeProgress(r: Route, x: number, z: number, hint = 0): { off: number; at: number; k: number } {
  let best = { off: 1e9, at: 0, k: 0 };
  const k0 = Math.max(0, hint - 40), k1 = Math.min(r.pts.length - 1, hint + 200);
  for (let i = k0; i < k1; i++) {
    const a = r.pts[i], b = r.pts[i + 1], dx = b.x - a.x, dz = b.y - a.y, L2 = dx * dx + dz * dz || 1;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.y) * dz) / L2));
    const px = a.x + dx * t, pz = a.y + dz * t, d = Math.hypot(x - px, z - pz);
    if (d < best.off) best = { off: d, at: r.cum[i] + Math.sqrt(L2) * t, k: i };
  }
  return best;
}
