// Synthesized V8 sports-car engine (no recordings, so no audio licence). Each cylinder firing is a short pressure pulse plus
// exhaust noise; the pulses run through exhaust resonances and soft clipping. Start-up: starter motor, first firings, rev
// flare, then settle to idle. Runs on the audio thread.
const IDLE = 880, CYL = [1, 0.8, 0.95, 0.76, 1.0, 0.86, 0.9, 0.79];
class Band {                                           // band-pass resonance
  constructor(f, q) { const w = (2 * Math.PI * f) / sampleRate, a = Math.sin(w) / (2 * q); this.b = a / (1 + a); this.a1 = (-2 * Math.cos(w)) / (1 + a); this.a2 = (1 - a) / (1 + a); this.x1 = this.x2 = this.y1 = this.y2 = 0; }
  run(x) { const y = this.b * (x - this.x2) - this.a1 * this.y1 - this.a2 * this.y2; this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y; return y; }
}
class Engine extends AudioWorkletProcessor {
  constructor() {
    super();
    this.state = "off"; this.t = 0; this.rpm = 0; this.target = IDLE; this.load = 0; this.loadT = 0; this.ph = 0; this.n = 0; this.env = 0; this.amp = 1;
    this.lp = 0; this.dc = 0; this.hp = 0; this.gain = 0; this.pop = 0; this.st = 0; this.wh = 0; this.nz = 0;
    this.bands = [[74, 2.2, 1.5], [148, 3, 1.15], [290, 3, 0.8], [640, 2.5, 0.5], [1500, 1.6, 0.28]].map(([f, q, g]) => [new Band(f, q), g]);
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === "start") { this.state = "crank"; this.t = 0; this.rpm = 190; }
      else if (m.type === "run") { if (this.state === "off") { this.state = "run"; this.rpm = IDLE; } }
      else if (m.type === "stop") this.state = "off";
      else if (m.type === "drive") { this.target = m.rpm; this.loadT = m.load; }
    };
  }
  process(_in, outputs) {
    const out = outputs[0], dt = 1 / sampleRate;
    for (let i = 0; i < out[0].length; i++) {
      this.t += dt;
      let firing = 1, starter = 0, rpmT = this.target, tau = 0.16, loadT = this.loadT;
      if (this.state === "crank") {
        if (this.t < 0.95) { firing = this.t > 0.78 ? 0.45 : 0; starter = Math.min(1, this.t * 25); rpmT = 210; tau = 0.05; loadT = 0.2; }
        else if (this.t < 1.38) { rpmT = 4300; tau = 0.16; loadT = 1; starter = Math.max(0, 1 - (this.t - 0.95) * 12); }
        else if (this.t < 3.0) { rpmT = IDLE + 260; tau = 0.42; loadT = 0; }
        else this.state = "run";
      } else if (this.state === "off") { rpmT = 0; tau = 0.25; firing = this.rpm > 260 ? 0.6 : 0; loadT = 0; }
      this.rpm += ((rpmT - this.rpm) * dt) / tau;
      this.load += ((loadT - this.load) * dt) / 0.07;
      const white = Math.random() * 2 - 1; this.nz += (white - this.nz) * 0.35;
      // ---- firings: 4 per crank revolution
      this.ph += (this.rpm / 60) * dt;
      const n = Math.floor(this.ph * 4);
      if (n !== this.n) { this.n = n; this.env = 1; this.amp = CYL[n & 7] * (0.94 + Math.random() * 0.12); if (this.load < 0.08 && this.rpm > 2600 && Math.random() < 0.05) this.pop = 1; }
      const rate = Math.max(8, (this.rpm / 60) * 4);
      this.env *= Math.exp(-dt * Math.max(230, rate * 2.6)); this.pop *= Math.exp(-dt * 190);
      const pulse = this.env * this.env * this.amp * firing;
      const x = pulse * (1.15 + 0.5 * this.load) + pulse * this.nz * (0.5 + 1.1 * this.load) + this.pop * white * 1.3;
      const a = 2 * Math.PI * this.ph, tone = firing * (0.16 * Math.sin(a * 2) + 0.12 * Math.sin(a * 4 + 0.6) + 0.07 * Math.sin(a * 1.5) + 0.05 * Math.sin(a * 8));
      let y = x * 0.35 + tone * (0.6 + this.load * 0.6); for (const [b, g] of this.bands) y += b.run(x) * g * 2.1;
      // ---- starter motor: geared whine, loaded by each compression stroke
      if (starter > 0.001) {
        const comp = 0.5 + 0.5 * Math.sin(2 * Math.PI * 7.2 * this.t); this.wh += (305 - 55 * comp) * dt;
        const saw = 2 * (this.wh % 1) - 1, gear = Math.sin(2 * Math.PI * this.wh * 3.02);
        y += starter * (0.2 * saw + 0.13 * gear + 0.22 * this.nz) * (0.55 + 0.45 * comp) + (this.t < 0.03 ? white * (1 - this.t / 0.03) * 0.8 : 0);
      }
      y = Math.tanh(y * 1.5);
      const k = 1 - Math.exp(-2 * Math.PI * dt * (1100 + this.rpm * 0.55 + this.load * 2600)); this.lp += (y - this.lp) * k;
      this.dc += (this.lp - this.dc) * 2 * Math.PI * 22 * dt;
      const want = this.state === "off" ? (this.rpm > 120 ? 0.3 : 0) : this.state === "crank" ? 0.95 : 0.34 + 0.3 * this.load + 0.22 * Math.min(1, this.rpm / 6500);
      this.gain += (want - this.gain) * dt * 14;
      const s = (this.lp - this.dc) * this.gain; for (const c of out) c[i] = s;
    }
    return true;
  }
}
registerProcessor("petal-engine", Engine);
