// Mode badge, alert stack, perception card, event toast.
import { useEffect, useRef, useState } from "react";
import { useApp } from "../store";

const STATE_LABEL: Record<string, string> = {
  CRUISE: "Cruise", FOLLOW: "Following", STOP_HOLD: "Hold", AEB: "Emergency brake",
  DEGRADED: "Degraded", MINIMAL_RISK_STOP: "Minimal-risk stop",
};

function fmtTime(t: number) {
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function ModeBadge({ title }: { title: string }) {
  const st = useApp((s) => s.state);
  const ind = useApp((s) => s.indicators);
  if (!st) return null;
  const ap = st.mode === "autopilot";
  const d = st.decision;
  return (
    <div className="mode-block">
      <div className={`mode-badge ${ap ? "ap" : ""} ${d?.aeb ? "aeb" : ""}`}>
        <span className="dot" />
        <span>{ap ? "AUTOPILOT" : "MANUAL"}</span>
        {ap && d && <span className="mode-state">{STATE_LABEL[d.state] ?? d.state}</span>}
      </div>
      <div className="mode-meta">
        <span>{title}</span>
        <span className="sep">·</span>
        <span className="num">{fmtTime(st.sim_time)}</span>
        <span className="sep">·</span>
        <span>{st.fps ? `${st.fps.toFixed(0)} FPS` : "—"}</span>
        {st.real_time_factor != null && st.real_time_factor < 0.95 && (
          <span className="warn-text"> · {st.real_time_factor.toFixed(2)}× time</span>
        )}
      </div>
      {(ind.left || ind.right) && (
        <div className="indicators">
          <span className={ind.left ? "blink" : "off"}>◀</span>
          <span className={ind.right ? "blink" : "off"}>▶</span>
        </div>
      )}
    </div>
  );
}

let audioCtx: AudioContext | null = null;
function chime(freq: number) {
  try {
    audioCtx = audioCtx ?? new AudioContext();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = freq;
    o.type = "sine";
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.18, audioCtx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.35);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.4);
  } catch { /* audio unavailable */ }
}

export function AlertStack() {
  const alerts = useApp((s) => s.state?.alerts ?? []);
  const muted = useApp((s) => s.muted);
  const prev = useRef<Set<string>>(new Set());
  useEffect(() => {
    const now = new Set(alerts.map((a) => a.code));
    for (const a of alerts) {
      if (!prev.current.has(a.code) && !muted) {
        if (a.level === "critical") { chime(880); setTimeout(() => chime(880), 180); }
        else if (a.level === "warning") chime(660);
      }
    }
    prev.current = now;
  }, [alerts, muted]);
  const shown = alerts.slice(0, 3);
  return (
    <div className="alert-stack">
      {shown.map((a) => (
        <div key={a.code} className={`alert ${a.level}`}>
          <span className="alert-icon">{a.level === "critical" ? "⚠" : a.level === "warning" ? "!" : "i"}</span>
          <span>{a.text}</span>
        </div>
      ))}
    </div>
  );
}

export function PerceptionCard() {
  const st = useApp((s) => s.state);
  const rec = st?.recording;
  if (!st) return null;
  const p = st.perception;
  const objs = st.scene?.objects ?? [];
  const tracked = objs.filter((o) => o.track_id != null).length;
  const lidarOnly = objs.filter((o) => o.source === "lidar").length;
  return (
    <div className="perception-card glass">
      <div className="pc-title">
        <span>YOLO26s · ByteTrack</span>
        {rec?.active && <span className="rec"><span className="rec-dot" /> REC {fmtTime(rec.elapsed_s)}</span>}
      </div>
      {p ? (
        <div className="pc-grid">
          <span className="cap">Device</span><span>{p.device ?? "loading…"}</span>
          <span className="cap">Detection</span><span className="num">{p.fps.toFixed(0)} FPS · {p.end_to_end_ms?.toFixed(0) ?? "—"} ms</span>
          <span className="cap">Tracks</span><span className="num">{tracked} camera · {lidarOnly} LiDAR-only</span>
          <span className="cap">Lanes</span><span>simulator map</span>
        </div>
      ) : <div className="pc-grid"><span className="cap">Perception off</span></div>}
    </div>
  );
}

export function EventToast() {
  const events = useApp((s) => s.state?.events ?? []);
  const last = events[events.length - 1];
  const [shown, setShown] = useState<typeof last | null>(null);
  useEffect(() => {
    if (!last) return;
    setShown(last);
    const id = setTimeout(() => setShown(null), 3500);
    return () => clearTimeout(id);
  }, [last?.t, last?.code]);
  if (!shown) return null;
  return <div className={`toast ${shown.level}`}>{shown.text}</div>;
}
