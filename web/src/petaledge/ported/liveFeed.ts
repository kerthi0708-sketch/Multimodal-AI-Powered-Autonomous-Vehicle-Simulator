/**
 * Incremental counterpart of `processTake` for live classification (Phase 3): one MediaPipe frame in,
 * zero or more 30 Hz schema-ordered rows out.
 *
 * It decides nothing itself. Frame validity is `classifyFrame`, the column order is
 * `frameToChannels` and the grid rows come from the same `resample` a saved take uses, so a row
 * produced here equals the row a take would hold at that time (`liveFeed.test.ts`).
 *
 * Gap policy: only `ok` frames are knots, so a short run of missed frames is interpolated across.
 * When the time between two consecutive `ok` frames exceeds `MAX_GAP_MS` the feed starts a new
 * segment (`reset: true`) - the caller must drop whatever it buffered, so no window spans the gap.
 *
 * Pure: no DOM, no MediaPipe import.
 */
import {
  classifyFrame,
  frameToChannels,
  resample,
  type FrameInput,
  type FrameStatus,
  type PipelineOptions,
  type ResampledRow,
} from "./framePipeline";
import { GRID_INTERVAL_MS, MAX_GAP_MS, type LandmarkSetName } from "./registry";

export interface LiveFeedResult {
  status: FrameStatus;
  /** New grid rows, oldest first. `tMs` is relative to the start of the current segment. */
  rows: ResampledRow[];
  /** True when this frame began a new segment because the subject was lost for too long. */
  reset: boolean;
}

export interface LiveFeed {
  push(frame: FrameInput): LiveFeedResult;
  /** Forget the current segment (camera stopped, tab hidden, tracker restarted). */
  reset(): void;
}

interface Knot {
  t: number;
  v: number[];
}

export function createLiveFeed(set: LandmarkSetName, opts: PipelineOptions = {}): LiveFeed {
  let knots: Knot[] = [];
  let anchorMs = 0;
  let nextRow = 0;

  const clear = () => {
    knots = [];
    anchorMs = 0;
    nextRow = 0;
  };

  return {
    reset: clear,

    push(frame) {
      const status = classifyFrame(set, frame, opts);
      if (status !== "ok") return { status, rows: [], reset: false };

      const last = knots[knots.length - 1];
      // A repeated or backwards timestamp is dropped, as in a take.
      if (last && frame.tMs <= last.t) return { status, rows: [], reset: false };

      let reset = false;
      if (last && frame.tMs - last.t > MAX_GAP_MS) {
        clear();
        reset = true;
      }

      const knot: Knot = { t: frame.tMs, v: frameToChannels(set, frame) };
      if (knots.length === 0) {
        // First knot of a segment: it anchors grid row 0. Rows come only from `resample`, so the
        // first one is emitted with the second knot (a frame later), not special-cased here.
        knots = [knot];
        anchorMs = knot.t;
        nextRow = 0;
        return { status, rows: [], reset };
      }

      knots.push(knot);
      const rows = resample(set, knots, { anchorMs, fromRow: nextRow });
      if (rows.length > 0) nextRow += rows.length;

      // Rows before `nextRow` are final; knots that only served them can go.
      const nextAbs = anchorMs + nextRow * GRID_INTERVAL_MS;
      while (knots.length > 2 && knots[1].t < nextAbs) knots.shift();
      return { status, rows, reset };
    },
  };
}
