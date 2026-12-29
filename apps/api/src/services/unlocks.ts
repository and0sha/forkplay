import { and, eq, gt, inArray, lte, notInArray } from "drizzle-orm";
import { OctokitClient } from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  db,
  patronAccessRequests,
  projects,
  projectTiers,
  releaseAssets,
  subscriptions,
  users,
  type DbExecutor,
} from "../db/index.js";
import { recalculateProjectDiscoveryScore } from "./discovery.js";
import { dispatchNotification } from "./notifications/dispatcher.js";

export interface UnlockedAssetSummary {
  assetId: string;
  projectId: string;
  projectSlug: string;
  title: string;
  versionTag: string;
  conditionType: "NONE" | "TIME" | "FUNDING_GOAL";
}

export async function evaluateProjectUnlocks(
  targetProjectId?: string,
): Promise<UnlockedAssetSummary[]> {
  const now = new Date();

  const baseCondition = and(
    eq(releaseAssets.unlockStatus, "GATED"),
    notInArray(projects.discoveryStatus, ["FROZEN", "BANNED"]),
  );

  const gatedAssets = await db
    .select({
      asset: releaseAssets,
      project: projects,
    })
    .from(releaseAssets)
    .innerJoin(projects, eq(releaseAssets.projectId, projects.id))
    .where(
      targetProjectId
        ? and(baseCondition, eq(releaseAssets.projectId, targetProjectId))
        : baseCondition,
    );

  const unlocked: UnlockedAssetSummary[] = [];

  for (const row of gatedAssets) {
    const { asset, project } = row;
    let shouldUnlock = false;

    if (asset.unlockConditionType === "TIME" && asset.unlockAt) {
      shouldUnlock = asset.unlockAt.getTime() <= now.getTime();
    } else if (asset.unlockConditionType === "FUNDING_GOAL" && asset.fundingGoalUsdc !== null) {
      shouldUnlock = Number(project.totalRaisedUsdc) >= Number(asset.fundingGoalUsdc);
    }

    if (!shouldUnlock) continue;

    // Atomic conditional update so concurrent ticks never double-unlock or double-notify
    const updatedRows = await db
      .update(releaseAssets)
      .set({
        unlockStatus: "PUBLIC_FORKABLE",
        isGated: false,
        unlockedAt: now,
        updatedAt: now,
      })
      .where(and(eq(releaseAssets.id, asset.id), eq(releaseAssets.unlockStatus, "GATED")))
      .returning({ id: releaseAssets.id });

    if (updatedRows.length === 0) {
      continue;
    }

    // Notify BOTH project creator AND active patrons
    const activeSubs = await db
      .select({ subscriberId: subscriptions.subscriberId })
      .from(subscriptions)
      .where(and(eq(subscriptions.projectId, project.id), eq(subscriptions.status, "ACTIVE")));

    const recipientUserIds = new Set<string>([project.creatorId]);
    for (const sub of activeSubs) {
      recipientUserIds.add(sub.subscriberId);
    }

    for (const userId of recipientUserIds) {
      await dispatchNotification({
        userId,
        projectId: project.id,
        type: "RELEASE_UNLOCKED",
        title: `${project.title} (${asset.versionTag}) is now Public & Forkable`,
        body: `Time-Delayed Open Source release "${asset.title}" unlocked via ${asset.unlockConditionType} condition.`,
        payloadJson: {
          projectSlug: project.slug,
          assetId: asset.id,
          versionTag: asset.versionTag,
          unlockConditionType: asset.unlockConditionType,
        },
      });
    }

    unlocked.push({
      assetId: asset.id,
      projectId: project.id,
      projectSlug: project.slug,
      title: asset.title,
      versionTag: asset.versionTag,
      conditionType: asset.unlockConditionType,
    });
  }

  return unlocked;
}

export async function revokePatronPrivateRepoAccessIfIneligible(
  executor: DbExecutor,
  project: Pick<
    typeof projects.$inferSelect,
    "id" | "creatorId" | "githubOwner" | "githubRepo" | "githubRepoVerified"
  >,
  subscriberId: string,
): Promise<void> {
  if (subscriberId === project.creatorId) return;
  const now = new Date();

  const [stillActivePrivate] = await executor
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
    .where(
      and(
        eq(subscriptions.projectId, project.id),
        eq(subscriptions.subscriberId, subscriberId),
        eq(subscriptions.status, "ACTIVE"),
        gt(subscriptions.expiresAt, now),
        eq(projectTiers.grantsPrivateBranch, true),
      ),
    )
    .limit(1);

  if (stillActivePrivate) return;

  const approvedReqs = await executor
    .select()
    .from(patronAccessRequests)
    .where(
      and(
        eq(patronAccessRequests.projectId, project.id),
        eq(patronAccessRequests.patronId, subscriberId),
        eq(patronAccessRequests.status, "APPROVED"),
      ),
    );

  const [subUser] = await executor
    .select({ githubLogin: users.githubLogin })
    .from(users)
    .where(eq(users.id, subscriberId))
    .limit(1);

  const usernames = new Set<string>();
  for (const r of approvedReqs) {
    if (r.githubUsername) usernames.add(r.githubUsername);
  }
  if (subUser?.githubLogin) {
    usernames.add(subUser.githubLogin);
  }

  if (usernames.size === 0) return;

  const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
  let ghRemoved = true;
  if (project.githubRepoVerified) {
    for (const uname of usernames) {
      try {
        const res = await octokit.removeCollaborator(
          project.githubOwner,
          project.githubRepo,
          uname,
        );
        if (!res.ok) {
          ghRemoved = false;
        }
      } catch {
        ghRemoved = false;
      }
    }
  }

  if (ghRemoved && approvedReqs.length > 0) {
    await executor
      .update(patronAccessRequests)
      .set({
        status: "REVOKED",
        updatedAt: now,
      })
      .where(
        and(
          eq(patronAccessRequests.projectId, project.id),
          eq(patronAccessRequests.patronId, subscriberId),
          eq(patronAccessRequests.status, "APPROVED"),
        ),
      );
  }
}

export async function revokeExpiredSubscriptions(): Promise<number> {
  const now = new Date();
  const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });

  const expiredRows = await db
    .update(subscriptions)
    .set({
      status: "EXPIRED",
      updatedAt: now,
    })
    .where(and(eq(subscriptions.status, "ACTIVE"), lte(subscriptions.expiresAt, now)))
    .returning();

  const touchedProjectIds = Array.from(new Set(expiredRows.map((r) => r.projectId)));

  for (const projectId of touchedProjectIds) {
    const remainingActive = await db
      .select({ subscriberId: subscriptions.subscriberId })
      .from(subscriptions)
      .where(and(eq(subscriptions.projectId, projectId), eq(subscriptions.status, "ACTIVE")));

    const uniqueActiveSet = new Set(remainingActive.map((r) => r.subscriberId));

    await db
      .update(projects)
      .set({
        activePatronsCount: uniqueActiveSet.size,
        updatedAt: now,
      })
      .where(eq(projects.id, projectId));

    await recalculateProjectDiscoveryScore(db, projectId);
  }

  // Also retry any APPROVED patron_access_requests whose patron no longer has an ACTIVE subscription
  const allApprovedRequests = await db
    .select({
      req: patronAccessRequests,
      project: projects,
    })
    .from(patronAccessRequests)
    .innerJoin(projects, eq(patronAccessRequests.projectId, projects.id))
    .where(eq(patronAccessRequests.status, "APPROVED"));

  for (const { req, project } of allApprovedRequests) {
    const [stillActive] = await db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
      .where(
        and(
          eq(subscriptions.projectId, project.id),
          eq(subscriptions.subscriberId, req.patronId),
          eq(subscriptions.status, "ACTIVE"),
          gt(subscriptions.expiresAt, now),
          eq(projectTiers.grantsPrivateBranch, true),
        ),
      )
      .limit(1);

    if (stillActive) continue;

    let ghRemoved = true;
    if (project.githubRepoVerified) {
      try {
        const res = await octokit.removeCollaborator(
          project.githubOwner,
          project.githubRepo,
          req.githubUsername,
        );
        ghRemoved = res.ok;
      } catch {
        ghRemoved = false;
      }
    }

    if (ghRemoved) {
      await db
        .update(patronAccessRequests)
        .set({
          status: "REVOKED",
          updatedAt: now,
        })
        .where(eq(patronAccessRequests.id, req.id));
    }
  }

  // Also revoke direct GitHub collaborators for expired users who lost a grantsPrivateBranch tier
  const expiredTierIds = Array.from(new Set(expiredRows.map((r) => r.tierId)));
  const privateBranchTierIds = new Set<string>();
  if (expiredTierIds.length > 0) {
    const tierRows = await db
      .select({ id: projectTiers.id, grantsPrivateBranch: projectTiers.grantsPrivateBranch })
      .from(projectTiers)
      .where(inArray(projectTiers.id, expiredTierIds));
    for (const t of tierRows) {
      if (t.grantsPrivateBranch) {
        privateBranchTierIds.add(t.id);
      }
    }
  }

  for (const projectId of touchedProjectIds) {
    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || !project.githubRepoVerified) {
      continue;
    }

    const remainingActiveWithPrivateBranch = await db
      .select({ subscriberId: subscriptions.subscriberId })
      .from(subscriptions)
      .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
      .where(
        and(
          eq(subscriptions.projectId, projectId),
          eq(subscriptions.status, "ACTIVE"),
          eq(projectTiers.grantsPrivateBranch, true),
        ),
      );
    const activePrivateBranchSet = new Set(
      remainingActiveWithPrivateBranch.map((r) => r.subscriberId),
    );

    const expiredSubscribers = Array.from(
      new Set(
        expiredRows
          .filter(
            (r) =>
              r.projectId === projectId &&
              r.subscriberId !== project.creatorId &&
              privateBranchTierIds.has(r.tierId) &&
              !activePrivateBranchSet.has(r.subscriberId),
          )
          .map((r) => r.subscriberId),
      ),
    );

    if (expiredSubscribers.length > 0) {
      const expiredUsers = await db
        .select({ githubLogin: users.githubLogin })
        .from(users)
        .where(inArray(users.id, expiredSubscribers));

      for (const u of expiredUsers) {
        if (u.githubLogin) {
          try {
            await octokit.removeCollaborator(
              project.githubOwner,
              project.githubRepo,
              u.githubLogin,
            );
          } catch {
            // Best-effort collaborator cleanup
          }
        }
      }
    }
  }

  return expiredRows.length;
}
