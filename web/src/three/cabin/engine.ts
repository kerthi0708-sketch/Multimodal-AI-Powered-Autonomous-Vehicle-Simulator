// Engine display model + fallback engine sound. The simulator's physics has no combustion engine: the revs are derived from
// speed, gear and pedal for the rev counter and the sound only, and never influence driving.
// When the PetalEdge layer is on the page (element #petaledge) it brings its own engine sound, so this one stays silent.
export const IDLE = 880, STARTER = 0.95, FLARE = 1.38, SETTLED = 3.0;      // start-up phases in seconds after ignition on
const TOPS = [42, 72, 108, 150, 200];                                      // km/h at the red line per simulated ratio

export class EngineModel {
  rpm = 0; t = -1;                                                         // t: seconds since ignition on, < 0 = off
  step(dt: number, on: boolean, kmh: number, gear: string, throttle: number) {
    if (!on) this.t = -1; else if (this.t < 0) this.t = 0; else this.t += dt;
    const lo = TOPS.findIndex((q) => kmh < q * 0.62), top = TOPS[lo < 0 ? TOPS.length - 1 : lo];
    let want = gear === "D" || gear === "R" ? Math.max(IDLE + throttle * 900, 900 + (kmh / top) * 5600 + throttle * 350) : IDLE + throttle * 4200, tau = 0.16;
    if (!on) { want = 0; tau = 0.25; } else if (this.t < STARTER) { want = 210; tau = 0.05; } else if (this.t < FLARE) { want = 4300; tau = 0.16; } else if (this.t < SETTLED && kmh < 2 && throttle < 0.05) { want = IDLE + 260; tau = 0.42; }
    this.rpm += (Math.min(7000, want) - this.rpm) * (1 - Math.exp(-dt / tau));
  }
}

// flat-plane style synth on the audio thread: one exhaust pulse per firing through three pipe resonances, plus the starter
const SRC = `class E extends AudioWorkletProcessor{constructor(){super();this.r=0;this.w=0;this.l=0;this.s=0;this.p=0;this.e=0;this.k=0;this.g=0;this.n=0;this.q=0;this.y=[[92,.02],[210,.03],[560,.06]].map(([f,d])=>({f,d,a:0,b:0}));this.port.onmessage=(m)=>{[this.w,this.l,this.s]=m.data}}
process(_,o){const c=o[0],d=1/sampleRate;for(let i=0;i<c[0].length;i++){this.r+=(this.w-this.r)*d*28;this.p+=this.r/60*4*d;if(this.p>=1){this.p-=1;this.k++;this.e=1-.22*(this.k%3)/2}this.e*=1-d*(260+this.r*.11);this.n+=((Math.random()*2-1)-this.n)*.4;
const f=this.s?0:1,x=this.e*this.e*f*(1+this.n*(.5+this.l));let y=x*.4;for(const b of this.y){const w=2*Math.PI*b.f*d;b.a+=w*(x-b.b-2*b.d*8*b.a);b.b+=w*b.a;y+=b.b*.55}
if(this.s){this.q+=290*d*(1-.16*Math.sin(currentFrame*d*44));y+=.22*((this.q%1)*2-1)*(.6+.4*Math.sin(currentFrame*d*44))+this.n*.12}
this.g+=((this.r>120?.42+.3*this.l+.2*this.r/7000:0)-this.g)*d*12;const v=Math.tanh(y*1.4)*this.g;for(const h of c)h[i]=v}return true}}registerProcessor("cabin-engine",E)`;

export class EngineSound {
  private ctx: AudioContext | null = null; private node: AudioWorkletNode | null = null; private booting = false; private own: boolean | null = null;
  constructor(private enabled: boolean) {
    if (!enabled) return; const wake = () => { void this.ctx?.resume(); }; addEventListener("pointerdown", wake); addEventListener("keydown", wake);        // browsers keep audio off until the first input
  }
  /** true when another module on the page already plays the engine */
  external() { return (this.own ??= !document.getElementById("petaledge")) === false; }
  update(m: EngineModel, on: boolean, load: number) {
    if (!this.enabled || this.external()) return;
    if (!this.ctx && on && !this.booting) { this.booting = true; void this.boot(); }
    this.node?.port.postMessage([m.rpm, load, on && m.t < STARTER ? 1 : 0]);
  }
  private async boot() {
    try {
      const ctx = new AudioContext(), url = URL.createObjectURL(new Blob([SRC], { type: "text/javascript" })); await ctx.audioWorklet.addModule(url); URL.revokeObjectURL(url);
      const n = new AudioWorkletNode(ctx, "cabin-engine", { numberOfInputs: 0, outputChannelCount: [2] }), g = ctx.createGain(), lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 2600; g.gain.value = 0.4;
      n.connect(lp).connect(g).connect(ctx.destination); this.ctx = ctx; this.node = n;
    } catch { this.enabled = false; }                                       // no audio device
  }
}
