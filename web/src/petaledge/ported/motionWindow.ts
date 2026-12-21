// Copied from PetalEdge app/src/hooks/useMotionWindowCutter.ts (the MotionWindowAccumulator class, unchanged) and
// app/src/lib/live-classification-helpers.ts (the MotionWindowFrame type). The React hook around it is not used.

export interface MotionWindowFrame {
  ts: number;
  values: number[];
}

export interface MotionWindowCutterConfig {
  /** From the trained model's `model_metadata.window_size_ms` — authoritative,
   *  never the Impulse row (Batch 3 §2). */
  windowSizeMs: number;
  /** From `model_metadata.window_increase_ms`. Clamped to at least 1ms so a
   *  zero/negative value (a malformed or pre-contract model) can never spin
   *  the emit loop forever. */
  windowIncreaseMs: number;
  /** From `model_metadata.axes.length` — a frame whose `values` length
   *  doesn't match this is dropped and counted rather than silently
   *  reshaped/padded. */
  axisCount: number;
}

export interface MotionWindowCutterPushResult {
  /** Zero, one, or (after a gap in frames) several windows completed by this
   *  push, oldest first. Each window is `(timesteps, axes)` — row `i` is the
   *  `i`-th frame's `values` in original axis order, exactly as the model
   *  was trained (see `_extract_and_normalize`/`_split_channels` on the
   *  backend, which read a window the same way: rows are timesteps). */
  windows: number[][][];
  /** 1 when this push's frame was rejected (axis-count mismatch or a
   *  timestamp older than the last accepted frame), else 0. */
  droppedThisPush: number;
}

/**
 * Pure, framework-free time-based sliding-window accumulator for motion
 * sensor frames — kept independent of React (and of any DOM/testing-library
 * dependency this repo doesn't have; jest here runs with testEnvironment
 * "node") so the buffering/slicing logic can be unit-tested directly.
 *
 * Windowing is time-based, not fixed-frame-count: a window is "complete"
 * once frames spanning at least `windowSizeMs` of the frames' own
 * (stream-supplied) timestamps have arrived, however many frames that took.
 * This is what lets it tolerate a variable frame rate without corrupting
 * window boundaries — a slow patch of frames still produces a
 * correctly-timed window, just built from fewer rows.
 */
export class MotionWindowAccumulator {
  private readonly windowSizeMs: number;
  private readonly windowIncreaseMs: number;
  private readonly axisCount: number;

  private buffer: MotionWindowFrame[] = [];
  private nextWindowStartTs: number | null = null;
  private droppedFrames = 0;

  constructor(config: MotionWindowCutterConfig) {
    this.windowSizeMs = config.windowSizeMs;
    this.windowIncreaseMs = Math.max(1, config.windowIncreaseMs);
    this.axisCount = config.axisCount;
  }

  get totalDropped(): number {
    return this.droppedFrames;
  }

  reset(): void {
    this.buffer = [];
    this.nextWindowStartTs = null;
    this.droppedFrames = 0;
  }

  pushFrame(frame: MotionWindowFrame): MotionWindowCutterPushResult {
    const windows: number[][][] = [];

    if (!Array.isArray(frame.values) || frame.values.length !== this.axisCount) {
      this.droppedFrames += 1;
      return { windows, droppedThisPush: 1 };
    }
    const last = this.buffer[this.buffer.length - 1];
    if (last && frame.ts < last.ts) {
      // Preserve frame order (§4) — an out-of-order/backwards timestamp is
      // dropped rather than reordering the buffer or corrupting a window
      // already in progress.
      this.droppedFrames += 1;
      return { windows, droppedThisPush: 1 };
    }

    this.buffer.push(frame);
    if (this.nextWindowStartTs == null) {
      this.nextWindowStartTs = frame.ts;
    }

    while (
      this.nextWindowStartTs != null &&
      frame.ts - this.nextWindowStartTs >= this.windowSizeMs
    ) {
      const start: number = this.nextWindowStartTs;
      const end: number = start + this.windowSizeMs;
      const windowFrames = this.buffer.filter((f) => f.ts >= start && f.ts < end);
      if (windowFrames.length > 0) {
        windows.push(windowFrames.map((f) => f.values));
      }

      const advanced: number = start + this.windowIncreaseMs;
      this.nextWindowStartTs = advanced;
      // Keep whatever overlaps the next window (increase < size); drop the
      // rest — it can never contribute to a future window.
      const keepFrom = Math.min(advanced, end);
      this.buffer = this.buffer.filter((f) => f.ts >= keepFrom);
    }

    return { windows, droppedThisPush: 0 };
  }
}

