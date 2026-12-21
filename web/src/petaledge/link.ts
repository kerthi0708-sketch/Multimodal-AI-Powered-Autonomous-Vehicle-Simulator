// WebSocket to the server's PetalEdge service. Sends one webcam frame at a time while the car is locked; hand-landmark
// windows (one at a time) and microphone audio while it is unlocked.
import { onGestureResult } from "./gesture";
import { pe, isLocked, type Auth, type Face, type Runtime } from "./store";
import { onAudioResult } from "./voice";

const FRAME_GAP_MS = 150;                            // pause between a result and the next frame
const page = crypto.randomUUID();                    // a reload is a new page, so it starts locked
const worker = new Worker(new URL("./faceworker.ts", import.meta.url), { type: "module" });
const video = document.createElement("video"); video.muted = true; video.playsInline = true;
let ws: WebSocket | null = null, busy = false, sentAt = 0, doneAt = 0;

export function connect() {
  const host = location.port === "5173" ? "127.0.0.1:8090" : location.host;
  const s = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${host}/ws/petaledge`); ws = s;
  s.onopen = () => { pe.set({ link: "open" }); s.send(JSON.stringify({ type: "hello", page })); };
  s.onmessage = (e) => {
    const m = JSON.parse(e.data as string) as { type: string; auth: Auth; runtime?: Runtime; faces?: Face[]; ms?: number; frame_error?: string; error?: string };
    if (m.type === "gesture") { onGestureResult(m as unknown as Record<string, unknown>); return; }
    if (m.type === "audio") { onAudioResult(m as unknown as Record<string, unknown>); return; }
    if (m.type === "face") { busy = false; doneAt = performance.now(); pe.set({ auth: m.auth, faces: m.faces!, faceMs: m.ms!, error: "" }); }
    else {
      if (m.frame_error) { busy = false; doneAt = performance.now() + 4000; }          // then try again
      pe.set({ auth: m.auth, runtime: m.runtime!, error: m.error ?? "" });
    }
  };
  // A lost server never changes the lock: the page keeps its last known state.
  s.onclose = (e) => {
    busy = false; if (ws !== s) return;
    if (e.code === 4000) { pe.set({ link: "replaced" }); return; }
    pe.set({ link: "closed" }); setTimeout(connect, 1500);
  };
}
const send = (o: unknown) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
export const requestLock = () => send({ type: "lock" });
export const saveAuthorized = (labels: string[]) => send({ type: "authorized", labels });
/** One landmark window; false when it could not be sent. */
export const sendGesture = (id: number, window: number[][]): boolean => {
  if (ws?.readyState !== WebSocket.OPEN || isLocked()) return false;
  ws.send(JSON.stringify({ type: "gesture", id, window })); return true;
};
const AUD = new Uint8Array([65, 85, 68, 49]);                     // "AUD1"
export const sendAudio = (pcm: ArrayBuffer) => {
  if (ws?.readyState !== WebSocket.OPEN || isLocked()) return;
  const out = new Uint8Array(4 + pcm.byteLength); out.set(AUD); out.set(new Uint8Array(pcm), 4); ws.send(out.buffer);
};
export const sendAudioReset = () => send({ type: "audio_reset" });

export async function pump() {
  const s = pe.get(), now = performance.now();
  if (video.srcObject !== s.stream) { video.srcObject = s.stream; if (s.stream) void video.play().catch(() => {}); }
  if (busy && now - sentAt > 12000) busy = false;
  if (busy || now - doneAt < FRAME_GAP_MS || !isLocked() || !s.auth?.authorized.length || !s.runtime || s.runtime.state === "loading" || s.cam !== "live"
    || ws?.readyState !== WebSocket.OPEN || video.readyState < 2 || document.hidden) return;
  busy = true; sentAt = now;
  try { const bmp = await createImageBitmap(video); worker.postMessage(bmp, [bmp]); } catch { busy = false; }
}
worker.onmessage = (e: MessageEvent<ArrayBuffer>) => { if (ws?.readyState === WebSocket.OPEN && isLocked()) ws.send(e.data); else busy = false; };
