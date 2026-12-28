export const HEARTBEAT_MIN_DELTA_SECONDS = 0;
export const HEARTBEAT_MAX_DELTA_SECONDS = 120;
export const HEARTBEAT_SPAM_THRESHOLD_SECONDS = 10;
export const MAX_CONTINUOUS_SESSION_SECONDS = 12 * 60 * 60; // 12 hours
export const MAX_CONCURRENT_SESSIONS_PER_IP = 3;
export const SYBIL_VERIFIED_THRESHOLD = 0.6;

export interface DiscoveryScoreInput {
  verifiedPlaytimeSeconds: number;
  retentionD1: number;
  retentionD7: number;
  activePatronsCount: number;
  githubCommits30d: number;
  curatorStakeUsdc: number;
  sybilPenalty?: number;
}

export interface DiscoveryScoreBreakdown {
  score: number;
  playtimeComponent: number;
  retentionComponent: number;
  patronComponent: number;
  livenessComponent: number;
  curatorComponent: number;
  sybilPenalty: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function nonNegativeFinite(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, value);
}

/**
 * Computes the breakdown of the ForkPlay discovery ranking score.
 */
export function computeDiscoveryScoreBreakdown(
  input: DiscoveryScoreInput,
): DiscoveryScoreBreakdown {
  const verifiedPlaytimeHours = nonNegativeFinite(input.verifiedPlaytimeSeconds) / 3600;
  const playtimeComponent = Math.log10(1 + verifiedPlaytimeHours) * 25;

  const d1 = clamp01(input.retentionD1);
  const d7 = clamp01(input.retentionD7);
  const retentionComponent = d1 * 30 + d7 * 45;

  const patrons = nonNegativeFinite(input.activePatronsCount);
  const patronComponent = Math.min(30, patrons * 2.5);

  const commits = nonNegativeFinite(input.githubCommits30d);
  const livenessComponent = Math.min(15, commits * 0.5);

  const stakeUsdc = nonNegativeFinite(input.curatorStakeUsdc);
  const curatorComponent = Math.min(15, Math.log10(1 + stakeUsdc) * 5);

  const sybilPenalty = nonNegativeFinite(input.sybilPenalty ?? 0);

  const rawScore =
    playtimeComponent +
    retentionComponent +
    patronComponent +
    livenessComponent +
    curatorComponent -
    sybilPenalty;

  const score = Math.max(0, Number(rawScore.toFixed(4)));

  return {
    score,
    playtimeComponent: Number(playtimeComponent.toFixed(4)),
    retentionComponent: Number(retentionComponent.toFixed(4)),
    patronComponent: Number(patronComponent.toFixed(4)),
    livenessComponent: Number(livenessComponent.toFixed(4)),
    curatorComponent: Number(curatorComponent.toFixed(4)),
    sybilPenalty: Number(sybilPenalty.toFixed(4)),
  };
}

/**
 * Computes the scalar discovery ranking score for a project.
 */
export function computeDiscoveryScore(input: DiscoveryScoreInput): number {
  return computeDiscoveryScoreBreakdown(input).score;
}

export type HeartbeatAnomalyFlag =
  | "CLOCK_SKEW"
  | "HEARTBEAT_TOO_FAST"
  | "CONTINUOUS_BOT_RUN"
  | "CONCURRENT_IP_SESSIONS"
  | "LOW_REPUTATION";

export interface EvaluateHeartbeatInput {
  previousHeartbeatAt: Date | string | number;
  now?: Date | string | number;
  sessionDurationSeconds: number;
  activeSessionCountForIp: number;
  accountReputation?: number;
  recentFastHeartbeatCount?: number;
}

export interface HeartbeatEvaluationResult {
  deltaSeconds: number;
  acceptedDeltaSeconds: number;
  rawDeltaSeconds: number;
  sybilScore: number;
  verified: boolean;
  flags: HeartbeatAnomalyFlag[];
}

function toTimestampMs(value: Date | string | number): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === "number") {
    return value;
  }
  return new Date(value).getTime();
}

function clampReputation(value: number | undefined): number {
  if (value === undefined) return 100;
  if (!Number.isFinite(value)) return value > 0 ? 100 : 0;
  return Math.min(100, Math.max(0, value));
}

function resolveSessionDurationSeconds(value: number): number {
  if (Number.isFinite(value)) {
    return Math.max(0, value);
  }
  return value > 0 ? MAX_CONTINUOUS_SESSION_SECONDS + 1 : 0;
}

/**
 * Evaluates a playtime telemetry heartbeat against anti-sybil heuristics:
 * - Clamps elapsed delta to [0, 120] seconds
 * - Enforces minimum interval >= 10s (flags <10s rapid spam and rejects delta)
 * - Enforces continuous session duration <= 12h (43200s)
 * - Clamps accountReputation to [0, 100] and flags >3 concurrent sessions per IP
 * - Computes sybilScore in [0, 1] and verified = sybilScore < 0.6
 */
export function evaluateHeartbeat(input: EvaluateHeartbeatInput): HeartbeatEvaluationResult {
  const prevMs = toTimestampMs(input.previousHeartbeatAt);
  const nowMs = toTimestampMs(input.now ?? Date.now());

  const rawDeltaSeconds =
    Number.isFinite(prevMs) && Number.isFinite(nowMs) ? (nowMs - prevMs) / 1000 : 0;

  const deltaSeconds = Math.max(
    HEARTBEAT_MIN_DELTA_SECONDS,
    Math.min(HEARTBEAT_MAX_DELTA_SECONDS, Math.floor(rawDeltaSeconds)),
  );

  const flags: HeartbeatAnomalyFlag[] = [];
  let penalty = 0;

  if (rawDeltaSeconds < 0) {
    flags.push("CLOCK_SKEW");
    penalty += 0.25;
  } else if (rawDeltaSeconds < HEARTBEAT_SPAM_THRESHOLD_SECONDS) {
    flags.push("HEARTBEAT_TOO_FAST");
    const spamMultiplier = nonNegativeFinite(input.recentFastHeartbeatCount ?? 0);
    const baseSpamPenalty = rawDeltaSeconds < 3 ? 0.65 : 0.6;
    penalty += baseSpamPenalty + Math.min(0.4, spamMultiplier * 0.15);
  }

  const currentDuration = resolveSessionDurationSeconds(input.sessionDurationSeconds);
  const projectedDuration = currentDuration + deltaSeconds;
  if (projectedDuration > MAX_CONTINUOUS_SESSION_SECONDS) {
    flags.push("CONTINUOUS_BOT_RUN");
    penalty += 0.65;
  }

  const activeSessions = Number.isFinite(input.activeSessionCountForIp)
    ? Math.max(0, input.activeSessionCountForIp)
    : input.activeSessionCountForIp > 0
      ? MAX_CONCURRENT_SESSIONS_PER_IP + 1
      : 0;
  if (activeSessions > MAX_CONCURRENT_SESSIONS_PER_IP) {
    flags.push("CONCURRENT_IP_SESSIONS");
    const excess = activeSessions - MAX_CONCURRENT_SESSIONS_PER_IP;
    penalty += Math.min(0.85, 0.45 + excess * 0.2);
  }

  const reputation = clampReputation(input.accountReputation);
  if (reputation < 50) {
    flags.push("LOW_REPUTATION");
    penalty += reputation < 20 ? 0.35 : 0.2;
  }

  const sybilScore = clamp01(Number(penalty.toFixed(4)));
  const verified = sybilScore < SYBIL_VERIFIED_THRESHOLD;
  const acceptedDeltaSeconds =
    verified && rawDeltaSeconds >= HEARTBEAT_SPAM_THRESHOLD_SECONDS
      ? Math.max(0, Math.min(deltaSeconds, MAX_CONTINUOUS_SESSION_SECONDS - currentDuration))
      : 0;

  return {
    deltaSeconds,
    acceptedDeltaSeconds,
    rawDeltaSeconds: Number(rawDeltaSeconds.toFixed(3)),
    sybilScore,
    verified,
    flags,
  };
}
