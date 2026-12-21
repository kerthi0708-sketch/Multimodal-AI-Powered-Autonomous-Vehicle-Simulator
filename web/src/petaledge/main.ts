// Entry of three.html: the simulator (three/main.ts) plus the PetalEdge layer.
// The car starts locked with the ignition off. Only the server's face-recognition result unlocks it.
// Unlocked, the same webcam stream feeds the hand-gesture model and the microphone feeds the sound model.
import { command, commandGate, control, ego, veh } from "../three/main";
import { startCamera } from "./camera";
import { engineTick } from "./engine";
import { startGestures, stopGestures } from "./gesture";
import { startVoice, stopVoice } from "./voice";
import { connect, pump } from "./link";
import { isLocked, pe, usePE } from "./store";
import { mountUI } from "./ui";

const SAFE = new Set(["stop", "manual", "cancel_turn", "status", "camera"]);      // same list as avsim/petaledge/auth.py
commandGate.refuse = (name, args) => (!isLocked() || SAFE.has(name) || (name === "ignition" && args.on === false) ? null
  : "Car is locked: driver authentication required");

veh.ignition = false; ego.shift("P");
let pedal = 0;
const drive = control.source;
control.source = (dt) => {
  if (isLocked()) { veh.ignition = false; ego.shift("P"); }      // holds for every path, including the test hooks
  const a = drive(dt); pedal = a.throttleBrake; return a;
};

let wasLocked = true, baseline = false;
usePE.subscribe((s) => {
  if (!s.auth) return;
  if (s.auth.mode !== "enforce") {                    // off / test: the simulator's normal start (ignition on, gear D)
    if (!baseline) { baseline = true; wasLocked = false; veh.ignition = true; ego.shift("D"); }
    return;
  }
  if (s.auth.locked !== wasLocked) {
    wasLocked = s.auth.locked;
    if (!wasLocked) command("ignition", { on: true }, `face recognition: ${s.auth.driver}`);
    else { stopGestures(); stopVoice(); }
  }
});
// The webcam serves face recognition while locked and hand gestures while unlocked; the microphone runs only unlocked.
function modalities() {
  const s = pe.get();
  if (!s.auth || s.link === "replaced") return;
  if (s.cam === "off" && (s.auth.locked || s.runtime?.models?.gesture.state === "ready")) void startCamera();
  if (s.auth.locked) return;
  if (s.cam === "live" && s.gesture.state === "off") void startGestures();
  if (s.voice.mic === "off") void startVoice();
}
connect(); mountUI(document.getElementById("petaledge")!);
setInterval(() => {
  void pump();
  engineTick(veh.ignition, !baseline, Math.abs(ego.v) * 3.6, ego.gear, pedal);
  modalities();
  const c = pe.get().car, mode = control.mode();
  if (c.ignition !== veh.ignition || c.gear !== ego.gear || c.mode !== mode || c.emergency !== veh.emergency || c.headlights !== veh.headlights)
    pe.set({ car: { ignition: veh.ignition, gear: ego.gear, mode, emergency: veh.emergency, headlights: veh.headlights } });
}, 50);
