import { create } from "zustand";
import type { FrameMsg, Scenario, State } from "./protocol";

export type Screen = "start" | "loading" | "drive";
export type HudDensity = "full" | "minimal" | "off";

interface AppState {
  connected: boolean;
  screen: Screen;
  statusText: string;
  error: string | null;
  scenarios: Scenario[];
  state: State | null;
  hud: HudDensity;
  paused: boolean;
  help: boolean;
  muted: boolean;
  indicators: { left: boolean; right: boolean };
  set: (p: Partial<AppState>) => void;
}

export const useApp = create<AppState>((set) => ({
  connected: false,
  screen: "start",
  statusText: "",
  error: null,
  scenarios: [],
  state: null,
  hud: "full",
  paused: false,
  help: false,
  muted: false,
  indicators: { left: false, right: false },
  set: (p) => set(p),
}));

// High-rate data lives outside React: the viewport reads it every animation frame.
export const live = {
  frames: new Map<number, FrameMsg>(), // main view by frame id
  pip: new Map<number, FrameMsg>(),
  states: new Map<number, State>(), // by display_frame_id
  shownId: -1,

  addFrame(f: FrameMsg) {
    const m = f.kind === 0 ? this.frames : this.pip;
    m.set(f.frameId, f);
    trim(m, 6, (x) => x.bitmap.close());
  },
  addState(s: State) {
    this.states.set(s.display_frame_id, s);
    trim(this.states, 12);
  },
  // newest frame that has its matching state (boxes/lanes computed for exactly that image)
  latestPaired(): { frame: FrameMsg; state: State; pip?: FrameMsg } | null {
    let best = -1;
    for (const id of this.frames.keys()) if (id > best && this.states.has(id)) best = id;
    if (best < 0) return null;
    return { frame: this.frames.get(best)!, state: this.states.get(best)!, pip: this.pip.get(best) };
  },
  clear() {
    this.frames.forEach((f) => f.bitmap.close());
    this.pip.forEach((f) => f.bitmap.close());
    this.frames.clear();
    this.pip.clear();
    this.states.clear();
    this.shownId = -1;
  },
};

function trim<V>(m: Map<number, V>, keep: number, dispose?: (v: V) => void) {
  if (m.size <= keep) return;
  const ids = [...m.keys()].sort((a, b) => a - b);
  for (const id of ids.slice(0, ids.length - keep)) {
    dispose?.(m.get(id)!);
    m.delete(id);
  }
}
