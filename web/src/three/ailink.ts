// Link to the existing AI stack (FastAPI /ws/three): sends one sensor packet per AI camera frame (JPEG of the
// exact frame + LiDAR scan + ego pose taken at the same instant) and receives the perception / fusion /
// decision result for it. Also draws:
//  - the AI camera window: the exact frame that was analysed with the model's original predictions;
//  - the driving-view overlay: fused objects anchored in 3D at the capture pose and re-projected every
//    rendered frame (ego motion compensated, object motion extrapolated from the fusion track velocity),
//    plus the planned / predicted path. Overlays are 2D canvas only and never reach the AI camera.
import * as THREE from "three";
import { AI_W, AI_H, AI_HFOV, AI_VFOV } from "./sensors";

export interface Pose { x: number; z: number; h: number; v: number; steer: number }
export interface AIObject { id: string; source: string; category: string; class: string | null; confidence: number | null; track_id: number | null;
  bbox: number[] | null; x: number | null; y: number | null; range_m: number | null; zone: string; ttc_s: number | null; closing_mps: number | null;
  rel_vx: number | null; rel_vy: number | null; speed_mps: number | null; extent_m: number | null; cut_in: boolean; unconfirmed?: boolean }
export interface AIAlert { code: string; level: "critical" | "warning" | "info"; text: string }
export interface AIReply {
  type: "ai"; seq: number; det_seq: number | null; perception_age_s: number | null; raw: { class: string; confidence: number; track_id: number | null; bbox: number[] }[];
  lane_ok: boolean; can_engage: boolean; action: { steer: number; throttleBrake: number; gear?: "P" | "R" | "N" | "D" } | null; manual_aeb: boolean;
  recovery?: { active: boolean; state: string; reason: string; target_lane?: string | null };
  rear?: { clear_m: number | null; brake: boolean; warn: boolean };
  objects: AIObject[]; lead_id: string | null; alerts: AIAlert[]; decision: Record<string, unknown> | null;
  signal: { active: boolean; state: string | null; frame_state?: string; decision: string; reason?: string; distance_m?: number; heads?: { bbox: number[]; state: string }[] } | null;
  lane: Record<string, unknown> | null; path: number[][]; set_kmh: number; model: string;
  turn?: { state: string; direction: string | null; reason: string; yielding: boolean; junction: number[] | null };
  nav?: import("./nav/nav").BackendNav | null;
  controlled_stop?: boolean; recording?: { active: boolean; id?: string; elapsed_s?: number };
  perception: { fps: number; inference_ms: number | null; end_to_end_ms: number | null; device: string | null } | null;
  timing_ms: Record<string, number>;
}
interface FrameRec { seq: number; t: number; pose: Pose; camWorld: THREE.Matrix4; bitmap: ImageBitmap | null; sentWall: number }

const ROAD = new Set(["car", "truck", "bus", "train", "motorcycle", "bicycle", "person", "traffic light", "stop sign"]);
const TAN_H = Math.tan((AI_HFOV / 2) * Math.PI / 180), TAN_V = Math.tan((AI_VFOV / 2) * Math.PI / 180), CAM_FWD = 0.45;
const ZONE_COL: Record<string, string> = { IN_PATH: "#ff8a3d", EGO_LANE: "#ffd23d", ADJACENT_LEFT: "#3dd6f5", ADJACENT_RIGHT: "#3dd6f5", OTHER: "#8fe3a1" };
export const SIG_COL: Record<string, string> = { red: "#ff3b30", yellow: "#ffc400", green: "#30d158", unknown: "#9aa4ae" };

export class AILink {
  ws: WebSocket | null = null;
  state: "off" | "connecting" | "loading" | "ready" | "error" | "closed" = "off";
  info: Record<string, unknown> = {};
  error = "";
  latest: AIReply | null = null; latestWall = 0;
  private recs = new Map<number, FrameRec>();
  private inflight: number | null = null; private inflightWall = 0;
  rtt: number[] = []; sent = 0; recv = 0; dropped = 0;
  onReply: ((r: AIReply, rec: FrameRec | undefined) => void) | null = null;
  onMessage: ((m: Record<string, unknown>) => void) | null = null;     // relayed commands, recording status

  constructor(private url: string, private hello: () => Record<string, unknown>) {}

  connect() {
    this.state = "connecting";
    const ws = new WebSocket(this.url); this.ws = ws; ws.binaryType = "arraybuffer";
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", ...this.hello() }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data as string);
      if (m.type === "status") { this.state = m.state === "ready" ? "ready" : m.state === "error" ? "error" : "loading"; this.info = m; if (m.state === "error") this.error = m.text; return; }
      if (m.type === "error") { this.error = m.text; this.inflight = null; return; }
      if (m.type !== "ai") { this.onMessage?.(m); return; }
      const r = m as AIReply, rec = this.recs.get(r.seq);
      if (rec) { this.rtt.push(performance.now() - rec.sentWall); if (this.rtt.length > 100) this.rtt.splice(0, 50); }
      this.inflight = null; this.latest = r; this.latestWall = performance.now(); this.recv++;
      this.onReply?.(r, this.recs.get(r.det_seq ?? -1));
    };
    ws.onclose = () => { if (this.state !== "error") this.state = "closed"; this.ws = null; setTimeout(() => this.connect(), 3000); };
    ws.onerror = () => { this.error = "AI backend not reachable"; };
  }

  get ready() { return this.state === "ready" && !!this.ws && this.ws.readyState === 1; }
  /** age of the newest reply (ms of wall time) */
  age() { return this.latestWall ? performance.now() - this.latestWall : Infinity; }

  /** send one sensor packet; at most one in flight (the backend processes frames in order, newest wins) */
  send(meta: Record<string, unknown> & { seq: number; t: number; pose: Pose }, jpeg: ArrayBuffer, camWorld: THREE.Matrix4, bitmap: ImageBitmap | null) {
    if (!this.ready) { bitmap?.close(); return false; }
    if (this.inflight !== null && performance.now() - this.inflightWall < 400) { this.dropped++; bitmap?.close(); return false; }
    const js = new TextEncoder().encode(JSON.stringify(meta));
    const buf = new Uint8Array(4 + js.length + jpeg.byteLength);
    new DataView(buf.buffer).setUint32(0, js.length, true); buf.set(js, 4); buf.set(new Uint8Array(jpeg), 4 + js.length);
    this.ws!.send(buf);
    this.inflight = meta.seq; this.inflightWall = performance.now(); this.sent++;
    this.recs.set(meta.seq, { seq: meta.seq, t: meta.t, pose: { ...meta.pose }, camWorld: camWorld.clone(), bitmap, sentWall: performance.now() });
    for (const k of [...this.recs.keys()]) if (k < meta.seq - 8) { this.recs.get(k)!.bitmap?.close(); this.recs.delete(k); }
    return true;
  }
  sendText(obj: Record<string, unknown>) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  reset() { if (this.ready) this.ws!.send(JSON.stringify({ type: "reset" })); this.latest = null; this.latestWall = 0; }
  rec(seq: number | null | undefined) { return seq == null ? undefined : this.recs.get(seq); }
}

// ------------------------------------------------------------------ AI camera window (exact frame + raw predictions)
export function drawAIWindow(ctx: CanvasRenderingContext2D, r: AIReply, rec: FrameRec | undefined) {
  if (!rec?.bitmap) return;
  ctx.drawImage(rec.bitmap, 0, 0, AI_W, AI_H);
  ctx.textBaseline = "bottom"; ctx.font = "600 17px Inter, sans-serif";
  for (const d of r.raw) {
    const [x1, y1, x2, y2] = d.bbox, road = ROAD.has(d.class);
    const col = d.class === "traffic light" ? "#e8ecf1" : road ? "#3dd6f5" : "rgba(200,200,200,.65)";
    ctx.strokeStyle = col; ctx.lineWidth = road ? 3 : 1.5; ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    const label = `${d.class} ${d.confidence.toFixed(2)}${d.track_id != null ? " #" + d.track_id : ""}`;
    const w = ctx.measureText(label).width + 8;
    ctx.fillStyle = road ? "rgba(6,30,38,.82)" : "rgba(30,30,30,.6)"; ctx.fillRect(x1, y1 - 21, w, 21);
    ctx.fillStyle = col; ctx.fillText(label, x1 + 4, y1 - 2);
  }
  for (const hd of r.signal?.heads ?? []) {               // boxes the signal planner used + classified state
    const [x1, y1, x2, y2] = hd.bbox; ctx.strokeStyle = SIG_COL[hd.state] ?? "#fff"; ctx.lineWidth = 4;
    ctx.strokeRect(x1 - 4, y1 - 4, x2 - x1 + 8, y2 - y1 + 8);
  }
  ctx.fillStyle = "rgba(6,10,14,.75)"; ctx.fillRect(0, AI_H - 30, AI_W, 30);
  ctx.fillStyle = "#3dd6f5"; ctx.font = "600 16px Inter, sans-serif"; ctx.textBaseline = "middle";
  const p = r.perception;
  ctx.fillText(`frame #${r.det_seq}  ·  ${r.raw.length} raw predictions  ·  ${r.model === "best" ? "best.pt" : "YOLO26s COCO"} + ByteTrack  ·  ${p?.inference_ms ?? "-"} ms  ·  ${p?.fps ?? "-"} FPS`, 10, AI_H - 15);
}

// ------------------------------------------------------------------ driving-view overlay (synchronised)
const _v = new THREE.Vector3(), _w = new THREE.Vector3();
function toScreen(p: THREE.Vector3, cam: THREE.Camera, W: number, H: number): [number, number] | null {
  _w.copy(p).project(cam); if (_w.z > 1 || _w.z < -1) return null;
  return [((_w.x + 1) / 2) * W, ((1 - _w.y) / 2) * H];
}
/** ego frame (x fwd, y left) at a pose -> three world */
export function egoToWorld(pose: Pose, x: number, y: number, h = 0) {
  return new THREE.Vector3(pose.x + x * Math.cos(pose.h) - y * Math.sin(pose.h), h, pose.z - (x * Math.sin(pose.h) + y * Math.cos(pose.h)));
}

export function drawOverlay(ctx: CanvasRenderingContext2D, cam: THREE.PerspectiveCamera, r: AIReply | null, rec: FrameRec | undefined,
  nowT: number, opts: { autopilot: boolean; stale: boolean }) {
  const W = ctx.canvas.width, H = ctx.canvas.height;
  ctx.clearRect(0, 0, W, H);
  if (!r || !rec) return;
  cam.updateMatrixWorld();
  // planned (autopilot) / predicted (manual) path as a ground ribbon
  if (r.path?.length > 1) {
    const half = 1.25, L: [number, number][] = [], R: [number, number][] = [];
    for (let i = 0; i < r.path.length - 1; i++) {
      const [x, y] = r.path[i], [x2, y2] = r.path[i + 1];
      if (x < 2) continue;
      const dx = x2 - x, dy = y2 - y, n = Math.hypot(dx, dy) || 1, nx = -dy / n, ny = dx / n;
      const a = toScreen(egoToWorld(rec.pose, x + nx * half, y + ny * half, 0.02), cam, W, H), b = toScreen(egoToWorld(rec.pose, x - nx * half, y - ny * half, 0.02), cam, W, H);
      if (a && b) { L.push(a); R.push(b); }
    }
    if (L.length > 1) {
      ctx.beginPath(); L.forEach(([u, v], i) => (i ? ctx.lineTo(u, v) : ctx.moveTo(u, v))); [...R].reverse().forEach(([u, v]) => ctx.lineTo(u, v)); ctx.closePath();
      ctx.fillStyle = opts.autopilot ? "rgba(61,214,245,.16)" : "rgba(232,236,241,.09)"; ctx.fill();
      ctx.strokeStyle = opts.autopilot ? "rgba(61,214,245,.7)" : "rgba(232,236,241,.35)"; ctx.lineWidth = 2;
      for (const side of [L, R]) { ctx.beginPath(); side.forEach(([u, v], i) => (i ? ctx.lineTo(u, v) : ctx.moveTo(u, v))); ctx.stroke(); }
    }
  }
  const dt = Math.max(0, Math.min(0.25, nowT - rec.t));
  const fwd = [Math.cos(rec.pose.h), -Math.sin(rec.pose.h)], left = [-Math.sin(rec.pose.h), -Math.cos(rec.pose.h)];
  ctx.font = "600 13px Inter, sans-serif"; ctx.textBaseline = "bottom";
  for (const o of r.objects) {
    if (o.x == null || o.y == null || o.x < 1 || o.category === "TRAFFIC_CONTROL") continue;
    // object displacement since capture (fusion track velocity; ego-frame axes at capture)
    let mx = 0, mz = 0;
    if (o.rel_vx != null && o.rel_vy != null) {
      const vx = o.rel_vx + rec.pose.v, vy = o.rel_vy;
      mx = (vx * fwd[0] + vy * left[0]) * dt; mz = (vx * fwd[1] + vy * left[1]) * dt;
    }
    let rect: number[] | null = null;
    if (o.bbox) {
      const d = Math.max(o.x - CAM_FWD, 1.0); const pts: [number, number][] = [];
      for (const [u, v] of [[o.bbox[0], o.bbox[1]], [o.bbox[2], o.bbox[1]], [o.bbox[0], o.bbox[3]], [o.bbox[2], o.bbox[3]]]) {
        const nx = (u / AI_W) * 2 - 1, ny = 1 - (v / AI_H) * 2;
        _v.set(nx * TAN_H * d, ny * TAN_V * d, -d).applyMatrix4(rec.camWorld); _v.x += mx; _v.z += mz;
        const s = toScreen(_v, cam, W, H); if (s) pts.push(s);
      }
      if (pts.length === 4) rect = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
    } else {
      const g = egoToWorld(rec.pose, o.x, o.y, 0); g.x += mx; g.z += mz;
      const top = g.clone(); top.y = 1.2;
      const a = toScreen(g, cam, W, H), b = toScreen(top, cam, W, H);
      if (a && b) { const hh = Math.max(a[1] - b[1], 8), ww = hh * 0.9; rect = [a[0] - ww / 2, b[1], a[0] + ww / 2, a[1]]; }
    }
    if (!rect || rect[2] < 0 || rect[0] > W || rect[3] < 0 || rect[1] > H || rect[2] - rect[0] > W * 0.9) continue;
    const lead = o.id === r.lead_id, danger = o.zone === "IN_PATH" && o.ttc_s != null && o.ttc_s < 2.5;
    const col = danger ? "#ff3b30" : ZONE_COL[o.zone] ?? "#8fe3a1";
    ctx.strokeStyle = col; ctx.lineWidth = lead ? 3.5 : 2; ctx.setLineDash(o.source === "lidar" ? [6, 4] : opts.stale || o.unconfirmed ? [3, 3] : []);
    ctx.strokeRect(rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]); ctx.setLineDash([]);
    const what = o.source === "lidar" ? "LiDAR obstacle" : `${o.class} ${o.confidence?.toFixed(2)}${o.track_id != null ? " #" + o.track_id : ""}`;
    const label = `${lead ? "LEAD · " : ""}${what} · ${o.unconfirmed ? "~" : ""}${o.range_m?.toFixed(0)} m${o.unconfirmed ? " (no LiDAR)" : ""}${o.ttc_s != null && o.ttc_s < 6 ? ` · TTC ${o.ttc_s.toFixed(1)} s` : ""}`;
    const w = ctx.measureText(label).width + 8;
    ctx.fillStyle = "rgba(8,11,15,.78)"; ctx.fillRect(rect[0], rect[1] - 19, w, 19); ctx.fillStyle = col; ctx.fillText(label, rect[0] + 4, rect[1] - 3);
  }
}

/** radar: LiDAR points (live) + fused objects of the latest result */
export function drawRadarObjects(ctx: CanvasRenderingContext2D, r: AIReply | null) {
  if (!r) return;
  for (const o of r.objects) {
    if (o.x == null || o.y == null || Math.hypot(o.x, o.y) > 50) continue;
    const u = 100 - o.y * 1.8, v = 100 - o.x * 1.8;
    ctx.strokeStyle = o.id === r.lead_id ? "#ff3b30" : ZONE_COL[o.zone] ?? "#8fe3a1"; ctx.lineWidth = o.id === r.lead_id ? 2.5 : 1.5;
    ctx.strokeRect(u - 4, v - 6, 8, 12);
  }
}
