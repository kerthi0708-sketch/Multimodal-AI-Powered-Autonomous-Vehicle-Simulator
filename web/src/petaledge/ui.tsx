// Lock screen (until the driver is recognized) and the compact driver panel (bottom right).
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { startCamera } from "./camera";
import { setMuted, unlockSound } from "./engine";
import { overlay } from "./gesture";
import { requestLock, saveAuthorized } from "./link";
import { startVoice } from "./voice";
import { setVoice, usePE, type CmdEntry, type Face, type PEState, type Pred } from "./store";
import { command, ego } from "../three/main";
import "./ui.css";

const CAM: Record<string, [string, string]> = {
  off: ["Starting the camera", ""], asking: ["Allow the camera", "Your browser is asking for permission to use the webcam."],
  none: ["No webcam found", "Connect a webcam. It starts by itself."], busy: ["The webcam is in use", "Close the other program that uses it, then try again."],
  denied: ["Camera access is blocked", "Allow the camera for this site in the address bar, then try again."] };
const TONE: Record<string, string> = { match: "good", authenticated: "good", unknown: "bad", not_authorized: "bad", low_confidence: "warn", too_far: "warn" };

function Preview({ s }: { s: PEState }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => { const v = ref.current; if (v && v.srcObject !== s.stream) { v.srcObject = s.stream; if (s.stream) void v.play().catch(() => {}); } }, [s.stream]);
  const tone = TONE[s.auth?.status ?? ""] ?? "idle", box = (f: Face) => ({ left: `${f.box[0] * 100}%`, top: `${f.box[1] * 100}%`,
    width: `${(f.box[2] - f.box[0]) * 100}%`, height: `${(f.box[3] - f.box[1]) * 100}%` });
  return (
    <div className="pe-cam">
      <div className="pe-mirror"><video ref={ref} muted playsInline />{s.faces.map((f, i) => <i key={i} className={`pe-box ${i ? "idle" : tone}`} style={box(f)} />)}</div>
      {s.cam !== "live" && <div className="pe-camoff"><b>{CAM[s.cam][0]}</b><span>{CAM[s.cam][1]}</span>
        {["denied", "busy", "none"].includes(s.cam) && <button onClick={() => void startCamera()}>Try again</button>}</div>}
    </div>);
}

function Drivers({ s, done }: { s: PEState; done?: () => void }) {
  const [pick, setPick] = useState<string[]>(s.auth!.authorized);
  const flip = (l: string) => setPick((p) => (p.includes(l) ? p.filter((x) => x !== l) : [...p, l]));
  return (
    <div className="pe-drivers">
      <p>Choose who may start this car. These people are enrolled in the face model.</p>
      <div className="pe-list">{s.runtime!.labels.map((l) => <label key={l}><input type="checkbox" checked={pick.includes(l)} onChange={() => flip(l)} />{l}</label>)}</div>
      {s.error && <p className="bad">{s.error}</p>}
      <div className="pe-row"><button className="main" disabled={!pick.length} onClick={() => { saveAuthorized(pick); done?.(); }}>Save drivers</button>
        {done && <button onClick={done}>Cancel</button>}</div>
    </div>);
}

function status(s: PEState): [string, string] {
  if (s.link === "replaced") return ["The simulator is open in another tab", "warn"];
  if (!s.auth || s.link !== "open") return [s.link === "connecting" ? "Connecting" : "Simulator server not reachable. Retrying", "warn"];
  if (s.runtime?.state === "error") return [s.runtime.error, "bad"];
  if (s.runtime?.state !== "ready") return ["Loading the face model", "idle"];
  if (s.cam !== "live") return ["Waiting for the camera", "idle"];
  return [s.auth.status === "locked" ? "Look at the camera" : s.auth.reason, TONE[s.auth.status] ?? "idle"];
}

function LockScreen({ s }: { s: PEState }) {
  const [text, tone] = status(s), f = s.faces[0], setup = s.runtime?.state === "ready" && s.auth && !s.auth.authorized.length;
  return (
    <div className="pe-lock" role="dialog" aria-label="Driver authentication">
      <div className="pe-card">
        <header><h1>Car locked</h1><span>Ignition off</span></header>
        {setup ? <Drivers s={s} /> : <>
          <Preview s={s} />
          <p className={`pe-status ${tone}`} aria-live="polite">{text}</p>
          <div className="pe-steps" aria-label={`${s.auth?.progress ?? 0} of ${s.auth?.needed ?? 3} matching frames`}>
            {Array.from({ length: s.auth?.needed ?? 3 }, (_, i) => <i key={i} className={i < (s.auth?.progress ?? 0) ? "on" : ""} />)}</div>
          <dl><dt>Person</dt><dd>{f ? f.label ?? "Unknown" : "None"}</dd>
            <dt>Confidence</dt><dd>{f ? `${f.similarity.toFixed(2)} (needs ${s.auth?.min_similarity.toFixed(2)})` : "None"}</dd></dl>
        </>}
        <footer>{s.runtime?.model ?? "PetalEdge face model"}{s.faceMs != null ? `, ${Math.round(s.faceMs)} ms` : ""}
          {s.soundBlocked && <button onClick={unlockSound}>Turn on sound</button>}</footer>
      </div>
    </div>);
}

const pct = (c: number | null) => (c == null ? "" : `${Math.round(c * 100)}%`);
const MIC: Record<string, string> = { off: "Microphone off", asking: "Allow the microphone", none: "No microphone found", denied: "Microphone blocked for this site",
  busy: "Microphone in use by another program", error: "Microphone failed" };
const ACTION_TEXT: Record<string, string> = { autopilot_on: "Autopilot on", emergency_brake: "Emergency brake", stop: "Stop", autopilot_off: "Autopilot off, stop",
  turn_left: "Turn left", turn_right: "Turn right", forward: "Forward", reverse: "Reverse", blink_headlights: "Blink headlights ×5" };

function PredLine({ p, held }: { p: Pred | null; held?: string | null }) {
  if (!p || !p.label) return <span className="pe-dim">Nothing recognized</span>;
  const tone = p.status === "accepted" ? "good" : p.status === "ignored" ? "pe-dim" : "warn";
  return <span><b className={held && held === p.label ? "good" : ""}>{p.label}</b> <span className={tone}>{pct(p.confidence)}{p.status !== "accepted" ? ` ${p.status}` : ""}</span></span>;
}

function Hands({ s }: { s: PEState }) {
  const ref = useRef<HTMLVideoElement>(null), cv = useRef<HTMLCanvasElement>(null), g = s.gesture, m = s.runtime?.models?.gesture;
  useEffect(() => { const v = ref.current; if (v && v.srcObject !== s.stream) { v.srcObject = s.stream; if (s.stream) void v.play().catch(() => {}); } }, [s.stream]);
  useEffect(() => { overlay.canvas = cv.current; return () => { overlay.canvas = null; }; }, []);
  const note = m?.state === "error" ? m.error : g.state === "error" ? g.error : s.cam !== "live" ? CAM[s.cam]?.[0] ?? "Camera off"
    : g.state === "loading" ? "Starting hand tracking" : !g.hand ? "Show one hand" : "";
  return (
    <section className="pe-sec pe-hands">
      <div className="pe-pip"><div className="pe-mirror"><video ref={ref} muted playsInline /><canvas ref={cv} /></div></div>
      <div>
        <div className="pe-k">Gesture</div>
        <div><PredLine p={g.pred} held={g.held} /></div>
        <div className="pe-dim pe-msg">{note || (g.held ? `Holding ${g.held}` : "Hold ON or OFF")}</div>
        <div className="pe-dim pe-msg">{g.state === "tracking" ? `${g.fps} fps${g.delegate ? `, ${g.delegate}` : ""}` : ""}</div>
      </div>
    </section>);
}

function Voice({ s }: { s: PEState }) {
  const v = s.voice, m = s.runtime?.models?.audio;
  return (
    <section className="pe-sec">
      <div className="pe-line"><span className="pe-k">Voice</span>
        {v.mic === "live" ? <PredLine p={v.pred} /> : <span className={v.mic === "off" || v.mic === "asking" ? "pe-dim" : "warn"}>{m?.state === "error" ? m.error : MIC[v.mic]}</span>}</div>
      <div className="pe-line"><div className="pe-meter" aria-label="Microphone level"><i style={{ width: `${Math.round(v.level * 100)}%` }} /></div>
        {v.mic === "live" && <button className="pe-small" aria-pressed={v.paused} onClick={() => setVoice({ paused: !v.paused })}>{v.paused ? "Resume voice" : "Pause voice"}</button>}</div>
      {["denied", "busy", "none", "error"].includes(v.mic) && <button onClick={() => void startVoice()}>Try the microphone again</button>}
      {v.mic === "live" && <div className="pe-warn" title="The sound model has no class for other speech or sounds: ordinary words or a beep can be taken as a command, including ones that move the car.">Simulator testing only: false triggers possible</div>}
    </section>);
}

function LastCommand({ h }: { h: CmdEntry[] }) {
  const e = h[0];
  if (!e) return <div className="pe-line pe-dim">No gesture or voice command yet</div>;
  return (
    <div className="pe-cmd">
      <div className="pe-line"><span><b>{ACTION_TEXT[e.action] ?? e.action}</b> <span className="pe-dim">{e.source === "gesture" ? "gesture" : "voice"} {e.label} {pct(e.confidence)}</span></span>
        <span className={e.result === "executed" ? "good" : "bad"}>{e.result === "executed" ? "done" : "refused"}</span></div>
      <div className="pe-dim pe-msg">{e.message}</div>
    </div>);
}

function Models({ s }: { s: PEState }) {
  const r = s.runtime, rows: [string, string | undefined, string | undefined][] = [
    ["Face", s.auth?.mode === "off" ? "off" : r?.state, r?.model ?? undefined], ["Hand", r?.models?.gesture.state, r?.models?.gesture.model ?? undefined],
    ["Sound", r?.models?.audio.state, r?.models?.audio.model ?? undefined]];
  return <div className="pe-models">{rows.map(([n, st, f]) => <span key={n} title={f ?? ""}><i className={st === "ready" ? "good" : st === "error" ? "bad" : "pe-dim"}>●</i>{n}</span>)}</div>;
}

function Panel({ s }: { s: PEState }) {
  const [edit, setEdit] = useState(false), a = s.auth!;
  const lock = () => {
    if (Math.abs(ego.v) > 1.5) { command("ignition", { on: false }, "lock button"); return; }      // shows the existing "stop first" message
    command("ignition", { on: false }, "lock button"); requestLock(); setEdit(false);
  };
  return (
    <div className="pe-panel">
      {a.mode === "enforce" ? <div className="pe-who"><b>{a.driver}</b><span className="good">Authenticated, {a.similarity?.toFixed(2)}</span></div>
        : <div className="pe-who"><b>Face unlock is off</b><span className="warn">{a.mode === "test" ? "Test mode" : "Disabled in settings"}</span></div>}
      <div className="pe-car"><span>Ignition <b className={s.car.ignition ? "good" : "bad"}>{s.car.ignition ? "on" : "off"}</b></span><span>Gear <b>{s.car.gear}</b></span>
        <span><b>{s.car.mode === "AUTOPILOT" ? "Autopilot" : "Manual"}</b></span></div>
      {s.car.emergency && <div className="pe-alert">Emergency brake holding. Show ON or say "on" to resume</div>}
      {s.car.ignition && s.car.gear === "P" && s.car.mode !== "AUTOPILOT" && <div className="pe-hint">Press F for Drive, Tab or ON gesture for autopilot</div>}
      <Hands s={s} /><Voice s={s} /><LastCommand h={s.history} />
      {edit && <Drivers s={s} done={() => setEdit(false)} />}
      <div className="pe-row"><Models s={s} />{a.mode === "enforce" && <><button onClick={lock}>Lock car</button><button onClick={() => setEdit(!edit)}>Drivers</button></>}
        <button onClick={() => { unlockSound(); setMuted(!s.muted); }}>{s.muted || s.soundBlocked ? "Sound on" : "Sound off"}</button></div>
    </div>);
}

function UI() {
  const s = usePE();
  return !s.auth || s.auth.locked ? <LockScreen s={s} /> : <Panel s={s} />;
}
export const mountUI = (el: HTMLElement) => createRoot(el).render(<UI />);
