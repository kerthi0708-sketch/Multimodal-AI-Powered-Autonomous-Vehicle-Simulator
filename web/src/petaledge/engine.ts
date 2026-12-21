// Engine sound: follows the ignition, speed, gear and pedal of the existing vehicle. Sound only; it never affects driving.
import worklet from "./engine.worklet.js?raw";
import { pe } from "./store";

let ctx: AudioContext | null = null, node: AudioWorkletNode | null = null, vol: GainNode | null = null;
let on = false, pendingStart = -1e9;                      // pendingStart: a start-up the browser has not let us play yet
const TOPS = [42, 72, 108, 150, 200];                   // km/h at the red line in each simulated ratio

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
export function engineTick(ignition: boolean, startup: boolean, kmh: number, gear: string, pedal: number) {
  if (ignition !== on) {
    on = ignition;
    if (!on) { pendingStart = -1e9; node?.port.postMessage({ type: "stop" }); }
    else if (node && ctx?.state === "running") node.port.postMessage({ type: startup ? "start" : "run" });
    else { pendingStart = startup ? performance.now() : -1e9; unlockSound(); }
  }
  if (!on || !node) return;
  const load = Math.max(0, pedal), drive = gear === "D" || gear === "R";
  const lo = TOPS.findIndex((t) => kmh < t * 0.62), top = TOPS[lo < 0 ? TOPS.length - 1 : lo];
  const rpm = drive ? Math.max(880 + load * 900, 900 + (kmh / top) * 5600 + load * 350) : 880 + load * 4200;
  node.port.postMessage({ type: "drive", rpm: Math.min(7000, rpm), load });
}
void init();
