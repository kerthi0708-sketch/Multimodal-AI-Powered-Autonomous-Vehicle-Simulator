// Turns recognized gestures and keywords into vehicle commands, through the simulator's one command interface
// (three/main.ts command()), so every existing rule, gate, log entry and safety layer applies unchanged.
//
// Which label does what comes from config/petaledge.json "mappings" (label -> action name below).
// Priority: emergency brake, stop and autopilot-off always run at once and cancel any step sequence in progress.
// Autopilot activation is refused while an OFF hand gesture was seen in the last second (OFF has priority).
// Forward / reverse never shift between D and R while the car moves: they stop it first, then change gear.
import { command, control, ego, veh } from "../three/main";
import { isLocked, pe, type CmdEntry } from "./store";

export const ACTIONS = ["autopilot_on", "emergency_brake", "stop", "autopilot_off", "turn_left", "turn_right", "forward", "reverse",
  "blink_headlights", "ignore"] as const;
export type Action = (typeof ACTIONS)[number];
const URGENT = new Set<string>(["emergency_brake", "stop", "autopilot_off"]);
const OPPOSITE: Record<string, string> = { turn_left: "turn_right", turn_right: "turn_left", forward: "reverse", reverse: "forward" };
const OFF_PRIORITY_MS = 1000, CONFLICT_MS = 1500, MAX_PER_S = 2, STANDSTILL = 0.3, REVERSE_M = 6;

let seq = 0;                                          // a newer action ends any step sequence still waiting
let lastOffWindow = -1e9;
const recent: { t: number; action: string }[] = [];

/** The gesture lane reports every accepted OFF window here, held or not, so a flicker to ON cannot beat it. */
export const noteOffWindow = () => { lastOffWindow = performance.now(); };

function record(e: Omit<CmdEntry, "t">) {
  pe.set((s) => ({ history: [{ ...e, t: Date.now() }, ...s.history].slice(0, 8) }));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function standstill(token: number, timeoutMs = 15000): Promise<boolean> {
  const t0 = performance.now();
  while (Math.abs(ego.v) > STANDSTILL) {
    if (token !== seq || performance.now() - t0 > timeoutMs) return false;
    await sleep(100);
  }
  return token === seq;
}
const ap = () => control.mode() === "AUTOPILOT";

/** Runs one action. Returns [executed, message]. */
async function run(action: string, src: string, token: number): Promise<[boolean, string]> {
  const c = (name: string, args: Record<string, unknown> = {}) => command(name, args, src);
  switch (action) {
    case "emergency_brake": { const r = c("stop", { mode: "emergency" }); return [r.ok, r.message]; }
    case "stop": { const r = c("stop"); return [r.ok, r.message]; }
    case "autopilot_off": {
      if (ap()) c("manual");
      const r = c("stop"); return [r.ok, ap() ? r.message : `manual mode, ${r.message}`];
    }
    case "autopilot_on": {
      if (performance.now() - lastOffWindow < OFF_PRIORITY_MS) return [false, "OFF gesture seen in the last second (OFF has priority)"];
      if (ap()) {
        if (veh.stopReq || veh.emergency) { const r = c("resume"); return [r.ok, `autopilot resumes: ${r.message}`]; }
        return [true, "autopilot already engaged"];
      }
      const r = c("autopilot"); return [r.ok, r.message];
    }
    case "turn_left": case "turn_right": { const r = c(action); return [r.ok, r.message]; }
    case "blink_headlights": { const r = c("headlights", { blink: 5 }); return [r.ok, r.message]; }
    case "reverse": {
      if (ap()) c("manual");
      if (ego.v > STANDSTILL) { c("stop"); if (!(await standstill(token))) return [false, "stopped waiting for a standstill"]; }
      if (ego.gear !== "R") { const g = c("gear", { position: "R" }); if (!g.ok) return [false, g.message]; }
      if (veh.stopReq || veh.emergency) c("resume");
      const r = c("drive", { direction: "reverse", distance_m: REVERSE_M }); return [r.ok, r.ok ? `gear R, ${r.message}` : r.message];
    }
    case "forward": {
      if (ap()) {
        if (veh.stopReq || veh.emergency) { const r = c("resume"); return [r.ok, `autopilot resumes: ${r.message}`]; }
        return [true, "already driving forward on autopilot"];
      }
      if (ego.v < -STANDSTILL || veh.creep?.dir === -1) { c("stop"); if (!(await standstill(token))) return [false, "stopped waiting for a standstill"]; }
      if (ego.gear !== "D") { const g = c("gear", { position: "D" }); if (!g.ok) return [false, g.message]; }
      if (veh.stopReq || veh.emergency) c("resume");
      const a = c("autopilot");
      if (a.ok) return [true, `gear D, ${a.message}`];
      const d = c("drive", { direction: "forward", distance_m: REVERSE_M });      // no autopilot here: walking pace with the AEB assist
      return [d.ok, d.ok ? `gear D, ${d.message} (${a.message})` : `${a.message}; ${d.message}`];
    }
    default: return [false, `unknown action ${action}`];
  }
}

/** A stable gesture or keyword arrived. `label` is the model's label; the mapping decides the action. */
export async function trigger(source: "gesture" | "voice", label: string, confidence: number) {
  const map = pe.get().runtime?.mappings?.[source === "gesture" ? "gesture" : "audio"] ?? {};
  const action = map[label] ?? "ignore", base = { source, label, confidence, action };
  if (action === "ignore") return;
  if (!(ACTIONS as readonly string[]).includes(action)) { record({ ...base, result: "rejected", message: `mapping names an unknown action "${action}"` }); return; }
  if (isLocked()) { record({ ...base, result: "rejected", message: "car is locked" }); return; }
  const now = performance.now();
  while (recent.length && now - recent[0].t > CONFLICT_MS) recent.shift();
  if (!URGENT.has(action)) {
    if (recent.filter((r) => now - r.t < 1000).length >= MAX_PER_S) { record({ ...base, result: "rejected", message: "too many commands in one second" }); return; }
    const opp = OPPOSITE[action];
    if (opp && recent.some((r) => r.action === opp)) {
      if (action.startsWith("turn")) command("cancel_turn", {}, `${source} ${label}`);
      record({ ...base, result: "rejected", message: `conflicts with "${opp}" ${CONFLICT_MS / 1000} s ago: both cancelled` }); return;
    }
  }
  recent.push({ t: now, action });
  const token = ++seq;                               // an urgent action also ends a waiting forward / reverse sequence
  const src = `${source} ${label} ${confidence.toFixed(2)}`;
  const [ok, message] = await run(action, src, token);
  record({ ...base, result: ok ? "executed" : "rejected", message });
}
