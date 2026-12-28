import { describe, expect, it } from "vitest";
import {
  computeDiscoveryScore,
  computeDiscoveryScoreBreakdown,
  evaluateHeartbeat,
  MAX_CONTINUOUS_SESSION_SECONDS,
} from "../src/ranking.js";

describe("Discovery Ranking Engine", () => {
  it("computes discovery score from playtime, retention, patrons, commits, and stake", () => {
    const low = computeDiscoveryScore({
      verifiedPlaytimeSeconds: 3600, // 1 hour
      retentionD1: 0.2,
      retentionD7: 0.1,
      activePatronsCount: 2,
      githubCommits30d: 4,
      curatorStakeUsdc: 0,
    });

    const high = computeDiscoveryScore({
      verifiedPlaytimeSeconds: 3600 * 100, // 100 hours
      retentionD1: 0.65,
      retentionD7: 0.45,
      activePatronsCount: 20,
      githubCommits30d: 40,
      curatorStakeUsdc: 500,
    });

    expect(high).toBeGreaterThan(low);

    const breakdown = computeDiscoveryScoreBreakdown({
      verifiedPlaytimeSeconds: 3600 * 99,
      retentionD1: 0.5,
      retentionD7: 0.5,
      activePatronsCount: 100, // capped at 30
      githubCommits30d: 100, // capped at 15
      curatorStakeUsdc: 1_000_000, // capped at 15
      sybilPenalty: 10,
    });

    expect(breakdown.playtimeComponent).toBeCloseTo(50, 3);
    expect(breakdown.retentionComponent).toBeCloseTo(0.5 * 30 + 0.5 * 45, 3);
    expect(breakdown.patronComponent).toBe(30);
    expect(breakdown.livenessComponent).toBe(15);
    expect(breakdown.curatorComponent).toBe(15);
    expect(breakdown.score).toBeCloseTo(50 + 37.5 + 30 + 15 + 15 - 10, 3);
  });

  it("clamps negative discovery score to zero under heavy sybil penalty", () => {
    const score = computeDiscoveryScore({
      verifiedPlaytimeSeconds: 600,
      retentionD1: 0,
      retentionD7: 0,
      activePatronsCount: 0,
      githubCommits30d: 0,
      curatorStakeUsdc: 0,
      sybilPenalty: 500,
    });
    expect(score).toBe(0);
  });
});

describe("Anti-Sybil Heartbeat Filter", () => {
  it("accepts a normal 30s heartbeat cleanly", () => {
    const prev = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:00:30.000Z");

    const res = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now,
      sessionDurationSeconds: 1200,
      activeSessionCountForIp: 1,
      accountReputation: 100,
    });

    expect(res.deltaSeconds).toBe(30);
    expect(res.acceptedDeltaSeconds).toBe(30);
    expect(res.sybilScore).toBe(0);
    expect(res.verified).toBe(true);
    expect(res.flags).toEqual([]);
  });

  it("clamps heartbeat delta to [0, 120] seconds", () => {
    const prev = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:15:00.000Z"); // 900s gap

    const res = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now,
      sessionDurationSeconds: 300,
      activeSessionCountForIp: 1,
    });

    expect(res.deltaSeconds).toBe(120);
    expect(res.acceptedDeltaSeconds).toBe(120);
    expect(res.verified).toBe(true);

    const skew = evaluateHeartbeat({
      previousHeartbeatAt: now,
      now: prev,
      sessionDurationSeconds: 300,
      activeSessionCountForIp: 1,
    });
    expect(skew.deltaSeconds).toBe(0);
    expect(skew.flags).toContain("CLOCK_SKEW");
  });

  it("detects <10s rapid heartbeat spam and escalates repeated spam", () => {
    const prev = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:00:02.000Z");

    const single = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now,
      sessionDurationSeconds: 60,
      activeSessionCountForIp: 1,
    });

    expect(single.flags).toContain("HEARTBEAT_TOO_FAST");
    expect(single.sybilScore).toBeGreaterThan(0);

    const repeated = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now,
      sessionDurationSeconds: 60,
      activeSessionCountForIp: 1,
      recentFastHeartbeatCount: 2,
    });

    expect(repeated.sybilScore).toBeGreaterThanOrEqual(0.6);
    expect(repeated.verified).toBe(false);
    expect(repeated.acceptedDeltaSeconds).toBe(0);
  });

  it("rejects continuous bot runs exceeding 12 hours", () => {
    const prev = new Date("2026-01-01T12:00:00.000Z");
    const now = new Date("2026-01-01T12:00:30.000Z");

    const res = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now,
      sessionDurationSeconds: MAX_CONTINUOUS_SESSION_SECONDS,
      activeSessionCountForIp: 1,
    });

    expect(res.flags).toContain("CONTINUOUS_BOT_RUN");
    expect(res.sybilScore).toBeGreaterThanOrEqual(0.6);
    expect(res.verified).toBe(false);
    expect(res.acceptedDeltaSeconds).toBe(0);
  });

  it("rejects >3 concurrent sessions sharing an ipHash", () => {
    const prev = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:00:30.000Z");

    const res = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now,
      sessionDurationSeconds: 600,
      activeSessionCountForIp: 4,
    });

    expect(res.flags).toContain("CONCURRENT_IP_SESSIONS");
    expect(res.sybilScore).toBeGreaterThanOrEqual(0.6);
    expect(res.verified).toBe(false);
    expect(res.acceptedDeltaSeconds).toBe(0);
  });

  it("HIGH-21: enforces >=10s minimum interval, <=12h duration cap, and [0, 100] accountReputation clamping", () => {
    const prev = new Date("2026-01-01T00:00:00.000Z");

    // 5s interval (<10s minimum) is flagged and rejected even with recentFastHeartbeatCount = 0 or NaN
    const fiveSec = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 5_000),
      sessionDurationSeconds: 100,
      activeSessionCountForIp: 1,
      recentFastHeartbeatCount: Number.NaN,
    });
    expect(fiveSec.flags).toContain("HEARTBEAT_TOO_FAST");
    expect(fiveSec.verified).toBe(false);
    expect(fiveSec.acceptedDeltaSeconds).toBe(0);
    expect(fiveSec.sybilScore).toBeGreaterThanOrEqual(0.6);

    // Exactly 10s interval is accepted cleanly
    const tenSec = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 10_000),
      sessionDurationSeconds: 100,
      activeSessionCountForIp: 1,
    });
    expect(tenSec.flags).toEqual([]);
    expect(tenSec.verified).toBe(true);
    expect(tenSec.acceptedDeltaSeconds).toBe(10);

    // Session duration near 12h rejects overflow and Infinity
    const almostFull = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 60_000),
      sessionDurationSeconds: MAX_CONTINUOUS_SESSION_SECONDS - 30,
      activeSessionCountForIp: 1,
    });
    expect(almostFull.flags).toContain("CONTINUOUS_BOT_RUN");
    expect(almostFull.verified).toBe(false);
    expect(almostFull.acceptedDeltaSeconds).toBe(0);

    const infDuration = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 30_000),
      sessionDurationSeconds: Number.POSITIVE_INFINITY,
      activeSessionCountForIp: 1,
    });
    expect(infDuration.flags).toContain("CONTINUOUS_BOT_RUN");
    expect(infDuration.verified).toBe(false);
    expect(infDuration.acceptedDeltaSeconds).toBe(0);

    // Account reputation clamping: negative, NaN -> clamped to 0 (LOW_REPUTATION, +0.35); >100 -> 100
    const negRep = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 30_000),
      sessionDurationSeconds: 60,
      activeSessionCountForIp: 1,
      accountReputation: -50,
    });
    expect(negRep.flags).toContain("LOW_REPUTATION");
    expect(negRep.sybilScore).toBe(0.35);

    const nanRep = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 30_000),
      sessionDurationSeconds: 60,
      activeSessionCountForIp: 1,
      accountReputation: Number.NaN,
    });
    expect(nanRep.flags).toContain("LOW_REPUTATION");
    expect(nanRep.sybilScore).toBe(0.35);

    const highRep = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 30_000),
      sessionDurationSeconds: 60,
      activeSessionCountForIp: 1,
      accountReputation: 250,
    });
    expect(highRep.flags).toEqual([]);
    expect(highRep.sybilScore).toBe(0);
    expect(highRep.verified).toBe(true);
  });
});
