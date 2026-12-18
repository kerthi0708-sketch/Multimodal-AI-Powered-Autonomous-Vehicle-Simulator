// Live AI HUD (React): vehicle state + command buttons + event log (left), AI / planner panel (right).
// The simulator pushes a snapshot ~5 times a second; buttons call the same command() as the keyboard and the
// HTTP command API, so every control path follows one set of rules.
import { createRoot } from "react-dom/client";
import { create } from "zustand";

export interface HudEvent { t: number; level: "info" | "warning" | "critical"; code: string; text: string }
export interface HudSnapshot {
  mode: "MANUAL" | "AUTOPILOT"; ignition: boolean; speedKmh: number; setKmh: number; gear: string;
  recovery: { active: boolean; state: string; reason: string; target_lane?: string | null } | null;
  headlights: boolean; indicator: null | "left" | "right"; horn: boolean; camera: string;
  recording: { active: boolean; id?: string; elapsed_s?: number }; controlledStop: boolean;
  turn: { state: string; direction: string | null; reason: string; yielding: boolean } | null; turnReq: string | null;
  ai: { link: string; detail: string; fps: number; inferMs: number | null; ageMs: number | null; rttMs: number;
    camera: number; lidarOnly: number; persons: number; vehicles: number };
  planner: { state: string; reason: string; targetKmh: number } | null; lead: string | null;
  signal: { state: string; distance: number; decision: string; reason: string } | null; lane: string | null;
  alerts: { code: string; level: "info" | "warning" | "critical"; text: string }[]; events: HudEvent[]; simT: number;
}
type Cmd = (name: string, args?: Record<string, unknown>, source?: string) => { ok: boolean; message: string };

const useHud = create<{ s: HudSnapshot | null }>(() => ({ s: null }));
let cmd: Cmd = () => ({ ok: false, message: "not ready" });

const C = { bg: "rgba(10,12,15,.74)", k: "#8fa1b3", cyan: "#3dd6f5", text: "#e8ecf1", red: "#ff3b30", amber: "#f5a623", green: "#30d158" };
const LVL: Record<string, string> = { critical: "rgba(255,59,48,.88)", warning: "rgba(245,166,35,.85)", info: "rgba(61,214,245,.2)" };
const SIG: Record<string, string> = { red: "#ff3b30", yellow: "#ffc400", green: "#30d158", unknown: "#9aa4ae" };
const card: React.CSSProperties = { background: C.bg, borderRadius: 8, padding: "8px 10px", pointerEvents: "auto", color: C.text,
  font: "12px/1.45 Inter, system-ui, sans-serif" };
const k: React.CSSProperties = { color: C.k };

function Btn({ label, name, args, active, title }: { label: string; name: string; args?: Record<string, unknown>; active?: boolean; title: string }) {
  return (
    <button title={title} onClick={(e) => { (e.currentTarget as HTMLButtonElement).blur(); cmd(name, args ?? {}, "hud"); }}
      style={{ background: active ? "rgba(61,214,245,.28)" : "rgba(255,255,255,.07)", color: active ? C.cyan : C.text,
        border: `1px solid ${active ? "rgba(61,214,245,.7)" : "rgba(255,255,255,.14)"}`, borderRadius: 6, padding: "4px 0",
        font: "600 11px Inter, sans-serif", cursor: "pointer" }}>{label}</button>
  );
}

function Vehicle({ s }: { s: HudSnapshot }) {
  const blink = Math.floor(s.simT * 2.5) % 2 === 0;
  const arrow = (side: "left" | "right") => (
    <span style={{ color: s.indicator === side && blink ? C.green : "#3a434c", fontSize: 18, fontWeight: 800 }}>{side === "left" ? "◀" : "▶"}</span>);
  const ts = s.turn && s.turn.state !== "idle" && s.turn.state !== "done" ? s.turn : null;
  return (
    <div style={card}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        {arrow("left")}
        <div style={{ textAlign: "center" }}>
          <div style={{ font: "800 15px Inter, sans-serif", letterSpacing: ".08em", color: s.mode === "AUTOPILOT" ? C.cyan : C.text }}>{s.mode}</div>
          <div style={{ font: "700 22px Inter, sans-serif" }}>{s.speedKmh.toFixed(0)} <span style={{ ...k, fontSize: 11 }}>km/h</span>
            {" "}<b style={{ font: "800 16px Inter, sans-serif", color: s.gear === "R" ? C.amber : C.green }}>{s.gear}</b></div>
        </div>
        {arrow("right")}
      </div>
      <div><span style={k}>Ignition</span> <b style={{ color: s.ignition ? C.green : C.red }}>{s.ignition ? "ON" : "OFF"}</b>
        {"  "}<span style={k}>Set</span> {s.setKmh} km/h {"  "}<span style={k}>Cam</span> {s.camera}</div>
      <div><span style={k}>Lights</span> {s.headlights ? "ON" : "off"}{"  "}<span style={k}>Horn</span> {s.horn ? <b style={{ color: C.amber }}>♪</b> : "-"}
        {"  "}{s.recording.active ? <b style={{ color: C.red }}>● REC {s.recording.elapsed_s?.toFixed(0) ?? 0}s</b> : <span style={k}>not recording</span>}</div>
      {s.controlledStop && <div style={{ color: C.amber, fontWeight: 700 }}>CONTROLLED STOP</div>}
      {s.recovery?.active && <div style={{ color: s.recovery.state === "failed" ? C.red : C.amber, fontWeight: 700 }}>
        LANE RECOVERY · {s.recovery.state}{s.recovery.reason ? ` · ${s.recovery.reason}` : ""}</div>}
      {ts && <div><span style={k}>Turn</span> <b>{ts.direction}</b> · {ts.state}{ts.yielding ? " · yielding" : ""}{ts.reason ? ` · ${ts.reason}` : ""}</div>}
      {!ts && s.turnReq && <div><span style={k}>Turn</span> {s.turnReq} requested</div>}
    </div>
  );
}

function Controls({ s }: { s: HudSnapshot }) {
  return (
    <div style={{ ...card, display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 4 }}>
      <Btn label={s.ignition ? "Ignition ✓" : "Ignition"} name="ignition" active={s.ignition} title="I: ignition on/off" />
      <Btn label={s.mode === "AUTOPILOT" ? "Manual" : "Autopilot"} name={s.mode === "AUTOPILOT" ? "manual" : "autopilot"} active={s.mode === "AUTOPILOT"} title="Tab: autopilot / manual" />
      <Btn label={s.controlledStop ? "Resume" : "Stop"} name={s.controlledStop ? "resume" : "stop"} active={s.controlledStop} title="X: controlled stop / resume" />
      <Btn label="◀ Left" name={s.indicator === "left" ? "cancel_turn" : "turn_left"} active={s.indicator === "left"} title="Q: left turn at the next junction" />
      <Btn label="Horn" name="horn" active={s.horn} title="H: horn" />
      <Btn label="Right ▶" name={s.indicator === "right" ? "cancel_turn" : "turn_right"} active={s.indicator === "right"} title="E: right turn at the next junction" />
      <Btn label="− 5" name="set_speed" args={{ kmh: s.setKmh - 5 }} title="-: set speed" />
      <Btn label="Lights" name="headlights" active={s.headlights} title="L: headlights" />
      <Btn label="+ 5" name="set_speed" args={{ kmh: s.setKmh + 5 }} title="+: set speed" />
      <Btn label="Camera" name="camera" title="C: driver / chase camera" />
      <Btn label={s.recording.active ? "■ Stop rec" : "● Record"} name="record" active={s.recording.active} title="R: record annotated AI video + telemetry + events" />
      <Btn label="Status" name="status" title="Log the vehicle state" />
      <div style={{ gridColumn: "1 / 4", display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 4 }}>
        {(["P", "R", "N", "D"] as const).map((g) => (
          <Btn key={g} label={g} name="gear" args={{ position: g }} active={s.gear === g} title={`${{ P: "B", R: "V", N: "N", D: "F" }[g]}: gear ${g}`} />))}
      </div>
    </div>
  );
}

function EventLog({ s }: { s: HudSnapshot }) {
  return (
    <div style={{ ...card, maxHeight: 210, overflow: "hidden" }}>
      <div style={{ ...k, fontWeight: 700, letterSpacing: ".08em", fontSize: 10 }}>EVENT LOG</div>
      {s.events.slice(0, 10).map((e, i) => (
        <div key={i} style={{ fontSize: 11, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
          color: e.level === "critical" ? "#ff8a80" : e.level === "warning" ? "#ffc46b" : C.text }}>
          <span style={k}>{e.t.toFixed(1).padStart(6)}s</span> {e.text}
        </div>))}
    </div>
  );
}

function AiPanel({ s }: { s: HudSnapshot }) {
  const a = s.ai;
  return (
    <div style={{ ...card, pointerEvents: "none", width: 272 }}>
      <div style={{ font: "800 15px Inter, sans-serif", letterSpacing: ".08em", color: s.mode === "AUTOPILOT" ? C.cyan : C.text }}>{s.mode}</div>
      <div><span style={k}>AI link</span> {a.link}{a.detail ? ` · ${a.detail}` : ""}</div>
      <div><span style={k}>Perception</span> {a.fps} FPS · infer {a.inferMs ?? "-"} ms · age {a.ageMs ?? "-"} ms · RTT {a.rttMs.toFixed(0)} ms</div>
      <div><span style={k}>Objects</span> {a.camera} camera/fused ({a.vehicles} veh · {a.persons} ped) · {a.lidarOnly} LiDAR-only</div>
      {s.planner ? <div><span style={k}>Planner</span> {s.planner.state} · {s.planner.reason} · target {s.planner.targetKmh.toFixed(0)} km/h</div>
        : <div><span style={k}>Set speed</span> {s.setKmh} km/h (Tab to engage)</div>}
      {s.lead && <div><span style={k}>Lead</span> {s.lead}</div>}
      {s.signal && <div><span style={k}>Signal</span> <b style={{ color: SIG[s.signal.state] ?? SIG.unknown }}>{s.signal.state.toUpperCase()}</b> (camera) · {s.signal.distance.toFixed(0)} m · {s.signal.decision}{s.signal.reason ? ` · ${s.signal.reason}` : ""}</div>}
      {s.lane && <div><span style={k}>Lane</span> {s.lane}</div>}
      {s.alerts.slice(0, 4).map((al, i) => <div key={i} style={{ marginTop: 2, padding: "2px 6px", borderRadius: 4, fontWeight: 600, background: LVL[al.level] }}>{al.text}</div>)}
    </div>
  );
}

function Hud() {
  const s = useHud((q) => q.s);
  if (!s) return null;
  return (
    <>
      <div style={{ position: "fixed", left: 12, top: 12, width: 232, display: "flex", flexDirection: "column", gap: 6, pointerEvents: "none" }}>
        <Vehicle s={s} /><Controls s={s} /><EventLog s={s} />
      </div>
      <div style={{ position: "fixed", right: 12, top: 292 }}><AiPanel s={s} /></div>
    </>
  );
}

export function mountHud(el: HTMLElement, command: Cmd): (s: HudSnapshot) => void {
  cmd = command;
  createRoot(el).render(<Hud />);
  return (s) => useHud.setState({ s });
}
