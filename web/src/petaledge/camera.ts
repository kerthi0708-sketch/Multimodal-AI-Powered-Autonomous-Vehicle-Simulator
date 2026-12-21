// The one webcam stream of the page (face recognition now, hand gestures in Phase 2). Starts by itself, and again when a
// camera is plugged in. Nothing is recorded.
import { pe, type CamState } from "./store";

const FAIL: Record<string, CamState> = { NotAllowedError: "denied", NotFoundError: "none", OverconstrainedError: "none", NotReadableError: "busy", AbortError: "busy" };
let starting = false;

export async function startCamera() {
  if (starting || pe.get().cam === "live") return;
  if (!navigator.mediaDevices) { pe.set({ cam: "none" }); return; }
  starting = true; pe.set({ cam: "asking" });
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } } });
    stream.getVideoTracks()[0].addEventListener("ended", () => { pe.set({ cam: "none", stream: null, faces: [] }); });
    pe.set({ cam: "live", stream });
  } catch (e) { pe.set({ cam: FAIL[(e as DOMException).name] ?? "none", stream: null }); }
  finally { starting = false; }
}
export function stopCamera() {
  pe.get().stream?.getTracks().forEach((t) => t.stop()); pe.set({ cam: "off", stream: null, faces: [] });
}
navigator.mediaDevices?.addEventListener("devicechange", () => { if (["none", "busy"].includes(pe.get().cam)) void startCamera(); });
