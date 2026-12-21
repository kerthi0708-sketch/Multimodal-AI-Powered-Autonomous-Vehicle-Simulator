// Navigation state: destination, active route, progress, off-route detection / rerouting and arrival.
// The planned route goes to the backend with every sensor packet while the autopilot is engaged
// (cmd.route = {id, legs}); the backend route follower drives it and reports its state back (reply.nav).
import { create } from "zustand";
import { PLACES, DISTRICTS, ROAD_DEFS, districtAt } from "../city/layout";
import { planRoute, locateOnGraph, routeProgress, type Route } from "./route";

export interface BackendNav { state: string; reason: string; yielding: boolean; yield_reason: string | null; route_id: string | null;
  leg: number; legs: number; dest_m: number | null; missed: number }
export interface NavSnap {
  phase: "idle" | "active" | "arrived" | "failed";
  route: Route | null; dest: { x: number; z: number; name: string; area: string } | null;
  at: number; remaining: number; remainingS: number; nextIdx: number; off: number;
  backend: BackendNav | null; msg: string; reroutes: number; expanded: boolean;
}
export const useNav = create<NavSnap>(() => ({ phase: "idle", route: null, dest: null, at: 0, remaining: 0, remainingS: 0, nextIdx: 1, off: 0,
  backend: null, msg: "", reroutes: 0, expanded: false }));

export interface SearchHit { name: string; sub: string; x: number; z: number; kind: "landmark" | "area" | "road" }
/** destination search: landmarks, areas and road names (case-insensitive substring / word prefix) */
export function search(q: string, limit = 8): SearchHit[] {
  const t = q.trim().toLowerCase();
  const all: SearchHit[] = [
    ...PLACES.map((p) => ({ name: p.name, sub: p.kind === "area" ? "Area" : districtAt(p.x, p.z).name, x: p.x, z: p.z, kind: p.kind })),
    ...ROAD_DEFS.map((r) => { const a = (r.a0 + r.a1) / 2, x = r.axis === 0 ? a : r.c, z = r.axis === 0 ? r.c : a;
      return { name: r.name, sub: `Road · ${districtAt(x, z).name}`, x, z, kind: "road" as const }; }),
  ];
  const seen = new Set<string>();
  const uniq = all.filter((h) => !seen.has(h.name + h.sub) && seen.add(h.name + h.sub));
  if (!t) return uniq.filter((h) => h.kind === "landmark").slice(0, limit);
  const score = (h: SearchHit) => {
    const n = h.name.toLowerCase();
    if (n.startsWith(t)) return 0;
    if (n.split(/\s+/).some((w) => w.startsWith(t))) return 1;
    if (n.includes(t)) return 2;
    if (h.sub.toLowerCase().includes(t)) return 3;
    return 9;
  };
  return uniq.map((h) => [score(h), h] as const).filter(([s]) => s < 9).sort((a, b) => a[0] - b[0]).map(([, h]) => h).slice(0, limit);
}
/** name of a map point: nearest road and its area */
export function describePoint(x: number, z: number): { name: string; area: string } {
  let best = ROAD_DEFS[0], bd = 1e9;
  for (const r of ROAD_DEFS) {
    const along = r.axis === 0 ? x : z, across = r.axis === 0 ? z : x;
    const d = Math.abs(across - r.c) + Math.max(0, r.a0 - along, along - r.a1);
    if (d < bd) { bd = d; best = r; }
  }
  const place = PLACES.filter((p) => p.kind === "landmark").find((p) => Math.hypot(p.x - x, p.z - z) < 70);
  return { name: place ? place.name : best.name, area: districtAt(x, z).name };
}

interface Ego { x: number; z: number; h: number; v: number }
const S = useNav;
let lastReroute = -1e9, offT = 0, hint = 0, missedSeen = 0, arrivedCb: (() => void) | null = null;
let driverTurn = false;          // driver asked for a junction turn while navigating: the route is paused, then recalculated

export const nav = {
  onArrive(cb: () => void) { arrivedCb = cb; },
  setDestination(x: number, z: number, name: string | undefined, ego: Ego): string | null {
    const from = locateOnGraph(ego.x, ego.z, ego.h);
    if (!from) { S.setState({ msg: "Vehicle position not on a mapped lane" }); return "the car is not on a mapped lane"; }
    const d = describePoint(x, z);
    const r = planRoute(from, { x, z, name: name ?? d.name });
    if (!r) { S.setState({ phase: "failed", msg: "No route found" }); return "no route to that point"; }
    hint = 0; offT = 0; missedSeen = 0;
    S.setState({ phase: "active", route: r, dest: { x: r.dest.x, z: r.dest.z, name: name ?? d.name, area: districtAt(x, z).name }, at: 0,
      remaining: r.length, remainingS: r.eta_s, nextIdx: 1, off: 0, backend: null, msg: "", reroutes: 0 });
    return null;
  },
  cancel() { driverTurn = false; S.setState({ phase: "idle", route: null, dest: null, at: 0, remaining: 0, remainingS: 0, msg: "", backend: null }); },
  /** route for the sensor packet (autopilot engaged + active route) */
  packetRoute(): { id: string; legs: Route["legs"] } | null {
    const s = S.getState(); return s.phase === "active" && s.route && !driverTurn ? { id: s.route.id, legs: s.route.legs } : null;
  },
  /** driver override: a turn_left / turn_right while navigating is executed by the autopilot, then the route is recalculated */
  beginDriverTurn(): boolean {
    if (S.getState().phase !== "active") return false;
    driverTurn = true; S.setState({ msg: "Driver turn: route will be recalculated" }); return true;
  },
  endDriverTurn(ego: Ego, t: number) {
    if (!driverTurn) return;
    driverTurn = false; lastReroute = -1e9; nav.reroute(ego, "driver turn", t);
  },
  reroute(ego: Ego, why: string, t: number) {
    const s = S.getState();
    if (!s.dest || t - lastReroute < 2.5) return;
    // Recalculate only once the car is settled in a lane, heading along it: never while it is crossing a junction,
    // mid lane change or angled after a recovery. The new route starts a little ahead, so it never asks for an
    // immediate manoeuvre; the backend then changes lanes only into a traffic-free gap.
    const loc = locateOnGraph(ego.x, ego.z, ego.h, true);
    if (!loc) { S.setState({ msg: `Rerouting (${why}): waiting for a clear lane position` }); return; }
    lastReroute = t;
    const from = { lane: loc.lane, s: Math.min(loc.lane.length - 0.5, loc.s + Math.max(4, Math.abs(ego.v) * 1.5)) };
    const r = planRoute(from, { x: s.dest.x, z: s.dest.z, name: s.dest.name });
    if (!r) { S.setState({ msg: "Rerouting failed" }); return; }
    hint = 0; offT = 0; missedSeen = 0;
    S.setState({ route: r, at: 0, remaining: r.length, remainingS: r.eta_s, nextIdx: 1, reroutes: s.reroutes + 1, msg: `Rerouted (${why})`, backend: null });
  },
  backendReply(b: BackendNav | null | undefined) { if (b) S.setState({ backend: b }); },
  /** per frame (or ~10 Hz): progress, off-route detection, arrival */
  tick(ego: Ego, dt: number, t: number, autopilot: boolean) {
    const s = S.getState();
    if (s.phase !== "active" || !s.route || driverTurn) return;
    const r = s.route, p = routeProgress(r, ego.x, ego.z, hint);
    hint = p.k;
    const at = Math.max(s.at, Math.min(p.at, s.at + 60));            // monotonic (no jumps back at overlaps)
    const remaining = Math.max(0, r.length - at);
    let nextIdx = r.maneuvers.findIndex((m) => m.at > at + 2);
    if (nextIdx < 0) nextIdx = r.maneuvers.length - 1;
    // off route: far from the line for a while (wrong turn / manual driving elsewhere)
    offT = p.off > 9 ? offT + dt : 0;
    const b = s.backend;
    const backendOff = autopilot && b && b.route_id === r.id && (b.state === "rerouting" || b.missed > missedSeen);
    if (b && b.route_id === r.id) missedSeen = Math.max(missedSeen, b.missed);
    if (offT > 1.5 || backendOff) { nav.reroute(ego, offT > 1.5 ? "off route" : b?.reason || "lane change not possible", t); return; }
    // arrival: backend stopped at the destination, or (manual) standing near it
    const arrived = (autopilot && b?.route_id === r.id && b.state === "arrived") || (remaining < 14 && Math.abs(ego.v) < 0.6 && p.off < 6);
    if (arrived) {
      S.setState({ phase: "arrived", at: r.length, remaining: 0, remainingS: 0, msg: `Arrived at ${s.dest?.name ?? "destination"}` });
      arrivedCb?.();
      return;
    }
    const remainingS = r.eta_s * (remaining / Math.max(r.length, 1));
    S.setState({ at, remaining, remainingS, nextIdx, off: p.off });
  },
  toggleExpanded(on?: boolean) { S.setState({ expanded: on ?? !S.getState().expanded }); },
};
export { DISTRICTS };
