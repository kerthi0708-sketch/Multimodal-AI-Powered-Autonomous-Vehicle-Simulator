// Live camera viewport: the real MetaDrive frame + AI overlays drawn for exactly that frame.
import { useEffect, useRef } from "react";
import type { SceneObject, State, Zone } from "../protocol";
import { live, useApp } from "../store";

export const ZONE_COLOR: Record<Zone, string> = {
  IN_PATH: "#ff3b3b",
  EGO_LANE: "#ffb020",
  ADJACENT_LEFT: "#3dd6f5",
  ADJACENT_RIGHT: "#3dd6f5",
  OTHER: "#8a94a3",
};

interface Fit { s: number; ox: number; oy: number }

function fitCover(cw: number, ch: number, iw: number, ih: number): Fit {
  const s = Math.max(cw / iw, ch / ih);
  return { s, ox: (cw - iw * s) / 2, oy: (ch - ih * s) / 2 };
}

function poly(ctx: CanvasRenderingContext2D, pts: number[][], f: Fit) {
  pts.forEach(([u, v], i) => (i ? ctx.lineTo(f.ox + u * f.s, f.oy + v * f.s) : ctx.moveTo(f.ox + u * f.s, f.oy + v * f.s)));
}

export function drawOverlay(ctx: CanvasRenderingContext2D, st: State, f: Fit, compact = false) {
  const ov = st.overlay;
  if (!ov || !ov.lanes) return;
  const ap = st.mode === "autopilot";
  ctx.lineJoin = "round";
  ctx.lineCap = "round";

  // --- lanes (simulator map geometry) ---
  for (const lane of ov.lanes) {
    if (lane.left_img.length < 2 || lane.right_img.length < 2) continue;
    if (lane.is_ego) {
      ctx.beginPath();
      poly(ctx, lane.left_img, f);
      poly(ctx, [...lane.right_img].reverse(), f);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, f.oy + 540 * f.s, 0, f.oy + 290 * f.s);
      g.addColorStop(0, "rgba(61,214,245,0.10)");
      g.addColorStop(1, "rgba(61,214,245,0.0)");
      ctx.fillStyle = g;
      ctx.fill();
    }
    ctx.strokeStyle = lane.is_ego ? "rgba(232,236,241,0.55)" : "rgba(232,236,241,0.18)";
    ctx.lineWidth = (lane.is_ego ? 2.2 : 1.2) * (compact ? 0.6 : 1);
    for (const side of [lane.left_img, lane.right_img]) {
      ctx.beginPath();
      poly(ctx, side, f);
      ctx.stroke();
    }
  }

  // --- predicted path corridor ---
  if (ov.corridor_left_img.length > 1 && ov.corridor_right_img.length > 1) {
    ctx.beginPath();
    poly(ctx, ov.corridor_left_img, f);
    poly(ctx, [...ov.corridor_right_img].reverse(), f);
    ctx.closePath();
    ctx.fillStyle = ap ? "rgba(61,214,245,0.20)" : "rgba(255,255,255,0.10)";
    ctx.fill();
    ctx.strokeStyle = ap ? "rgba(61,214,245,0.75)" : "rgba(255,255,255,0.45)";
    ctx.lineWidth = compact ? 1 : 1.6;
    for (const side of [ov.corridor_left_img, ov.corridor_right_img]) {
      ctx.beginPath();
      poly(ctx, side, f);
      ctx.stroke();
    }
  }

  // --- objects ---
  const objs = st.scene?.objects ?? [];
  const lead = st.scene?.lead_id;
  ctx.font = `${compact ? 600 : 600} ${compact ? 9 : 12}px Inter, sans-serif`;
  for (const o of objs) drawObject(ctx, o, f, o.id === lead, ov.objects_img[o.id], compact);
}

function drawObject(ctx: CanvasRenderingContext2D, o: SceneObject, f: Fit, isLead: boolean,
  anchor: number[] | undefined, compact: boolean) {
  const col = ZONE_COLOR[o.zone];
  const hazard = o.zone === "IN_PATH";
  if (o.bbox) {
    const [x1, y1, x2, y2] = o.bbox.map((v, i) => (i % 2 ? f.oy + v * f.s : f.ox + v * f.s));
    const w = x2 - x1, h = y2 - y1, c = Math.max(6, Math.min(w, h) * 0.25);
    ctx.strokeStyle = col;
    ctx.lineWidth = (hazard ? 2.6 : 1.8) * (compact ? 0.6 : 1);
    ctx.beginPath(); // corner brackets
    ctx.moveTo(x1, y1 + c); ctx.lineTo(x1, y1); ctx.lineTo(x1 + c, y1);
    ctx.moveTo(x2 - c, y1); ctx.lineTo(x2, y1); ctx.lineTo(x2, y1 + c);
    ctx.moveTo(x2, y2 - c); ctx.lineTo(x2, y2); ctx.lineTo(x2 - c, y2);
    ctx.moveTo(x1 + c, y2); ctx.lineTo(x1, y2); ctx.lineTo(x1, y2 - c);
    ctx.stroke();
    if (hazard) {
      ctx.fillStyle = "rgba(255,59,59,0.10)";
      ctx.fillRect(x1, y1, w, h);
    }
    if (compact) return;
    const l1 = `${o.class} ${(o.confidence ?? 0).toFixed(2)}${o.track_id != null ? ` #${o.track_id}` : ""}`;
    const parts: string[] = [];
    if (o.range_m != null) parts.push(`${o.range_m.toFixed(0)} m`);
    if (hazard && o.ttc_s != null && o.ttc_s < 10) parts.push(`TTC ${o.ttc_s.toFixed(1)} s`);
    if (o.cut_in) parts.push("CUT-IN");
    if (o.source === "fused") parts.push("cam+LiDAR");
    label(ctx, x1, y1 - 4, [l1, parts.join(" · ")].filter(Boolean), col, isLead);
  } else if (anchor) {
    // LiDAR-only obstacle: diamond on the road at its ground position
    const u = f.ox + anchor[0] * f.s, v = f.oy + anchor[1] * f.s;
    const r = compact ? 4 : 8;
    ctx.beginPath();
    ctx.moveTo(u, v - r); ctx.lineTo(u + r, v); ctx.lineTo(u, v + r); ctx.lineTo(u - r, v); ctx.closePath();
    ctx.fillStyle = col + "55";
    ctx.fill();
    ctx.strokeStyle = col;
    ctx.lineWidth = 2;
    ctx.stroke();
    if (!compact) label(ctx, u - r, v - r - 4, [`LiDAR obstacle${o.range_m != null ? ` · ${o.range_m.toFixed(0)} m` : ""}`], col, isLead);
  }
}

function label(ctx: CanvasRenderingContext2D, x: number, y: number, lines: string[], col: string, lead: boolean) {
  const lh = 15, pad = 5;
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + pad * 2 + (lead ? 44 : 0);
  const h = lines.length * lh + 4;
  const top = Math.max(2, y - h);
  ctx.fillStyle = "rgba(8,10,13,0.78)";
  ctx.fillRect(x, top, w, h);
  ctx.fillStyle = col;
  ctx.fillRect(x, top, 3, h);
  lines.forEach((l, i) => {
    ctx.fillStyle = i === 0 ? "#e8ecf1" : "#aab3c0";
    ctx.fillText(l, x + pad + 2, top + 13 + i * lh);
  });
  if (lead) {
    ctx.fillStyle = col;
    ctx.fillText("LEAD", x + w - 38, top + 13);
  }
}

export default function Viewport() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pipCanvas = useRef<HTMLCanvasElement>(null);
  const hud = useApp((s) => s.hud);

  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const c = canvas.current;
      const got = live.latestPaired();
      if (!c || !got || got.frame.frameId === live.shownId) return;
      live.shownId = got.frame.frameId;
      const dpr = window.devicePixelRatio || 1;
      const cw = c.clientWidth * dpr, ch = c.clientHeight * dpr;
      if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
      const ctx = c.getContext("2d")!;
      const bmp = got.frame.bitmap;
      const f = fitCover(cw, ch, bmp.width, bmp.height);
      ctx.drawImage(bmp, f.ox, f.oy, bmp.width * f.s, bmp.height * f.s);
      const st = got.state;
      const showOverlay = useApp.getState().hud !== "off";
      if (st.view === "fpv" && showOverlay) {
        ctx.save();
        ctx.scale(1, 1);
        drawOverlay(ctx, st, { s: f.s, ox: f.ox, oy: f.oy }, false);
        ctx.restore();
      }
      // picture-in-picture AI camera while in chase view
      const p = pipCanvas.current;
      if (p && got.pip && st.view === "chase") {
        const pw = p.clientWidth * dpr, ph = p.clientHeight * dpr;
        if (p.width !== pw || p.height !== ph) { p.width = pw; p.height = ph; }
        const pctx = p.getContext("2d")!;
        const pf = fitCover(pw, ph, 960, 540);
        pctx.drawImage(got.pip.bitmap, pf.ox, pf.oy, 960 * pf.s, 540 * pf.s);
        drawOverlay(pctx, st, pf, true);
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const chase = useApp((s) => s.state?.view === "chase");
  return (
    <>
      <canvas ref={canvas} className="viewport" />
      {chase && hud !== "off" && (
        <div className="pip glass">
          <canvas ref={pipCanvas} />
          <span className="pip-label">AI CAMERA · YOLO26s</span>
        </div>
      )}
    </>
  );
}
