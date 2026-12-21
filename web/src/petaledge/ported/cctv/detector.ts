// Not a copy: landmarker.ts imports only the PersonDetector type from PetalEdge's cctv/detector.ts (CCTV body
// tracking, not used here). These two declarations are copied from cctv/detector.ts and cctv/personGate.ts.
import type { FrameSource } from "../landmarker";

export interface PersonBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Finds the people in a picture, as fractions of it (landmarker.ts `createPersonDetector`). */
export interface PersonDetector {
  people(source: FrameSource): PersonBox[];
  close(): void;
}
