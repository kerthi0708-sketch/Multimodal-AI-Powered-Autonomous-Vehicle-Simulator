// Vector city map (2D canvas) for the navigation panel and the cockpit centre display: districts, parks,
// water, roads drawn at their real width, roundabouts, ring corners, road / district names, junction
// controls, and the route overlay (travelled part dimmed), destination pin and the ego arrow.
import { ROAD_DEFS, DISTRICTS, halfWidth, JUNCTION_DEFS, PLACES, type RoadDef, type Style } from "../city/layout";
import { roadPieces, ringCorners, RB, EXT, CURVE_R, CURVE_CZ, junctions } from "../city/network";
import type { Route } from "./route";

export interface View { cx: number; cz: number; scale: number; rot: number }   // px per metre; rot = map rotation (rad)
export interface MapOpts {
  route?: Route | null; at?: number; ego?: { x: number; z: number; h: number } | null; dest?: { x: number; z: number } | null;
  hover?: { x: number; z: number } | null; labels?: boolean; compact?: boolean;
}
const FILL: Record<Style, string> = {
  downtown: "#262c35", bazaar: "#2a2a2c", civic: "#232b2a", station: "#272a31", techpark: "#212b27", industrial: "#25272a",
  apartments: "#222927", suburban: "#212826", market: "#2a2928", park: "#1f3326",
};
const ROAD: Record<RoadDef["cls"], string> = { highway: "#6a7889", arterial: "#56616e", collector: "#4a535e", residential: "#424a54" };

export function worldToScreen(v: View, W: number, H: number, x: number, z: number): [number, number] {
  const dx = (x - v.cx) * v.scale, dz = (z - v.cz) * v.scale, c = Math.cos(v.rot), s = Math.sin(v.rot);
  return [W / 2 + dx * c - dz * s, H / 2 + dx * s + dz * c];
}
export function screenToWorld(v: View, W: number, H: number, px: number, py: number): { x: number; z: number } {
  const dx = px - W / 2, dy = py - H / 2, c = Math.cos(-v.rot), s = Math.sin(-v.rot);
  return { x: v.cx + (dx * c - dy * s) / v.scale, z: v.cz + (dx * s + dy * c) / v.scale };
}

export function drawMap(x: CanvasRenderingContext2D, W: number, H: number, v: View, o: MapOpts = {}) {
  x.save();
  x.fillStyle = "#1a1f25"; x.fillRect(0, 0, W, H);
  x.translate(W / 2, H / 2); x.rotate(v.rot); x.scale(v.scale, v.scale); x.translate(-v.cx, -v.cz);
  const px = 1 / v.scale;                                          // one screen pixel in metres
  // districts and natural areas
  for (let i = DISTRICTS.length - 1; i >= 0; i--) { const d = DISTRICTS[i]; x.fillStyle = FILL[d.style]; x.fillRect(d.x0, d.z0, d.x1 - d.x0, d.z1 - d.z0); }
  const lake = PLACES.find((p) => p.name === "Banyan Lake");
  if (lake) { x.fillStyle = "#1d3b55"; x.beginPath(); x.ellipse(lake.x, lake.z, 95, 60, 0, 0, Math.PI * 2); x.fill(); }
  // roads: casing, then fill
  for (const pass of [0, 1]) {
    for (const r of ROAD_DEFS) {
      const H2 = halfWidth(r) + (pass === 0 ? 1.2 * Math.max(1, px) : 0);
      x.fillStyle = pass === 0 ? "#12161b" : ROAD[r.cls];
      for (const [p0, p1] of roadPieces.get(r.id) ?? [[r.a0, r.a1]]) {
        const e0 = p0, e1 = p1;
        if (r.axis === 0) x.fillRect(e0, r.c - H2, e1 - e0, 2 * H2); else x.fillRect(r.c - H2, e0, 2 * H2, e1 - e0);
      }
    }
    x.strokeStyle = pass === 0 ? "#12161b" : ROAD.arterial;
    for (const c of ringCorners) {
      x.lineWidth = 2 * c.H + (pass === 0 ? 2.4 * Math.max(1, px) : 0);
      const a0 = c.qx > 0 ? 0 : Math.PI, a1 = c.qz > 0 ? Math.PI / 2 : -Math.PI / 2;
      // quarter arc from the NS road (angle a0) to the EW road (angle a1), the short way
      x.beginPath(); x.arc(c.cx, c.cz, 45, a0, a1, wrapCcw(a0, a1)); x.stroke();
    }
    x.lineWidth = 15 + (pass === 0 ? 2.4 * Math.max(1, px) : 0);
    for (const sx of [1, -1]) { x.beginPath(); x.arc(sx * EXT, CURVE_CZ, CURVE_R, -Math.PI / 2, Math.PI / 2, sx < 0); x.stroke(); }
    for (const j of junctions) if (j.type === "roundabout") {
      x.lineWidth = RB.width + 2 + (pass === 0 ? 2.4 * Math.max(1, px) : 0);
      x.beginPath(); x.arc(j.x, j.z, RB.ring, 0, Math.PI * 2); x.stroke();
    }
  }
  for (const j of junctions) if (j.type === "roundabout") { x.fillStyle = "#2b4a33"; x.beginPath(); x.arc(j.x, j.z, RB.island, 0, Math.PI * 2); x.fill(); }
  // highway median line
  x.strokeStyle = "rgba(240,200,80,.35)"; x.lineWidth = Math.max(0.6, px);
  for (const r of ROAD_DEFS) if (r.median > 0) for (const [p0, p1] of roadPieces.get(r.id) ?? []) {
    x.beginPath(); if (r.axis === 0) { x.moveTo(p0, r.c); x.lineTo(p1, r.c); } else { x.moveTo(r.c, p0); x.lineTo(r.c, p1); } x.stroke();
  }
  // junction controls (zoomed in)
  if (v.scale > 0.9) for (const j of JUNCTION_DEFS) {
    if (j.type === "signal") { x.fillStyle = "#f5b83d"; x.beginPath(); x.arc(j.x, j.z, 3.2 * Math.max(1, px * 1.6), 0, Math.PI * 2); x.fill(); }
    else if (j.type === "stop" && v.scale > 1.4) { x.fillStyle = "#d8443a"; x.beginPath(); x.arc(j.x, j.z, 2 * Math.max(1, px * 1.4), 0, Math.PI * 2); x.fill(); }
  }
  // route
  const r = o.route;
  if (r && r.pts.length > 1) {
    const at = o.at ?? 0;
    x.lineJoin = "round"; x.lineCap = "round";
    const line = (from: number, to: number) => {
      x.beginPath(); let started = false;
      for (let i = 0; i < r.pts.length; i++) {
        if (r.cum[i] < from && i + 1 < r.pts.length && r.cum[i + 1] < from) continue;
        if (r.cum[i] > to) break;
        const p = r.pts[i]; if (!started) { x.moveTo(p.x, p.y); started = true; } else x.lineTo(p.x, p.y);
      }
      x.stroke();
    };
    x.strokeStyle = "rgba(10,40,90,.9)"; x.lineWidth = Math.max(7, 9 * px); line(at, 1e9);
    x.strokeStyle = "#3e8bff"; x.lineWidth = Math.max(4.5, 5.5 * px); line(at, 1e9);
    x.strokeStyle = "rgba(120,140,170,.45)"; x.lineWidth = Math.max(3, 4 * px); line(0, at);
    for (const m of r.maneuvers) if (m.kind !== "depart" && m.kind !== "arrive" && m.at > at) {
      x.fillStyle = "#fff"; x.beginPath(); x.arc(m.x, m.z, Math.max(2.2, 3.2 * px), 0, Math.PI * 2); x.fill();
      x.fillStyle = "#3e8bff"; x.beginPath(); x.arc(m.x, m.z, Math.max(1.3, 2 * px), 0, Math.PI * 2); x.fill();
    }
  }
  x.restore();
  // labels (screen space so text stays upright and crisp)
  if (o.labels !== false) labels(x, W, H, v, o.compact ?? false);
  // destination pin
  if (o.dest) pin(x, ...worldToScreen(v, W, H, o.dest.x, o.dest.z), "#e8413c");
  if (o.hover) pin(x, ...worldToScreen(v, W, H, o.hover.x, o.hover.z), "rgba(232,65,60,.55)");
  if (o.ego) {
    const [sx, sy] = worldToScreen(v, W, H, o.ego.x, o.ego.z), a = -o.ego.h + v.rot;       // heading h: CCW from +x, z down
    x.save(); x.translate(sx, sy); x.rotate(a);
    x.fillStyle = "rgba(62,139,255,.22)"; x.beginPath(); x.arc(0, 0, 16, 0, Math.PI * 2); x.fill();
    x.fillStyle = "#fff"; x.strokeStyle = "#1d6fe8"; x.lineWidth = 2.5;
    x.beginPath(); x.moveTo(11, 0); x.lineTo(-8, 7.5); x.lineTo(-4, 0); x.lineTo(-8, -7.5); x.closePath(); x.fill(); x.stroke();
    x.restore();
  }
}
function wrapCcw(a0: number, a1: number) {
  let d = a1 - a0; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
  return d < 0;                                                    // canvas arc: anticlockwise flag for the short way
}
function pin(x: CanvasRenderingContext2D, sx: number, sy: number, col: string) {
  x.save(); x.translate(sx, sy);
  x.fillStyle = "rgba(0,0,0,.35)"; x.beginPath(); x.ellipse(0, 1, 6, 2.5, 0, 0, Math.PI * 2); x.fill();
  x.fillStyle = col; x.beginPath(); x.moveTo(0, 0); x.bezierCurveTo(-3, -8, -11, -12, -11, -21); x.arc(0, -21, 11, Math.PI, 0); x.bezierCurveTo(11, -12, 3, -8, 0, 0); x.fill();
  x.fillStyle = "#fff"; x.beginPath(); x.arc(0, -21, 4.2, 0, Math.PI * 2); x.fill();
  x.restore();
}
function labels(x: CanvasRenderingContext2D, W: number, H: number, v: View, compact: boolean) {
  x.save(); x.textAlign = "center"; x.textBaseline = "middle";
  const inView = (sx: number, sy: number) => sx > -40 && sx < W + 40 && sy > -20 && sy < H + 20;
  if (v.scale < 0.9) {                                              // district names when zoomed out
    x.font = `600 ${compact ? 10 : 12}px Inter, system-ui, sans-serif`; x.fillStyle = "rgba(210,220,232,.75)";
    const seen = new Set<string>();
    for (const d of DISTRICTS) {
      if (seen.has(d.name)) continue; seen.add(d.name);
      const [sx, sy] = worldToScreen(v, W, H, (d.x0 + d.x1) / 2, (d.z0 + d.z1) / 2);
      if (inView(sx, sy)) letterSpaced(x, d.name.toUpperCase(), sx, sy, 1.2);
    }
  }
  if (v.scale > 0.35) {                                             // road names along the roads
    x.font = `500 ${compact ? 10 : 11}px Inter, system-ui, sans-serif`;
    const spacing = Math.max(220, 300 / v.scale);
    for (const r of ROAD_DEFS) {
      const len = r.a1 - r.a0, n = Math.max(1, Math.floor(len / spacing));
      for (let k = 0; k < n; k++) {
        const a = r.a0 + (len * (k + 0.5)) / n;
        const [sx, sy] = r.axis === 0 ? worldToScreen(v, W, H, a, r.c) : worldToScreen(v, W, H, r.c, a);
        if (!inView(sx, sy)) continue;
        let ang = (r.axis === 0 ? 0 : Math.PI / 2) + v.rot; ang = Math.atan2(Math.sin(ang), Math.cos(ang));
        if (ang > Math.PI / 2) ang -= Math.PI; if (ang < -Math.PI / 2) ang += Math.PI;
        x.save(); x.translate(sx, sy); x.rotate(ang);
        x.lineWidth = 3; x.strokeStyle = "rgba(18,22,27,.9)"; x.strokeText(r.name, 0, 0);
        x.fillStyle = "rgba(230,236,243,.92)"; x.fillText(r.name, 0, 0);
        x.restore();
      }
    }
  }
  x.restore();
}
function letterSpaced(x: CanvasRenderingContext2D, t: string, sx: number, sy: number, sp: number) {
  const w = x.measureText(t).width + sp * (t.length - 1); let cx = sx - w / 2;
  x.textAlign = "left";
  for (const ch of t) { x.fillText(ch, cx, sy); cx += x.measureText(ch).width + sp; }
  x.textAlign = "center";
}
