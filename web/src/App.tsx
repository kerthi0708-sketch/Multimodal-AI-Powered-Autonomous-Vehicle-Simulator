import { useEffect, useRef, useState } from "react";
import DriveScreen from "./drive/DriveScreen";
import { attachInput } from "./input";
import { Link, type State } from "./protocol";
import StartScreen, { type StartOptions } from "./screens/StartScreen";
import { Loading } from "./screens/Overlays";
import { live, useApp } from "./store";

const GAPS = [1.0, 1.5, 2.0];

export default function App() {
  const screen = useApp((s) => s.screen);
  const linkRef = useRef<Link | null>(null);
  const [title, setTitle] = useState("");

  useEffect(() => {
    const app = useApp.getState();
    fetch("/api/scenarios").then((r) => r.json()).then((sc) => app.set({ scenarios: sc })).catch(() => {});
    let lastHud = 0;
    const link = new Link({
      onOpen: () => useApp.getState().set({ connected: true }),
      onClose: () => useApp.getState().set({ connected: false }),
      onFrame: (f) => live.addFrame(f),
      onJson: (m) => {
        const a = useApp.getState();
        switch (m.type) {
          case "state": {
            live.addState(m as State);
            const now = performance.now();
            if (now - lastHud > 33 || (m as State).status !== "running") { // HUD at <= 30 Hz
              lastHud = now;
              a.set({ state: m as State }); // pause is owned locally (server echoes can lag and race)
            }
            if (a.screen === "loading") a.set({ screen: "drive" });
            break;
          }
          case "session":
            if (m.status === "starting") a.set({ screen: "loading", statusText: "Starting simulator…", error: null });
            if (m.status === "idle" && a.screen !== "start") a.set({ screen: "start", state: null });
            break;
          case "status":
            a.set({ statusText: m.text });
            break;
          case "error":
            a.set({ error: m.traceback, screen: "start" });
            break;
          case "hello":
            if (m.status === "running" && a.screen === "start") a.set({ screen: "loading" });
            break;
        }
      },
    });
    link.connect();
    linkRef.current = link;
    const detach = attachInput(link, {
      toggleAutopilot: () => link.send({ type: "toggle_autopilot" }),
      cycleView: () => link.send({ type: "set_view", view: useApp.getState().state?.view === "chase" ? "fpv" : "chase" }),
      togglePause: () => {
        const p = !useApp.getState().paused;
        useApp.getState().set({ paused: p });
        link.send({ type: "pause", paused: p });
      },
      restart: () => { live.clear(); link.send({ type: "restart" }); },
      speedStep: (d) => {
        const cur = useApp.getState().state?.config?.set_speed_kmh ?? 40;
        link.send({ type: "set_speed", kmh: cur + d });
      },
      cycleGap: () => {
        const cur = useApp.getState().state?.config?.time_headway_s ?? 1.5;
        const next = GAPS[(GAPS.findIndex((g) => Math.abs(g - cur) < 0.05) + 1) % GAPS.length];
        link.send({ type: "set_gap", seconds: next });
      },
      toggleRecord: () => {
        const rec = useApp.getState().state?.recording?.active;
        fetch(`/api/recording/${rec ? "stop" : "start"}`, { method: "POST" }).catch(() => {});
      },
    });
    return () => { detach(); link.close(); };
  }, []);

  const start = async (o: StartOptions) => {
    const sc = useApp.getState().scenarios.find((s) => s.id === o.preset);
    setTitle(sc?.title ?? o.preset);
    live.clear();
    useApp.getState().set({ screen: "loading", statusText: "Starting simulator…", error: null, state: null, paused: false });
    const r = await fetch("/api/session", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(o),
    });
    if (!r.ok) useApp.getState().set({ screen: "start", error: await r.text() });
  };

  const link = linkRef.current;
  if (screen === "start") return <StartScreen onStart={start} />;
  if (screen === "loading") return <Loading />;
  return (
    <DriveScreen
      title={title || "Drive"}
      onResume={() => { useApp.getState().set({ paused: false }); link?.send({ type: "pause", paused: false }); }}
      onRestart={() => { useApp.getState().set({ paused: false }); live.clear(); link?.send({ type: "restart" }); link?.send({ type: "pause", paused: false }); }}
      onMenu={async () => {
        await fetch("/api/session", { method: "DELETE" });
        live.clear();
        useApp.getState().set({ screen: "start", state: null, paused: false });
      }}
    />
  );
}
