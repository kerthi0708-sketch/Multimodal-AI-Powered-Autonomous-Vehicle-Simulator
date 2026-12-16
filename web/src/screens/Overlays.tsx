import { useApp } from "../store";

export function Loading() {
  const text = useApp((s) => s.statusText);
  const error = useApp((s) => s.error);
  return (
    <div className="loading">
      <div className="spinner" />
      <div className="loading-text">{text || "Starting simulator…"}</div>
      <div className="loading-sub">MetaDrive world · YOLO26s perception worker · sensor fusion</div>
      {error && <pre className="error">{error}</pre>}
    </div>
  );
}

const KEYS: [string, string][] = [
  ["W / ↑", "Accelerate"], ["S / ↓", "Brake (overrides autopilot)"], ["A D / ← →", "Steer"],
  ["Space", "Full brake"], ["Tab", "Engage / disengage autopilot"], ["+ / −", "Autopilot set speed"],
  ["G", "Following gap"], ["C", "Camera: driver / chase"], ["Q / E", "Indicators"], ["R", "Record"],
  ["H", "HUD density"], ["M", "Mute alerts"], ["Esc", "Pause"], ["Backspace", "Restart"], ["F1", "This help"],
];

export function Help() {
  return (
    <div className="help glass">
      <h3>Controls</h3>
      <div className="keys">
        {KEYS.map(([k, v]) => (
          <div key={k}><kbd>{k}</kbd><span>{v}</span></div>
        ))}
      </div>
      <p className="dim">Gamepad: left stick steers, RT/LT throttle/brake, A toggles autopilot.</p>
    </div>
  );
}

export function PauseMenu({ onResume, onRestart, onMenu }: { onResume: () => void; onRestart: () => void; onMenu: () => void }) {
  return (
    <div className="modal-bg">
      <div className="pause glass">
        <h2>PAUSED</h2>
        <button className="go" onClick={onResume}>Resume</button>
        <button onClick={onRestart}>Restart scenario</button>
        <button onClick={onMenu}>Change scenario</button>
        <Help />
      </div>
    </div>
  );
}

const END_TEXT: Record<string, [string, string]> = {
  arrived: ["DESTINATION REACHED", "success"],
  collision: ["COLLISION", "critical"],
  out_of_road: ["LEFT THE ROAD", "critical"],
  time_limit: ["TIME LIMIT", "info"],
};

export function EndOverlay({ onRestart, onMenu }: { onRestart: () => void; onMenu: () => void }) {
  const st = useApp((s) => s.state);
  if (!st || st.status !== "ended") return null;
  const [title, cls] = END_TEXT[st.end_reason ?? ""] ?? ["DRIVE ENDED", "info"];
  return (
    <div className="modal-bg">
      <div className={`end glass ${cls}`}>
        <h2>{title}</h2>
        <div className="end-stats">
          <div><span className="cap">Time</span><span className="num">{st.sim_time.toFixed(1)} s</span></div>
          <div><span className="cap">Route</span><span className="num">{Math.round(st.route_completion * 100)}%</span></div>
          <div><span className="cap">Mode</span><span>{st.mode}</span></div>
        </div>
        <button className="go" onClick={onRestart}>Restart</button>
        <button onClick={onMenu}>Scenarios</button>
      </div>
    </div>
  );
}
