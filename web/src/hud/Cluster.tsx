// Instrument cluster: speedometer, steering wheel, pedals. All values are live vehicle commands/state.
import { useApp } from "../store";

const MAX_KMH = 140;
const A0 = 135, SWEEP = 270; // degrees (SVG, clockwise from +x)

function arcPoint(cx: number, cy: number, r: number, deg: number) {
  const a = (deg * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}

function arcPath(cx: number, cy: number, r: number, from: number, to: number) {
  const [x0, y0] = arcPoint(cx, cy, r, from);
  const [x1, y1] = arcPoint(cx, cy, r, to);
  return `M ${x0} ${y0} A ${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x1} ${y1}`;
}

export function Speedometer() {
  const st = useApp((s) => s.state);
  if (!st) return null;
  const v = st.ego.speed_kmh;
  const frac = Math.min(v / MAX_KMH, 1);
  const ap = st.mode === "autopilot";
  const set = st.config?.set_speed_kmh ?? 0;
  const target = st.decision?.target_kmh;
  const cx = 120, cy = 120, r = 96;
  const ticks = [];
  for (let k = 0; k <= MAX_KMH; k += 10) {
    const deg = A0 + (SWEEP * k) / MAX_KMH;
    const major = k % 20 === 0;
    const [x0, y0] = arcPoint(cx, cy, r - (major ? 12 : 7), deg);
    const [x1, y1] = arcPoint(cx, cy, r, deg);
    ticks.push(<line key={k} x1={x0} y1={y0} x2={x1} y2={y1} className={major ? "tick major" : "tick"} />);
    if (major) {
      const [tx, ty] = arcPoint(cx, cy, r - 26, deg);
      ticks.push(<text key={`t${k}`} x={tx} y={ty + 4} className="tick-label">{k}</text>);
    }
  }
  const setDeg = A0 + (SWEEP * Math.min(set, MAX_KMH)) / MAX_KMH;
  const [sx, sy] = arcPoint(cx, cy, r + 8, setDeg);
  const needle = A0 + SWEEP * frac;
  const [nx, ny] = arcPoint(cx, cy, r - 18, needle);
  return (
    <div className="speedo">
      <svg viewBox="0 0 240 240" width="240" height="240">
        <path d={arcPath(cx, cy, r, A0, A0 + SWEEP)} className="arc-bg" />
        {frac > 0.002 && <path d={arcPath(cx, cy, r, A0, A0 + SWEEP * frac)} className={`arc-fg ${ap ? "ap" : ""}`} />}
        {ticks}
        {ap && <circle cx={sx} cy={sy} r={5} className="set-marker" />}
        <line x1={cx} y1={cy} x2={nx} y2={ny} className="needle" />
        <circle cx={cx} cy={cy} r={6} className="hub" />
        <text x={cx} y={cy + 46} className="speed-value">{Math.round(v)}</text>
        <text x={cx} y={cy + 66} className="speed-unit">km/h</text>
      </svg>
      <div className="speedo-side">
        <div className="limit-sign" title="Speed limit">{Math.round(st.config?.speed_limit_kmh ?? 0)}</div>
        {ap && (
          <div className="set-speed">
            <span className="cap">SET</span>
            <span className="num">{Math.round(set)}</span>
            {target != null && <span className="cap dim">target {Math.round(target)}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

export function SteeringWheel() {
  const st = useApp((s) => s.state);
  if (!st) return null;
  const roadDeg = st.ego.steer_deg;
  const wheelDeg = -roadDeg * 9; // visual steering ratio; + steer = left = counter-clockwise
  const ap = st.mode === "autopilot";
  return (
    <div className="wheel-wrap">
      <svg viewBox="-60 -60 120 120" width="118" height="118">
        <g transform={`rotate(${wheelDeg})`}>
          <circle r="50" className={`wheel-rim ${ap ? "ap" : ""}`} />
          <circle r="14" className="wheel-hub" />
          <line x1="-14" y1="2" x2="-48" y2="8" className="wheel-spoke" />
          <line x1="14" y1="2" x2="48" y2="8" className="wheel-spoke" />
          <line x1="0" y1="14" x2="0" y2="48" className="wheel-spoke" />
          <rect x="-3" y="-53" width="6" height="9" rx="2" className={`wheel-mark ${ap ? "ap" : ""}`} />
        </g>
      </svg>
      <div className="wheel-readout">
        <span className="num">{roadDeg > 0 ? "◀ " : roadDeg < 0 ? "▶ " : ""}{Math.abs(roadDeg).toFixed(1)}°</span>
        <span className="cap">{ap ? "AUTO STEER" : "STEERING"}</span>
      </div>
    </div>
  );
}

export function Pedals() {
  const st = useApp((s) => s.state);
  if (!st) return null;
  const thr = st.ego.throttle, brk = st.ego.brake;
  return (
    <div className="pedals">
      <Bar label="ACC" value={thr} cls="thr" />
      <Bar label="BRK" value={brk} cls={`brk ${st.decision?.aeb ? "aeb" : ""}`} />
    </div>
  );
}

function Bar({ label, value, cls }: { label: string; value: number; cls: string }) {
  return (
    <div className={`pedal ${cls}`}>
      <div className="pedal-track"><div className="pedal-fill" style={{ height: `${Math.round(value * 100)}%` }} /></div>
      <span className="cap">{label}</span>
      <span className="num small">{Math.round(value * 100)}%</span>
    </div>
  );
}
