import type { FastifyInstance } from "fastify";
import { and, eq, gt, inArray } from "drizzle-orm";
import {
  ApiErrorCode,
  buildBountyPrSigningMessage,
  computeOnChainProjectId,
  computeRequiredUpstreamBps,
  MAX_DAG_DEPTH,
  MAX_UPSTREAM_BPS,
  RegisterForkRequestSchema,
  revenueSplitDagAbi,
  type ForkPlayManifest,
} from "@forkplay/shared";
import { generateLicenseDocument, OctokitClient } from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  bounties,
  creatorProfiles,
  db,
  forkEdges,
  projects,
  slugReservations,
  splitConfigs,
  splitRecipients,
  sql as pgSql,
  users,
} from "../db/index.js";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import {
  contractAddresses,
  recordIndexedEventTx,
  verifyTxEvent,
} from "../services/blockchain/client.js";
import { recalculateProjectDiscoveryScore } from "../services/discovery.js";
import { dispatchNotification } from "../services/notifications/dispatcher.js";
import { upsertProjectFingerprint } from "../services/provenance.js";
import { recordServerInteractionBestEffort } from "../services/recommendations.js";
import { AppError } from "../utils/errors.js";
import { buildForkPlayManifestJsonSchema, buildOpenApiDocument } from "../utils/schemas.js";
import {
  assertProjectVisibleToCaller,
  buildSplitsFromProjectChain,
  getFlattenedSplitsForProject,
  getProjectBySlugOrThrow,
  getProjectPayoutAddress,
  isProjectVisibleToCaller,
  resolveRootInfoForProject,
  upsertProjectEmbeddingBounded,
} from "./helpers.js";

function deriveNeutralAgentDefaults(engine: string, language: string) {
  const lowerLang = language.toLowerCase();
  const lowerEng = engine.toLowerCase();

  if (lowerLang.includes("rust") || lowerEng.includes("rust")) {
    return {
      entrypoint: "src/main.rs",
      buildCommand: "cargo build --release",
      testCommand: "cargo test --workspace",
    };
  }
  if (lowerLang.includes("c++") || lowerEng.includes("sdl") || lowerEng.includes("cmake")) {
    return {
      entrypoint: "src/main.cpp",
      buildCommand: "cmake -B build && cmake --build build -j",
      testCommand: "ctest --test-dir build --output-on-failure",
    };
  }
  if (lowerEng.includes("godot") || lowerLang.includes("gdscript")) {
    return {
      entrypoint: "project.godot",
      buildCommand: "godot --headless --export-release",
      testCommand: "godot --headless --quit",
    };
  }
  if (lowerLang.includes("typescript") || lowerLang.includes("javascript")) {
    return {
      entrypoint: "src/index.ts",
      buildCommand: "npm run build",
      testCommand: "npm test",
    };
  }
  if (lowerLang.includes("python")) {
    return {
      entrypoint: "src/main.py",
      buildCommand: "python -m pip install -e .",
      testCommand: "pytest",
    };
  }
  return {
    entrypoint: "<entrypoint-path>",
    buildCommand: "<build-command>",
    testCommand: "<test-command>",
  };
}

export async function forkRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/schemas/forkplay-manifest.json", async () => {
    return buildForkPlayManifestJsonSchema();
  });

  app.get("/api/openapi.json", async () => {
    return buildOpenApiDocument();
  });

  app.get("/api/projects/:slug/fork-graph", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const focusProject = await getProjectBySlugOrThrow(slug);
    assertProjectVisibleToCaller(focusProject, caller);

    // 1. Walk up to root via recursive CTE
    const rootRows = await pgSql<Array<{ id: string }>>`
      WITH RECURSIVE ancestors(id, depth, path) AS (
        SELECT ${focusProject.id}::uuid, 0, ARRAY[${focusProject.id}::uuid]
        UNION ALL
        SELECT fe.parent_project_id, a.depth + 1, a.path || fe.parent_project_id
        FROM fork_edges fe
        JOIN ancestors a ON fe.child_project_id = a.id
        WHERE NOT (fe.parent_project_id = ANY(a.path))
          AND a.depth < 16
      )
      SELECT id FROM ancestors ORDER BY depth DESC
    `;

    const ancestorIdSet = new Set(rootRows.map((r) => r.id));
    const rootId = rootRows[0]?.id ?? focusProject.id;

    // 2. Collect full connected subtree downward from root via recursive CTE
    const subtreeRows = await pgSql<Array<{ id: string }>>`
      WITH RECURSIVE subtree(id, depth, path) AS (
        SELECT ${rootId}::uuid, 0, ARRAY[${rootId}::uuid]
        UNION ALL
        SELECT fe.child_project_id, s.depth + 1, s.path || fe.child_project_id
        FROM fork_edges fe
        JOIN subtree s ON fe.parent_project_id = s.id
        WHERE NOT (fe.child_project_id = ANY(s.path))
          AND s.depth < 16
      )
      SELECT DISTINCT id FROM subtree
    `;

    const componentIds = Array.from(new Set(subtreeRows.map((r) => r.id)));
    if (componentIds.length === 0) {
      componentIds.push(focusProject.id);
    }

    const componentProjects = await db
      .select()
      .from(projects)
      .where(inArray(projects.id, componentIds));

    const componentEdges = await db
      .select()
      .from(forkEdges)
      .where(inArray(forkEdges.childProjectId, componentIds));

    const componentSplitConfigs = await db
      .select()
      .from(splitConfigs)
      .where(inArray(splitConfigs.projectId, componentIds));

    const cfgIds = componentSplitConfigs.map((c) => c.id);
    const componentRecipients =
      cfgIds.length > 0
        ? await db
            .select()
            .from(splitRecipients)
            .where(inArray(splitRecipients.splitConfigId, cfgIds))
        : [];

    const parentEdgeByChild = new Map(componentEdges.map((e) => [e.childProjectId, e]));
    const splitCfgByProjectId = new Map(componentSplitConfigs.map((c) => [c.projectId, c]));
    const recipientsByCfgId = new Map<string, Array<typeof splitRecipients.$inferSelect>>();
    for (const r of componentRecipients) {
      const list = recipientsByCfgId.get(r.splitConfigId) ?? [];
      list.push(r);
      recipientsByCfgId.set(r.splitConfigId, list);
    }

    const visibleProjects = componentProjects.filter(
      (p) =>
        isProjectVisibleToCaller(p, caller) ||
        (ancestorIdSet.has(p.id) &&
          p.discoveryStatus === "PENDING_BOND" &&
          Boolean(p.onChainProjectId)),
    );
    const visibleProjectIds = new Set(visibleProjects.map((p) => p.id));
    const visibleEdges = componentEdges.filter(
      (e) => visibleProjectIds.has(e.parentProjectId) && visibleProjectIds.has(e.childProjectId),
    );

    const nodes = visibleProjects.map((p) => {
      const cfg = splitCfgByProjectId.get(p.id);
      const recips = cfg ? (recipientsByCfgId.get(cfg.id) ?? []) : [];
      const incomingEdge = parentEdgeByChild.get(p.id) ?? null;

      return {
        id: p.id,
        slug: p.slug,
        title: p.title,
        engine: p.engine,
        language: p.language,
        discoveryStatus: p.discoveryStatus,
        verifiedPlaytimeSeconds: p.verifiedPlaytimeSeconds,
        activePatronsCount: p.activePatronsCount,
        depth: cfg?.depth ?? 0,
        isFocus: p.id === focusProject.id,
        isRoot: p.id === rootId,
        badge: incomingEdge?.badge ?? "NONE",
        verifiedLineage: incomingEdge?.verifiedLineage ?? p.id === rootId,
        splits: recips.map((r) => ({
          recipientAddress: r.recipientAddress,
          recipientProjectId: r.recipientProjectId,
          role: r.role,
          bps: r.bps,
          depthFromChild: r.depthFromChild,
        })),
      };
    });

    const edges = visibleEdges.map((e) => ({
      id: e.id,
      source: e.parentProjectId,
      target: e.childProjectId,
      forkType: e.forkType,
      upstreamBps: e.upstreamBps,
      verifiedLineage: e.verifiedLineage,
      githubForkVerified: e.githubForkVerified,
      badge: e.badge,
    }));

    return {
      rootProjectId: rootId,
      focusProjectId: focusProject.id,
      nodes,
      edges,
    };
  });

  app.get("/api/projects/:slug/agent-context", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertProjectVisibleToCaller(project, caller);

    const now = new Date();
    const activeOpenBounties = await db
      .select()
      .from(bounties)
      .where(
        and(
          eq(bounties.projectId, project.id),
          eq(bounties.status, "OPEN"),
          gt(bounties.deadline, now),
        ),
      );

    const neutralDefaults = deriveNeutralAgentDefaults(project.engine, project.language);

    const projectManifest: ForkPlayManifest = project.forkplayJson ?? {
      schemaVersion: "1.0",
      slug: project.slug,
      title: project.title,
      engine: project.engine,
      language: project.language,
      buildFromScratch: project.buildFromScratch,
      license: "ForkPlay-RS-1.0",
      minUpstreamBps: project.defaultMinUpstreamBps,
      agentContext: {
        entrypoint: neutralDefaults.entrypoint,
        buildCommand: neutralDefaults.buildCommand,
        testCommand: neutralDefaults.testCommand,
        architectureNotes: `${project.title} (${project.engine} / ${project.language})`,
        moddingHooks: [],
      },
    };

    const forkManifestTemplate: ForkPlayManifest = {
      schemaVersion: "1.0",
      slug: `${project.slug}-mod`,
      title: `${project.title} Mod`,
      engine: project.engine,
      language: project.language,
      buildFromScratch: false,
      license: projectManifest.license,
      minUpstreamBps: project.defaultMinUpstreamBps,
      upstream: {
        parentSlug: project.slug,
        parentGithub: `${project.githubOwner}/${project.githubRepo}`,
        forkType: "MOD",
        splitBps: project.defaultMinUpstreamBps,
      },
      agentContext: {
        ...projectManifest.agentContext,
        architectureNotes: `Derivative mod of ${project.title} (${project.slug}).`,
      },
    };

    const sampleBountyId = activeOpenBounties[0]?.id ?? "<bounty-uuid>";
    const protocolEndpoints = {
      apiBaseUrl: env.API_PUBLIC_URL,
      manifestSchema: `${env.API_PUBLIC_URL}/api/schemas/forkplay-manifest.json`,
      openApi: `${env.API_PUBLIC_URL}/api/openapi.json`,
      siweNonce: `${env.API_PUBLIC_URL}/api/auth/siwe/nonce`,
      siweVerify: `${env.API_PUBLIC_URL}/api/auth/siwe/verify`,
      registerFork: `${env.API_PUBLIC_URL}/api/projects/${project.slug}/forks`,
      submitBountyPr: `${env.API_PUBLIC_URL}/api/bounties/${sampleBountyId}/submissions`,
      bountyPrSigningMessageTemplate: buildBountyPrSigningMessage(
        sampleBountyId,
        123,
        "<your-wallet-address>",
      ),
    };

    const systemPrompt = [
      `You are an AI modding & bounty contributor working on ${project.title} (${project.slug}).`,
      `Engine: ${project.engine} | Language: ${project.language}`,
      `Repository: https://github.com/${project.githubOwner}/${project.githubRepo} (branch: ${project.defaultBranch})`,
      `Entrypoint: ${projectManifest.agentContext.entrypoint}`,
      `Build Command: ${projectManifest.agentContext.buildCommand}`,
      `Test Command: ${projectManifest.agentContext.testCommand}`,
      `Architecture Notes: ${projectManifest.agentContext.architectureNotes}`,
      projectManifest.agentContext.moddingHooks.length > 0
        ? `Modding Hooks: ${projectManifest.agentContext.moddingHooks.join(", ")}`
        : "",
      `Upstream Split Rule: Any derivative fork MUST preserve forkplay.json (see ${protocolEndpoints.manifestSchema}) with upstream.parentSlug="${project.slug}" and allocate >= ${project.defaultMinUpstreamBps} bps (${(project.defaultMinUpstreamBps / 100).toFixed(2)}%) upstream.`,
      `Auth & Bounty Claim Flow: Authenticate via SIWE (${protocolEndpoints.siweNonce} -> ${protocolEndpoints.siweVerify}), sign EIP-191 message "${protocolEndpoints.bountyPrSigningMessageTemplate}", and POST to ${protocolEndpoints.submitBountyPr}.`,
      activeOpenBounties.length > 0
        ? `Open Bounties: ${activeOpenBounties.map((b) => `[${b.id}] #${b.githubIssueNumber} (${b.totalEscrowedUsdc} USDC): ${b.title}`).join(" | ")}`
        : "No open bounties currently.",
    ]
      .filter(Boolean)
      .join("\n");

    const cliSnippet = [
      `git clone https://github.com/${project.githubOwner}/${project.githubRepo}.git`,
      `cd ${project.githubRepo}`,
      projectManifest.agentContext.buildCommand,
      projectManifest.agentContext.testCommand,
    ].join("\n");

    return {
      project: {
        id: project.id,
        slug: project.slug,
        title: project.title,
        engine: project.engine,
        language: project.language,
        githubOwner: project.githubOwner,
        githubRepo: project.githubRepo,
        defaultMinUpstreamBps: project.defaultMinUpstreamBps,
      },
      forkplayJson: projectManifest,
      projectManifest,
      forkManifestTemplate,
      systemPrompt,
      cliSnippet,
      openBounties: activeOpenBounties,
      protocolEndpoints,
    };
  });

  app.get("/api/projects/:slug/license", async (request, reply) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertProjectVisibleToCaller(project, caller);
    const [creator] = await db.select().from(users).where(eq(users.id, project.creatorId)).limit(1);

    const licenseId = project.forkplayJson?.license ?? "ForkPlay-RS-1.0";
    const markdown = generateLicenseDocument({
      title: project.title,
      slug: project.slug,
      authorName: creator?.displayName ?? "Project Author",
      authorHandle: creator?.githubLogin ?? undefined,
      githubOwner: project.githubOwner,
      githubRepo: project.githubRepo,
      minUpstreamBps: project.defaultMinUpstreamBps,
      licenseId,
    });

    const query = request.query as { format?: string };
    if (query.format === "raw") {
      return reply.type("text/markdown; charset=utf-8").send(markdown);
    }

    return {
      licenseId,
      filename: "FORKPLAY_REVENUE_SHARE_LICENSE.md",
      markdown,
    };
  });

  app.post("/api/projects/:slug/forks", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug: parentSlug } = request.params as { slug: string };
    const parentProject = await getProjectBySlugOrThrow(parentSlug);
    if (
      parentProject.discoveryStatus === "FROZEN" ||
      parentProject.discoveryStatus === "BANNED" ||
      parentProject.discoveryStatus === "SUSPECTED_PARASITE"
    ) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        `Cannot fork ${parentProject.discoveryStatus} project "${parentSlug}"`,
      );
    }
    if (parentProject.discoveryStatus !== "PUBLIC") {
      assertProjectVisibleToCaller(parentProject, user);
    }
    const body = RegisterForkRequestSchema.parse(request.body);

    if (body.slug === parentProject.slug) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Fork cannot reference itself");
    }

    const [existingSlug] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.slug, body.slug))
      .limit(1);

    if (existingSlug) {
      throw new AppError(409, ApiErrorCode.CONFLICT, `Slug "${body.slug}" already exists`);
    }

    const now = new Date();
    const [reservation] = await db
      .select()
      .from(slugReservations)
      .where(and(eq(slugReservations.slug, body.slug), gt(slugReservations.expiresAt, now)))
      .limit(1);

    if (reservation && reservation.userId !== user.id && !user.isModerator) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Slug "${body.slug}" is currently reserved by another creator`,
      );
    }

    if (body.upstreamBps > MAX_UPSTREAM_BPS) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `upstreamBps (${body.upstreamBps}) exceeds maximum allowed (${MAX_UPSTREAM_BPS})`,
      );
    }

    if (body.upstreamBps < parentProject.defaultMinUpstreamBps) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `upstreamBps (${body.upstreamBps}) is below parent minimum (${parentProject.defaultMinUpstreamBps})`,
      );
    }

    if (body.defaultMinUpstreamBps < parentProject.defaultMinUpstreamBps) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `defaultMinUpstreamBps (${body.defaultMinUpstreamBps}) must be >= parent defaultMinUpstreamBps (${parentProject.defaultMinUpstreamBps}) to prevent multi-hop zeroing`,
      );
    }

    if (body.forkplayJson) {
      if (body.forkplayJson.slug !== body.slug) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "forkplayJson.slug must match fork slug",
        );
      }
      if (body.forkplayJson.upstream) {
        if (
          body.forkplayJson.upstream.parentSlug &&
          body.forkplayJson.upstream.parentSlug !== parentProject.slug
        ) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "forkplayJson.upstream.parentSlug must match parent project slug",
          );
        }
        if (body.forkplayJson.upstream.splitBps !== body.upstreamBps) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "forkplayJson.upstream.splitBps must match upstreamBps",
          );
        }
      }
    }

    const parentPayoutAddr = await getProjectPayoutAddress(
      parentProject.id,
      parentProject.creatorId,
    );
    const parentSplit = await getFlattenedSplitsForProject(parentProject.id, parentPayoutAddr);
    const parentDepth = parentSplit.splitConfig?.depth ?? 0;

    if (parentDepth + 1 > MAX_DAG_DEPTH) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Maximum DAG depth (${MAX_DAG_DEPTH}) exceeded`,
      );
    }

    const rootInfo = await resolveRootInfoForProject(parentProject.id);
    const requiredUpstreamBps = computeRequiredUpstreamBps(
      rootInfo.depth + 1,
      rootInfo.effectiveMinUpstreamBps,
      rootInfo.rootMinUpstreamBps,
    );
    if (body.upstreamBps < requiredUpstreamBps) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `upstreamBps (${body.upstreamBps}) is below required minimum (${requiredUpstreamBps}) for fork depth ${rootInfo.depth + 1}`,
      );
    }

    const onChainProjectId = computeOnChainProjectId(body.slug);
    const parentOnChainId = (
      parentProject.onChainProjectId ?? computeOnChainProjectId(parentProject.slug)
    ).toLowerCase();

    let verifiedEvent: Awaited<ReturnType<typeof verifyTxEvent>> | null = null;
    if (body.txHash) {
      verifiedEvent = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.revenueSplitDag,
        abi: revenueSplitDagAbi,
        expectedEventName: "ProjectRegistered",
        predicate: (args) =>
          typeof args.projectId === "string" &&
          args.projectId.toLowerCase() === onChainProjectId.toLowerCase(),
      });
    }

    const [creatorProfile] = await db
      .select()
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, user.id))
      .limit(1);

    const childPayoutAddress = (
      creatorProfile?.payoutAddress ??
      user.walletAddress ??
      "0x0000000000000000000000000000000000000002"
    ).toLowerCase();

    if (verifiedEvent) {
      const eventProjectId =
        typeof verifiedEvent.args.projectId === "string"
          ? verifiedEvent.args.projectId.toLowerCase()
          : null;
      const eventParentId =
        typeof verifiedEvent.args.parentId === "string"
          ? verifiedEvent.args.parentId.toLowerCase()
          : null;
      const eventPayout =
        typeof verifiedEvent.args.payout === "string"
          ? verifiedEvent.args.payout.toLowerCase()
          : null;
      const eventUpstreamBps = Number(verifiedEvent.args.upstreamBps ?? -1);
      const eventMinUpstreamBps = Number(verifiedEvent.args.minUpstreamBps ?? -1);

      if (!eventProjectId || eventProjectId !== onChainProjectId.toLowerCase()) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "ProjectRegistered txHash does not match fork onChainProjectId",
        );
      }
      if (!eventParentId || eventParentId !== parentOnChainId) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "ProjectRegistered parentId does not match parent project's onChainProjectId",
        );
      }
      if (eventUpstreamBps !== body.upstreamBps) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          `ProjectRegistered on-chain upstreamBps (${eventUpstreamBps}) does not match requested upstreamBps (${body.upstreamBps})`,
        );
      }
      if (eventMinUpstreamBps !== body.defaultMinUpstreamBps) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "ProjectRegistered on-chain minUpstreamBps does not match defaultMinUpstreamBps",
        );
      }
      if (!eventPayout || eventPayout !== childPayoutAddress) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "ProjectRegistered on-chain payout does not match creator payout address",
        );
      }
    }

    const flattened = await buildSplitsFromProjectChain(db, {
      parentProjectId: parentProject.id,
      childPayout: childPayoutAddress,
      upstreamBps: body.upstreamBps,
      minUpstreamBps: body.defaultMinUpstreamBps,
    });

    const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
    let githubForkVerified = false;
    try {
      const lineage = await octokit.getRepoLineage(body.githubOwner, body.githubRepo);
      if (
        lineage.isFork &&
        lineage.parent &&
        lineage.parent.owner.toLowerCase() === parentProject.githubOwner.toLowerCase() &&
        lineage.parent.repo.toLowerCase() === parentProject.githubRepo.toLowerCase()
      ) {
        githubForkVerified = true;
      }
    } catch {
      githubForkVerified = false;
    }

    const created = await db.transaction(async (tx) => {
      if (verifiedEvent && body.txHash) {
        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verifiedEvent.contractAddress,
          eventName: verifiedEvent.eventName,
          txHash: body.txHash,
          logIndex: verifiedEvent.logIndex,
          blockNumber: verifiedEvent.blockNumber,
          payloadJson: verifiedEvent.args,
        });
        if (!dedup.inserted) {
          const [existingCfg] = await tx
            .select({ id: splitConfigs.id })
            .from(splitConfigs)
            .where(eq(splitConfigs.txHash, body.txHash.toLowerCase()))
            .limit(1);
          if (existingCfg) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Transaction ${body.txHash} has already been processed`,
            );
          }
        }
      }

      const [childProject] = await tx
        .insert(projects)
        .values({
          creatorId: user.id,
          slug: body.slug,
          title: body.title,
          description: body.description,
          engine: body.engine,
          language: body.language,
          buildFromScratch: false,
          genre: body.genre ?? parentProject.genre,
          githubOwner: body.githubOwner,
          githubRepo: body.githubRepo,
          defaultBranch: body.defaultBranch,
          discoveryStatus: "PENDING_BOND",
          listingBondStatus: "NONE",
          timeDelayedEnabled: false,
          defaultMinUpstreamBps: body.defaultMinUpstreamBps,
          forkplayJson: body.forkplayJson ?? null,
          onChainProjectId,
        })
        .returning();

      if (!childProject) {
        throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to insert child fork");
      }

      const badge = verifiedEvent
        ? "SPLIT_COMPLIANT"
        : githubForkVerified
          ? "VERIFIED_LINEAGE"
          : "NONE";

      const [edge] = await tx
        .insert(forkEdges)
        .values({
          parentProjectId: parentProject.id,
          childProjectId: childProject.id,
          forkType: body.forkType,
          verifiedLineage: Boolean(githubForkVerified || verifiedEvent),
          badge,
          upstreamBps: body.upstreamBps,
          githubForkVerified,
        })
        .returning();

      const [splitCfg] = await tx
        .insert(splitConfigs)
        .values({
          projectId: childProject.id,
          onChainSplitId: onChainProjectId,
          splitHash: flattened.splitHash,
          depth: flattened.depth,
          totalBps: flattened.totalBps,
          txHash: body.txHash ?? null,
          syncedAt: body.txHash ? new Date() : null,
        })
        .returning();

      if (splitCfg) {
        await tx.insert(splitRecipients).values(
          flattened.splits.map((s) => ({
            splitConfigId: splitCfg.id,
            recipientProjectId:
              s.role === "CREATOR" ? childProject.id : (s.projectId ?? parentProject.id),
            recipientAddress: s.recipient.toLowerCase(),
            role: s.role,
            bps: s.bps,
            depthFromChild: s.depthFromChild,
          })),
        );
      }

      if (body.files && body.files.length > 0) {
        await upsertProjectFingerprint(tx, childProject.id, body.files);
      }

      await tx.delete(slugReservations).where(eq(slugReservations.slug, body.slug));

      return { childProject, edge, splitCfg };
    });

    await recalculateProjectDiscoveryScore(db, created.childProject.id);
    await upsertProjectEmbeddingBounded(created.childProject.id);
    await recordServerInteractionBestEffort({
      userId: user.id,
      projectId: parentProject.id,
      eventType: "FORK",
      context: { childSlug: created.childProject.slug },
    });

    await dispatchNotification({
      userId: parentProject.creatorId,
      projectId: parentProject.id,
      type: "FORK_REGISTERED",
      title: `New Fork Registered: ${created.childProject.title}`,
      body: `${user.displayName} registered ${body.forkType} "${created.childProject.title}" (${(body.upstreamBps / 100).toFixed(2)}% upstream split to ${parentProject.title}).`,
      payloadJson: {
        parentSlug: parentProject.slug,
        childSlug: created.childProject.slug,
        forkType: body.forkType,
        upstreamBps: body.upstreamBps,
      },
    });

    return reply.status(201).send({
      project: created.childProject,
      forkEdge: created.edge,
      splitConfig: created.splitCfg,
      flattenedSplits: flattened.splits,
    });
  });
}
