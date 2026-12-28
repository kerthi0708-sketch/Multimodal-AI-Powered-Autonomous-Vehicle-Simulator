// Navigation interface: compact card in the right column (search, live mini map, next manoeuvre, ETA) and an
// expanded map overlay for choosing a destination (search by place / area / road, or click on the map),
// previewing the route and changing or cancelling it.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { drawMap, screenToWorld, type View } from "./mapdraw";
import { nav, search, describePoint, useNav, type SearchHit } from "./nav";
import { WORLD } from "../city/network";
import type { Maneuver } from "./route";
import "./nav.css";

type Ego = { x: number; z: number; h: number; v: number };
type Cmd = (name: string, args?: Record<string, unknown>, source?: string) => { ok: boolean; message: string };
let getEgo: () => Ego = () => ({ x: 0, z: 0, h: 0, v: 0 });
let getMode: () => string = () => "MANUAL";
let cmd: Cmd = () => ({ ok: false, message: "not ready" });

const fmtDist = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.max(0, Math.round(m / 10) * 10)} m`);
const fmtMin = (s: number) => (s < 60 ? "<1 min" : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);
const arrival = (s: number) => { const d = new Date(Date.now() + s * 1000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

function Arrow({ m, size = 30 }: { m: Maneuver | undefined; size?: number }) {
  const k = m?.kind ?? "straight";
  const p = { width: size, height: size, viewBox: "0 0 32 32", fill: "none", stroke: "currentColor", strokeWidth: 3.2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  if (k === "left") return <svg {...p}><path d="M20 28V15a4 4 0 0 0-4-4H7" /><path d="M12 5 6 11l6 6" /></svg>;
  if (k === "right") return <svg {...p}><path d="M12 28V15a4 4 0 0 1 4-4h9" /><path d="m20 5 6 6-6 6" /></svg>;
  if (k === "roundabout") return <svg {...p}><circle cx="16" cy="14" r="5.5" /><path d="M16 28v-8.5" /><path d={m?.exitNo === 1 ? "M10.5 14H4" : m?.exitNo === 3 ? "M21.5 14H28" : "M16 8.5V3"} /></svg>;
  if (k === "arrive") return <svg {...p}><path d="M16 29s-8-8.6-8-14a8 8 0 0 1 16 0c0 5.4-8 14-8 14Z" /><circle cx="16" cy="15" r="2.6" /></svg>;
  return <svg {...p}><path d="M16 28V5" /><path d="m9 11 7-7 7 7" /></svg>;
}

/** canvas map that redraws at ~12 Hz from the live ego / route (no React re-render per frame) */
function MapCanvas({ follow, interactive, onPick, hover, compact }: { follow: boolean; interactive: boolean; onPick?: (x: number, z: number) => void;
  hover?: { x: number; z: number } | null; compact?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const view = useRef<View>({ cx: 0, cz: 0, scale: compact ? 1.3 : 0.55, rot: 0 });
  const followRef = useRef(follow); followRef.current = follow;
  const hoverRef = useRef(hover); hoverRef.current = hover;
  const drag = useRef<{ x: number; y: number; cx: number; cz: number; moved: boolean } | null>(null);
  const [, force] = useState(0);
  useEffect(() => {
    const c = ref.current!; let raf = 0, last = 0, alive = true;
    if (!compact) { const e = getEgo(); view.current.cx = e.x; view.current.cz = e.z; }
    const loop = (now: number) => {
      if (!alive) return;
      raf = requestAnimationFrame(loop);
      if (now - last < 80) return; last = now;
      const dpr = Math.min(devicePixelRatio || 1, 2), W = c.clientWidth, H = c.clientHeight;
      if (!W || !H) return;
      if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
      const x = c.getContext("2d")!; x.setTransform(dpr, 0, 0, dpr, 0, 0);
      const e = getEgo(), s = useNav.getState();
      if (followRef.current) { view.current.cx = e.x + (compact ? Math.cos(e.h) * 40 : 0); view.current.cz = e.z - (compact ? Math.sin(e.h) * 40 : 0); }
      drawMap(x, W, H, view.current, { route: s.phase === "active" ? s.route : null, at: s.at, ego: e, dest: s.dest, hover: hoverRef.current, compact });
    };
    raf = requestAnimationFrame(loop);
    return () => { alive = false; cancelAnimationFrame(raf); };
  }, [compact]);
  const ev = interactive ? {
    onWheel: (e: React.WheelEvent) => {
      const v = view.current, c = ref.current!, r = c.getBoundingClientRect();
      const before = screenToWorld(v, r.width, r.height, e.clientX - r.left, e.clientY - r.top);
      v.scale = Math.min(4, Math.max(0.25, v.scale * Math.exp(-e.deltaY * 0.0015)));
      const after = screenToWorld(v, r.width, r.height, e.clientX - r.left, e.clientY - r.top);
      v.cx += before.x - after.x; v.cz += before.z - after.z; force((n) => n + 1);
    },
    onPointerDown: (e: React.PointerEvent) => { drag.current = { x: e.clientX, y: e.clientY, cx: view.current.cx, cz: view.current.cz, moved: false }; (e.target as Element).setPointerCapture(e.pointerId); },
    onPointerMove: (e: React.PointerEvent) => {
      const d = drag.current; if (!d) return;
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) d.moved = true;
      if (d.moved) {
        const v = view.current;
        v.cx = Math.min(WORLD.x1, Math.max(WORLD.x0, d.cx - (e.clientX - d.x) / v.scale)); v.cz = Math.min(WORLD.z1, Math.max(WORLD.z0, d.cz - (e.clientY - d.y) / v.scale));
      }
    },
    onPointerUp: (e: React.PointerEvent) => {
      const d = drag.current; drag.current = null;
      if (d && !d.moved && onPick) { const r = ref.current!.getBoundingClientRect(); const w = screenToWorld(view.current, r.width, r.height, e.clientX - r.left, e.clientY - r.top); onPick(w.x, w.z); }
    },
  } : {};
  return <canvas ref={ref} className={`nav-map${interactive ? " nav-map-i" : ""}`} {...ev} />;
}

function SearchBox({ onPick, autoFocus }: { onPick: (h: SearchHit) => void; autoFocus?: boolean }) {
  const [q, setQ] = useState(""), [open, setOpen] = useState(!!autoFocus), [sel, setSel] = useState(0);
  const hits = useMemo(() => search(q), [q]);
  return (
    <div className="nav-search">
      <svg className="nav-search-ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></svg>
      <input value={q} autoFocus={autoFocus} placeholder="Where to? Place, area or road" spellCheck={false}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(e) => { setQ(e.target.value); setSel(0); setOpen(true); }}
        onKeyDown={(e) => {
          e.stopPropagation();                                         // typing must not drive the car (keyboard controls)
          if (e.key === "ArrowDown") setSel((s) => Math.min(hits.length - 1, s + 1));
          else if (e.key === "ArrowUp") setSel((s) => Math.max(0, s - 1));
          else if (e.key === "Enter" && hits[sel]) { onPick(hits[sel]); setQ(""); setOpen(false); (e.target as HTMLInputElement).blur(); }
          else if (e.key === "Escape") { setOpen(false); (e.target as HTMLInputElement).blur(); }
        }} onKeyUp={(e) => e.stopPropagation()} />
      {open && hits.length > 0 && (
        <div className="nav-hits">
          {hits.map((h, i) => (
            <div key={h.name + h.sub} className={`nav-hit${i === sel ? " sel" : ""}`} onMouseDown={(e) => { e.preventDefault(); onPick(h); setQ(""); setOpen(false); }}>
              <span className={`nav-dot k-${h.kind}`} /><div><div className="nav-hit-n">{h.name}</div><div className="nav-hit-s">{h.sub}</div></div>
            </div>))}
        </div>)}
    </div>
  );
}

/** set the destination through the vehicle command interface (logged like every other command) */
function go(x: number, z: number, name?: string): string | null {
  const r = cmd("navigate", { x, z, name }, "nav");
  return r.ok ? null : r.message;
}

function NextTurn() {
  const s = useNav();
  if (s.phase === "arrived") return (
    <div className="nav-next arrived"><Arrow m={{ kind: "arrive" } as Maneuver} /><div><div className="nav-next-d">Arrived</div><div className="nav-next-t">{s.dest?.name}</div></div>
      <button className="nav-btn" onClick={() => cmd("cancel_navigation", {}, "nav")}>Done</button></div>);
  if (s.phase !== "active" || !s.route) return null;
  const m = s.route.maneuvers[s.nextIdx];
  const yieldTxt = s.backend?.yielding ? s.backend.yield_reason : null;
  return (
    <div className="nav-next">
      <Arrow m={m} />
      <div style={{ minWidth: 0 }}>
        <div className="nav-next-d">{fmtDist((m?.at ?? s.route.length) - s.at)}</div>
        <div className="nav-next-t">{m?.text}</div>
        {yieldTxt && <div className="nav-yield">{yieldTxt}</div>}
      </div>
    </div>
  );
}

function Summary({ big }: { big?: boolean }) {
  const s = useNav();
  if (s.phase !== "active" || !s.route) return null;
  const ap = getMode() === "AUTOPILOT";
  return (
    <div className="nav-sum">
      <div><b>{arrival(s.remainingS)}</b><span>arrival</span></div>
      <div><b>{fmtMin(s.remainingS)}</b><span>{fmtDist(s.remaining)}</span></div>
      <div className="nav-sum-btns">
        {big && !ap && <button className="nav-btn pri" onClick={() => { cmd("autopilot", {}, "nav"); nav.toggleExpanded(false); }}>Autopilot</button>}
        <button className="nav-btn" title="Change destination" onClick={() => nav.toggleExpanded(true)}>Change</button>
        <button className="nav-btn x" title="Cancel navigation" onClick={() => { cmd("cancel_navigation", {}, "nav"); }}>✕</button>
      </div>
    </div>
  );
}

function Card() {
  const s = useNav();
  return (
    <div className="nav-card">
      {s.phase === "active" || s.phase === "arrived" ? <NextTurn /> :
        <SearchBox onPick={(h) => { go(h.x, h.z, h.name); }} />}
      <div className="nav-mini">
        <MapCanvas follow interactive={false} compact />
        <button className="nav-expand" title="Open the map" onClick={() => nav.toggleExpanded(true)}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></svg></button>
        {s.msg && <div className="nav-msg">{s.msg}</div>}
      </div>
      <Summary />
    </div>
  );
}

function Overlay() {
  const s = useNav();
  const [pick, setPick] = useState<{ x: number; z: number; name: string; area: string } | null>(null);
  const [follow, setFollow] = useState(false);
  useEffect(() => { if (!s.expanded) setPick(null); }, [s.expanded]);
  if (!s.expanded) return null;
  const choose = (x: number, z: number, name?: string) => { const d = describePoint(x, z); setPick({ x, z, name: name ?? d.name, area: d.area }); };
  return createPortal(
    <div className="nav-ov" onKeyDown={(e) => e.stopPropagation()}>
      <MapCanvas follow={follow} interactive onPick={(x, z) => choose(x, z)} hover={pick} />
      <div className="nav-ov-side">
        <SearchBox autoFocus={!s.route} onPick={(h) => choose(h.x, h.z, h.name)} />   {/* focus only when no route is shown */}
        {pick && (
          <div className="nav-place">
            <div className="nav-place-n">{pick.name}</div><div className="nav-place-a">{pick.area}</div>
            <div className="nav-place-b">
              <button className="nav-btn pri" onClick={() => { const why = go(pick.x, pick.z, pick.name); if (!why) setPick(null); }}>Navigate</button>
              <button className="nav-btn" onClick={() => setPick(null)}>Clear</button>
            </div>
          </div>)}
        {s.phase === "active" && s.route && !pick && (
          <div className="nav-route">
            <div className="nav-route-h">To <b>{s.dest?.name}</b><span>{s.dest?.area}</span></div>
            <Summary big />
            <div className="nav-steps">
              {s.route.maneuvers.slice(Math.max(1, s.nextIdx)).map((m, i) => (
                <div key={i} className="nav-step"><Arrow m={m} size={20} /><div><div>{m.text}</div><span>{fmtDist(m.at - s.at)}</span></div></div>))}
            </div>
          </div>)}
        <div className="nav-ov-foot">
          <label><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow car</label>
          <span>Click the map to drop a pin · wheel to zoom · drag to pan</span>
        </div>
      </div>
      <button className="nav-close" title="Close map" onClick={() => nav.toggleExpanded(false)}>✕</button>
    </div>, document.body);
}

function App() {
  const slot = document.getElementById("navslot");
  return <>{slot && createPortal(<Card />, slot)}<Overlay /></>;
}

export function mountNav(ego: () => Ego, mode: () => string, command: Cmd) {
  getEgo = ego; getMode = mode; cmd = command;
  const host = document.createElement("div"); document.body.appendChild(host);
  createRoot(host).render(<App />);
}

// ---------------- time of day & environment control (top centre) ----------------
type Chaos = "calm" | "normal" | "chaotic";
type TimeApi = {
  get: () => { hour: number; mode: "auto" | "manual"; night: number; chaos?: Chaos; rain?: boolean; mute?: boolean };
  setManual: (h: number) => void;
  setAuto: () => void;
  setChaos?: (c: Chaos) => void;
  setRain?: (on: boolean) => void;
  setMute?: (on: boolean) => void;
};
const hhmm = (h: number) => `${String(Math.floor(h) % 24).padStart(2, "0")}:${String(Math.floor((h % 1) * 60)).padStart(2, "0")}`;
function TimePill({ api }: { api: TimeApi }) {
  const [st, setSt] = useState(api.get()), [open, setOpen] = useState(false), [drag, setDrag] = useState<number | null>(null);
  useEffect(() => { const id = setInterval(() => setSt(api.get()), 500); return () => clearInterval(id); }, [api]);
  const phase = st.hour < 5 || st.hour >= 19.5 ? "Night" : st.hour < 8 ? "Morning" : st.hour < 16 ? "Day" : "Evening";
  return (
    <div className="tod" onKeyDown={(e) => e.stopPropagation()}>
      <button className="tod-pill" onClick={() => setOpen((o) => !o)} title="Time of day, traffic & environment">
        <span className="tod-ic">{st.night > 0.5 ? "☾" : "☀"}</span>{hhmm(st.hour)}
        <span className="tod-m">{st.mode === "auto" ? "Local time" : "Manual"}{st.chaos ? ` · ${st.chaos}` : ""}</span>
      </button>
      {open && (
        <div className="tod-pop">
          <div className="tod-row"><b>{phase}</b><span>{st.mode === "auto" ? "following the system clock" : "manual time (testing)"}</span></div>
          <input type="range" min={0} max={23.99} step={0.25} value={drag ?? st.hour}
            onChange={(e) => setDrag(Number(e.target.value))} onPointerUp={() => { if (drag != null) { api.setManual(drag); setDrag(null); } }}
            onKeyUp={(e) => { e.stopPropagation(); if (drag != null) { api.setManual(drag); setDrag(null); } }} />
          <div className="tod-row tod-btns">
            {([["Morning", 7], ["Noon", 12.5], ["Evening", 18.2], ["Night", 22]] as const).map(([n, h]) => <button key={n} className="nav-btn" onClick={() => api.setManual(h)}>{n}</button>)}
            <button className={`nav-btn${st.mode === "auto" ? " pri" : ""}`} onClick={() => api.setAuto()}>Auto</button>
          </div>
          {api.setChaos && (
            <>
              <div className="tod-row" style={{ marginTop: 6 }}><b>Traffic</b><span>Indian mixed-traffic mood</span></div>
              <div className="tod-row tod-btns">
                {(["calm", "normal", "chaotic"] as const).map((c) => (
                  <button key={c} className={`nav-btn${st.chaos === c ? " pri" : ""}`} onClick={() => { api.setChaos!(c); setSt(api.get()); }}>
                    {c[0].toUpperCase() + c.slice(1)}
                  </button>
                ))}
              </div>
            </>
          )}
          {(api.setRain || api.setMute) && (
            <div className="tod-row tod-btns" style={{ marginTop: 6 }}>
              {api.setRain && <button className={`nav-btn${st.rain ? " pri" : ""}`} onClick={() => { api.setRain!(!st.rain); setSt(api.get()); }}>{st.rain ? "Rain: On" : "Rain: Off"}</button>}
              {api.setMute && <button className={`nav-btn${st.mute ? " pri" : ""}`} onClick={() => { api.setMute!(!st.mute); setSt(api.get()); }}>{st.mute ? "Audio: Muted" : "Audio: On"}</button>}
            </div>
          )}
        </div>)}
    </div>
  );
}
export function mountTime(api: TimeApi) {
  const host = document.createElement("div"); document.body.appendChild(host);
  createRoot(host).render(<TimePill api={api} />);
}
