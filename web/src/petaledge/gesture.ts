// Hand gestures from the shared webcam, with PetalEdge's own browser pipeline (copied unchanged in ./ported):
//   MediaPipe 0.10.35 HandLandmarker -> frame validity + gap policy + 30 Hz grid (liveFeed) -> windows of the package's
//   size every stride (MotionWindowAccumulator) -> server -> the package's TFLite model + PetalEdge's accept/reject rule
//   -> PetalEdge's static decider (N agreeing windows) -> a held label fires its action once.
// Runs only while the car is unlocked. Nothing is recorded.
import { trigger, noteOffWindow } from "./controller";
import { sendGesture } from "./link";
import { createLandmarker, type Landmarker } from "./ported/landmarker";
import { createLiveFeed, type LiveFeed } from "./ported/liveFeed";
import { createStaticDecider, handLost, readWindowPrediction, secondOf, voteOf, type StaticDecider } from "./ported/liveDecision";
import { MotionWindowAccumulator } from "./ported/motionWindow";
import { getSet } from "./ported/registry";
import type { FrameInput } from "./ported/framePipeline";
import { isLocked, pe, setGesture } from "./store";

const video = document.createElement("video"); video.muted = true; video.playsInline = true;
let lm: Landmarker | null = null, feed: LiveFeed | null = null, acc: MotionWindowAccumulator | null = null, decider: StaticDecider | null = null;
let running = false, starting = false, timer = 0, lastHand: number | null = null;
let pending: number[][] | null = null, inFlight = false, sentAt = 0, nextId = 1;
let frames = 0, fpsT0 = 0, offLabel = "OFF", minConf = 0.8;
/** The UI hands its overlay canvas here; landmarks are drawn on it directly (no React render per frame). */
export const overlay: { canvas: HTMLCanvasElement | null } = { canvas: null };

/** The model-to-page contract (PetalEdge's liveContract rules): this page must feed exactly what the model was trained on. */
function contractError(rt: Record<string, unknown> | null): string | null {
  if (!rt) return "hand model not loaded";
  const hands = getSet("hands"), ch = rt.channels as string[] | undefined;
  if (rt.set !== "hands") return "the gesture model does not track hands";
  if (Number(rt.schema_version) !== hands.schemaVersion) return "the gesture model uses another landmark schema";
  if (!ch || ch.length !== hands.channels.length || ch.some((c, i) => c !== hands.channels[i])) return "the gesture model's channels differ from this page's";
  if (Number(rt.resample_hz) !== 30) return "the gesture model was trained at another frame rate";
  if (rt.temporal !== "static") return "only static gesture models are supported";
  return null;
}

export async function startGestures() {
  if (running || starting) return;
  const m = pe.get().runtime?.models?.gesture, rt = (m?.runtime ?? null) as Record<string, unknown> | null;
  if (m?.state !== "ready") return;
  const bad = contractError(rt);
  if (bad) { setGesture({ state: "error", error: bad }); return; }
  starting = true; setGesture({ state: "loading", error: "" });
  try {
    lm = lm ?? await createLandmarker({ set: "hands", maxSubjects: 1 });
    const win = rt!.window as { size_ms: number; stride_ms: number }, rej = (rt!.reject ?? {}) as { min_confidence?: number; min_margin?: number };
    const cfg = pe.get().runtime?.gesture ?? {};
    minConf = Math.max(cfg.min_confidence ?? 0, rej.min_confidence ?? 0.5);
    offLabel = Object.entries(pe.get().runtime?.mappings?.gesture ?? {}).find(([, a]) => a === "emergency_brake")?.[0] ?? "OFF";
    feed = createLiveFeed("hands");
    acc = new MotionWindowAccumulator({ windowSizeMs: win.size_ms, windowIncreaseMs: win.stride_ms, axisCount: getSet("hands").channels.length });
    decider = createStaticDecider({ minConfidence: minConf, minMargin: cfg.min_margin ?? rej.min_margin ?? 0.2, agree: cfg.agree ?? 3, strideMs: win.stride_ms });
    running = true; frames = 0; fpsT0 = performance.now();
    setGesture({ state: "tracking", delegate: lm.info.delegate, held: null, pred: null });
    loop();
  } catch (e) {
    setGesture({ state: "error", error: `hand tracking could not start: ${(e as Error).message}` });
  } finally { starting = false; }
}

export function stopGestures() {
  running = false; clearTimeout(timer);
  feed?.reset(); acc?.reset(); decider?.reset(); pending = null; lastHand = null;
  draw(null);
  setGesture({ state: "off", hand: false, held: null, pred: null, fps: 0 });
}

function loop() {
  if (!running) return;
  const period = 1000 / Math.max(5, Math.min(30, pe.get().runtime?.gesture?.fps ?? 20));
  const t0 = performance.now();
  void tick(t0).finally(() => { if (running) timer = window.setTimeout(loop, Math.max(0, period - (performance.now() - t0))); });
}

async function tick(now: number) {
  const s = pe.get();
  if (video.srcObject !== s.stream) { video.srcObject = s.stream; if (s.stream) void video.play().catch(() => {}); }
  if (isLocked() || !lm || !feed || !acc || s.cam !== "live" || video.readyState < 2 || document.hidden) {
    if (document.hidden) { feed?.reset(); acc?.reset(); }       // a hidden tab throttles frames: no window may span the hole
    return;
  }
  let frame: FrameInput;
  try { frame = (await lm.detect(video, now)).frame; }
  catch (e) { if ((e as Error).name === "LandmarkerFatalError") { stopGestures(); setGesture({ state: "error", error: (e as Error).message }); } return; }
  frames += 1;
  if (now - fpsT0 > 1000) { setGesture({ fps: Math.round((frames * 1000) / (now - fpsT0)) }); frames = 0; fpsT0 = now; }
  draw(frame);
  const res = feed.push(frame);
  if (res.status === "ok") lastHand = now;
  if (res.reset) acc.reset();
  for (const row of res.rows) {
    const { windows } = acc.pushFrame({ ts: row.tMs, values: row.values });
    if (windows.length) pending = windows[windows.length - 1];          // latest window only
  }
  const hand = !handLost(now, lastHand);
  if (hand !== pe.get().gesture.hand) setGesture({ hand });
  if (!hand && (pe.get().gesture.held || pe.get().gesture.pred)) { decider?.reset(); pending = null; setGesture({ held: null, pred: null }); }
  if (inFlight && now - sentAt > 3000) inFlight = false;
  if (pending && !inFlight && hand) { inFlight = sendGesture(nextId++, pending); sentAt = now; pending = null; }
}

/** Result of one window from the server. */
export function onGestureResult(m: Record<string, unknown>) {
  inFlight = false;
  if (!running || !decider || m.error) { if (m.error && m.error !== "locked") setGesture({ error: String(m.error) }); return; }
  if (handLost(performance.now(), lastHand)) return;                     // the hand has left: a stale window
  const p = readWindowPrediction(m), scores = m.scores as Record<string, number>;
  if (p.status === "accepted" && p.label === offLabel && (p.confidence ?? 0) >= minConf) noteOffWindow();
  const d = decider.push(voteOf(p, secondOf(scores), performance.now()));
  setGesture({ error: "", pred: { label: p.label, confidence: p.confidence, status: p.status, ms: Number(m.rtt_ms ?? m.ms ?? 0) }, held: d.label });
  if (d.changed && d.label) void trigger("gesture", d.label, p.confidence ?? 0);
}

// Hand skeleton (MediaPipe's 21-point topology) on the preview, in camera coordinates (the preview mirrors it with the video).
const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [0, 17], [17, 18], [18, 19], [19, 20]];
function draw(frame: FrameInput | null) {
  const c = overlay.canvas; if (!c) return;
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext("2d")!; g.clearRect(0, 0, w, h);
  const pts = frame?.landmarks; if (!pts || pts.length !== 21) return;
  const held = pe.get().gesture.held;
  g.strokeStyle = held ? "#30d158" : "#3dd6f5"; g.lineWidth = 2; g.beginPath();
  for (const [a, b] of BONES) { g.moveTo(pts[a].x * w, pts[a].y * h); g.lineTo(pts[b].x * w, pts[b].y * h); }
  g.stroke(); g.fillStyle = "#e8ecf1";
  for (const p of pts) { g.beginPath(); g.arc(p.x * w, p.y * h, 2.2, 0, Math.PI * 2); g.fill(); }
}
