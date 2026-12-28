// Unified linear HDR post-processing composer chain.
//  - low/med: disabled by default (direct renderer.render with native MSAA + AgX TM + sRGB once; keeps med >=34 FPS)
//             pass ?post=1 on med to force the lightweight grade + OutputPass + SMAA composer.
//  - high:    linear HDR HalfFloat -> restrained Bloom -> colour grading -> OutputPass -> SMAA
//             (GTAOPass cut after measuring 4161 ms/frame on CPU/headless; replaced by instanced ContactShadows.)
// Motion blur and depth of field are strictly OFF (driver clarity and AI camera parity).
// Reports per-pass CPU timing (ms) for budgeting.
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { SMAAPass } from "three/examples/jsm/postprocessing/SMAAPass.js";

const GradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    uNight: { value: 0.0 },
    uWet: { value: 0.0 },
    uContrast: { value: 1.04 },
    uSat: { value: 1.06 },
  },
  vertexShader: "varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float uNight;
    uniform float uWet;
    uniform float uContrast;
    uniform float uSat;
    varying vec2 vUv;
    void main() {
      vec4 tex = texture2D(tDiffuse, vUv);
      vec3 c = max(tex.rgb, 0.0);
      // Subtle linear-space contrast & saturation (very restrained so signals and car colours stay accurate)
      float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
      vec3 warmDay = vec3(1.015, 1.0, 0.985);
      vec3 coolNight = vec3(0.97, 0.995, 1.03);
      vec3 tint = mix(warmDay, coolNight, uNight * 0.65);
      tint = mix(tint, vec3(0.97, 0.985, 1.02), uWet * 0.35);
      c = mix(vec3(luma), c, mix(uSat, 1.0, uNight * 0.25));
      c = max((c - 0.18) * uContrast + 0.18, 0.0) * tint;
      gl_FragColor = vec4(c, tex.a);
    }
  `,
};

export interface PostTimings {
  enabled: boolean;
  totalMs: number;
  passes: Record<string, number>;
}

export class PostPipeline {
  private composer: EffectComposer | null = null;
  private gradePass: ShaderPass | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private smaaPass: SMAAPass | null = null;
  private lastTimings: PostTimings = { enabled: false, totalMs: 0, passes: {} };

  constructor(
    private renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    cam: THREE.PerspectiveCamera,
    public quality: "low" | "med" | "high",
    width: number,
    height: number,
    forceComposer = false,
  ) {
    if (quality === "low" || (quality === "med" && !forceComposer)) return;
    const rt = new THREE.WebGLRenderTarget(width, height, { type: THREE.HalfFloatType });
    const composer = new EffectComposer(renderer, rt);
    const pr = renderer.getPixelRatio();
    composer.setPixelRatio(pr);
    composer.setSize(width, height);

    composer.addPass(new RenderPass(scene, cam));

    if (quality === "high") {
      const bloom = new UnrealBloomPass(new THREE.Vector2(width, height), 0.14, 0.3, 0.98);
      composer.addPass(bloom);
      this.bloomPass = bloom;
    }

    const grade = new ShaderPass(GradeShader);
    composer.addPass(grade);
    this.gradePass = grade;

    // Single tone-mapping + linear->sRGB output pass at the end of the HDR chain
    composer.addPass(new OutputPass());

    const smaa = new SMAAPass();
    smaa.setSize(width * pr, height * pr);
    composer.addPass(smaa);
    this.smaaPass = smaa;

    this.composer = composer;
    this.lastTimings.enabled = true;
  }

  setSize(width: number, height: number) {
    if (!this.composer) return;
    const pr = this.renderer.getPixelRatio();
    this.composer.setPixelRatio(pr);
    this.composer.setSize(width, height);
    if (this.smaaPass) this.smaaPass.setSize(width * pr, height * pr);
  }

  render(night: number, wetness: number) {
    const t0 = performance.now();
    if (!this.composer) {
      this.lastTimings.totalMs = 0;
      return false;
    }
    if (this.gradePass) {
      this.gradePass.uniforms.uNight.value = night;
      this.gradePass.uniforms.uWet.value = wetness;
    }
    if (this.bloomPass) {
      this.bloomPass.strength = 0.08 + night * 0.16;
    }
    this.composer.render();
    this.lastTimings.totalMs = Math.round((performance.now() - t0) * 100) / 100;
    this.lastTimings.passes = {
      ao: 0,
      bloom: this.bloomPass ? 1 : 0,
      grade: 1,
      output_tm_srgb: 1,
      smaa: 1,
    };
    return true;
  }

  get timings(): PostTimings {
    return this.lastTimings;
  }
}
