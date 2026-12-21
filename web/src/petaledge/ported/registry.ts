/**
 * Landmark set registry (v1): the TypeScript mirror of
 * `api/app/motion/landmarks/registry.py`. The two must agree exactly — channel names, their order,
 * the schema version and the quality constants — and `registry.test.ts` plus the backend's
 * `test_landmark_registry_drift.py` fail when they do not.
 *
 * Pure data and functions: no DOM, no MediaPipe import, so it loads in jest's node environment and
 * can be shared by the capture page and live classification.
 *
 * Changing a set's channels, their order or their meaning requires a new `schemaVersion` (in both
 * files); v1 is never edited in place.
 */

// ─── Constants shared by every set ───────────────────────────────────────────

export const MODE_MEDIAPIPE = "mediapipe";
export const MOTION_INPUT_MODES = ["sensor", MODE_MEDIAPIPE] as const;

/** Uniform storage grid every take is resampled to (a storage convention, not a fidelity claim). */
export const RESAMPLE_HZ = 30;
export const GRID_INTERVAL_MS = 1000 / RESAMPLE_HZ;
export const GRID_STEP_TOLERANCE_MS = 2.0;
export const GRID_RATE_TOLERANCE_HZ = 0.05;

/** Take-level quality rules (docs/Mediapipe/01-foundation-and-acquisition.md, "Frame pipeline"). */
export const MIN_CSV_ROWS = 15;
export const MIN_TAKE_DURATION_MS = 500;
export const MIN_VALID_FRAME_RATIO = 0.8;
export const MAX_GAP_MS = 300;
export const INTERPOLATE_MAX_FRAMES = 3;
export const DETECTION_THRESHOLD = 0.5;

/** x / y are normalized to the image but can fall outside [0, 1] for a partly visible subject. */
export const COORD_MIN = -0.5;
export const COORD_MAX = 1.5;

/** Required landmark indexes per Pose framing. */
export const FRAMINGS = {
  full_body: [11, 12, 23, 24], // shoulders and hips
  upper_body: [11, 12], // shoulders
} as const;
export type Framing = keyof typeof FRAMINGS;

// ─── Sets ────────────────────────────────────────────────────────────────────

export type LandmarkSetName = "hands" | "pose";

export interface LandmarkSetSpec {
  readonly name: LandmarkSetName;
  readonly displayName: string;
  readonly task: string;
  readonly modelAssets: readonly string[];
  readonly sensorType: string;
  readonly schemaVersion: number;
  readonly nLandmarks: number;
  /** Column order = MediaPipe landmark index order. The CSV header is `["timestamp", ...channels]`. */
  readonly channels: readonly string[];
}

const pad2 = (i: number): string => String(i).padStart(2, "0");

function buildChannels(prefix: string, count: number, axes: string, tail: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    for (const axis of axes) out.push(`${prefix}_${pad2(i)}_${axis}`);
  }
  return out.concat(tail);
}

const HANDS: LandmarkSetSpec = Object.freeze({
  name: "hands",
  displayName: "Hands",
  task: "HandLandmarker",
  modelAssets: Object.freeze(["hand_landmarker.task"]),
  sensorType: "mediapipe_hands",
  schemaVersion: 1,
  nLandmarks: 21,
  // hand_00_x, hand_00_y, hand_00_z ... hand_20_z, hand_side   (64 channels)
  channels: Object.freeze(buildChannels("hand", 21, "xyz", ["hand_side"])),
});

const POSE: LandmarkSetSpec = Object.freeze({
  name: "pose",
  displayName: "Body pose",
  task: "PoseLandmarker",
  modelAssets: Object.freeze(["pose_landmarker_lite.task", "pose_landmarker_full.task"]),
  sensorType: "mediapipe_pose",
  schemaVersion: 1,
  nLandmarks: 33,
  // pose_00_x, pose_00_y, pose_00_z, pose_00_v ... pose_32_v   (132 channels)
  channels: Object.freeze(buildChannels("pose", 33, "xyzv")),
});

export const LANDMARK_SETS: Readonly<Record<LandmarkSetName, LandmarkSetSpec>> = Object.freeze({
  hands: HANDS,
  pose: POSE,
});
export const LANDMARK_SET_NAMES: readonly LandmarkSetName[] = Object.freeze(["hands", "pose"]);
export const LANDMARK_SENSOR_TYPES: readonly string[] = Object.freeze(
  LANDMARK_SET_NAMES.map((n) => LANDMARK_SETS[n].sensorType),
);

// ─── Lookups ─────────────────────────────────────────────────────────────────

export function isValidSet(name: unknown): name is LandmarkSetName {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(LANDMARK_SETS, name);
}

export function getSet(name: string): LandmarkSetSpec {
  if (!isValidSet(name)) {
    throw new Error(`Unknown landmark set "${name}"; expected one of ${LANDMARK_SET_NAMES.join(", ")}`);
  }
  return LANDMARK_SETS[name];
}

export const channelsOf = (name: string): readonly string[] => getSet(name).channels;
export const sensorTypeOf = (name: string): string => getSet(name).sensorType;
export const schemaVersionOf = (name: string): number => getSet(name).schemaVersion;
