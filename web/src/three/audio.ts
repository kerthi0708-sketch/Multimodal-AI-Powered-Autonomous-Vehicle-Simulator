// Spatial Web Audio engine (pure synthesized Web Audio API; zero external assets or license risk).
//  - Ego engine tone tracking real vehicle speed / RPM
//  - Tyre / road hiss (brighter when wet in rain)
//  - Spatial NPC horns (stereo-panned + distance-attenuated, distinct pitches for bike / auto / car / heavy)
//  - Gentle city street ambience (quieter at night) and optional rain bed
// Gracefully no-ops in headless / muted browsers.
import type { HornEvent } from "./traffic";

export class SpatialAudio {
  muted = false;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private engineOsc: OscillatorNode | null = null;
  private engineGain: GainNode | null = null;
  private tyreGain: GainNode | null = null;
  private tyreFilter: BiquadFilterNode | null = null;
  private ambGain: GainNode | null = null;
  private rainGain: GainNode | null = null;
  private started = false;

  constructor(muted = false) {
    this.muted = muted;
  }

  unlock() {
    if (this.started) {
      if (this.ctx && this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
      return;
    }
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      this.ctx = ctx;
      const master = ctx.createGain();
      master.gain.value = this.muted ? 0 : 0.45;
      master.connect(ctx.destination);
      this.master = master;

      // White noise buffer (2 s loop) reused by tyre, ambience and rain beds
      const len = ctx.sampleRate * 2;
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;

      // Engine hum
      const eOsc = ctx.createOscillator(); eOsc.type = "sawtooth"; eOsc.frequency.value = 55;
      const eFilt = ctx.createBiquadFilter(); eFilt.type = "lowpass"; eFilt.frequency.value = 210;
      const eGain = ctx.createGain(); eGain.gain.value = 0.0;
      eOsc.connect(eFilt); eFilt.connect(eGain); eGain.connect(master); eOsc.start();
      this.engineOsc = eOsc; this.engineGain = eGain;

      // Tyre / road noise
      const tSrc = ctx.createBufferSource(); tSrc.buffer = buf; tSrc.loop = true;
      const tFilt = ctx.createBiquadFilter(); tFilt.type = "bandpass"; tFilt.frequency.value = 450; tFilt.Q.value = 0.9;
      const tGain = ctx.createGain(); tGain.gain.value = 0.0;
      tSrc.connect(tFilt); tFilt.connect(tGain); tGain.connect(master); tSrc.start();
      this.tyreFilter = tFilt; this.tyreGain = tGain;

      // City ambience
      const aSrc = ctx.createBufferSource(); aSrc.buffer = buf; aSrc.loop = true;
      const aFilt = ctx.createBiquadFilter(); aFilt.type = "lowpass"; aFilt.frequency.value = 260;
      const aGain = ctx.createGain(); aGain.gain.value = 0.04;
      aSrc.connect(aFilt); aFilt.connect(aGain); aGain.connect(master); aSrc.start();
      this.ambGain = aGain;

      // Rain hiss
      const rSrc = ctx.createBufferSource(); rSrc.buffer = buf; rSrc.loop = true;
      const rFilt = ctx.createBiquadFilter(); rFilt.type = "bandpass"; rFilt.frequency.value = 1800; rFilt.Q.value = 0.55;
      const rGain = ctx.createGain(); rGain.gain.value = 0.0;
      rSrc.connect(rFilt); rFilt.connect(rGain); rGain.connect(master); rSrc.start();
      this.rainGain = rGain;

      this.started = true;
      void ctx.resume().catch(() => {});
    } catch {
      /* Audio unavailable (headless) */
    }
  }

  setMuted(m: boolean) {
    this.muted = m;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(m ? 0 : 0.45, this.ctx.currentTime, 0.04);
  }

  update(speedMs: number, ignition: boolean, night: number, rain: number) {
    if (!this.started || !this.ctx || this.ctx.state !== "running") return;
    const t = this.ctx.currentTime;
    const kmh = Math.abs(speedMs) * 3.6;

    if (this.engineOsc && this.engineGain) {
      const f = ignition ? 48 + Math.min(130, kmh * 1.35) : 32;
      this.engineOsc.frequency.setTargetAtTime(f, t, 0.08);
      this.engineGain.gain.setTargetAtTime(ignition ? 0.045 + Math.min(0.06, kmh * 0.0008) : 0, t, 0.08);
    }
    if (this.tyreGain && this.tyreFilter) {
      this.tyreFilter.frequency.setTargetAtTime(420 + rain * 780 + Math.min(350, kmh * 4), t, 0.12);
      this.tyreGain.gain.setTargetAtTime(Math.min(0.14, kmh * 0.0018) * (1 + rain * 0.65), t, 0.12);
    }
    if (this.ambGain) {
      this.ambGain.gain.setTargetAtTime(0.055 * (1 - night * 0.55), t, 0.25);
    }
    if (this.rainGain) {
      this.rainGain.gain.setTargetAtTime(rain * 0.11, t, 0.25);
    }
  }

  playHorn(e: HornEvent, egoX: number, egoZ: number, egoH: number) {
    if (this.muted || !this.started || !this.ctx || !this.master || this.ctx.state !== "running") return;
    const dx = e.x - egoX, dz = e.z - egoZ;
    const dist = Math.hypot(dx, dz);
    if (dist > 85) return;
    const vol = (0.16 / (1 + dist / 16)) * (e.kind === "heavy" ? 1.35 : e.kind === "bike" ? 0.75 : 1.0);
    // Stereo pan relative to ego heading (left = -1, right = +1)
    const fx = Math.cos(egoH), fz = -Math.sin(egoH), lx = fz, lz = -fx;
    const lat = dx * lx + dz * lz;
    const pan = Math.max(-0.9, Math.min(0.9, -lat / Math.max(dist, 6)));

    try {
      const ctx = this.ctx, t0 = ctx.currentTime;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(vol, t0 + 0.02);
      g.gain.setTargetAtTime(0.0001, t0 + e.duration, 0.03);
      if (ctx.createStereoPanner) {
        const pn = ctx.createStereoPanner();
        pn.pan.value = pan;
        g.connect(pn); pn.connect(this.master);
      } else {
        g.connect(this.master);
      }
      const freqs = e.kind === "heavy" ? [e.pitch, e.pitch * 1.25] : e.kind === "bike" ? [e.pitch] : [e.pitch, e.pitch * 1.19];
      for (const f of freqs) {
        const o = ctx.createOscillator();
        o.type = e.kind === "heavy" ? "sawtooth" : "triangle";
        o.frequency.value = f;
        o.connect(g); o.start(t0); o.stop(t0 + e.duration + 0.2);
      }
    } catch { /* ignore */ }
  }
}
