// Keyboard + gamepad -> input/command messages for the simulation.
import type { Link } from "./protocol";
import { useApp } from "./store";

type Axes = { steer_axis: number | null; throttle_axis: number | null; brake_axis: number | null };

const DRIVE_KEYS: Record<string, "throttle" | "brake" | "left" | "right" | "handbrake"> = {
  KeyW: "throttle", ArrowUp: "throttle",
  KeyS: "brake", ArrowDown: "brake",
  KeyA: "left", ArrowLeft: "left",
  KeyD: "right", ArrowRight: "right",
  Space: "handbrake",
};

export interface Actions {
  toggleAutopilot: () => void;
  cycleView: () => void;
  togglePause: () => void;
  restart: () => void;
  speedStep: (delta: number) => void;
  cycleGap: () => void;
  toggleRecord: () => void;
}

export function attachInput(link: Link, actions: Actions): () => void {
  const held = { throttle: false, brake: false, left: false, right: false, handbrake: false };
  let axes: Axes = { steer_axis: null, throttle_axis: null, brake_axis: null };
  let lastSent = "";
  let raf = 0;
  let padA = false;

  const send = (force = false) => {
    const ind = useApp.getState().indicators;
    const msg = { type: "input", ...held, ...axes, indicator_left: ind.left, indicator_right: ind.right };
    const key = JSON.stringify(msg);
    if (force || key !== lastSent) {
      link.send(msg);
      lastSent = key;
    }
  };

  const playing = () => useApp.getState().screen === "drive";

  const onDown = (e: KeyboardEvent) => {
    if (!playing() || (e.repeat && !(e.code in DRIVE_KEYS))) return;
    const app = useApp.getState();
    if (e.code in DRIVE_KEYS) {
      e.preventDefault();
      if (app.paused) return;
      held[DRIVE_KEYS[e.code]] = true;
      send();
      return;
    }
    switch (e.code) {
      case "Tab": e.preventDefault(); actions.toggleAutopilot(); break;
      case "KeyC": actions.cycleView(); break;
      case "Escape": actions.togglePause(); break;
      case "Backspace": e.preventDefault(); actions.restart(); break;
      case "Equal": case "NumpadAdd": actions.speedStep(+5); break;
      case "Minus": case "NumpadSubtract": actions.speedStep(-5); break;
      case "KeyG": actions.cycleGap(); break;
      case "KeyR": actions.toggleRecord(); break;
      case "KeyH": app.set({ hud: app.hud === "full" ? "minimal" : app.hud === "minimal" ? "off" : "full" }); break;
      case "KeyM": app.set({ muted: !app.muted }); break;
      case "F1": e.preventDefault(); app.set({ help: !app.help }); break;
      case "KeyQ": app.set({ indicators: { left: !app.indicators.left, right: false } }); send(); break;
      case "KeyE": app.set({ indicators: { left: false, right: !app.indicators.right } }); send(); break;
    }
  };

  const onUp = (e: KeyboardEvent) => {
    if (e.code in DRIVE_KEYS) {
      held[DRIVE_KEYS[e.code]] = false;
      send();
    }
  };

  // Release everything when the window loses focus (never leave the throttle stuck).
  const onBlur = () => {
    Object.keys(held).forEach((k) => (held[k as keyof typeof held] = false));
    send(true);
  };

  const pollPad = () => {
    const pad = navigator.getGamepads?.().find((p) => p && p.connected);
    if (pad) {
      const steer = -(pad.axes[0] ?? 0);
      const thr = pad.buttons[7]?.value ?? 0;
      const brk = pad.buttons[6]?.value ?? 0;
      axes = { steer_axis: Math.abs(steer) > 0.02 ? steer : 0, throttle_axis: thr, brake_axis: brk };
      const a = !!pad.buttons[0]?.pressed;
      if (a && !padA) actions.toggleAutopilot();
      padA = a;
      send();
    } else if (axes.steer_axis !== null) {
      axes = { steer_axis: null, throttle_axis: null, brake_axis: null };
      send();
    }
    raf = requestAnimationFrame(pollPad);
  };

  const heartbeat = setInterval(() => send(true), 250);
  window.addEventListener("keydown", onDown);
  window.addEventListener("keyup", onUp);
  window.addEventListener("blur", onBlur);
  raf = requestAnimationFrame(pollPad);
  return () => {
    clearInterval(heartbeat);
    cancelAnimationFrame(raf);
    window.removeEventListener("keydown", onDown);
    window.removeEventListener("keyup", onUp);
    window.removeEventListener("blur", onBlur);
  };
}
