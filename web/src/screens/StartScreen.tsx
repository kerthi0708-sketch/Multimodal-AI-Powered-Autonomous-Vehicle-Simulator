import { useEffect, useState } from "react";
import type { Scenario } from "../protocol";
import { useApp } from "../store";

export interface StartOptions {
  preset: string;
  start_mode: "manual" | "autopilot";
  device: string;
  sim: Record<string, unknown>;
  decision: Record<string, unknown>;
}

export default function StartScreen({ onStart }: { onStart: (o: StartOptions) => void }) {
  const scenarios = useApp((s) => s.scenarios);
  const connected = useApp((s) => s.connected);
  const error = useApp((s) => s.error);
  const [sel, setSel] = useState<string>("free_drive");
  const cur = scenarios.find((s) => s.id === sel);
  const [density, setDensity] = useState(0.12);
  const [limit, setLimit] = useState(50);
  const [seed, setSeed] = useState(7);
  const [quality, setQuality] = useState("default");
  const [device, setDevice] = useState("auto");
  const [mode, setMode] = useState<"manual" | "autopilot">("manual");

  useEffect(() => {
    if (!cur) return;
    setDensity(Number(cur.sim.traffic_density ?? 0.12));
    setLimit(Number(cur.decision.speed_limit_kmh ?? 50));
    setSeed(Number(cur.sim.seed ?? 1));
  }, [sel, cur]);

  const start = () =>
    onStart({
      preset: sel, start_mode: mode, device,
      sim: { traffic_density: density, seed, quality },
      decision: { speed_limit_kmh: limit, set_speed_kmh: Math.min(Number(cur?.decision.set_speed_kmh ?? limit), limit) },
    });

  return (
    <div className="start">
      <header className="start-head">
        <div>
          <h1>AV<span>SIM</span></h1>
          <p className="tagline">AI driving simulator · YOLO26s perception · camera + LiDAR fusion · MetaDrive</p>
        </div>
        <div className={`conn ${connected ? "ok" : ""}`}>{connected ? "Simulator connected" : "Connecting…"}</div>
      </header>

      <section className="cards">
        {scenarios.map((s: Scenario) => (
          <button key={s.id} data-id={s.id} className={`card ${s.id === sel ? "sel" : ""}`} onClick={() => setSel(s.id)}>
            <span className="card-title">{s.title}</span>
            <span className="card-desc">{s.description}</span>
            <span className="card-meta">
              map {String(s.sim.map)} · traffic {Number(s.sim.traffic_density).toFixed(2)} · {String(s.decision.speed_limit_kmh)} km/h
            </span>
          </button>
        ))}
      </section>

      <section className="settings glass">
        <label>
          <span className="cap">Traffic density</span>
          <input type="range" min={0} max={0.4} step={0.01} value={density} onChange={(e) => setDensity(+e.target.value)} />
          <span className="num">{density.toFixed(2)}</span>
        </label>
        <label>
          <span className="cap">Speed limit</span>
          <select value={limit} onChange={(e) => setLimit(+e.target.value)}>
            {[20, 30, 40, 50, 60, 80].map((v) => <option key={v} value={v}>{v} km/h</option>)}
          </select>
        </label>
        <label>
          <span className="cap">Scenario seed</span>
          <input type="number" value={seed} min={0} max={9999} onChange={(e) => setSeed(+e.target.value)} />
        </label>
        <label>
          <span className="cap">Camera</span>
          <select value={quality} onChange={(e) => setQuality(e.target.value)}>
            <option value="default">960×540 (performance)</option>
            <option value="quality">1280×720 (quality)</option>
          </select>
        </label>
        <label>
          <span className="cap">AI inference</span>
          <select value={device} onChange={(e) => setDevice(e.target.value)}>
            <option value="auto">GPU (CUDA, FP16)</option>
            <option value="cpu">CPU only</option>
          </select>
        </label>
        <label>
          <span className="cap">Start in</span>
          <div className="seg">
            <button className={mode === "manual" ? "on" : ""} onClick={() => setMode("manual")}>Manual</button>
            <button className={mode === "autopilot" ? "on" : ""} onClick={() => setMode("autopilot")}>Autopilot</button>
          </div>
        </label>
        <button className="go" disabled={!connected || !cur} onClick={start}>START DRIVE</button>
      </section>

      {error && <pre className="error">{error}</pre>}
      <footer className="disclaimer">
        Virtual simulation prototype for research and education. Not a real-world vehicle control system.
      </footer>
    </div>
  );
}
