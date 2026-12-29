import { and, desc, eq, gte, gt, ilike, inArray, isNotNull, notExists, or, sql } from "drizzle-orm";
import {
  ApiErrorCode,
  formatBaseUnitsToUsdc,
  parseUsdcToBaseUnits,
  type AnalyticsWindow,
  type CreatorAnalyticsResponse,
  type CreatorProjectBreakdownItem,
  type ForkInflowItem,
  type ProjectAnalyticsResponse,
  type RailBreakdownItem,
  type RetentionAnalytics,
  type RetentionCohortRow,
  type RetentionCurvePoint,
  type SankeyGraph,
  type SankeyLink,
  type SankeyNode,
} from "@forkplay/shared";
import {
  creatorProfiles,
  db,
  donations,
  playtimeSessions,
  projects,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  sql as pgSql,
  subscriptionPayments,
  subscriptions,
  users,
} from "../db/index.js";
import { AppError } from "../utils/errors.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_CHECKPOINTS = [0, 1, 3, 7, 14, 30] as const;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getWindowSinceDate(window: AnalyticsWindow, nowMs: number): Date | null {
  switch (window) {
    case "7d":
      return new Date(nowMs - 7 * DAY_MS);
    case "30d":
      return new Date(nowMs - 30 * DAY_MS);
    case "90d":
      return new Date(nowMs - 90 * DAY_MS);
    case "all":
      return null;
  }
}

function calcSharePct(part: bigint, total: bigint): number {
  if (total <= 0n || part <= 0n) return 0;
  return Number((part * 10_000n) / total) / 100;
}

interface DescendantProjectRow {
  projectId: string;
  creatorId: string;
  slug: string;
  title: string;
  depth: number;
  discoveryStatus: string;
}

async function getProjectDescendants(rootProjectId: string): Promise<DescendantProjectRow[]> {
  const rows = await pgSql<
    Array<{
      project_id: string;
      creator_id: string;
      depth: number;
      slug: string;
      title: string;
      discovery_status: string;
    }>
  >`
    WITH RECURSIVE desc_tree AS (
      SELECT
        fe.child_project_id AS project_id,
        1 AS depth,
        ARRAY[fe.parent_project_id, fe.child_project_id] AS path
      FROM fork_edges fe
      WHERE fe.parent_project_id = ${rootProjectId}::uuid
      UNION ALL
      SELECT
        fe.child_project_id AS project_id,
        dt.depth + 1 AS depth,
        dt.path || fe.child_project_id
      FROM fork_edges fe
      JOIN desc_tree dt ON fe.parent_project_id = dt.project_id
      WHERE dt.depth < 16 AND NOT (fe.child_project_id = ANY(dt.path))
    )
    SELECT
      dt.project_id,
      p.creator_id,
      MIN(dt.depth)::int AS depth,
      p.slug,
      p.title,
      p.discovery_status
    FROM desc_tree dt
    JOIN projects p ON p.id = dt.project_id
    GROUP BY dt.project_id, p.creator_id, p.slug, p.title, p.discovery_status
    ORDER BY depth ASC, p.slug ASC
  `;

  return rows.map((r) => ({
    projectId: r.project_id,
    creatorId: r.creator_id,
    depth: Number(r.depth),
    slug: r.slug,
    title: r.title,
    discoveryStatus: r.discovery_status,
  }));
}

async function resolveProjectTargetAddresses(
  projectId: string,
  creatorId: string,
): Promise<Set<string>> {
  const addrs = new Set<string>();

  const [creator] = await db
    .select({ walletAddress: users.walletAddress })
    .from(users)
    .where(eq(users.id, creatorId))
    .limit(1);
  if (creator?.walletAddress) {
    addrs.add(creator.walletAddress.toLowerCase());
  }

  const [profile] = await db
    .select({ payoutAddress: creatorProfiles.payoutAddress })
    .from(creatorProfiles)
    .where(eq(creatorProfiles.userId, creatorId))
    .limit(1);
  if (profile?.payoutAddress) {
    addrs.add(profile.payoutAddress.toLowerCase());
  }

  const [splitCfg] = await db
    .select({ id: splitConfigs.id })
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, projectId))
    .limit(1);

  if (splitCfg) {
    const recips = await db
      .select({
        recipientAddress: splitRecipients.recipientAddress,
        role: splitRecipients.role,
      })
      .from(splitRecipients)
      .where(eq(splitRecipients.splitConfigId, splitCfg.id));
    for (const r of recips) {
      if (r.role === "CREATOR" && r.recipientAddress) {
        addrs.add(r.recipientAddress.toLowerCase());
      }
    }
  }

  return addrs;
}

function buildSankeyGraph(params: {
  directCreatorMicro: bigint;
  forkUpstreamMicro: bigint;
  curatorFeeMicro: bigint;
  forkInflows: Array<{
    slug: string;
    title: string;
    amountMicro: bigint;
  }>;
}): SankeyGraph {
  const { directCreatorMicro, forkUpstreamMicro, curatorFeeMicro, forkInflows } = params;
  const totalCreatorNetMicro = directCreatorMicro + forkUpstreamMicro;
  const totalFlowMicro = totalCreatorNetMicro + curatorFeeMicro;

  if (totalFlowMicro <= 0n) {
    return { nodes: [], links: [] };
  }

  const nodes: SankeyNode[] = [];
  const links: SankeyLink[] = [];

  // Column 0 -> Column 1 -> Column 2 (strict 3-column DAG, zero cycles)
  if (directCreatorMicro > 0n) {
    nodes.push({
      id: "src:direct",
      label: "Direct",
      column: 0,
      category: "direct",
      amountUsdc: formatBaseUnitsToUsdc(directCreatorMicro),
      amountMicroUsdc: directCreatorMicro.toString(),
      sharePct: calcSharePct(directCreatorMicro, totalFlowMicro),
    });
    nodes.push({
      id: "chan:direct",
      label: "Direct",
      column: 1,
      category: "direct",
      amountUsdc: formatBaseUnitsToUsdc(directCreatorMicro),
      amountMicroUsdc: directCreatorMicro.toString(),
      sharePct: calcSharePct(directCreatorMicro, totalFlowMicro),
    });
    links.push({
      id: "link:src:direct->chan:direct",
      source: "src:direct",
      target: "chan:direct",
      valueUsdc: formatBaseUnitsToUsdc(directCreatorMicro),
      valueMicroUsdc: directCreatorMicro.toString(),
      category: "direct",
      sharePct: calcSharePct(directCreatorMicro, totalFlowMicro),
    });
    links.push({
      id: "link:chan:direct->out:creator",
      source: "chan:direct",
      target: "out:creator",
      valueUsdc: formatBaseUnitsToUsdc(directCreatorMicro),
      valueMicroUsdc: directCreatorMicro.toString(),
      category: "direct",
      sharePct: calcSharePct(directCreatorMicro, totalFlowMicro),
    });
  }

  const activeForks = forkInflows.filter((f) => f.amountMicro > 0n);
  if (forkUpstreamMicro > 0n && activeForks.length > 0) {
    for (const fork of activeForks) {
      const nodeId = `src:fork:${fork.slug}`;
      nodes.push({
        id: nodeId,
        label: fork.title,
        column: 0,
        category: "fork_upstream",
        amountUsdc: formatBaseUnitsToUsdc(fork.amountMicro),
        amountMicroUsdc: fork.amountMicro.toString(),
        projectSlug: fork.slug,
        sharePct: calcSharePct(fork.amountMicro, totalFlowMicro),
      });
      links.push({
        id: `link:${nodeId}->chan:upstream`,
        source: nodeId,
        target: "chan:upstream",
        valueUsdc: formatBaseUnitsToUsdc(fork.amountMicro),
        valueMicroUsdc: fork.amountMicro.toString(),
        category: "fork_upstream",
        sharePct: calcSharePct(fork.amountMicro, totalFlowMicro),
      });
    }

    nodes.push({
      id: "chan:upstream",
      label: "Fork Inflow",
      column: 1,
      category: "fork_upstream",
      amountUsdc: formatBaseUnitsToUsdc(forkUpstreamMicro),
      amountMicroUsdc: forkUpstreamMicro.toString(),
      sharePct: calcSharePct(forkUpstreamMicro, totalFlowMicro),
    });
    links.push({
      id: "link:chan:upstream->out:creator",
      source: "chan:upstream",
      target: "out:creator",
      valueUsdc: formatBaseUnitsToUsdc(forkUpstreamMicro),
      valueMicroUsdc: forkUpstreamMicro.toString(),
      category: "fork_upstream",
      sharePct: calcSharePct(forkUpstreamMicro, totalFlowMicro),
    });
  }

  if (totalCreatorNetMicro > 0n) {
    nodes.push({
      id: "out:creator",
      label: "Creator Net",
      column: 2,
      category: "payout",
      amountUsdc: formatBaseUnitsToUsdc(totalCreatorNetMicro),
      amountMicroUsdc: totalCreatorNetMicro.toString(),
      sharePct: calcSharePct(totalCreatorNetMicro, totalFlowMicro),
    });
  }

  if (curatorFeeMicro > 0n) {
    nodes.push({
      id: "src:curator",
      label: "Curators",
      column: 0,
      category: "curator",
      amountUsdc: formatBaseUnitsToUsdc(curatorFeeMicro),
      amountMicroUsdc: curatorFeeMicro.toString(),
      sharePct: calcSharePct(curatorFeeMicro, totalFlowMicro),
    });
    nodes.push({
      id: "chan:curator",
      label: "Curators",
      column: 1,
      category: "curator",
      amountUsdc: formatBaseUnitsToUsdc(curatorFeeMicro),
      amountMicroUsdc: curatorFeeMicro.toString(),
      sharePct: calcSharePct(curatorFeeMicro, totalFlowMicro),
    });
    nodes.push({
      id: "out:curator",
      label: "Curators",
      column: 2,
      category: "curator",
      amountUsdc: formatBaseUnitsToUsdc(curatorFeeMicro),
      amountMicroUsdc: curatorFeeMicro.toString(),
      sharePct: calcSharePct(curatorFeeMicro, totalFlowMicro),
    });
    links.push({
      id: "link:src:curator->chan:curator",
      source: "src:curator",
      target: "chan:curator",
      valueUsdc: formatBaseUnitsToUsdc(curatorFeeMicro),
      valueMicroUsdc: curatorFeeMicro.toString(),
      category: "curator",
      sharePct: calcSharePct(curatorFeeMicro, totalFlowMicro),
    });
    links.push({
      id: "link:chan:curator->out:curator",
      source: "chan:curator",
      target: "out:curator",
      valueUsdc: formatBaseUnitsToUsdc(curatorFeeMicro),
      valueMicroUsdc: curatorFeeMicro.toString(),
      category: "curator",
      sharePct: calcSharePct(curatorFeeMicro, totalFlowMicro),
    });
  }

  return { nodes, links };
}

async function computeCuratorReferredGrossMicro(params: {
  scopeProjectIds: string[];
  curatorLedgerEntries: Array<typeof splitLedgerEntries.$inferSelect>;
  curatorUserIdFilter?: string;
  publicOnly?: boolean;
  caller?: { id: string; isModerator: boolean } | null;
  sinceDate: Date | null;
}): Promise<bigint> {
  const {
    scopeProjectIds,
    curatorLedgerEntries,
    curatorUserIdFilter,
    publicOnly,
    caller,
    sinceDate,
  } = params;
  const projectVisibilityCond = publicOnly
    ? eq(projects.discoveryStatus, "PUBLIC")
    : caller && !caller.isModerator
      ? or(eq(projects.discoveryStatus, "PUBLIC"), eq(projects.creatorId, caller.id))
      : undefined;
  const referredPayments = new Map<string, bigint>();

  const donationIdsFromLedger = curatorLedgerEntries
    .filter((e) => e.paymentType === "DONATION")
    .map((e) => e.paymentId);
  const subIdsFromLedger = curatorLedgerEntries
    .filter((e) => e.paymentType === "SUBSCRIPTION")
    .map((e) => e.paymentId);

  // 1. Confirmed donations with curatorRefId or sibling CURATOR_POOL ledger entry
  const donationOrConds = [];
  if (scopeProjectIds.length > 0) {
    donationOrConds.push(
      and(inArray(donations.projectId, scopeProjectIds), isNotNull(donations.curatorRefId)),
    );
  }
  if (curatorUserIdFilter) {
    donationOrConds.push(eq(donations.curatorRefId, curatorUserIdFilter));
  }
  if (donationIdsFromLedger.length > 0) {
    donationOrConds.push(inArray(donations.id, donationIdsFromLedger));
  }

  if (donationOrConds.length > 0) {
    const donRows = await db
      .select({
        id: donations.id,
        amountUsdc: donations.amountUsdc,
        status: donations.status,
      })
      .from(donations)
      .innerJoin(projects, eq(donations.projectId, projects.id))
      .where(
        and(
          eq(donations.status, "CONFIRMED"),
          projectVisibilityCond,
          sinceDate ? gte(donations.createdAt, sinceDate) : undefined,
          or(...donationOrConds),
        ),
      );
    for (const d of donRows) {
      referredPayments.set(`DONATION:${d.id}`, parseUsdcToBaseUnits(d.amountUsdc));
    }
  }

  // 2a. Append-only subscription_payments with curatorRefId (accurate across renewals & windows)
  const coveredSubIds = new Set<string>();
  const subPaymentOrConds = [];
  if (scopeProjectIds.length > 0) {
    subPaymentOrConds.push(
      and(
        inArray(subscriptionPayments.projectId, scopeProjectIds),
        isNotNull(subscriptionPayments.curatorRefId),
      ),
    );
  }
  if (curatorUserIdFilter) {
    subPaymentOrConds.push(eq(subscriptionPayments.curatorRefId, curatorUserIdFilter));
  }
  if (subIdsFromLedger.length > 0) {
    subPaymentOrConds.push(
      and(
        inArray(subscriptionPayments.subscriptionId, subIdsFromLedger),
        isNotNull(subscriptionPayments.curatorRefId),
      ),
    );
  }

  if (subPaymentOrConds.length > 0) {
    const spRows = await db
      .select({
        id: subscriptionPayments.id,
        subscriptionId: subscriptionPayments.subscriptionId,
        amountUsdc: subscriptionPayments.amountUsdc,
      })
      .from(subscriptionPayments)
      .innerJoin(projects, eq(subscriptionPayments.projectId, projects.id))
      .where(
        and(
          projectVisibilityCond,
          sinceDate ? gte(subscriptionPayments.createdAt, sinceDate) : undefined,
          or(...subPaymentOrConds),
        ),
      );
    for (const sp of spRows) {
      coveredSubIds.add(sp.subscriptionId);
      referredPayments.set(`SUB_PAYMENT:${sp.id}`, parseUsdcToBaseUnits(sp.amountUsdc));
    }
  }

  // 2b. Legacy/seeded subscriptions that have no rows in subscription_payments
  const subOrConds = [];
  if (scopeProjectIds.length > 0) {
    subOrConds.push(
      and(inArray(subscriptions.projectId, scopeProjectIds), isNotNull(subscriptions.curatorRefId)),
    );
  }
  if (curatorUserIdFilter) {
    subOrConds.push(eq(subscriptions.curatorRefId, curatorUserIdFilter));
  }
  if (subIdsFromLedger.length > 0) {
    subOrConds.push(inArray(subscriptions.id, subIdsFromLedger));
  }

  if (subOrConds.length > 0) {
    const subRows = await db
      .select({
        id: subscriptions.id,
        amountUsdc: subscriptions.amountUsdc,
      })
      .from(subscriptions)
      .innerJoin(projects, eq(subscriptions.projectId, projects.id))
      .where(
        and(
          projectVisibilityCond,
          sinceDate ? gte(subscriptions.createdAt, sinceDate) : undefined,
          or(...subOrConds),
          notExists(
            db
              .select({ one: sql`1` })
              .from(subscriptionPayments)
              .where(eq(subscriptionPayments.subscriptionId, subscriptions.id)),
          ),
        ),
      );
    for (const s of subRows) {
      coveredSubIds.add(s.id);
      referredPayments.set(`SUBSCRIPTION:${s.id}`, parseUsdcToBaseUnits(s.amountUsdc));
    }
  }

  // 3. Fallback if a CURATOR_POOL ledger entry references a paymentId not backed by donations/subscriptions rows
  const missingPayments: Array<{ paymentType: string; paymentId: string }> = [];
  for (const e of curatorLedgerEntries) {
    const key = `${e.paymentType}:${e.paymentId}`;
    if (e.paymentType === "SUBSCRIPTION" && coveredSubIds.has(e.paymentId)) {
      continue;
    }
    if (!referredPayments.has(key)) {
      missingPayments.push({ paymentType: e.paymentType, paymentId: e.paymentId });
    }
  }
  if (missingPayments.length > 0) {
    const missingPaymentIds = Array.from(new Set(missingPayments.map((p) => p.paymentId)));
    const siblingRows = await db
      .select({
        id: splitLedgerEntries.id,
        paymentType: splitLedgerEntries.paymentType,
        paymentId: splitLedgerEntries.paymentId,
        amountUsdc: splitLedgerEntries.amountUsdc,
      })
      .from(splitLedgerEntries)
      .innerJoin(projects, eq(splitLedgerEntries.projectId, projects.id))
      .where(
        and(
          inArray(splitLedgerEntries.paymentId, missingPaymentIds),
          projectVisibilityCond,
          sinceDate ? gte(splitLedgerEntries.createdAt, sinceDate) : undefined,
        ),
      );

    const seenSiblingIds = new Set<string>();
    const missingKeys = new Set(missingPayments.map((p) => `${p.paymentType}:${p.paymentId}`));
    for (const s of siblingRows) {
      if (seenSiblingIds.has(s.id)) continue;
      seenSiblingIds.add(s.id);
      const key = `${s.paymentType}:${s.paymentId}`;
      if (!missingKeys.has(key)) continue;
      referredPayments.set(
        key,
        (referredPayments.get(key) ?? 0n) + parseUsdcToBaseUnits(s.amountUsdc),
      );
    }
  }

  let total = 0n;
  for (const amt of referredPayments.values()) {
    total += amt;
  }
  return total;
}

async function computeRetentionAnalytics(params: {
  projectIds: string[];
  baseline: { d1: number; d7: number; d30: number };
  nowMs: number;
}): Promise<RetentionAnalytics> {
  const { projectIds, baseline, nowMs } = params;

  if (projectIds.length === 0) {
    return {
      totalVerifiedPlayers: 0,
      projectBaseline: baseline,
      curve: RETENTION_CHECKPOINTS.map((day) => ({
        day,
        label: `D${day}`,
        rate: null,
        eligible: 0,
        retained: 0,
      })),
      cohorts: [],
    };
  }

  const sessions = await db
    .select({
      userId: playtimeSessions.userId,
      startedAt: playtimeSessions.startedAt,
      lastHeartbeatAt: playtimeSessions.lastHeartbeatAt,
    })
    .from(playtimeSessions)
    .where(
      and(
        inArray(playtimeSessions.projectId, projectIds),
        eq(playtimeSessions.verified, true),
        gt(playtimeSessions.durationSeconds, 0),
        isNotNull(playtimeSessions.userId),
      ),
    );

  const byUser = new Map<string, { firstAt: number; lastAt: number }>();
  for (const s of sessions) {
    if (!s.userId) continue;
    const startMs = s.startedAt.getTime();
    const lastMs = s.lastHeartbeatAt.getTime();
    const existing = byUser.get(s.userId);
    if (!existing) {
      byUser.set(s.userId, { firstAt: startMs, lastAt: lastMs });
    } else {
      existing.firstAt = Math.min(existing.firstAt, startMs);
      existing.lastAt = Math.max(existing.lastAt, lastMs);
    }
  }

  const spans = Array.from(byUser.values());
  const totalVerifiedPlayers = spans.length;

  const curve: RetentionCurvePoint[] = RETENTION_CHECKPOINTS.map((day) => {
    if (day === 0) {
      return {
        day: 0,
        label: "D0",
        rate: totalVerifiedPlayers > 0 ? 1 : null,
        eligible: totalVerifiedPlayers,
        retained: totalVerifiedPlayers,
      };
    }
    const thresholdMs = day * DAY_MS;
    let eligible = 0;
    let retained = 0;
    for (const span of spans) {
      if (nowMs - span.firstAt >= thresholdMs) {
        eligible += 1;
        if (span.lastAt - span.firstAt >= thresholdMs) {
          retained += 1;
        }
      }
    }
    return {
      day,
      label: `D${day}`,
      rate: eligible > 0 ? Number((retained / eligible).toFixed(4)) : null,
      eligible,
      retained,
    };
  });

  // Group into daily cohorts by UTC date of first verified session
  const cohortMap = new Map<string, Array<{ firstAt: number; lastAt: number }>>();
  for (const span of spans) {
    const cohortDate = new Date(span.firstAt).toISOString().slice(0, 10);
    const list = cohortMap.get(cohortDate) ?? [];
    list.push(span);
    cohortMap.set(cohortDate, list);
  }

  const cohorts: RetentionCohortRow[] = Array.from(cohortMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, 14)
    .map(([cohortDate, cohortSpans]) => {
      let d1Eligible = 0;
      let d1Retained = 0;
      let d7Eligible = 0;
      let d7Retained = 0;
      let d30Eligible = 0;
      let d30Retained = 0;

      for (const span of cohortSpans) {
        if (nowMs - span.firstAt >= 1 * DAY_MS) {
          d1Eligible += 1;
          if (span.lastAt - span.firstAt >= 1 * DAY_MS) d1Retained += 1;
        }
        if (nowMs - span.firstAt >= 7 * DAY_MS) {
          d7Eligible += 1;
          if (span.lastAt - span.firstAt >= 7 * DAY_MS) d7Retained += 1;
        }
        if (nowMs - span.firstAt >= 30 * DAY_MS) {
          d30Eligible += 1;
          if (span.lastAt - span.firstAt >= 30 * DAY_MS) d30Retained += 1;
        }
      }

      return {
        cohortDate,
        players: cohortSpans.length,
        d1Eligible,
        d1Retained,
        d1Rate: d1Eligible > 0 ? Number((d1Retained / d1Eligible).toFixed(4)) : null,
        d7Eligible,
        d7Retained,
        d7Rate: d7Eligible > 0 ? Number((d7Retained / d7Eligible).toFixed(4)) : null,
        d30Eligible,
        d30Retained,
        d30Rate: d30Eligible > 0 ? Number((d30Retained / d30Eligible).toFixed(4)) : null,
      };
    });

  return {
    totalVerifiedPlayers,
    projectBaseline: baseline,
    curve,
    cohorts,
  };
}

function buildRailBreakdown(
  entries: Array<typeof splitLedgerEntries.$inferSelect>,
  totalNetMicro: bigint,
): RailBreakdownItem[] {
  const byRail = new Map<string, { micro: bigint; count: number }>();
  for (const e of entries) {
    const cur = byRail.get(e.paymentRail) ?? { micro: 0n, count: 0 };
    cur.micro += parseUsdcToBaseUnits(e.amountUsdc);
    cur.count += 1;
    byRail.set(e.paymentRail, cur);
  }
  return Array.from(byRail.entries())
    .sort((a, b) => (b[1].micro > a[1].micro ? 1 : b[1].micro < a[1].micro ? -1 : 0))
    .map(([rail, data]) => ({
      rail,
      amountUsdc: formatBaseUnitsToUsdc(data.micro),
      amountMicroUsdc: data.micro.toString(),
      sharePct: calcSharePct(data.micro, totalNetMicro),
      entriesCount: data.count,
    }));
}

export async function getProjectAnalytics(params: {
  slug: string;
  window: AnalyticsWindow;
  caller: { id: string; isModerator: boolean } | null;
}): Promise<ProjectAnalyticsResponse> {
  const [project] = await db.select().from(projects).where(eq(projects.slug, params.slug)).limit(1);

  if (!project) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${params.slug}" not found`);
  }

  const isCreatorOrMod = Boolean(
    params.caller && (params.caller.id === project.creatorId || params.caller.isModerator),
  );
  if (project.discoveryStatus !== "PUBLIC" && !isCreatorOrMod) {
    if (project.discoveryStatus === "DRAFT" || project.discoveryStatus === "PENDING_BOND") {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${params.slug}" not found`);
    }
    throw new AppError(
      403,
      ApiErrorCode.FORBIDDEN,
      `Analytics unavailable while project status is ${project.discoveryStatus}`,
    );
  }

  const nowMs = Date.now();
  const sinceDate = getWindowSinceDate(params.window, nowMs);
  const allDescendants = await getProjectDescendants(project.id);
  const canViewNonPublicProject = (projectCreatorId: string): boolean =>
    Boolean(params.caller && (params.caller.isModerator || params.caller.id === projectCreatorId));
  const descendants = allDescendants.filter(
    (d) => d.discoveryStatus === "PUBLIC" || canViewNonPublicProject(d.creatorId),
  );
  const descendantById = new Map(descendants.map((d) => [d.projectId, d]));
  const descendantIds = descendants.map((d) => d.projectId);
  const scopeProjectIds = [project.id, ...descendantIds];

  const targetAddresses = await resolveProjectTargetAddresses(project.id, project.creatorId);
  const targetAddressList = Array.from(targetAddresses);

  // Query split_ledger_entries in project + descendant scope
  const rawLedgerRows = await db
    .select()
    .from(splitLedgerEntries)
    .where(
      and(
        inArray(splitLedgerEntries.projectId, scopeProjectIds),
        sinceDate ? gte(splitLedgerEntries.createdAt, sinceDate) : undefined,
      ),
    );

  // Deduplicate strictly by split_ledger_entries.id
  const seenIds = new Set<string>();
  const directEntries: Array<typeof splitLedgerEntries.$inferSelect> = [];
  const upstreamEntries: Array<typeof splitLedgerEntries.$inferSelect> = [];
  const curatorFeeEntries: Array<typeof splitLedgerEntries.$inferSelect> = [];

  for (const row of rawLedgerRows) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);

    if (row.projectId === project.id && row.role === "CREATOR") {
      directEntries.push(row);
    } else if (
      descendantById.has(row.projectId) &&
      row.role === "UPSTREAM" &&
      (row.recipientUserId === project.creatorId ||
        targetAddressList.includes(row.recipientAddress.toLowerCase()))
    ) {
      upstreamEntries.push(row);
    } else if (row.role === "CURATOR_POOL") {
      curatorFeeEntries.push(row);
    }
  }

  let directCreatorMicro = 0n;
  for (const e of directEntries) {
    directCreatorMicro += parseUsdcToBaseUnits(e.amountUsdc);
  }

  let forkUpstreamMicro = 0n;
  const inflowMap = new Map<string, { micro: bigint; count: number }>();
  for (const e of upstreamEntries) {
    const amt = parseUsdcToBaseUnits(e.amountUsdc);
    forkUpstreamMicro += amt;
    const cur = inflowMap.get(e.projectId) ?? { micro: 0n, count: 0 };
    cur.micro += amt;
    cur.count += 1;
    inflowMap.set(e.projectId, cur);
  }

  const totalCreatorNetMicro = directCreatorMicro + forkUpstreamMicro;

  let curatorFeeMicro = 0n;
  for (const e of curatorFeeEntries) {
    curatorFeeMicro += parseUsdcToBaseUnits(e.amountUsdc);
  }

  const curatorReferredGrossMicro = await computeCuratorReferredGrossMicro({
    scopeProjectIds,
    curatorLedgerEntries: curatorFeeEntries,
    sinceDate,
  });

  const forkInflows: ForkInflowItem[] = Array.from(inflowMap.entries())
    .map(([projId, stats]) => {
      const descProj = descendantById.get(projId)!;
      return {
        projectId: descProj.projectId,
        slug: descProj.slug,
        title: descProj.title,
        depth: descProj.depth,
        amountUsdc: formatBaseUnitsToUsdc(stats.micro),
        amountMicroUsdc: stats.micro.toString(),
        sharePct: calcSharePct(stats.micro, totalCreatorNetMicro),
        entriesCount: stats.count,
      };
    })
    .sort((a, b) =>
      BigInt(b.amountMicroUsdc) > BigInt(a.amountMicroUsdc)
        ? 1
        : BigInt(b.amountMicroUsdc) < BigInt(a.amountMicroUsdc)
          ? -1
          : a.depth - b.depth,
    );

  const sankey = buildSankeyGraph({
    directCreatorMicro,
    forkUpstreamMicro,
    curatorFeeMicro,
    forkInflows: forkInflows.map((f) => ({
      slug: f.slug,
      title: f.title,
      amountMicro: BigInt(f.amountMicroUsdc),
    })),
  });

  const creatorIncomeEntries = [...directEntries, ...upstreamEntries];
  const railBreakdown = buildRailBreakdown(creatorIncomeEntries, totalCreatorNetMicro);

  const retention = await computeRetentionAnalytics({
    projectIds: [project.id],
    baseline: {
      d1: project.retentionD1,
      d7: project.retentionD7,
      d30: project.retentionD30,
    },
    nowMs,
  });

  return {
    scope: "project",
    window: params.window,
    project: {
      id: project.id,
      slug: project.slug,
      title: project.title,
      discoveryStatus: project.discoveryStatus,
    },
    summary: {
      directCreatorUsdc: formatBaseUnitsToUsdc(directCreatorMicro),
      forkUpstreamUsdc: formatBaseUnitsToUsdc(forkUpstreamMicro),
      totalCreatorNetUsdc: formatBaseUnitsToUsdc(totalCreatorNetMicro),
      curatorFeeUsdc: formatBaseUnitsToUsdc(curatorFeeMicro),
      curatorReferredGrossUsdc: formatBaseUnitsToUsdc(curatorReferredGrossMicro),
      totalEntriesCount: seenIds.size,
    },
    sankey,
    railBreakdown,
    forkInflows,
    retention,
  };
}

export interface CreatorAnalyticsWithCuratorBreakdown extends CreatorAnalyticsResponse {
  summary: CreatorAnalyticsResponse["summary"] & {
    earnedCuratorFeesUsdc: string;
    paidOutCuratorFeesUsdc: string;
  };
}

export async function getCreatorAnalytics(params: {
  handleOrId: string;
  window: AnalyticsWindow;
  caller: { id: string; isModerator: boolean } | null;
}): Promise<CreatorAnalyticsWithCuratorBreakdown> {
  const clean = params.handleOrId.trim();

  let user: typeof users.$inferSelect | undefined;
  if (UUID_REGEX.test(clean)) {
    const [byId] = await db.select().from(users).where(eq(users.id, clean)).limit(1);
    user = byId;
  } else if (/^0x[a-fA-F0-9]{40}$/.test(clean)) {
    const [byWallet] = await db
      .select()
      .from(users)
      .where(eq(users.walletAddress, clean.toLowerCase()))
      .limit(1);
    user = byWallet;
  } else {
    const [byHandle] = await db
      .select()
      .from(users)
      .where(or(ilike(users.githubLogin, clean), ilike(users.displayName, clean)))
      .limit(1);
    user = byHandle;
  }

  if (!user) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Creator "${params.handleOrId}" not found`);
  }

  const includeNonPublic = Boolean(
    params.caller && (params.caller.id === user.id || params.caller.isModerator),
  );
  const canViewNonPublicProject = (projectCreatorId: string): boolean =>
    Boolean(params.caller && (params.caller.isModerator || params.caller.id === projectCreatorId));
  const nowMs = Date.now();
  const sinceDate = getWindowSinceDate(params.window, nowMs);

  const ownedProjectsAll = await db
    .select()
    .from(projects)
    .where(eq(projects.creatorId, user.id))
    .orderBy(desc(projects.discoveryScore));

  const visibleOwnedProjects = ownedProjectsAll.filter(
    (p) => p.discoveryStatus === "PUBLIC" || canViewNonPublicProject(p.creatorId),
  );
  const ownedProjectMap = new Map(ownedProjectsAll.map((p) => [p.id, p]));
  const visibleOwnedIds = visibleOwnedProjects.map((p) => p.id);

  // Resolve all descendants across visible owned projects for curator ecosystem & upstream breakdown
  const descendantProjectMap = new Map<string, DescendantProjectRow>();
  const descendantToOwnedProject = new Map<string, string>();
  for (const owned of visibleOwnedProjects) {
    const descs = await getProjectDescendants(owned.id);
    for (const d of descs) {
      if (d.discoveryStatus !== "PUBLIC" && !canViewNonPublicProject(d.creatorId)) continue;
      if (!ownedProjectMap.has(d.projectId)) {
        const existing = descendantProjectMap.get(d.projectId);
        if (!existing || d.depth < existing.depth) {
          descendantProjectMap.set(d.projectId, d);
          descendantToOwnedProject.set(d.projectId, owned.id);
        }
      }
    }
  }
  const ecosystemProjectIds = Array.from(
    new Set([...visibleOwnedIds, ...Array.from(descendantProjectMap.keys())]),
  );

  // HIGH-17: Filter split_ledger_entries strictly by recipientUserId = user.id (never unverified payoutAddress)
  const recipientConds = [eq(splitLedgerEntries.recipientUserId, user.id)];
  const ledgerWhere =
    ecosystemProjectIds.length > 0
      ? or(
          ...recipientConds,
          and(
            inArray(splitLedgerEntries.projectId, ecosystemProjectIds),
            eq(splitLedgerEntries.role, "CURATOR_POOL"),
          ),
        )
      : or(...recipientConds);

  // Enforce non-PUBLIC visibility ONLY where projects.creatorId === caller.id (or caller.isModerator)
  const joinedVisibilityCond = params.caller?.isModerator
    ? undefined
    : params.caller
      ? or(eq(projects.discoveryStatus, "PUBLIC"), eq(projects.creatorId, params.caller.id))
      : eq(projects.discoveryStatus, "PUBLIC");

  const joinedRows = await db
    .select({
      entry: splitLedgerEntries,
      projectStatus: projects.discoveryStatus,
    })
    .from(splitLedgerEntries)
    .innerJoin(projects, eq(splitLedgerEntries.projectId, projects.id))
    .where(
      and(
        ledgerWhere,
        joinedVisibilityCond,
        sinceDate ? gte(splitLedgerEntries.createdAt, sinceDate) : undefined,
      ),
    );
  const rawRows = joinedRows.map((r) => r.entry);

  const seenIds = new Set<string>();
  const ecosystemProjectSet = new Set(ecosystemProjectIds);
  const directEntries: Array<typeof splitLedgerEntries.$inferSelect> = [];
  const upstreamEntries: Array<typeof splitLedgerEntries.$inferSelect> = [];
  const paidOutCuratorEntries: Array<typeof splitLedgerEntries.$inferSelect> = [];
  const earnedCuratorEntries: Array<typeof splitLedgerEntries.$inferSelect> = [];

  for (const row of rawRows) {
    if (seenIds.has(row.id)) continue;
    seenIds.add(row.id);

    const isRecipientMatch = row.recipientUserId === user.id;

    if (row.role === "CREATOR" && isRecipientMatch) {
      directEntries.push(row);
    } else if (row.role === "UPSTREAM" && isRecipientMatch) {
      upstreamEntries.push(row);
    } else if (row.role === "CURATOR_POOL") {
      if (ecosystemProjectSet.has(row.projectId)) {
        paidOutCuratorEntries.push(row);
      }
      if (isRecipientMatch) {
        earnedCuratorEntries.push(row);
      }
    }
  }

  let directCreatorMicro = 0n;
  const directByProject = new Map<string, bigint>();
  for (const e of directEntries) {
    const amt = parseUsdcToBaseUnits(e.amountUsdc);
    directCreatorMicro += amt;
    directByProject.set(e.projectId, (directByProject.get(e.projectId) ?? 0n) + amt);
  }

  let forkUpstreamMicro = 0n;
  const upstreamByOwnedProject = new Map<string, bigint>();
  const inflowMap = new Map<string, { micro: bigint; count: number }>();
  for (const e of upstreamEntries) {
    const amt = parseUsdcToBaseUnits(e.amountUsdc);
    forkUpstreamMicro += amt;
    const cur = inflowMap.get(e.projectId) ?? { micro: 0n, count: 0 };
    cur.micro += amt;
    cur.count += 1;
    inflowMap.set(e.projectId, cur);
    const parentOwnedId = descendantToOwnedProject.get(e.projectId);
    if (parentOwnedId) {
      upstreamByOwnedProject.set(
        parentOwnedId,
        (upstreamByOwnedProject.get(parentOwnedId) ?? 0n) + amt,
      );
    }
  }

  const totalCreatorNetMicro = directCreatorMicro + forkUpstreamMicro;

  let paidOutCuratorMicro = 0n;
  for (const e of paidOutCuratorEntries) {
    paidOutCuratorMicro += parseUsdcToBaseUnits(e.amountUsdc);
  }
  let earnedCuratorMicro = 0n;
  for (const e of earnedCuratorEntries) {
    earnedCuratorMicro += parseUsdcToBaseUnits(e.amountUsdc);
  }
  const curatorFeeMicro = paidOutCuratorMicro;

  const curatorReferredGrossMicro = await computeCuratorReferredGrossMicro({
    scopeProjectIds: ecosystemProjectIds,
    curatorLedgerEntries: paidOutCuratorEntries,
    publicOnly: !includeNonPublic,
    caller: params.caller ?? null,
    sinceDate,
  });

  // Resolve project metadata for any upstream originating project
  const upstreamProjectIds = Array.from(inflowMap.keys());
  const upstreamProjects =
    upstreamProjectIds.length > 0
      ? await db
          .select({ id: projects.id, slug: projects.slug, title: projects.title })
          .from(projects)
          .where(inArray(projects.id, upstreamProjectIds))
      : [];
  const upstreamProjectMeta = new Map(upstreamProjects.map((p) => [p.id, p]));

  const forkInflows: ForkInflowItem[] = Array.from(inflowMap.entries())
    .map(([projId, stats]) => {
      const meta = upstreamProjectMeta.get(projId);
      const descMeta = descendantProjectMap.get(projId);
      return {
        projectId: projId,
        slug: meta?.slug ?? descMeta?.slug ?? projId,
        title: meta?.title ?? descMeta?.title ?? "Fork Project",
        depth: descMeta?.depth ?? 1,
        amountUsdc: formatBaseUnitsToUsdc(stats.micro),
        amountMicroUsdc: stats.micro.toString(),
        sharePct: calcSharePct(stats.micro, totalCreatorNetMicro),
        entriesCount: stats.count,
      };
    })
    .sort((a, b) =>
      BigInt(b.amountMicroUsdc) > BigInt(a.amountMicroUsdc)
        ? 1
        : BigInt(b.amountMicroUsdc) < BigInt(a.amountMicroUsdc)
          ? -1
          : a.depth - b.depth,
    );

  const sankey = buildSankeyGraph({
    directCreatorMicro,
    forkUpstreamMicro,
    curatorFeeMicro,
    forkInflows: forkInflows.map((f) => ({
      slug: f.slug,
      title: f.title,
      amountMicro: BigInt(f.amountMicroUsdc),
    })),
  });

  const creatorIncomeEntries = [...directEntries, ...upstreamEntries];
  const railBreakdown = buildRailBreakdown(creatorIncomeEntries, totalCreatorNetMicro);

  const projectBreakdown: CreatorProjectBreakdownItem[] = visibleOwnedProjects.map((p) => {
    const directMicro = directByProject.get(p.id) ?? 0n;
    const upstreamMicro = upstreamByOwnedProject.get(p.id) ?? 0n;
    return {
      projectId: p.id,
      slug: p.slug,
      title: p.title,
      directUsdc: formatBaseUnitsToUsdc(directMicro),
      upstreamUsdc: formatBaseUnitsToUsdc(upstreamMicro),
      totalNetUsdc: formatBaseUnitsToUsdc(directMicro + upstreamMicro),
    };
  });

  const avgD1 =
    visibleOwnedProjects.length > 0
      ? Number(
          (
            visibleOwnedProjects.reduce((acc, p) => acc + p.retentionD1, 0) /
            visibleOwnedProjects.length
          ).toFixed(4),
        )
      : 0;
  const avgD7 =
    visibleOwnedProjects.length > 0
      ? Number(
          (
            visibleOwnedProjects.reduce((acc, p) => acc + p.retentionD7, 0) /
            visibleOwnedProjects.length
          ).toFixed(4),
        )
      : 0;
  const avgD30 =
    visibleOwnedProjects.length > 0
      ? Number(
          (
            visibleOwnedProjects.reduce((acc, p) => acc + p.retentionD30, 0) /
            visibleOwnedProjects.length
          ).toFixed(4),
        )
      : 0;

  const retention = await computeRetentionAnalytics({
    projectIds: visibleOwnedIds,
    baseline: { d1: avgD1, d7: avgD7, d30: avgD30 },
    nowMs,
  });

  return {
    scope: "creator",
    window: params.window,
    creator: {
      id: user.id,
      displayName: user.displayName,
      githubLogin: user.githubLogin,
      walletAddress: user.walletAddress,
    },
    projectsCount: visibleOwnedProjects.length,
    summary: {
      directCreatorUsdc: formatBaseUnitsToUsdc(directCreatorMicro),
      forkUpstreamUsdc: formatBaseUnitsToUsdc(forkUpstreamMicro),
      totalCreatorNetUsdc: formatBaseUnitsToUsdc(totalCreatorNetMicro),
      curatorFeeUsdc: formatBaseUnitsToUsdc(curatorFeeMicro),
      earnedCuratorFeesUsdc: formatBaseUnitsToUsdc(earnedCuratorMicro),
      paidOutCuratorFeesUsdc: formatBaseUnitsToUsdc(paidOutCuratorMicro),
      curatorReferredGrossUsdc: formatBaseUnitsToUsdc(curatorReferredGrossMicro),
      totalEntriesCount: seenIds.size,
    },
    sankey,
    railBreakdown,
    forkInflows,
    projectBreakdown,
    retention,
  };
}
