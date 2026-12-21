/**
 * What the live page shows for a stream of per-window predictions (Phase 3). Pure state machines.
 *
 * One window result is only one vote. A static pose is a state to hold, a dynamic motion is an event
 * to detect, so the two modes turn votes into a display differently:
 *
 *  - static:  the label is held once `agree` consecutive windows agree (debounce, default 3);
 *  - dynamic: an event is reported while the majority of the last K windows agree on one label that
 *             is not `idle`; otherwise there is no movement.
 *
 * Classification and rejection are separate questions. The model always names a best class (the
 * *candidate*); the server then says how far that candidate can be trusted: `prediction_status` is
 * "accepted" (recognized), "uncertain" (plausible, not verified) or "unknown" (not like anything it was
 * trained on). A window votes one of three ways:
 *  - a label:   accepted, at or above `minConfidence`, leading the runner-up by `minMargin` (static only);
 *  - "unsure":  the server said uncertain, or its confidence is below `minConfidence`, or its top label
 *               leads the second by less than `minMargin`: there is a candidate, but it is not named;
 *  - "unknown": the server said unknown.
 * Neither unsure nor unknown can ever be the shown label, and neither erases the candidate.
 *
 * Consecutive windows overlap (75% by default), so three agreeing windows are far less evidence than
 * three independent ones. When votes carry a time `t`, a run of agreeing windows is only continuous while
 * its windows follow each other within `maxGapMs`, and it must cover `minSpanMs` before it counts.
 *
 * A held label does not hide persistent doubt: when half or more of the last `recentWindows` windows were
 * not accepted, the held label is shown as uncertain (its label stays as the candidate) until that passes.
 *
 * `minConfidence` defaults to the model's own reject threshold when the model has one; the constant below
 * is only the fallback for a model trained before that existed.
 */

export const IDLE_LABEL = "idle";
/** Fallback when the model carries no reject threshold. Not derived from real-camera validation scores. */
export const DEFAULT_MIN_CONFIDENCE = 0.5;
/** Static only: top-1 must lead top-2 by at least this much (probability points). */
export const DEFAULT_MIN_MARGIN = 0.2;
/** Static only: consecutive agreeing windows needed to change the held label. */
export const DEFAULT_AGREE = 3;
/** The held label is dropped once no hand has been tracked for this long. */
export const NO_HAND_EXPIRE_MS = 400;
/** Static only: how many of the latest windows are looked at for persistent doubt. */
export const DEFAULT_RECENT_WINDOWS = 6;
/** Static only: this share of the latest windows being not accepted turns a held label into "uncertain". */
export const PERSISTENT_DOUBT_SHARE = 0.5;

export type PredictionStatus = "accepted" | "uncertain" | "unknown";

export interface WindowVote {
  label: string;
  confidence: number;
  /** The second-best probability, to apply `minMargin`. Absent: no margin check. */
  second?: number | null;
  /** The server's verdict on the candidate. Absent: derived from `unknown` (an older server). */
  status?: PredictionStatus;
  /** The model rejected this window as a shape it was not trained on (older servers; `status` supersedes it). */
  unknown?: boolean;
  /** When the window ended, in ms on any steadily increasing clock. Absent: no time rules. */
  t?: number;
}

/** A vote that is too uncertain to count for any label. */
const UNSURE = Symbol("unsure");
/** A vote the model rejected. */
const UNKNOWN = Symbol("unknown");
type Candidate = string | typeof UNSURE | typeof UNKNOWN;

/** The second-highest probability in `scores`, or null with fewer than two. */
export function secondOf(scores: Record<string, number> | null | undefined): number | null {
  const values = Object.values(scores ?? {}).filter((n) => typeof n === "number" && Number.isFinite(n)).sort((a, b) => b - a);
  return values.length >= 2 ? values[1] : null;
}

/** The status a vote carries: the server's, else "unknown" for a rejected window of an older server, else "accepted". */
export function statusOf(v: Pick<WindowVote, "status" | "unknown">): PredictionStatus {
  if (v.status === "accepted" || v.status === "uncertain" || v.status === "unknown") return v.status;
  return v.unknown ? "unknown" : "accepted";
}

const candidateOf = (v: WindowVote, minConfidence: number, minMargin: number): Candidate => {
  const status = statusOf(v);
  if (status === "unknown") return UNKNOWN;
  if (status === "uncertain") return UNSURE;
  if (!(v.confidence >= minConfidence)) return UNSURE;
  if (minMargin > 0 && typeof v.second === "number" && v.confidence - v.second < minMargin) return UNSURE;
  return v.label;
};

const statusOfCandidate = (c: Candidate): PredictionStatus => (c === UNKNOWN ? "unknown" : c === UNSURE ? "uncertain" : "accepted");

/** True for a window that may count toward a verdict: accepted by the model and not unsure. */
export function isSureVote(v: WindowVote, minConfidence: number = DEFAULT_MIN_CONFIDENCE, minMargin: number = 0): boolean {
  return typeof candidateOf(v, minConfidence, minMargin) === "string";
}

/** True when no hand has been tracked for longer than `ttlMs` (or never). */
export function handLost(nowMs: number, lastHandMs: number | null, ttlMs: number = NO_HAND_EXPIRE_MS): boolean {
  return lastHandMs === null || nowMs - lastHandMs > ttlMs;
}

// ─── Static ──────────────────────────────────────────────────────────────────

export interface StaticDecision {
  /** The held label; null before the first stable decision or while the held state is unsure / unknown. */
  label: string | null;
  /** True when the last stable decision was "unsure" (nothing is named), or a held label is in persistent doubt. */
  unsure: boolean;
  /** True when the last stable decision was "unknown": the model rejected the shape. */
  unknown: boolean;
  /** True on the window that changed the held label to a new, sure label (announce it once). */
  changed: boolean;
  /** What is shown: the held label's status, null before the first stable decision. */
  status: PredictionStatus | null;
  /** The model's best guess behind an unsure / unknown state (never shown as an answer), else null. */
  candidate: string | null;
}

export interface StaticDecider {
  push(vote: WindowVote): StaticDecision;
  /** Forget everything (the hand left, or the session restarted). */
  reset(): void;
}

export interface StaticDeciderOptions {
  minConfidence?: number;
  minMargin?: number;
  agree?: number;
  /** Window stride; sets the defaults of the two time rules below. Absent: no time rules unless given. */
  strideMs?: number;
  /** A run ends when the next window ends later than this after the previous one. Default 3 strides. */
  maxGapMs?: number;
  /** A run must cover at least this long (first to last window end). Default 90% of (agree - 1) strides. */
  minSpanMs?: number;
  /** How many of the latest windows are checked for persistent doubt. Default DEFAULT_RECENT_WINDOWS. */
  recentWindows?: number;
  /** Share of those windows not accepted that turns a held label into "uncertain". Default PERSISTENT_DOUBT_SHARE. */
  doubtShare?: number;
}

/** The most frequent label in `labels` (the earliest on a tie), or null when empty. */
function dominantLabel(labels: string[]): string | null {
  const counts = new Map<string, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  let best: string | null = null;
  let bestN = 0;
  counts.forEach((n, l) => {
    if (n > bestN) {
      best = l;
      bestN = n;
    }
  });
  return best;
}

export function createStaticDecider(opts: StaticDeciderOptions = {}): StaticDecider {
  const minConfidence = opts.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const minMargin = opts.minMargin ?? DEFAULT_MIN_MARGIN;
  const agree = Math.max(1, opts.agree ?? DEFAULT_AGREE);
  const maxGapMs = opts.maxGapMs ?? (opts.strideMs ? 3 * opts.strideMs : Infinity);
  const minSpanMs = opts.minSpanMs ?? (opts.strideMs ? 0.9 * (agree - 1) * opts.strideMs : 0);
  const recentWindows = Math.max(agree, opts.recentWindows ?? DEFAULT_RECENT_WINDOWS);
  const doubtShare = opts.doubtShare ?? PERSISTENT_DOUBT_SHARE;
  let held: Candidate | null = null;
  let pending: Candidate | null = null;
  let run = 0;
  let runStart: number | null = null;
  let lastT: number | null = null;
  let recent: { status: PredictionStatus; label: string }[] = [];

  const doubtful = (): boolean => {
    const bad = recent.filter((r) => r.status !== "accepted").length;
    return bad > 0 && bad >= Math.ceil(recent.length * doubtShare) && bad >= 2;
  };

  const view = (changed: boolean): StaticDecision => {
    const label = typeof held === "string" ? held : null;
    const inDoubt = label !== null && doubtful();
    const unsure = held === UNSURE || inDoubt;
    const unknown = held === UNKNOWN;
    const status: PredictionStatus | null = held === null ? null : inDoubt ? "uncertain" : statusOfCandidate(held);
    // The candidate behind a state that names nothing: the label that was held, else the label the recent windows lean to.
    const candidate = inDoubt ? label : unsure || unknown ? dominantLabel(recent.map((r) => r.label)) : null;
    return { label: inDoubt ? null : label, unsure, unknown, changed: changed && !inDoubt, status, candidate };
  };

  return {
    reset() {
      held = null;
      pending = null;
      run = 0;
      runStart = null;
      lastT = null;
      recent = [];
    },
    push(vote) {
      const c = candidateOf(vote, minConfidence, minMargin);
      const t = typeof vote.t === "number" ? vote.t : null;
      if (t !== null && lastT !== null && t - lastT > maxGapMs) {
        pending = null;
        run = 0;
        runStart = null;
      }
      if (t !== null) lastT = t;
      recent = [...recent, { status: statusOfCandidate(c), label: vote.label }].slice(-recentWindows);
      if (c === pending) run += 1;
      else {
        pending = c;
        run = 1;
        runStart = t;
      }
      const spanOk = t === null || runStart === null || t - runStart >= minSpanMs;
      if (run >= agree && spanOk && c !== held) {
        held = c;
        // Doubt is judged on the windows since this state began, so a label that has just replaced a stretch of
        // unsure windows is not held back by them.
        recent = recent.slice(-run);
        return view(typeof c === "string");
      }
      return view(false);
    },
  };
}

// ─── Dynamic ─────────────────────────────────────────────────────────────────

export interface DynamicDecision {
  /** The movement being reported now, or null when none is (see `state` for why). */
  event: string | null;
  /** True on the window where a new event began (count it once). */
  started: boolean;
  /** Events begun since the last reset. */
  eventCount: number;
}

export interface DynamicDecider {
  push(vote: WindowVote): DynamicDecision;
  reset(): void;
}

export function createDynamicDecider(opts: { k: number; minConfidence?: number; idleLabel?: string }): DynamicDecider {
  const k = Math.max(1, Math.floor(opts.k));
  const minConfidence = opts.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const idle = (opts.idleLabel ?? IDLE_LABEL).toLowerCase();
  let recent: Candidate[] = [];
  let current: string | null = null;
  let count = 0;

  return {
    reset() {
      recent = [];
      current = null;
      count = 0;
    },
    push(vote) {
      recent.push(candidateOf(vote, minConfidence, 0));
      if (recent.length > k) recent = recent.slice(-k);

      // Majority of K: more than half of K windows, so nothing is reported until K have arrived
      // or the same label fills more than half of them.
      const tally = new Map<string, number>();
      for (const c of recent) if (typeof c === "string") tally.set(c, (tally.get(c) ?? 0) + 1);
      let top: string | null = null;
      let topCount = 0;
      tally.forEach((n, label) => {
        if (n > topCount) {
          top = label;
          topCount = n;
        }
      });
      const majority = top !== null && topCount * 2 > k ? (top as string) : null;
      const next = majority !== null && majority.toLowerCase() !== idle ? majority : null;

      const started = next !== null && next !== current;
      if (started) count += 1;
      current = next;
      return { event: current, started, eventCount: count };
    },
  };
}

// ─── What the server says about one window ───────────────────────────────────

export const UNKNOWN_LABEL = "Unknown";
export const UNCERTAIN_LABEL = "Uncertain";

/** The measured values behind a status (the live result's `reject`). Every field may be missing. */
export interface RejectEvidence {
  min_confidence?: number | null;
  min_margin?: number | null;
  /** Distance of the window to the training windows of the candidate class, in standardized units. */
  feature_distance?: number | null;
  /** The farthest distance a recorded take reached when it was left out of the fit. */
  max_distance?: number | null;
  /** The class whose training windows the window is closest to, whatever the model said. */
  shape_label?: string | null;
  shape_distance?: number | null;
  /** The same check after turning the hand upright, when the window sits outside the trained orientations. */
  orientation?: {
    roll_deg?: number;
    trained_roll_deg?: [number, number];
    roll_gap_deg?: number;
    distance?: number;
    max_distance?: number;
    shape_label?: string;
  } | null;
}

export interface Candidate3 {
  label: string;
  score: number;
}

/** One window's prediction, split into the model's candidate and the verdict on it. */
export interface WindowPrediction {
  status: PredictionStatus;
  /** Why the candidate is not simply accepted (`feature_distance`, `unfamiliar_orientation`, `class_mismatch`, `low_confidence`, `ambiguous`, ...). */
  reason: string | null;
  /** The model's best class (`predicted_label`). It is the answer only when `status` is "accepted". */
  label: string | null;
  /** The model's raw score for it (`model_confidence`): reliable only for an accepted window. */
  confidence: number | null;
  /** Best classes with their scores, largest first. */
  candidates: Candidate3[];
  featureDistance: number | null;
  evidence: RejectEvidence | null;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** Read a live window result. An older server (no `prediction_status`) is read from `unknown` / `label` / `confidence` / `scores`. */
export function readWindowPrediction(data: Record<string, any> | null | undefined): WindowPrediction {
  const d = data ?? {};
  const scores: Record<string, number> = d.scores && typeof d.scores === "object" ? d.scores : {};
  const fromScores = Object.entries(scores)
    .filter(([, v]) => finite(v))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([label, score]) => ({ label, score }));
  const candidates: Candidate3[] = Array.isArray(d.candidates)
    ? d.candidates.filter((c: any) => c && typeof c.label === "string" && finite(c.score)).map((c: any) => ({ label: c.label, score: c.score }))
    : fromScores;
  const status = statusOf({ status: d.prediction_status, unknown: d.unknown === true });
  const label = typeof d.predicted_label === "string" ? d.predicted_label : typeof d.label === "string" ? d.label : null;
  const confidence = finite(d.model_confidence) ? d.model_confidence : finite(d.confidence) ? d.confidence : null;
  const evidence = d.reject && typeof d.reject === "object" ? (d.reject as RejectEvidence) : null;
  return {
    status,
    reason: typeof d.reject_reason === "string" ? d.reject_reason : null,
    label,
    confidence,
    candidates,
    featureDistance: finite(d.feature_distance) ? d.feature_distance : finite(evidence?.feature_distance) ? (evidence?.feature_distance as number) : null,
    evidence,
  };
}

export interface PageCutoffs {
  /** The confidence the window must reach to be recognized: the page's slider, never below the model's own. */
  minConfidence: number;
  /** Static only: how far the best class must lead the runner-up (probability points). 0 or absent: not checked. */
  minMargin?: number;
  /** The runner-up's score, for the margin. */
  second?: number | null;
}

/**
 * The verdict the page shows for one window: the server's verdict with the confidence cut-off set by this
 * page's slider instead of the one the model was calibrated with.
 *
 *  - accepted by the server but under the slider (or inside the margin) -> `uncertain`;
 *  - `uncertain` ONLY because the model's score was under its calibrated floor (`low_confidence`) but at or above
 *    the slider -> `accepted`. The server issues that verdict after the shape already passed the distance check,
 *    so the score is the only thing left and the slider is what decides it, in both directions.
 *
 * Every other verdict is the server's and is never changed: a distance rejection (`unknown`), a class mismatch,
 * an unfamiliar orientation or an ambiguous split stays exactly as it was, whatever the slider says.
 */
export function presentPrediction(p: WindowPrediction, cut: PageCutoffs): WindowPrediction {
  if (p.label === null || p.confidence === null) return p;
  const confident = p.confidence >= cut.minConfidence;
  const margin = cut.minMargin ?? 0;
  const clear = !(margin > 0 && typeof cut.second === "number" && p.confidence - cut.second < margin);
  const evidence = { ...(p.evidence ?? {}), min_confidence: cut.minConfidence };
  if (p.status === "accepted" && !(confident && clear)) {
    return { ...p, status: "uncertain", reason: confident ? "ambiguous" : "low_confidence", evidence };
  }
  if (p.status === "uncertain" && p.reason === "low_confidence" && confident && clear) {
    return { ...p, status: "accepted", reason: null, evidence };
  }
  return p;
}

/** The vote a window casts: the candidate with the server's verdict on it. */
export function voteOf(p: WindowPrediction, second: number | null, t?: number): WindowVote {
  return { label: p.label ?? "", confidence: p.confidence ?? 0, second, status: p.status, t };
}

// ─── How to present a window ─────────────────────────────────────────────────

export interface PredictionView {
  status: PredictionStatus;
  /** "Recognized" / "Uncertain" / "Unknown". */
  badge: string;
  /** The large text: the label only for an accepted window, else "Uncertain" / "Unknown". */
  headline: string;
  /** The model's best guess, apart from the verdict. `trusted` is true only for an accepted window. */
  candidate: { label: string; score: number; trusted: boolean } | null;
  /** The scores to list: the best classes, so a split between two shows both. */
  scores: Candidate3[];
  explanation: string | null;
  /** Short measured facts (distance against the limit, hand rotation). */
  evidence: string[];
  nextStep: string | null;
}

const pct = (n: number) => `${Math.round(n * 100)}%`;
const deg = (n: number) => `${Math.round(n)}°`;
const times = (n: number) => (n >= 10 ? `${Math.round(n)}×` : `${n.toFixed(1)}×`);

/**
 * The text for one window. The model's best class is always shown as a *candidate* with its raw score; it
 * is only called the answer ("Recognized") when the server accepted it. An unknown window keeps its
 * candidate for diagnosis but says plainly that it is not a reliable classification.
 */
export function describePrediction(p: WindowPrediction, opts: { set?: "hands" | "pose" } = {}): PredictionView {
  const thing = opts.set === "pose" ? "pose" : "hand shape";
  const cand = p.label !== null && p.confidence !== null ? { label: p.label, score: p.confidence } : null;
  const view = (partial: Omit<PredictionView, "scores" | "candidate"> & { candidate?: PredictionView["candidate"] }): PredictionView => ({
    scores: p.candidates,
    candidate: cand ? { ...cand, trusted: p.status === "accepted" } : null,
    ...partial,
  });
  const ev = p.evidence;
  const label = p.label ?? "this class";

  if (p.status === "accepted") {
    return view({ status: "accepted", badge: "Recognized", headline: p.label ?? UNKNOWN_LABEL, explanation: null, evidence: [], nextStep: null });
  }

  if (p.status === "uncertain") {
    const evidence: string[] = [];
    let explanation: string;
    let nextStep: string | null = null;
    const o = ev?.orientation;
    switch (p.reason) {
      case "unfamiliar_orientation": {
        const roll = finite(o?.roll_deg) ? ` about ${deg(o!.roll_deg as number)}` : "";
        const range = Array.isArray(o?.trained_roll_deg) ? ` (the training takes covered ${deg(o!.trained_roll_deg![0])} to ${deg(o!.trained_roll_deg![1])})` : "";
        explanation = `The ${thing} is turned${roll} from how it was held in training${range}. With that turn removed it matches ${label}, but the model has not seen this orientation, so ${label} is likely, not verified.`;
        if (finite(o?.distance) && finite(o?.max_distance)) evidence.push(`Distance to ${label} with the turn removed: ${o!.distance!.toFixed(2)} (limit ${o!.max_distance!.toFixed(2)}).`);
        nextStep = `Record takes of ${label} held this way and retrain to have it recognised.`;
        break;
      }
      case "class_mismatch": {
        const shape = ev?.shape_label ?? o?.shape_label ?? "another class";
        explanation = `The model says ${label}${cand ? ` (${pct(cand.score)})` : ""}, but the ${thing} is closer to ${shape}. The two disagree, so neither is verified.`;
        break;
      }
      case "low_confidence": {
        const floor = finite(ev?.min_confidence) ? ` (${pct(ev!.min_confidence as number)})` : "";
        explanation = `The model's score for ${label}${cand ? ` (${pct(cand.score)})` : ""} is below the minimum confidence${floor}.`;
        break;
      }
      case "ambiguous": {
        const [a, b] = p.candidates;
        explanation = a && b ? `The model is split between ${a.label} (${pct(a.score)}) and ${b.label} (${pct(b.score)}); it does not lead by enough to name one.` : "The model does not lead by enough to name one class.";
        break;
      }
      default:
        explanation = `${label} is a candidate, but it could not be verified.`;
    }
    return view({ status: "uncertain", badge: "Uncertain", headline: UNCERTAIN_LABEL, explanation, evidence, nextStep });
  }

  // unknown
  const evidence: string[] = [];
  let explanation = `This ${thing} does not look like anything this model was trained on, so ${label} would be a guess, not a classification.`;
  if (p.reason === "feature_distance") {
    if (finite(p.featureDistance) && finite(ev?.max_distance) && (ev!.max_distance as number) > 0) {
      evidence.push(`${times(p.featureDistance / (ev!.max_distance as number))} the farthest distance a recorded take reached (${p.featureDistance.toFixed(2)} against ${(ev!.max_distance as number).toFixed(2)}).`);
    }
    const o = ev?.orientation;
    if (finite(o?.distance) && finite(o?.max_distance) && (o!.max_distance as number) > 0) {
      evidence.push(`Turned back by ${deg(o!.roll_deg ?? 0)} it is still ${times((o!.distance as number) / (o!.max_distance as number))} the limit, so rotation alone does not explain it.`);
    } else if (finite(o?.roll_deg)) {
      evidence.push(`The hand is turned ${deg(o!.roll_deg as number)}.`);
    }
  } else if (p.reason === "max_abs_z" || p.reason === "features_over_3") {
    explanation = `At least one measurement of this ${thing} lies outside the range of the training takes, so ${label} would be a guess, not a classification.`;
  }
  return view({
    status: "unknown",
    badge: "Unknown",
    headline: UNKNOWN_LABEL,
    explanation,
    evidence,
    nextStep: "To have it recognised, record several takes of it from the angle you hold it and retrain.",
  });
}

// ─── Across a session ────────────────────────────────────────────────────────

export interface StatusCounts {
  accepted: number;
  uncertain: number;
  unknown: number;
}

export interface SessionCertainty {
  total: number;
  counts: StatusCounts;
  /** Half or more of the windows were not accepted: a verdict from the accepted ones alone would overstate it. */
  doubtful: boolean;
  text: string;
}

/** The windows of a session by status; `doubtful` keeps persistent uncertainty visible next to the verdict. */
export function summarizeStatuses(counts: StatusCounts): SessionCertainty {
  const total = counts.accepted + counts.uncertain + counts.unknown;
  const notAccepted = counts.uncertain + counts.unknown;
  const text = total === 0
    ? "No windows yet."
    : `${counts.accepted} recognized, ${counts.uncertain} uncertain, ${counts.unknown} unknown of ${total} window${total === 1 ? "" : "s"}.`;
  return { total, counts, doubtful: total >= DEFAULT_RECENT_WINDOWS && notAccepted * 2 >= total, text };
}
