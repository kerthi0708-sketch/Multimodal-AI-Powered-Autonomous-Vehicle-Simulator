// Engine sound: follows the drivetrain model (three/gearbox.ts: 7-speed dual-clutch, rpm, shifts) of the vehicle.
// Sound only; it never affects driving.
import worklet from "./engine.worklet.js?raw";
import { gearbox } from "../three/gearbox";
import { pe } from "./store";

let ctx: AudioContext | null = null, node: AudioWorkletNode | null = null, vol: GainNode | null = null;
let on = false, pendingStart = -1e9;                      // pendingStart: a start-up the browser has not let us play yet
let startedAt = -1e9, shiftSeen = 0, shiftAt = -1e9;

async function init() {
  try {
    ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([worklet], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
    node = new AudioWorkletNode(ctx, "petal-engine", { numberOfInputs: 0, outputChannelCount: [2] });
    vol = ctx.createGain(); vol.gain.value = pe.get().muted ? 0 : 0.5; node.connect(vol).connect(ctx.destination);
    ctx.onstatechange = sync; sync();
  } catch { pe.set({ soundBlocked: false }); }           // no audio device
}
function sync() {
  const running = ctx?.state === "running"; pe.set({ soundBlocked: !!ctx && !running });
  if (running && on && node) { node.port.postMessage({ type: performance.now() - pendingStart < 8000 ? "start" : "run" }); pendingStart = -1e9; }
}
/** Browsers keep audio off until the page is clicked or a key is pressed (or the camera is in use). */
export const unlockSound = () => { void ctx?.resume(); };
addEventListener("pointerdown", unlockSound); addEventListener("keydown", unlockSound);

export function setMuted(m: boolean) { pe.set({ muted: m }); if (vol && ctx) vol.gain.setTargetAtTime(m ? 0 : 0.5, ctx.currentTime, 0.05); }
/** Call often; a start-up plays once per ignition change from off to on. */
export function engineTick(ignition: boolean, startup: boolean, _kmh: number, _gear: string, pedal: number) {
  if (ignition !== on) {
    on = ignition;
    if (!on) { pendingStart = -1e9; node?.port.postMessage({ type: "stop" }); }
    else if (node && ctx?.state === "running") { node.port.postMessage({ type: startup ? "start" : "run" }); if (startup) startedAt = performance.now(); }
    else { pendingStart = startup ? performance.now() : -1e9; unlockSound(); }
  }
  if (!on || !node) return;
  if (gearbox.shifts !== shiftSeen) { shiftSeen = gearbox.shifts; shiftAt = performance.now(); node.port.postMessage({ type: "shift", dir: gearbox.lastShift }); }
  node.port.postMessage({ type: "drive", rpm: gearbox.rpm, load: Math.max(0, pedal) });
}
/** The engine is loud right now (revving, pulling, shifting or starting): the voice lane does not take movement
 *  commands then, so the car's own engine sound can never act as a command. Muted sound is never loud. */
export function engineLoud(): boolean {
  if (!on || pe.get().muted || ctx?.state !== "running") return false;
  const now = performance.now();
  return gearbox.rpm > 2600 || gearbox.load > 0.25 || now - shiftAt < 700 || now - startedAt < 3800;
}
void init();
