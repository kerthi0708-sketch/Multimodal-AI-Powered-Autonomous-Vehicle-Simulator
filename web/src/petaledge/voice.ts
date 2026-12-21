// Keywords from the physical microphone: raw mono audio at the sound model's own sample rate (read from the package)
// -> 100 ms int16 chunks -> server ring buffer -> one window of the package's length every stride through PetalEdge's MFE
// and the TFLite model -> here: a keyword counts after `agree` consecutive windows at or above the threshold, fires once,
// and cannot fire again from the same utterance (the overlapping windows that still hold it) or within the cooldown.
// Runs only while the car is unlocked. Nothing is recorded.
import { engineLoud } from "./engine";
import { trigger } from "./controller";
import { sendAudio, sendAudioReset } from "./link";
import { isLocked, pe, setVoice } from "./store";
import { veh } from "../three/main";

const WORKLET = `class PeMic extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(sampleRate / 10); this.n = 0; this.sq = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      const v = Math.max(-1, Math.min(1, ch[i])); this.sq += v * v;
      this.buf[this.n++] = Math.round(v * 32767);
      if (this.n === this.buf.length) { this.port.postMessage({ pcm: this.buf.buffer, rms: Math.sqrt(this.sq / this.n) }, [this.buf.buffer]);
        this.buf = new Int16Array(sampleRate / 10); this.n = 0; this.sq = 0; }
    }
    return true;
  }
}
registerProcessor("pe-mic", PeMic);`;
const FAIL: Record<string, "denied" | "none" | "busy"> = { NotAllowedError: "denied", NotFoundError: "none", OverconstrainedError: "none", NotReadableError: "busy", AbortError: "busy" };
const SAFETY = new Set(["stop", "autopilot_off", "emergency_brake"]);
// The sound model has no "other word" class, so ordinary speech can score high on a keyword: actions that start movement
// need the highest confidence, actions that stop the car the lowest (a false stop is safe).
const MOVEMENT = new Set(["autopilot_on", "forward", "reverse"]);
const HORN_GUARD_MS = 300;

let ctx: AudioContext | null = null, stream: MediaStream | null = null, starting = false;
let streakLabel: string | null = null, streak = 0, hornUntil = 0;
const lastFire = new Map<string, number>();
// One utterance = the run of windows whose top label is that keyword, at any confidence, with gaps shorter than one model
// window (every window overlapping the spoken word lies inside that run). It fires at most once.
const heard = new Map<string, number>(), firedIn = new Set<string>();

export async function startVoice() {
  const m = pe.get().runtime?.models?.audio;
  if (starting || ctx || m?.state !== "ready" || !navigator.mediaDevices) return;
  const rate = Number((m.runtime as Record<string, unknown> | null)?.sample_rate ?? 16000);
  starting = true; setVoice({ mic: "asking", error: "" });
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: false, audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: false } });
    if (isLocked()) { stopVoice(); return; }
    ctx = new AudioContext({ sampleRate: rate });                 // the browser resamples the microphone to the model's rate
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(ctx, "pe-mic", { numberOfInputs: 1, numberOfOutputs: 0 });
    ctx.createMediaStreamSource(stream).connect(node);
    let shown = 0;
    node.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
      if (isLocked()) return;
      sendAudio(e.data.pcm);
      const now = performance.now();
      if (now - shown > 100) { shown = now; setVoice({ level: Math.min(1, e.data.rms * 6) }); }
    };
    stream.getAudioTracks()[0].addEventListener("ended", () => { stopVoice(); setVoice({ mic: "none" }); });
    void ctx.resume();
    setVoice({ mic: "live" });
  } catch (e) {
    stopVoice(); setVoice({ mic: FAIL[(e as DOMException).name] ?? "error", error: (e as Error).message });
  } finally { starting = false; }
}

export function stopVoice() {
  stream?.getTracks().forEach((t) => t.stop()); stream = null;
  void ctx?.close(); ctx = null;
  streakLabel = null; streak = 0; heard.clear(); firedIn.clear();
  sendAudioReset();
  setVoice({ mic: "off", level: 0, pred: null });
}

/** Result of one audio window from the server. */
export function onAudioResult(m: Record<string, unknown>) {
  if (m.error) { setVoice({ error: String(m.error) }); return; }
  const label = String(m.label), conf = Number(m.confidence), now = performance.now();
  const rt = pe.get().runtime, cfg = rt?.voice ?? {}, action = rt?.mappings?.audio?.[label] ?? "ignore";
  const need = SAFETY.has(action) ? cfg.safety_min_confidence ?? 0.85 : MOVEMENT.has(action) ? cfg.movement_min_confidence ?? 0.98 : cfg.min_confidence ?? 0.95;
  const paused = pe.get().voice.paused, windowMs = Number(rt?.models?.audio?.runtime?.window_ms ?? 1000);
  if (now - (heard.get(label) ?? -1e9) > windowMs) firedIn.delete(label);   // absent for a full window: a new utterance
  heard.set(label, now);
  if (veh.horn) hornUntil = now + HORN_GUARD_MS;                   // the car's own horn is never a command
  // the car's own engine: while it revs / pulls / shifts only the safety words (stop, off, emergency) are taken
  const engine = !SAFETY.has(action) && engineLoud();
  const sure = action !== "ignore" && conf >= need && now > hornUntil && !paused && !engine;
  setVoice({ error: "", pred: { label, confidence: conf, status: sure ? "accepted" : action === "ignore" ? "ignored" : paused ? "paused" : engine && conf >= need ? "engine noise" : "uncertain", ms: Number(m.rtt_ms ?? m.ms ?? 0) } });
  if (!sure) { streakLabel = null; streak = 0; return; }
  streak = label === streakLabel ? streak + 1 : 1; streakLabel = label;
  if (streak < (cfg.agree ?? 2) || firedIn.has(label)) return;      // not yet sure, or this utterance already acted
  if (now - (lastFire.get(label) ?? -1e9) < (cfg.cooldown_ms ?? 1500)) return;
  firedIn.add(label); lastFire.set(label, now);
  void trigger("voice", label, conf);
}
