/**
 * Shared frame pipeline (Phase 1; reused unchanged by Phase 3 live classification):
 *
 *   per-frame validity  ->  trim + gap policy  ->  uniform 30 Hz resample  ->  schema column order
 *
 * Pure functions over plain data - no DOM, no MediaPipe import - so capture and live share one
 * implementation and jest can test it in node. The landmarker adapter (not written until the
 * performance spike decides main thread vs worker) only has to turn a MediaPipe result into a
 * `FrameInput`.
 *
 * Coordinates are used exactly as detected, from the unmirrored frame. Mirroring is a display
 * concern and never reaches this module.
 */
import {
  COORD_MAX,
  COORD_MIN,
  DETECTION_THRESHOLD,
  FRAMINGS,
  GRID_INTERVAL_MS,
  INTERPOLATE_MAX_FRAMES,
  MAX_GAP_MS,
  MIN_TAKE_DURATION_MS,
  MIN_VALID_FRAME_RATIO,
  getSet,
  type Framing,
  type LandmarkSetName,
} from "./registry";

export type FrameStatus = "ok" | "none" | "low" | "invalid";
export type CaptureIntent = "hold" | "movement";

export interface LandmarkPoint {
  x: number;
  y: number;
  z: number;
  /** Pose only. Clamped to [0, 1] when written. */
  visibility?: number;
}

export interface FrameInput {
  /** Frame time in ms, monotonic (the timestamp given to `detectForVideo`). */
  tMs: number;
  /** Landmarks of the tracked subject; null or empty when nothing was detected. */
  landmarks: LandmarkPoint[] | null;
  /** Hands: how many hands MediaPipe returned, and the first hand's reported side and score. */
  handCount?: number;
  handedness?: string;
  handednessScore?: number;
  /** Pose: how many poses MediaPipe returned. */
  poseCount?: number;
}

export interface PipelineOptions {
  /** Pose only: which landmarks must be visible. Defaults to "full_body". */
  framing?: Framing;
  intent?: CaptureIntent;
  /**
   * Minimum observed fps for a `movement` take. `undefined` uses PROVISIONAL_MIN_FPS; `null`
   * disables the rule. A `hold` take only warns.
   */
  minFps?: number | null;
}

/**
 * PROVISIONAL: the hard minimums from the plan (Hands 15, Pose-lite 12 fps). They are replaced by
 * the measured values when the camera fps spike (G0.3) is run on real hardware.
 */
export const PROVISIONAL_MIN_FPS: Readonly<Record<LandmarkSetName, number>> = Object.freeze({
  hands: 15,
  pose: 12,
});

/** A take whose minority hand side exceeds this share of frames is flagged (Hands only). */
export const MAX_MINORITY_SIDE_SHARE = 0.2;

// ─── Per-frame status ────────────────────────────────────────────────────────

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function classifyFrame(set: LandmarkSetName, frame: FrameInput, opts: PipelineOptions = {}): FrameStatus {
  const spec = getSet(set);
  const pts = frame.landmarks;
  if (!pts || pts.length === 0) return "none";

  if (set === "hands") {
    const count = frame.handCount ?? 1;
    if (count === 0) return "none";
    if (count !== 1) return "invalid";
    if (pts.length !== spec.nLandmarks) return "invalid";
    if (!finite(frame.handednessScore)) return "invalid";
    if (!allPointsUsable(pts)) return "invalid";
    return frame.handednessScore >= DETECTION_THRESHOLD ? "ok" : "low";
  }

  const count = frame.poseCount ?? 1;
  if (count === 0) return "none";
  if (count !== 1) return "invalid";
  if (pts.length !== spec.nLandmarks) return "invalid";
  if (!allPointsUsable(pts) || !pts.every((p) => finite(p.visibility))) return "invalid";
  const required = FRAMINGS[opts.framing ?? "full_body"];
  return required.every((i) => (pts[i].visibility as number) >= DETECTION_THRESHOLD) ? "ok" : "low";
}

function allPointsUsable(pts: LandmarkPoint[]): boolean {
  return pts.every(
    (p) =>
      finite(p.x) && finite(p.y) && finite(p.z) &&
      p.x >= COORD_MIN && p.x <= COORD_MAX && p.y >= COORD_MIN && p.y <= COORD_MAX,
  );
}

/** One frame in schema column order (no timestamp). The frame must have status "ok". */
export function frameToChannels(set: LandmarkSetName, frame: FrameInput): number[] {
  const pts = frame.landmarks as LandmarkPoint[];
  const out: number[] = [];
  if (set === "hands") {
    for (const p of pts) out.push(p.x, p.y, p.z);
    out.push(isRightHand(frame.handedness) ? 1 : 0);
  } else {
    for (const p of pts) out.push(p.x, p.y, p.z, clamp01(p.visibility as number));
  }
  return out;
}

/** `hand_side` is 1 when MediaPipe reports "Right", else 0 (the *reported* side, not anatomy). */
const isRightHand = (h: string | undefined): boolean => (h ?? "").trim().toLowerCase() === "right";
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

// ─── Take processing ─────────────────────────────────────────────────────────

export type TakeProblemCode =
  | "no_subject"
  | "too_short"
  | "too_many_missed"
  | "gap_too_long"
  | "hand_switched"
  | "tracking_too_slow";

export interface TakeProblem {
  code: TakeProblemCode;
  message: string;
}

export interface ResampledRow {
  /** Milliseconds on the 30 Hz grid, 3 decimals. */
  tMs: number;
  /** Schema column order, `channels(set)`. */
  values: number[];
}

export interface TakeStats {
  fpsObserved: number;
  validFrameRatio: number;
  /** Non-ok frames inside interior runs of at most INTERPOLATE_MAX_FRAMES. */
  interpolatedFrames: number;
  /** Every other non-ok frame: trimmed ends and longer interior runs. */
  rejectedFrames: number;
  /** Longest time between two consecutive ok frames, after trimming. */
  longestGapMs: number;
  durationMs: number;
  /** Hands: share of ok frames on the majority side (1 = never switched). */
  sideMajority?: number;
  /** Pose: mean visibility over every landmark of every ok frame. */
  meanVisibility?: number;
}

export interface TakeResult {
  rows: ResampledRow[];
  stats: TakeStats;
  /** Reasons the take cannot be saved. Empty means saveable. */
  problems: TakeProblem[];
  /** Non-blocking notes (a slow `hold` take). */
  warnings: TakeProblem[];
  saveable: boolean;
}

const EMPTY_STATS: TakeStats = {
  fpsObserved: 0, validFrameRatio: 0, interpolatedFrames: 0, rejectedFrames: 0, longestGapMs: 0, durationMs: 0,
};

export function processTake(set: LandmarkSetName, frames: FrameInput[], opts: PipelineOptions = {}): TakeResult {
  const intent = opts.intent ?? "movement";
  const statuses = frames.map((f) => classifyFrame(set, f, opts));
  const okIdx = statuses.flatMap((s, i) => (s === "ok" ? [i] : []));

  if (okIdx.length === 0) {
    return fail({ ...EMPTY_STATS, rejectedFrames: frames.length }, [
      { code: "no_subject", message: noSubjectMessage(set) },
    ]);
  }

  // Trim leading and trailing frames that are not ok.
  const first = okIdx[0];
  const last = okIdx[okIdx.length - 1];
  const span = frames.slice(first, last + 1);
  const spanStatus = statuses.slice(first, last + 1);

  // Partition the non-ok frames: short interior runs are "interpolated", the rest "rejected".
  let interpolated = 0;
  let rejected = first + (frames.length - 1 - last);
  for (let i = 0; i < spanStatus.length; ) {
    if (spanStatus[i] === "ok") { i++; continue; }
    let j = i;
    while (j < spanStatus.length && spanStatus[j] !== "ok") j++;
    if (j - i <= INTERPOLATE_MAX_FRAMES) interpolated += j - i;
    else rejected += j - i;
    i = j;
  }

  // Knots: ok frames only, strictly increasing in time.
  const knots: { t: number; v: number[] }[] = [];
  for (const i of okIdx) {
    const f = frames[i];
    if (knots.length && f.tMs <= knots[knots.length - 1].t) continue; // drop a repeated / backwards timestamp
    knots.push({ t: f.tMs, v: frameToChannels(set, f) });
  }

  const okFrames = okIdx.map((i) => frames[i]);
  const spanMs = span[span.length - 1].tMs - span[0].tMs;
  const fpsObserved = spanMs > 0 ? (span.length - 1) / (spanMs / 1000) : 0;
  const validFrameRatio = okIdx.length / span.length;

  let longestGapMs = 0;
  for (let k = 1; k < knots.length; k++) longestGapMs = Math.max(longestGapMs, knots[k].t - knots[k - 1].t);

  const stats: TakeStats = {
    fpsObserved: round(fpsObserved, 2),
    validFrameRatio: round(validFrameRatio, 4),
    interpolatedFrames: interpolated,
    rejectedFrames: rejected,
    longestGapMs: round(longestGapMs, 1),
    durationMs: 0,
  };

  if (set === "hands") {
    const right = okFrames.filter((f) => isRightHand(f.handedness)).length;
    stats.sideMajority = round(Math.max(right, okFrames.length - right) / okFrames.length, 4);
  } else {
    let sum = 0;
    for (const f of okFrames) for (const p of f.landmarks as LandmarkPoint[]) sum += clamp01(p.visibility as number);
    stats.meanVisibility = round(sum / (okFrames.length * getSet(set).nLandmarks), 4);
  }

  const rows = resample(set, knots);
  stats.durationMs = rows.length ? rows[rows.length - 1].tMs : 0;

  // Decide.
  const problems: TakeProblem[] = [];
  const warnings: TakeProblem[] = [];
  if (stats.durationMs < MIN_TAKE_DURATION_MS) {
    problems.push({ code: "too_short", message: `Only ${stats.durationMs.toFixed(0)} ms was tracked; at least ${MIN_TAKE_DURATION_MS} ms is needed.` });
  }
  if (stats.validFrameRatio < MIN_VALID_FRAME_RATIO) {
    problems.push({
      code: "too_many_missed",
      message: `Too many missed frames: ${(stats.validFrameRatio * 100).toFixed(0)}% tracked, at least ${MIN_VALID_FRAME_RATIO * 100}% is needed.`,
    });
  }
  if (stats.longestGapMs > MAX_GAP_MS) {
    problems.push({ code: "gap_too_long", message: lostMessage(set, stats.longestGapMs) });
  }
  if (set === "hands" && (stats.sideMajority as number) < 1 - MAX_MINORITY_SIDE_SHARE) {
    problems.push({ code: "hand_switched", message: "The tracked hand switched sides during the take. Show one hand." });
  }
  const minFps = opts.minFps === undefined ? PROVISIONAL_MIN_FPS[set] : opts.minFps;
  if (minFps != null && stats.fpsObserved < minFps) {
    const slow: TakeProblem = {
      code: "tracking_too_slow",
      message: `Tracking ran at ${stats.fpsObserved.toFixed(1)} fps; ${minFps} fps is needed for a movement.`,
    };
    (intent === "movement" ? problems : warnings).push(slow);
  }

  return { rows, stats, problems, warnings, saveable: problems.length === 0 };
}

function fail(stats: TakeStats, problems: TakeProblem[]): TakeResult {
  return { rows: [], stats, problems, warnings: [], saveable: false };
}

const noSubjectMessage = (set: LandmarkSetName): string =>
  set === "hands" ? "No hand was tracked. Show your hand to the camera." : "No body was tracked. Step back so your shoulders and hips are visible.";

const lostMessage = (set: LandmarkSetName, ms: number): string =>
  `${set === "hands" ? "The hand" : "The body"} was lost for ${ms.toFixed(0)} ms; the longest allowed gap is ${MAX_GAP_MS} ms.`;

// ─── Resampling ──────────────────────────────────────────────────────────────

/**
 * Linear interpolation per channel onto a uniform 30 Hz grid starting at the first knot.
 * `hand_side` is categorical, so it takes the nearest knot instead of a blend; Pose visibility
 * stays within [0, 1] because both neighbours are.
 */
export function resample(
  set: LandmarkSetName,
  knots: { t: number; v: number[] }[],
  /**
   * Live use only (`liveFeed.ts`): a take passes nothing. `anchorMs` is the time of grid row 0 when
   * `knots` has been trimmed so it no longer starts there, and `fromRow` skips rows already emitted.
   * Rows are computed by the same code either way, so a live row equals the take row.
   */
  opts: { anchorMs?: number; fromRow?: number } = {},
): ResampledRow[] {
  if (knots.length < 2) return knots.length ? [{ tMs: 0, values: knots[0].v.slice() }] : [];
  const spec = getSet(set);
  const sideCol = set === "hands" ? spec.channels.indexOf("hand_side") : -1;
  const t0 = opts.anchorMs ?? knots[0].t;
  const totalMs = knots[knots.length - 1].t - t0;
  const n = Math.floor(totalMs / GRID_INTERVAL_MS + 1e-9);
  const rows: ResampledRow[] = [];
  let seg = 0;
  for (let k = opts.fromRow ?? 0; k <= n; k++) {
    const u = k * GRID_INTERVAL_MS;
    const abs = t0 + u;
    while (seg < knots.length - 2 && knots[seg + 1].t < abs) seg++;
    const a = knots[seg];
    const b = knots[seg + 1];
    const w = b.t === a.t ? 0 : Math.min(1, Math.max(0, (abs - a.t) / (b.t - a.t)));
    const values = a.v.map((av, c) => (c === sideCol ? (w < 0.5 ? av : b.v[c]) : av + (b.v[c] - av) * w));
    rows.push({ tMs: round(u, 3), values });
  }
  return rows;
}

const round = (n: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};
