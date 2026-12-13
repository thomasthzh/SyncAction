import type { MediaObservedState, MediaTarget, PlaybackGroupSnapshot } from "@syncaction/protocol";

export const DRIFT_SILENT_MS = 300;
export const DRIFT_SEEK_MS = 1_500;
export const DRIFT_ESCALATE_MS = 750;
export const DRIFT_ESCALATE_WINDOW_MS = 4_000;
export const SEEK_COOLDOWN_MS = 2_000;
export const NUDGE_FACTOR = 0.05;
export const MEDIA_SAMPLE_TTL_MS = 4_500;
export const MEDIA_DURATION_TOLERANCE_MS = 2_000;

export function samePlaybackTarget(a: MediaTarget, b: MediaTarget): boolean {
  return (
    a.logicalTabId === b.logicalTabId &&
    a.provider === b.provider &&
    a.mediaKey === b.mediaKey &&
    a.frameKey === b.frameKey &&
    a.documentRevision.roomEpoch === b.documentRevision.roomEpoch &&
    a.documentRevision.tabUpdatedAtSeq === b.documentRevision.tabUpdatedAtSeq &&
    Math.abs(a.durationMs - b.durationMs) <= MEDIA_DURATION_TOLERANCE_MS
  );
}

function projectPosition(leader: MediaObservedState, durationMs: number, ageMs: number): number {
  const elapsed = Math.max(0, Math.min(10_000, ageMs));
  const delta =
    leader.paused || leader.ended || leader.buffering ? 0 : elapsed * leader.playbackRate;
  return Math.max(0, Math.min(durationMs, Math.round(leader.positionMs + delta)));
}

/** A seek acknowledgement is not a sample. Use the controller's own silent zone. */
export function followsObservation(
  group: Pick<PlaybackGroupSnapshot, "target" | "observed" | "status">,
  target: MediaTarget,
  local: MediaObservedState,
  ageMs: number,
): boolean {
  const leader = group.observed;
  return (
    ageMs >= 0 &&
    ageMs < MEDIA_SAMPLE_TTL_MS &&
    group.status !== "LEADER_GRACE" &&
    group.status !== "LOADING" &&
    group.target !== null &&
    leader !== null &&
    samePlaybackTarget(target, group.target) &&
    !local.buffering &&
    !leader.buffering &&
    local.paused === leader.paused &&
    local.ended === leader.ended &&
    Math.abs(local.playbackRate - leader.playbackRate) <= 0.01 &&
    Math.abs(local.positionMs - projectPosition(leader, target.durationMs, ageMs)) < DRIFT_SILENT_MS
  );
}

/** Retain a real observation across ordinary clock ticks, not across a seek, role or group change. */
export function continuousFollow(
  previous: PlaybackGroupSnapshot | undefined,
  current: PlaybackGroupSnapshot | undefined,
): boolean {
  return (
    !!previous &&
    !!current &&
    previous.playbackGroupId === current.playbackGroupId &&
    previous.leaderDeviceId === current.leaderDeviceId &&
    current.status === previous.status &&
    current.observed !== null &&
    current.target !== null &&
    current.observedAtServerMs !== null &&
    previous.observedAtServerMs !== null &&
    current.observedAtServerMs >= previous.observedAtServerMs &&
    followsObservation(
      previous,
      current.target,
      current.observed,
      current.observedAtServerMs - previous.observedAtServerMs,
    )
  );
}

export interface DriftTrackerState {
  overEscalateSinceMs: number | null;
  lastAutoSeekAtMs: number;
}

export interface DriftPlan {
  seekToMs?: number;
  play?: boolean;
  pause?: boolean;
  playbackRate?: number;
  nextTracker: DriftTrackerState;
}

/**
 * Pure, testable playback drift planner:
 * - Freezes correction during leader grace or local/leader buffering, while restoring leaderRate.
 * - Leader paused + local paused: NEVER rate-nudge; single seek if |e| >= 300ms + restore rate.
 * - Leader playing + local paused + |e| > 1500ms: compound SEEK + PLAY in one step.
 * - 300ms <= |e| <= 1500ms while playing: leaderRate * 1.05 or 0.95; escalates to SEEK only
 *   after continuous |e| > 750ms for 4s.
 * - Clamps all seek targets to [0, durationMs].
 */
export function planDriftCorrection(input: {
  leader: MediaObservedState;
  local: MediaObservedState;
  durationMs: number;
  elapsedSinceUpdateMs: number;
  isGrace: boolean;
  nowMs: number;
  tracker: DriftTrackerState;
}): DriftPlan {
  const { leader, local, durationMs, isGrace, nowMs, tracker } = input;
  const resetTracker: DriftTrackerState = { ...tracker, overEscalateSinceMs: null };
  const restoreRateIfNudged =
    Math.abs(local.playbackRate - leader.playbackRate) > 0.01
      ? { playbackRate: clampRate(leader.playbackRate) }
      : {};

  if (isGrace || leader.buffering || local.buffering) {
    return { ...restoreRateIfNudged, nextTracker: resetTracker };
  }

  const predictedLeaderPos = projectPosition(leader, durationMs, input.elapsedSinceUpdateMs);
  const errorMs = predictedLeaderPos - local.positionMs;
  const absErr = Math.abs(errorMs);
  const canAutoSeek = nowMs - tracker.lastAutoSeekAtMs >= SEEK_COOLDOWN_MS;

  // Case 1: Leader is paused
  if (leader.paused) {
    const plan: DriftPlan = {
      ...restoreRateIfNudged,
      ...(!local.paused ? { pause: true } : {}),
      nextTracker: resetTracker,
    };
    if (absErr >= DRIFT_SILENT_MS && canAutoSeek) {
      plan.seekToMs = predictedLeaderPos;
      plan.nextTracker = { overEscalateSinceMs: null, lastAutoSeekAtMs: nowMs };
    }
    return plan;
  }

  // Case 2: Leader is playing/ended, local is paused -> compound SEEK + PLAY if far behind
  if (!leader.ended && local.paused) {
    if (absErr > DRIFT_SEEK_MS && canAutoSeek) {
      return {
        seekToMs: predictedLeaderPos,
        play: true,
        ...restoreRateIfNudged,
        nextTracker: { overEscalateSinceMs: null, lastAutoSeekAtMs: nowMs },
      };
    }
    return { play: true, ...restoreRateIfNudged, nextTracker: resetTracker };
  }

  // Case 3: Both playing — large drift -> hard SEEK
  if (absErr > DRIFT_SEEK_MS) {
    if (!canAutoSeek) {
      return { nextTracker: tracker };
    }
    return {
      seekToMs: predictedLeaderPos,
      ...restoreRateIfNudged,
      nextTracker: { overEscalateSinceMs: null, lastAutoSeekAtMs: nowMs },
    };
  }

  // Case 4: Within 300ms -> silent, restore exact leaderRate
  if (absErr < DRIFT_SILENT_MS) {
    return { ...restoreRateIfNudged, nextTracker: resetTracker };
  }

  // Case 5: Medium drift (300ms..1500ms) -> gentle rate nudge; track continuous >750ms separately
  const overSince = absErr > DRIFT_ESCALATE_MS ? (tracker.overEscalateSinceMs ?? nowMs) : null;
  if (overSince !== null && nowMs - overSince >= DRIFT_ESCALATE_WINDOW_MS && canAutoSeek) {
    return {
      seekToMs: predictedLeaderPos,
      ...restoreRateIfNudged,
      nextTracker: { overEscalateSinceMs: null, lastAutoSeekAtMs: nowMs },
    };
  }

  const multiplier = errorMs > 0 ? 1 + NUDGE_FACTOR : 1 - NUDGE_FACTOR;
  const targetRate = clampRate(leader.playbackRate * multiplier);
  const nextTracker: DriftTrackerState = { ...tracker, overEscalateSinceMs: overSince };
  if (Math.abs(local.playbackRate - targetRate) > 0.01) {
    return { playbackRate: targetRate, nextTracker };
  }
  return { nextTracker };
}

function clampRate(rate: number): number {
  return Math.round(Math.max(0.25, Math.min(4, rate)) * 100) / 100;
}
