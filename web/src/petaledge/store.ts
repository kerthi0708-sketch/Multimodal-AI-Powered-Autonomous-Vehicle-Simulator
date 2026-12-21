// Shared state of the PetalEdge layer: what the server says (lock, models) + camera, hand gestures, microphone, sound.
import { create } from "zustand";

export interface Face { label: string | null; best: string; similarity: number; margin: number; det: number; box: [number, number, number, number]; eye_px: number }
export interface Auth { mode: "enforce" | "test" | "off"; locked: boolean; status: string; reason: string; driver: string | null; similarity: number | null;
  progress: number; needed: number; min_similarity: number; authorized: string[]; can_edit: boolean }
export interface ModelState { state: "loading" | "ready" | "error"; error: string; model: string | null; labels: string[]; load_ms?: number | null;
  runtime: Record<string, unknown> | null }
export interface Runtime { state: "loading" | "ready" | "error"; error: string; model: string | null; labels: string[];
  models?: { gesture: ModelState; audio: ModelState };
  mappings?: { gesture?: Record<string, string>; audio?: Record<string, string> };
  gesture?: { agree?: number; min_confidence?: number | null; min_margin?: number | null; fps?: number };
  voice?: { min_confidence?: number; movement_min_confidence?: number; safety_min_confidence?: number; agree?: number; cooldown_ms?: number };
  audio_stride_ms?: number }
export type CamState = "off" | "asking" | "live" | "none" | "denied" | "busy";
/** One window's result as shown: the model's label, its confidence and PetalEdge's verdict on it. */
export interface Pred { label: string | null; confidence: number | null; status: string; ms: number | null }
/** One recognized gesture or keyword and what the car did with it. */
export interface CmdEntry { t: number; source: "gesture" | "voice"; label: string; confidence: number; action: string;
  result: "executed" | "rejected" | "ignored"; message: string }
export interface GestureState { state: "off" | "loading" | "tracking" | "error"; error: string; hand: boolean; pred: Pred | null;
  held: string | null; fps: number; delegate: string }
export interface VoiceState { mic: "off" | "asking" | "live" | "none" | "denied" | "busy" | "error"; error: string; level: number; pred: Pred | null;
  /** The driver paused voice control (the microphone keeps running, no keyword acts) */
  paused: boolean }
export interface PEState { link: "connecting" | "open" | "closed" | "replaced"; auth: Auth | null; runtime: Runtime | null; faces: Face[]; faceMs: number | null; error: string;
  cam: CamState; stream: MediaStream | null; muted: boolean; soundBlocked: boolean;
  car: { ignition: boolean; gear: string; mode: string; emergency: boolean; headlights: boolean };
  gesture: GestureState; voice: VoiceState; history: CmdEntry[] }

export const usePE = create<PEState>(() => ({ link: "connecting", auth: null, runtime: null, faces: [], faceMs: null, error: "",
  cam: "off", stream: null, muted: false, soundBlocked: false,
  car: { ignition: false, gear: "P", mode: "MANUAL", emergency: false, headlights: false },
  gesture: { state: "off", error: "", hand: false, pred: null, held: null, fps: 0, delegate: "" },
  voice: { mic: "off", error: "", level: 0, pred: null, paused: false }, history: [] }));
export const pe = { get: usePE.getState, set: usePE.setState };
/** Locked until the server has said otherwise. */
export const isLocked = () => pe.get().auth?.locked ?? true;
export const setGesture = (g: Partial<GestureState>) => pe.set((s) => ({ gesture: { ...s.gesture, ...g } }));
export const setVoice = (v: Partial<VoiceState>) => pe.set((s) => ({ voice: { ...s.voice, ...v } }));
