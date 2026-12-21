/**
 * MediaPipe landmarker adapter: `detect(frame, timestampMs): Promise<LandmarkResult>`.
 *
 * The interface is async on purpose so the thread decision can change without touching callers:
 * today detection runs on the MAIN THREAD (`detectForVideo` is synchronous), because the camera fps
 * spike (G0.3) has not been run on a real camera. If the spike shows the main thread misses the UI
 * gate, only this module changes (a Worker needs `wasm/vision_wasm_module_internal.*`, which is
 * deliberately not vendored yet - see public/mediapipe/<version>/README.txt).
 *
 * PROVISIONAL: MEDIAPIPE_VERSION is 0.10.35 until the spike picks between 0.10.35 and 1.1.1.
 *
 * Loaded lazily and only by the capture page: nothing outside it imports this module, so a sensor
 * project never requests `/mediapipe/`. Coordinates are returned exactly as detected from the frame
 * given (never mirrored); mirroring is a display concern.
 */
import type { PersonDetector } from "./cctv/detector";
import type { FrameInput, LandmarkPoint } from "./framePipeline";
import { getSet, type LandmarkSetName } from "./registry";

export const MEDIAPIPE_VERSION = "0.10.35"; // PROVISIONAL (G0.3 pending)
export const MEDIAPIPE_BASE = `/mediapipe/${MEDIAPIPE_VERSION}`;

export type PoseVariant = "lite" | "full";
export type FrameSource = HTMLVideoElement | HTMLCanvasElement | ImageBitmap;

export interface LandmarkResult {
  /** What the frame pipeline consumes. */
  frame: FrameInput;
  /** Wall time of the `detect` call, ms. */
  latencyMs: number;
}

export interface LandmarkerInfo {
  set: LandmarkSetName;
  version: string;
  modelAsset: string;
  /** The delegate that is actually running (after any fallback). */
  delegate: "GPU" | "CPU";
  /** True when GPU was tried and abandoned (error or a slow first detection). */
  fellBackToCpu: boolean;
  thread: "main" | "worker";
}

/** Consecutive failed detections before a GPU graph is replaced by a CPU one. */
export const GPU_RUNTIME_FAILURES = 3;
/** Consecutive failed detections on CPU before tracking is declared dead. */
export const CPU_RUNTIME_FAILURES = 30;

/** Thrown by `detect` once tracking cannot recover (CPU failed repeatedly, or the CPU rebuild failed). */
export class LandmarkerFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LandmarkerFatalError";
  }
}

export interface Landmarker {
  /** Current state; `delegate` and `fellBackToCpu` change if the GPU graph fails mid-session. */
  readonly info: LandmarkerInfo;
  detect(source: FrameSource, timestampMs: number): Promise<LandmarkResult>;
  /** Every subject found, one frame each (`handCount: 1`), for the CCTV distant-hand search. */
  detectAll(source: FrameSource, timestampMs: number): Promise<{ frames: FrameInput[]; latencyMs: number }>;
  close(): void;
}

export interface LandmarkerOptions {
  set: LandmarkSetName;
  /** Pose only. Default "lite". */
  poseVariant?: PoseVariant;
  /** "auto" tries GPU, then CPU; "cpu" skips GPU. Default "auto". */
  delegate?: "auto" | "cpu";
  /** A GPU warm-up detection slower than this (or throwing) falls back to CPU. Default 4000 ms. */
  gpuWarmupTimeoutMs?: number;
  /**
   * "VIDEO" (default) tracks across frames, as the webcam needs. "IMAGE" treats every call on its own: the
   * CCTV search looks at a different zoomed crop each call, which a video graph would mistake for motion.
   */
  runningMode?: "VIDEO" | "IMAGE";
  /** How many hands / poses MediaPipe may return. Default 1. */
  maxSubjects?: number;
}

/** The slice of the MediaPipe vision module this adapter uses. */
export interface VisionModule {
  FilesetResolver: { forVisionTasks(basePath: string): Promise<unknown> };
  HandLandmarker: { createFromOptions(fileset: unknown, options: Record<string, unknown>): Promise<RawLandmarker> };
  PoseLandmarker: { createFromOptions(fileset: unknown, options: Record<string, unknown>): Promise<RawLandmarker> };
  /** Only the CCTV person check uses it. */
  ObjectDetector?: { createFromOptions(fileset: unknown, options: Record<string, unknown>): Promise<RawObjectDetector> };
}
export interface RawObjectDetector {
  detect(source: FrameSource): { detections?: { boundingBox?: { originX: number; originY: number; width: number; height: number } }[] };
  close(): void;
}
export interface RawLandmarker {
  detectForVideo(source: FrameSource, timestampMs: number): RawResult;
  /** IMAGE running mode. */
  detect?(source: FrameSource): RawResult;
  close(): void;
}
export interface RawResult {
  landmarks?: { x: number; y: number; z: number; visibility?: number }[][];
  handedness?: { categoryName?: string; score?: number }[][];
}

export interface LandmarkerDeps {
  loadVision?: () => Promise<VisionModule>;
  /** A small frame for the GPU warm-up detection. */
  makeWarmupFrame?: () => FrameSource;
  now?: () => number;
}

export function modelAssetFor(set: LandmarkSetName, variant: PoseVariant = "lite"): string {
  if (set === "hands") return "hand_landmarker.task";
  const asset = getSet("pose").modelAssets.find((a) => a.includes(`_${variant}.`));
  if (!asset) throw new Error(`No pose model for variant "${variant}"`);
  return asset;
}

/** MediaPipe result -> the frame pipeline's input. Pure; exported for tests. */
export function toFrameInput(set: LandmarkSetName, raw: RawResult, tMs: number): FrameInput {
  const lists = raw.landmarks ?? [];
  const first = lists[0];
  const landmarks: LandmarkPoint[] | null = first
    ? first.map((p) => (set === "pose" ? { x: p.x, y: p.y, z: p.z, visibility: p.visibility } : { x: p.x, y: p.y, z: p.z }))
    : null;
  if (set === "hands") {
    const cat = raw.handedness?.[0]?.[0];
    return {
      tMs,
      landmarks,
      handCount: lists.length,
      handedness: cat?.categoryName,
      handednessScore: cat?.score,
    };
  }
  return { tMs, landmarks, poseCount: lists.length };
}

/** Every subject of a MediaPipe result as its own single-subject frame (CCTV search). Pure. */
export function toFrameInputs(set: LandmarkSetName, raw: RawResult, tMs: number): FrameInput[] {
  const lists = raw.landmarks ?? [];
  return lists.map((_, i) =>
    toFrameInput(set, { landmarks: [lists[i]], handedness: raw.handedness ? [raw.handedness[i] ?? []] : undefined }, tMs),
  );
}

/**
 * `?v=2` is a new cache key, not a new file. Before nginx.conf mapped .mjs, production served this URL
 * as application/octet-stream under a one-year `immutable` Cache-Control, so a browser that fetched it
 * then keeps the unusable copy and never asks again. nginx ignores the query string.
 */
const VISION_BUNDLE_URL = `${MEDIAPIPE_BASE}/vision_bundle.mjs?v=2`;

async function defaultLoadVision(): Promise<VisionModule> {
  // webpackIgnore: the bundle is a vendored static file served from /public, not part of the app bundle.
  return (await import(/* webpackIgnore: true */ VISION_BUNDLE_URL)) as VisionModule;
}

function defaultWarmupFrame(): FrameSource {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 64;
  return c;
}

/** The person detector's model (EfficientDet-Lite0, int8) and the lowest score counted as a person. */
export const PERSON_MODEL_ASSET = "efficientdet_lite0.tflite";
export const PERSON_MIN_SCORE = 0.3;

/** Finds the people in a picture, for the CCTV body check. Runs on the CPU: the model is int8. */
export async function createPersonDetector(deps: LandmarkerDeps = {}): Promise<PersonDetector> {
  const vision = await (deps.loadVision ?? defaultLoadVision)();
  if (!vision.ObjectDetector) throw new Error("This MediaPipe build has no object detector");
  const fileset = await vision.FilesetResolver.forVisionTasks(`${MEDIAPIPE_BASE}/wasm`);
  const detector = await vision.ObjectDetector.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: `${MEDIAPIPE_BASE}/models/${PERSON_MODEL_ASSET}`, delegate: "CPU" },
    runningMode: "IMAGE",
    categoryAllowlist: ["person"],
    scoreThreshold: PERSON_MIN_SCORE,
    maxResults: 10,
  });
  return {
    people(source) {
      const { width, height } = source as { width?: number; height?: number };
      if (!width || !height) throw new Error("The picture has no size");
      return (detector.detect(source).detections ?? []).flatMap(({ boundingBox: b }) =>
        b ? [{ x: b.originX / width, y: b.originY / height, w: b.width / width, h: b.height / height }] : [],
      );
    },
    close() {
      try { detector.close(); } catch { /* ignore */ }
    },
  };
}

export async function createLandmarker(opts: LandmarkerOptions, deps: LandmarkerDeps = {}): Promise<Landmarker> {
  const loadVision = deps.loadVision ?? defaultLoadVision;
  const now = deps.now ?? (() => performance.now());
  const warmupMs = opts.gpuWarmupTimeoutMs ?? 4000;
  const modelAsset = modelAssetFor(opts.set, opts.poseVariant);

  const vision = await loadVision();
  const fileset = await vision.FilesetResolver.forVisionTasks(`${MEDIAPIPE_BASE}/wasm`);

  const runningMode = opts.runningMode ?? "VIDEO";
  const subjects = Math.max(1, Math.floor(opts.maxSubjects ?? 1));
  const build = (delegate: "GPU" | "CPU"): Promise<RawLandmarker> => {
    const options = {
      baseOptions: { modelAssetPath: `${MEDIAPIPE_BASE}/models/${modelAsset}`, delegate },
      runningMode,
    };
    return opts.set === "hands"
      ? vision.HandLandmarker.createFromOptions(fileset, { ...options, numHands: subjects })
      : vision.PoseLandmarker.createFromOptions(fileset, { ...options, numPoses: subjects });
  };

  let delegate: "GPU" | "CPU" = opts.delegate === "cpu" ? "CPU" : "GPU";
  let fellBack = false;
  let raw: RawLandmarker | null = null;
  let lastTs = 0;
  let anchor: { in: number; out: number } | null = null;
  // Each graph gets its own small timeline: strictly increasing, starting near 0, spaced like the
  // caller's clock. MediaPipe 0.10.35 hands output timestamps back to JS as 32-bit milliseconds, so a
  // raw capture time (epoch ms from a CCTV bridge) saturates at 2^31-1 and every later frame fails
  // with "Packet timestamp mismatch on stream free_memory". Results keep the caller's timestamp.
  const nextTs = (t: number): number => {
    if (!anchor) anchor = { in: t, out: lastTs + 1 };
    return (lastTs = Math.max(anchor.out + Math.round(t - anchor.in), lastTs + 1));
  };
  const freshTimeline = () => { lastTs = 0; anchor = null; };
  const run = (graph: RawLandmarker, source: FrameSource, t: number): RawResult =>
    runningMode === "IMAGE" && graph.detect ? graph.detect(source) : graph.detectForVideo(source, nextTs(t));

  if (delegate === "GPU") {
    try {
      raw = await build("GPU");
      const warmFrame = (deps.makeWarmupFrame ?? defaultWarmupFrame)();
      const started = now();
      // The GPU delegate can stall for seconds on first use on some drivers. A synchronous stall
      // cannot be interrupted on the main thread, so the elapsed time is checked as well as raced.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => run(raw!, warmFrame, 1)),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("GPU warm-up timed out")), warmupMs); }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (now() - started > warmupMs) throw new Error("GPU warm-up was too slow");
      anchor = null; // the warm-up's timestamp is not the caller's clock: real frames anchor afresh
    } catch {
      try { raw?.close(); } catch { /* already unusable */ }
      raw = null;
      delegate = "CPU";
      fellBack = true;
    }
  }
  if (!raw) {
    freshTimeline(); // a fresh graph has no timestamp history
    raw = await build("CPU");
  }

  let active: RawLandmarker = raw;
  const info: LandmarkerInfo = {
    set: opts.set,
    version: MEDIAPIPE_VERSION,
    modelAsset,
    delegate,
    fellBackToCpu: fellBack,
    thread: "main",
  };

  // The warm-up only proves the GPU worked at start. A graph that starts failing later (lost WebGL
  // context, driver reset) is replaced by a CPU graph; CPU that keeps failing is fatal, so the page
  // can say so instead of silently recording nothing.
  let failures = 0;
  let closed = false;
  let fatal: LandmarkerFatalError | null = null;
  let swap: Promise<void> | null = null;
  const swapToCpu = (): Promise<void> => {
    if (!swap) {
      swap = (async () => {
        try {
          const next = await build("CPU");
          if (closed) { try { next.close(); } catch { /* ignore */ } return; }
          try { active.close(); } catch { /* already unusable */ }
          active = next;
          freshTimeline(); // a fresh graph has no timestamp history
          if (info.delegate === "GPU") failures = 0; // a CPU rebuild keeps counting toward fatal
          info.delegate = "CPU";
          info.fellBackToCpu = true;
        } catch {
          fatal = new LandmarkerFatalError("Tracking stopped and could not restart on the CPU.");
        } finally {
          swap = null;
        }
      })();
    }
    return swap;
  };

  const detectRaw = async (source: FrameSource, timestampMs: number): Promise<{ result: RawResult; latencyMs: number }> => {
    if (swap) await swap;
    if (fatal) throw fatal;
    const t0 = now();
    try {
      const result = run(active, source, timestampMs);
      failures = 0;
      return { result, latencyMs: now() - t0 };
    } catch (e) {
      failures += 1;
      if (info.delegate === "GPU" && failures >= GPU_RUNTIME_FAILURES) await swapToCpu();
      else if (info.delegate === "CPU" && failures >= CPU_RUNTIME_FAILURES) {
        fatal = new LandmarkerFatalError("Tracking failed repeatedly.");
      } else if (info.delegate === "CPU" && failures % GPU_RUNTIME_FAILURES === 0) {
        // A MediaPipe graph that has errored keeps failing every later frame: start a fresh one.
        await swapToCpu();
      }
      throw fatal ?? e; // this frame is lost either way; the next one runs on the new graph
    }
  };

  return {
    info,
    async detect(source, timestampMs) {
      const { result, latencyMs } = await detectRaw(source, timestampMs);
      return { frame: toFrameInput(opts.set, result, timestampMs), latencyMs };
    },
    async detectAll(source, timestampMs) {
      const { result, latencyMs } = await detectRaw(source, timestampMs);
      return { frames: toFrameInputs(opts.set, result, timestampMs), latencyMs };
    },
    close() {
      closed = true;
      try { active.close(); } catch { /* ignore */ }
    },
  };
}
