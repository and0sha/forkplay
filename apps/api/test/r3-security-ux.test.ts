import { createHmac, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { encodeEventTopics, encodeAbiParameters, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  computeOnChainBountyId,
  computeOnChainStakeIdV2,
  patronageVaultAbi,
  ZERO_ADDRESS,
  ZERO_BYTES32,
} from "@forkplay/shared";
import { OctokitClient } from "@forkplay/provenance";
import { env } from "../src/config/env.js";
import {
  bounties,
  bountyContributions,
  checkoutSessions,
  closeDb,
  creatorProfiles,
  cryptoTransfers,
  curationEntries,
  curationLists,
  custodialObligations,
  db,
  disputes,
  donations,
  featureProposals,
  forkEdges,
  indexedEvents,
  notificationChannelConfigs,
  notifications,
  onChainCursors,
  patronAccessRequests,
  pendingSplitAttachments,
  projectSandboxBuilds,
  projects,
  projectTiers,
  provenanceReports,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  subscriptionPayments,
  subscriptions,
  uploadedAssets,
  userInteractions,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { analyticsRoutes } from "../src/routes/analytics.js";
import { authRoutes } from "../src/routes/auth.js";
import { bountyRoutes } from "../src/routes/bounties.js";
import { buildCreatorPayoutSigningMessage, creatorRoutes } from "../src/routes/creators.js";
import { curationRoutes } from "../src/routes/curations.js";
import { forkRoutes } from "../src/routes/forks.js";
import {
  computeSubscriptionExpiryMs,
  upsertProjectEmbeddingBounded,
} from "../src/routes/helpers.js";
import { notificationRoutes } from "../src/routes/notifications.js";
import { projectRoutes } from "../src/routes/projects.js";
import { proposalRoutes } from "../src/routes/proposals.js";
import { provenanceCheckRoutes } from "../src/routes/provenance-check.js";
import { provenanceRoutes } from "../src/routes/provenance.js";
import { recommendationRoutes } from "../src/routes/recommendations.js";
import { releaseRoutes } from "../src/routes/releases.js";
import { telegramWalletRoutes } from "../src/routes/telegram-wallet.js";
import { uploadRoutes } from "../src/routes/uploads.js";
import { visualSearchRoutes } from "../src/routes/visual-search.js";
import * as blockchainClient from "../src/services/blockchain/client.js";
import { MockStripeAdapter } from "../src/services/payments/adapter.js";
import { scanProjectProvenance } from "../src/services/provenance.js";
import * as semanticSearchModule from "../src/services/semantic-search.js";
import * as storageAdapterModule from "../src/services/storage/adapter.js";
import { defaultMalwareScanner } from "../src/services/storage/scanner.js";
import { handleTributeWebhook } from "../src/services/telegram-wallet.js";
import { revokeExpiredSubscriptions } from "../src/services/unlocks.js";
import { runScheduledSplitAttachmentsJob } from "../src/workers/scheduler.js";
import { sendError } from "../src/utils/errors.js";

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function randomHex32(): Hex {
  return `0x${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}` as Hex;
}

describe("Round 3 Security & UX Remediation Regression Suite", () => {
  let app: FastifyInstance;
  const createdProjectIds: string[] = [];
  const createdAssetIds: string[] = [];
  const createdDisputeIds: string[] = [];
  const createdBountyIds: string[] = [];
  const createdSessionIds: string[] = [];
  const createdTransferIds: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = Fastify({ logger: false, bodyLimit: 10 * 1024 * 1024 });
    app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
      try {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "");
        (_req as { rawBody?: Buffer }).rawBody = buf;
        const text = buf.toString("utf8").trim();
        done(null, text ? JSON.parse(text) : {});
      } catch (err) {
        done(err as Error, undefined);
      }
    });
    await app.register(cookie);
    await app.register(multipart, { limits: { fileSize: env.MAX_UPLOAD_BYTES, files: 1 } });
    app.setErrorHandler((err, request, reply) => sendError(reply, err, request));

    await app.register(authRoutes);
    await app.register(projectRoutes);
    await app.register(forkRoutes);
    await app.register(bountyRoutes);
    await app.register(curationRoutes);
    await app.register(provenanceRoutes);
    await app.register(provenanceCheckRoutes);
    await app.register(releaseRoutes);
    await app.register(creatorsRoutesForTest());
    await app.register(notificationRoutes);
    await app.register(telegramWalletRoutes);
    await app.register(uploadRoutes);
    await app.register(visualSearchRoutes);
    await app.register(analyticsRoutes);
    await app.register(recommendationRoutes);
    await app.register(proposalRoutes);
    await app.ready();
  });

  function creatorsRoutesForTest() {
    return creatorRoutes;
  }

  afterAll(async () => {
    try {
      if (createdAssetIds.length > 0) {
        await db.delete(uploadedAssets).where(inArray(uploadedAssets.id, createdAssetIds));
      }
      if (createdDisputeIds.length > 0) {
        await db.delete(disputes).where(inArray(disputes.id, createdDisputeIds));
      }
      if (createdBountyIds.length > 0) {
        await db
          .delete(bountyContributions)
          .where(inArray(bountyContributions.bountyId, createdBountyIds));
        await db.delete(bounties).where(inArray(bounties.id, createdBountyIds));
      }
      if (createdSessionIds.length > 0) {
        await db
          .delete(checkoutSessions)
          .where(inArray(checkoutSessions.externalPaymentId, createdSessionIds));
      }
      if (createdTransferIds.length > 0) {
        await db
          .delete(custodialObligations)
          .where(inArray(custodialObligations.transferId, createdTransferIds));
        await db.delete(cryptoTransfers).where(inArray(cryptoTransfers.id, createdTransferIds));
      }
      if (createdProjectIds.length > 0) {
        await db
          .delete(pendingSplitAttachments)
          .where(inArray(pendingSplitAttachments.childProjectId, createdProjectIds));
        await db.delete(disputes).where(inArray(disputes.projectId, createdProjectIds));
        await db
          .delete(provenanceReports)
          .where(inArray(provenanceReports.candidateProjectId, createdProjectIds));
        await db
          .delete(provenanceReports)
          .where(inArray(provenanceReports.matchedProjectId, createdProjectIds));
        await db
          .delete(curationEntries)
          .where(inArray(curationEntries.projectId, createdProjectIds));
        await db
          .delete(patronAccessRequests)
          .where(inArray(patronAccessRequests.projectId, createdProjectIds));
        await db
          .delete(subscriptionPayments)
          .where(inArray(subscriptionPayments.projectId, createdProjectIds));
        await db.delete(subscriptions).where(inArray(subscriptions.projectId, createdProjectIds));
        await db.delete(donations).where(inArray(donations.projectId, createdProjectIds));
        await db.delete(forkEdges).where(inArray(forkEdges.childProjectId, createdProjectIds));
        await db.delete(forkEdges).where(inArray(forkEdges.parentProjectId, createdProjectIds));
        await db
          .delete(splitLedgerEntries)
          .where(inArray(splitLedgerEntries.projectId, createdProjectIds));
        await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, createdProjectIds));
        await db
          .delete(projectSandboxBuilds)
          .where(inArray(projectSandboxBuilds.projectId, createdProjectIds));
        await db
          .delete(featureProposals)
          .where(inArray(featureProposals.projectId, createdProjectIds));
        await db.delete(projectTiers).where(inArray(projectTiers.projectId, createdProjectIds));
        await db
          .delete(userInteractions)
          .where(inArray(userInteractions.projectId, createdProjectIds));
        await db.delete(notifications).where(inArray(notifications.projectId, createdProjectIds));
        await db.delete(projects).where(inArray(projects.id, createdProjectIds));
      }
    } finally {
      await app.close();
      await closeDb();
    }
  });

  async function devLogin(handle: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      token: string;
      user: { id: string; walletAddress: string | null; githubLogin: string | null };
    };
  }

  async function createTestProject(
    token: string,
    opts?: {
      status?: "DRAFT" | "PENDING_BOND" | "PUBLIC" | "FROZEN" | "SUSPECTED_PARASITE";
      minUpstreamBps?: number;
    },
  ) {
    const slug = `r3-test-${randomUUID().slice(0, 8)}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        slug,
        title: `Project ${slug}`,
        description: "Round 3 regression test project with enough description text.",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
        defaultMinUpstreamBps: opts?.minUpstreamBps ?? 1000,
      },
    });
    expect(res.statusCode).toBe(201);
    const proj = res.json().project as {
      id: string;
      slug: string;
      onChainProjectId: string;
      creatorId: string;
    };
    createdProjectIds.push(proj.id);
    if (opts?.status && opts.status !== "DRAFT") {
      await db
        .update(projects)
        .set({ discoveryStatus: opts.status })
        .where(eq(projects.id, proj.id));
    }
    return proj;
  }

  it("R3-SEC-HIGH-01 & R3-SEC-LOW-05: presign/complete atomic SCANNING lock, error recovery, S3 private bucket & buffer putObject, and visual search purpose guard", async () => {
    const alice = await devLogin("nora-reef");

    // 1. S3R2StorageAdapter routes quarantine/* and ATTACHMENT_PURPOSES to privateBucket & supports x-amz-copy-source-if-match
    const fetchCalls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      fetchCalls.push({ url, method, headers });
      return new Response(VALID_1X1_PNG, {
        status: 200,
        headers: { "content-type": "image/png", etag: '"etag-123"' },
      });
    });

    try {
      const s3 = new storageAdapterModule.S3R2StorageAdapter({
        endpoint: "https://s3.example.com",
        bucket: "pub-bucket",
        privateBucket: "priv-bucket",
        privateEndpoint: "https://priv-s3.example.com",
        region: "auto",
        accessKeyId: "AKIA",
        secretAccessKey: "SECRET",
        publicBaseUrl: "https://cdn.example.com",
      });

      const presignPriv = await s3.createPresignedUploadUrl({
        key: "quarantine/build_binary/2026-12/app.zip",
        contentType: "application/zip",
        sizeBytes: 100,
        purpose: "BUILD_BINARY",
      });
      expect(presignPriv.uploadUrl).toContain("https://priv-s3.example.com/priv-bucket/");
      expect(presignPriv.publicUrl).toBe(
        "/api/uploads/files/quarantine/build_binary/2026-12/app.zip",
      );

      await s3.putObject({
        key: "clean/sandbox_bundle/2026-12/bundle.zip",
        body: Buffer.from("zip"),
        contentType: "application/zip",
        purpose: "SANDBOX_BUNDLE",
      });
      await s3.getObjectStream("clean/source_archive/2026-12/src.zip");
      await s3.deleteObject("quarantine/cover_image/2026-12/c.png");
      await s3.copyObject({
        sourceKey: "quarantine/cover_image/2026-12/c.png",
        destinationKey: "clean/cover_image/2026-12/c.png",
        contentType: "image/png",
        purpose: "COVER_IMAGE",
        ifMatchEtag: '"etag-123"',
      });

      expect(fetchCalls[0]!.url).toContain(
        "https://priv-s3.example.com/priv-bucket/clean/sandbox_bundle/",
      );
      expect(fetchCalls[1]!.url).toContain(
        "https://priv-s3.example.com/priv-bucket/clean/source_archive/",
      );
      expect(fetchCalls[2]!.url).toContain(
        "https://priv-s3.example.com/priv-bucket/quarantine/cover_image/",
      );
      expect(fetchCalls[3]!.url).toContain("https://s3.example.com/pub-bucket/clean/cover_image/");
      expect(fetchCalls[3]!.headers["x-amz-copy-source"]).toBe(
        "/priv-bucket/quarantine/cover_image/2026-12/c.png",
      );
      expect(fetchCalls[3]!.headers["x-amz-copy-source-if-match"]).toBe('"etag-123"');
    } finally {
      fetchSpy.mockRestore();
    }

    // 2. Concurrent /complete returns 409 for second caller, and S3 mode calls putObject with exact scanned buffer
    const storageKey = `quarantine/cover_image/2026-12/${randomUUID()}.png`;
    const [pendingAsset] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId: alice.user.id,
        storageBackend: "S3_R2",
        storageKey,
        publicUrl: `quarantined://${storageKey}`,
        originalFilename: "cover.png",
        mimeType: "image/png",
        sizeBytes: VALID_1X1_PNG.length,
        sha256: "",
        scanStatus: "PENDING",
        scanEngine: "pending",
        scanDetailJson: { expectedSizeBytes: VALID_1X1_PNG.length, purpose: "COVER_IMAGE" },
      })
      .returning();
    createdAssetIds.push(pendingAsset!.id);

    let releaseScan!: () => void;
    const scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    const putSpy = vi.fn().mockResolvedValue({
      storageBackend: "S3_R2",
      storageKey: storageKey.replace("quarantine/", "clean/"),
      publicUrl: `https://cdn.example.com/${storageKey.replace("quarantine/", "clean/")}`,
    });
    const copySpy = vi.fn();
    const deleteSpy = vi.fn().mockResolvedValue(undefined);
    const mockAdapter: storageAdapterModule.StorageAdapter = {
      backend: "S3_R2",
      putObject: putSpy,
      copyObject: copySpy,
      getObjectStream: vi.fn().mockResolvedValue({
        buffer: VALID_1X1_PNG,
        stream: null as never,
        contentType: "image/png",
        sizeBytes: VALID_1X1_PNG.length,
      }),
      deleteObject: deleteSpy,
      createPresignedUploadUrl: vi.fn(),
    };
    const adapterSpy = vi
      .spyOn(storageAdapterModule, "getStorageAdapter")
      .mockReturnValue(mockAdapter);
    const origScan = defaultMalwareScanner.scan.bind(defaultMalwareScanner);
    const scanSpy = vi.spyOn(defaultMalwareScanner, "scan").mockImplementation(async (input) => {
      await scanGate;
      return origScan(input);
    });

    try {
      const firstPromise = app.inject({
        method: "POST",
        url: `/api/uploads/presign/${pendingAsset!.id}/complete`,
        headers: { authorization: `Bearer ${alice.token}` },
      });

      // Wait briefly until first request claims SCANNING
      await new Promise((r) => setTimeout(r, 80));

      const secondRes = await app.inject({
        method: "POST",
        url: `/api/uploads/presign/${pendingAsset!.id}/complete`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(secondRes.statusCode).toBe(409);

      releaseScan();
      const firstRes = await firstPromise;
      expect(firstRes.statusCode).toBe(200);
      expect(copySpy).not.toHaveBeenCalled();
      expect(putSpy).toHaveBeenCalledTimes(1);
      expect(Buffer.compare(putSpy.mock.calls[0]![0].body, VALID_1X1_PNG)).toBe(0);

      // Verify scanDetailJson.purpose preserved after /complete (R3-SEC-LOW-05)
      const [completedRow] = await db
        .select()
        .from(uploadedAssets)
        .where(eq(uploadedAssets.id, pendingAsset!.id))
        .limit(1);
      expect((completedRow?.scanDetailJson as { purpose?: string })?.purpose).toBe("COVER_IMAGE");
    } finally {
      scanSpy.mockRestore();
      adapterSpy.mockRestore();
    }

    // 3. Unexpected scan/putObject error recovers SCANNING -> FAILED rather than sticking in SCANNING
    const failKey = `quarantine/cover_image/2026-12/${randomUUID()}.png`;
    const [failAsset] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId: alice.user.id,
        storageBackend: "S3_R2",
        storageKey: failKey,
        publicUrl: `quarantined://${failKey}`,
        originalFilename: "fail.png",
        mimeType: "image/png",
        sizeBytes: VALID_1X1_PNG.length,
        sha256: "",
        scanStatus: "PENDING",
        scanEngine: "pending",
        scanDetailJson: { expectedSizeBytes: VALID_1X1_PNG.length, purpose: "COVER_IMAGE" },
      })
      .returning();
    createdAssetIds.push(failAsset!.id);

    const adapterSpy2 = vi.spyOn(storageAdapterModule, "getStorageAdapter").mockReturnValue({
      backend: "S3_R2",
      putObject: vi.fn().mockRejectedValue(new Error("S3 boom")),
      getObjectStream: vi.fn().mockResolvedValue({
        buffer: VALID_1X1_PNG,
        stream: null as never,
        contentType: "image/png",
        sizeBytes: VALID_1X1_PNG.length,
      }),
      deleteObject: vi.fn().mockResolvedValue(undefined),
      createPresignedUploadUrl: vi.fn(),
    });
    try {
      const failRes = await app.inject({
        method: "POST",
        url: `/api/uploads/presign/${failAsset!.id}/complete`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(failRes.statusCode).toBe(500);
      const [recovered] = await db
        .select({ scanStatus: uploadedAssets.scanStatus })
        .from(uploadedAssets)
        .where(eq(uploadedAssets.id, failAsset!.id))
        .limit(1);
      expect(recovered?.scanStatus).toBe("FAILED");
    } finally {
      adapterSpy2.mockRestore();
    }

    // 4. R3-SEC-LOW-05: visual search rejects BUILD_BINARY upload even with image/png MIME
    const spoofedBinKey = `build_binary/2026-12/${randomUUID()}.png`;
    const [spoofedAsset] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId: alice.user.id,
        storageBackend: "LOCAL",
        storageKey: spoofedBinKey,
        publicUrl: `/api/uploads/files/${spoofedBinKey}`,
        originalFilename: "build.png",
        mimeType: "image/png",
        sizeBytes: VALID_1X1_PNG.length,
        sha256: "abc",
        scanStatus: "CLEAN",
        scanEngine: "heuristic",
        scanDetailJson: { purpose: "BUILD_BINARY" },
      })
      .returning();
    createdAssetIds.push(spoofedAsset!.id);

    const visualRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      payload: { imageUrl: `/api/uploads/files/${spoofedBinKey}`, limit: 3 },
    });
    expect(visualRes.statusCode).toBe(400);
  });

  it("R3-SEC-HIGH-02: POST /api/curations/:id/entries rejects unbonded/slashed/inactive on-chain stake with 409", async () => {
    const dave = await devLogin("dave-curator");
    const proj = await createTestProject(dave.token, { status: "PUBLIC" });

    const listSlug = `r3-list-${randomUUID().slice(0, 8)}`;
    const listRes = await app.inject({
      method: "POST",
      url: "/api/curations",
      headers: { authorization: `Bearer ${dave.token}` },
      payload: {
        slug: listSlug,
        title: "R3 Picks",
        description: "Testing live stake",
        isPublic: true,
      },
    });
    expect(listRes.statusCode).toBe(201);
    const listId = listRes.json().curationList.id as string;

    const stakeId = computeOnChainStakeIdV2(
      dave.user.walletAddress!,
      proj.onChainProjectId,
      listSlug,
    ).toLowerCase() as Hex;
    const txHash = randomHex32();

    const verifySpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 500,
      contractAddress: blockchainClient.contractAddresses.listingAndCurationStake,
      eventName: "CurationStaked",
      args: {
        projectId: proj.onChainProjectId,
        stakeId,
        curator: dave.user.walletAddress!,
        amount: "5000000",
      },
    });
    const liveStakeSpy = vi
      .spyOn(blockchainClient, "readOnChainCurationStake")
      .mockResolvedValueOnce({
        curator: dave.user.walletAddress! as `0x${string}`,
        projectId: proj.onChainProjectId as Hex,
        amount: 5_000_000n,
        unbondingEndsAt: 1700000000n,
        active: false,
        locked: false,
        slashed: false,
      });

    try {
      const entryRes = await app.inject({
        method: "POST",
        url: `/api/curations/${listId}/entries`,
        headers: { authorization: `Bearer ${dave.token}` },
        payload: {
          projectSlug: proj.slug,
          stakeAmountUsdc: "5.000000",
          curatorSplitBps: 200,
          txHash,
        },
      });
      expect(entryRes.statusCode).toBe(409);

      const rows = await db
        .select()
        .from(curationEntries)
        .where(eq(curationEntries.listId, listId));
      expect(rows).toHaveLength(0);
    } finally {
      verifySpy.mockRestore();
      liveStakeSpy.mockRestore();
      await db.delete(curationLists).where(eq(curationLists.id, listId));
    }
  });

  it("R3-SEC-HIGH-04: rejects non-creator projectSlug on transfers, skips split_ledger_entries for EVM_USDC_P2P, and records single custodial_obligations for TELEGRAM_WALLET_PAY", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const proj = await createTestProject(alice.token, { status: "PUBLIC" });

    // 1. EVM_USDC_P2P with projectSlug targeting non-creator fails 400/403
    const badEvmRes = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "EVM_USDC_P2P",
        asset: "USDC",
        amount: "5.00",
        recipientUserId: bob.user.id,
        projectSlug: proj.slug,
      },
    });
    expect([400, 403]).toContain(badEvmRes.statusCode);

    // 2. Valid EVM_USDC_P2P to project creator creates 0 split_ledger_entries
    const validEvmRes = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        rail: "EVM_USDC_P2P",
        asset: "USDC",
        amount: "10.00",
        recipientUserId: alice.user.id,
        projectSlug: proj.slug,
      },
    });
    expect(validEvmRes.statusCode).toBe(201);
    const evmTransferId = validEvmRes.json().transfer.id as string;
    createdTransferIds.push(evmTransferId);

    const evmTxHash = randomHex32();
    const verifyEvmSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 550,
      contractAddress: blockchainClient.contractAddresses.mockUsdc,
      eventName: "Transfer",
      args: {
        from: bob.user.walletAddress!,
        to: alice.user.walletAddress!,
        value: "10000000",
      },
    });
    try {
      const confirmEvm = await app.inject({
        method: "POST",
        url: `/api/transfers/${evmTransferId}/confirm`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { txHash: evmTxHash },
      });
      expect(confirmEvm.statusCode).toBe(200);

      const evmLedger = await db
        .select()
        .from(splitLedgerEntries)
        .where(eq(splitLedgerEntries.paymentId, evmTransferId));
      expect(evmLedger).toHaveLength(0);
    } finally {
      verifyEvmSpy.mockRestore();
    }

    // 3. TELEGRAM_WALLET_PAY (TON & USDT) records single custodial_obligations row with 0 split_ledger_entries and no metadata double-accrual
    for (const asset of ["TON", "USDT"] as const) {
      const wpayCreate = await app.inject({
        method: "POST",
        url: "/api/transfers",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          rail: "TELEGRAM_WALLET_PAY",
          asset,
          amount: "6.50",
          recipientUserId: alice.user.id,
          projectSlug: proj.slug,
        },
      });
      expect(wpayCreate.statusCode).toBe(201);
      const trId = wpayCreate.json().transfer.id as string;
      createdTransferIds.push(trId);

      const confirmWpay = await app.inject({
        method: "POST",
        url: `/api/transfers/${trId}/confirm`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { demoConfirm: true },
      });
      expect(confirmWpay.statusCode).toBe(200);

      const obligations = await db
        .select()
        .from(custodialObligations)
        .where(eq(custodialObligations.transferId, trId));
      expect(obligations).toHaveLength(1);
      expect(obligations[0]!.asset).toBe(asset);
      expect(obligations[0]!.status).toBe("ACCRUED");

      const [trRow] = await db
        .select({ metadataJson: cryptoTransfers.metadataJson })
        .from(cryptoTransfers)
        .where(eq(cryptoTransfers.id, trId))
        .limit(1);
      expect((trRow?.metadataJson as Record<string, unknown>)?.payableStatus).toBeUndefined();

      const ledgerRows = await db
        .select()
        .from(splitLedgerEntries)
        .where(eq(splitLedgerEntries.paymentId, trId));
      expect(ledgerRows).toHaveLength(0);
    }
  });

  it("R3-SEC-HIGH-05: Tribute sent_at replay dedup, live webhook activation, cancelled fallback, and $0.50 floor", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const proj = await createTestProject(alice.token, { status: "PUBLIC" });

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Tribute Tier",
        description: "Live Tribute test",
        priceUsdc: "5.000000",
        billingPeriodDays: 30,
      },
    });
    expect(tierRes.statusCode).toBe(201);
    const tierId = tierRes.json().tier.id as string;

    // 1. Sub-$0.50 Tribute rejected 400
    const lowTribRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/checkout-session`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { kind: "DONATION", provider: "TELEGRAM_TRIBUTE", amountUsdc: "0.25" },
    });
    expect(lowTribRes.statusCode).toBe(400);
    await expect(
      new MockStripeAdapter().createCheckoutSession({
        kind: "DONATION",
        provider: "TELEGRAM_TRIBUTE",
        projectId: proj.id,
        amountUsdc: "0.250000",
        buyerId: bob.user.id,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    const prevTrib = env.TRIBUTE_API_KEY;
    const tribSecret = "r3_tribute_secret_test";
    (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = tribSecret;

    try {
      // 2. Live Tribute subscription activation directly via new_subscription webhook
      const subSessRes = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/checkout-session`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { kind: "SUBSCRIPTION", provider: "TELEGRAM_TRIBUTE", tierId },
      });
      expect(subSessRes.statusCode).toBe(201);
      const subExtId = subSessRes.json().externalPaymentId as string;
      createdSessionIds.push(subExtId);
      expect(subSessRes.json().checkoutUrl).toContain(`external_id=${subExtId}`);

      const createdIso = new Date().toISOString();
      const numericTribSubId = Math.floor(100_000 + Math.random() * 800_000);
      const newSubBody = Buffer.from(
        JSON.stringify({
          name: "new_subscription",
          created_at: createdIso,
          sent_at: createdIso,
          payload: {
            external_id: subExtId,
            subscription_id: numericTribSubId,
            amount: 500,
            currency: "usd",
          },
        }),
        "utf8",
      );
      const newSubWh = await handleTributeWebhook({
        signatureHeader: createHmac("sha256", tribSecret).update(newSubBody).digest("hex"),
        rawBody: newSubBody,
        body: JSON.parse(newSubBody.toString("utf8")),
      });
      expect(newSubWh.ok).toBe(true);
      expect(newSubWh.subscriptionId).toBeTruthy();

      const [activeSub] = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.id, newSubWh.subscriptionId!))
        .limit(1);
      expect(activeSub?.status).toBe("ACTIVE");
      expect(activeSub?.paymentRail).toBe("TELEGRAM_TRIBUTE");

      // 3. Replaying renewed_subscription with modified sent_at MUST be deduplicated
      const renew1 = Buffer.from(
        JSON.stringify({
          name: "renewed_subscription",
          created_at: createdIso,
          sent_at: new Date(Date.now() - 1000).toISOString(),
          payload: {
            subscription_id: numericTribSubId,
            period_id: "p_r3_1",
            amount: 500,
            currency: "usd",
          },
        }),
        "utf8",
      );
      const renew2 = Buffer.from(
        JSON.stringify({
          name: "renewed_subscription",
          created_at: createdIso,
          sent_at: new Date().toISOString(),
          payload: {
            subscription_id: numericTribSubId,
            period_id: "p_r3_1",
            amount: 500,
            currency: "usd",
          },
        }),
        "utf8",
      );
      const r1 = await handleTributeWebhook({
        signatureHeader: createHmac("sha256", tribSecret).update(renew1).digest("hex"),
        rawBody: renew1,
        body: JSON.parse(renew1.toString("utf8")),
      });
      expect(r1.duplicate).toBeUndefined();

      const r2 = await handleTributeWebhook({
        signatureHeader: createHmac("sha256", tribSecret).update(renew2).digest("hex"),
        rawBody: renew2,
        body: JSON.parse(renew2.toString("utf8")),
      });
      expect(r2.duplicate).toBe(true);

      // 4. cancelled_subscription matches via checkout_sessions metadataJson fallback
      await db
        .update(subscriptions)
        .set({ externalSubscriptionId: subExtId })
        .where(eq(subscriptions.id, activeSub!.id));

      const cancelBody = Buffer.from(
        JSON.stringify({
          name: "cancelled_subscription",
          created_at: new Date().toISOString(),
          payload: { subscription_id: numericTribSubId, period_id: "cancel_fb_1" },
        }),
        "utf8",
      );
      const cancelRes = await handleTributeWebhook({
        signatureHeader: createHmac("sha256", tribSecret).update(cancelBody).digest("hex"),
        rawBody: cancelBody,
        body: JSON.parse(cancelBody.toString("utf8")),
      });
      expect(cancelRes.subscriptionId).toBe(activeSub!.id);

      // 5. Live Tribute donation activation directly via new_donation webhook
      const donSessRes = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/checkout-session`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { kind: "DONATION", provider: "TELEGRAM_TRIBUTE", amountUsdc: "7.00" },
      });
      expect(donSessRes.statusCode).toBe(201);
      const donExtId = donSessRes.json().externalPaymentId as string;
      createdSessionIds.push(donExtId);

      const donBody = Buffer.from(
        JSON.stringify({
          name: "new_donation",
          created_at: new Date().toISOString(),
          payload: { external_id: donExtId, amount: 700, currency: "usd" },
        }),
        "utf8",
      );
      const donWh = await handleTributeWebhook({
        signatureHeader: createHmac("sha256", tribSecret).update(donBody).digest("hex"),
        rawBody: donBody,
        body: JSON.parse(donBody.toString("utf8")),
      });
      expect(donWh.completedSessionId).toBe(donExtId);
      const [donRow] = await db
        .select()
        .from(donations)
        .where(eq(donations.externalPaymentId, donExtId))
        .limit(1);
      expect(donRow?.status).toBe("CONFIRMED");
    } finally {
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = prevTrib;
    }
  });

  it("R3-SEC-MED-01 & R3-SEC-LOW-01: server-side subscription-quote, immutable sortOrder 409, setTierConfig sync, and paidRateUsdc expiry clamp", async () => {
    const alice = await devLogin("nora-reef");
    const proj = await createTestProject(alice.token, { status: "PUBLIC" });

    // CreateTierRequestSchema rejects < 1 USDC and > 365 days
    const lowPrice = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Cheap",
        description: "Too cheap",
        priceUsdc: "0.50",
        billingPeriodDays: 30,
      },
    });
    expect(lowPrice.statusCode).toBe(400);

    const longPeriod = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { name: "Long", description: "Too long", priceUsdc: "5.00", billingPeriodDays: 400 },
    });
    expect(longPeriod.statusCode).toBe(400);

    // setTierConfig called when RPC & bytecode & registered node exist
    const blockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(100n);
    const getCodeSpy = vi
      .spyOn(blockchainClient.publicClient, "getCode")
      .mockResolvedValue("0x60806040" as Hex);
    const readNodeSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockResolvedValue([ZERO_ADDRESS, ZERO_BYTES32, ZERO_BYTES32, 0, 1000, 0, true]);
    const writeTierSpy = vi
      .spyOn(blockchainClient.registrarWalletClient, "writeContract")
      .mockResolvedValue(randomHex32());
    const receiptSpy = vi
      .spyOn(blockchainClient.publicClient, "waitForTransactionReceipt")
      .mockResolvedValue({ status: "success", logs: [], blockNumber: 101n } as never);

    let tierId = "";
    try {
      const createTierRes = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/tiers`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          name: "Tier Zero",
          description: "Synced on-chain",
          priceUsdc: "5.000000",
          billingPeriodDays: 30,
        },
      });
      expect(createTierRes.statusCode).toBe(201);
      expect(writeTierSpy).toHaveBeenCalledTimes(1);
      tierId = createTierRes.json().tier.id as string;
    } finally {
      blockNumSpy.mockRestore();
      getCodeSpy.mockRestore();
      readNodeSpy.mockRestore();
      writeTierSpy.mockRestore();
      receiptSpy.mockRestore();
    }

    // Updating sortOrder returns 409
    const mutSortRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        id: tierId,
        name: "Tier Zero",
        description: "Attempt sortOrder change",
        priceUsdc: "5.000000",
        billingPeriodDays: 30,
        sortOrder: 4,
      },
    });
    expect(mutSortRes.statusCode).toBe(409);

    // /subscription-quote ignores client-supplied sigExpiry & nonce
    const quoteRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/subscription-quote`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { tierId, sigExpiry: "9999999999999", nonce: "42" },
    });
    expect(quoteRes.statusCode).toBe(200);
    expect(quoteRes.json().quote.nonce).not.toBe("42");
    expect(Number(quoteRes.json().quote.sigExpiry)).toBeLessThan(
      Math.floor(Date.now() / 1000) + 1200,
    );

    // R3-SEC-LOW-01: paidRateUsdc prevents in-place tier price increase from inflating existing duration
    const nowMs = Date.now();
    const tenDaysMs = 10 * 86400_000;
    const expiryMs = computeSubscriptionExpiryMs({
      nowMs,
      existing: {
        tierId,
        expiresAt: new Date(nowMs + tenDaysMs),
        amountUsdc: "5.000000",
        paidRateUsdc: "5.000000",
        paidPeriodDays: 30,
      },
      newTier: { id: tierId, priceUsdc: "20.000000", billingPeriodDays: 30 },
      oldTier: { priceUsdc: "20.000000", billingPeriodDays: 30 },
    });
    // Remaining 10d at $5 converted to $20 rate = 2.5d + 30d new period = 32.5d (NOT 40d)
    const daysAdded = (expiryMs - nowMs) / 86400_000;
    expect(daysAdded).toBeCloseTo(32.5, 2);
  });

  it("R3-SEC-MED-02, R3-SEC-MED-04 & R3-SEC-MED-08: scanProjectProvenance handles 23505 OPEN dispute, scan checks visibility (404), and resolve keeps lock while sibling OPEN dispute exists", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const mod = await devLogin("forkplay-mod");

    // R3-SEC-MED-04: non-creator gets 404 on POST /api/provenance/scan for DRAFT/PENDING_BOND
    const draftProj = await createTestProject(alice.token, { status: "PENDING_BOND" });
    const hiddenScanRes = await app.inject({
      method: "POST",
      url: "/api/provenance/scan",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { candidateProjectSlug: draftProj.slug },
    });
    expect(hiddenScanRes.statusCode).toBe(404);

    // R3-SEC-MED-02: manual OPEN dispute by creator followed by scanProjectProvenance succeeds & locks bond/stakes
    const victim = await createTestProject(bob.token, { status: "PUBLIC" });
    const parasite = await createTestProject(alice.token, { status: "PUBLIC" });
    await db
      .update(projects)
      .set({ listingBondStatus: "BONDED" })
      .where(eq(projects.id, parasite.id));

    const sharedFiles = [
      {
        path: "src/engine/core.ts",
        content: `
export function computeWorldPhysics(dt: number, bodies: number[]) {
  let energy = 0;
  for (let i = 0; i < bodies.length; i += 1) {
    bodies[i] = (bodies[i] ?? 0) * (1 - dt * 0.05) + Math.sin(i + dt) * 9.81;
    energy += Math.abs(bodies[i]!);
  }
  return energy;
}
export function simulateCoralCurrent(x: number, y: number, z: number) {
  return [Math.sin(x * 0.5) + y * 0.1, Math.cos(z * 0.3), (x - z) * 0.25];
}
`,
      },
    ];

    await scanProjectProvenance({ candidateProjectId: victim.id, files: sharedFiles });

    const manualDisputeRes = await app.inject({
      method: "POST",
      url: "/api/disputes",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        projectSlug: parasite.slug,
        reason: "Manual dispute before scan",
      },
    });
    expect(manualDisputeRes.statusCode).toBe(201);
    const manualDisputeId = manualDisputeRes.json().dispute.id as string;
    createdDisputeIds.push(manualDisputeId);

    const lockBondSpy = vi
      .spyOn(blockchainClient, "executeSetListingBondLock")
      .mockResolvedValue(randomHex32());
    const lockStakeSpy = vi
      .spyOn(blockchainClient, "executeSetCurationLock")
      .mockResolvedValue(randomHex32());

    try {
      const scanOutcome = await scanProjectProvenance({
        candidateProjectId: parasite.id,
        files: sharedFiles,
        triggeredByUserId: bob.user.id,
      });
      expect(scanOutcome.isSuspectedParasite).toBe(true);
      expect(lockBondSpy).toHaveBeenCalledWith(parasite.onChainProjectId, true);

      const [updatedDispute] = await db
        .select()
        .from(disputes)
        .where(eq(disputes.id, manualDisputeId))
        .limit(1);
      expect(updatedDispute?.provenanceReportId).toBe(scanOutcome.highestMatch?.reportId);

      // R3-SEC-MED-08: add second OPEN dispute by mod; dismissing manualDisputeId must NOT unlock bond
      const secondDisputeRes = await app.inject({
        method: "POST",
        url: "/api/disputes",
        headers: { authorization: `Bearer ${mod.token}` },
        payload: {
          projectSlug: parasite.slug,
          reason: "Second open dispute",
        },
      });
      expect(secondDisputeRes.statusCode).toBe(201);
      const secondDisputeId = secondDisputeRes.json().dispute.id as string;
      createdDisputeIds.push(secondDisputeId);

      lockBondSpy.mockClear();
      const dismissFirst = await app.inject({
        method: "POST",
        url: `/api/disputes/${manualDisputeId}/resolve`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: { outcome: "DISMISSED", resolution: "Dismiss first while second still open" },
      });
      expect(dismissFirst.statusCode).toBe(200);
      expect(lockBondSpy).not.toHaveBeenCalledWith(parasite.onChainProjectId, false);

      // Dismissing the second (last) OPEN dispute unlocks bond
      const dismissSecond = await app.inject({
        method: "POST",
        url: `/api/disputes/${secondDisputeId}/resolve`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: { outcome: "DISMISSED", resolution: "Dismiss remaining dispute" },
      });
      expect(dismissSecond.statusCode).toBe(200);
      expect(lockBondSpy).toHaveBeenCalledWith(parasite.onChainProjectId, false);
    } finally {
      lockBondSpy.mockRestore();
      lockStakeSpy.mockRestore();
    }
  });

  it("R3-SEC-MED-03 & R3-SEC-LOW-06: tier downgrade revokes GitHub collaborator, and FROZEN project still revokes expired/manual requests", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const proj = await createTestProject(alice.token, { status: "PUBLIC" });
    await db.update(projects).set({ githubRepoVerified: true }).where(eq(projects.id, proj.id));

    const privTierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Private Repo Tier",
        description: "Grants private branch",
        priceUsdc: "10.000000",
        billingPeriodDays: 30,
        grantsPrivateBranch: true,
      },
    });
    const privTierId = privTierRes.json().tier.id as string;

    const basicTierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Basic Tier",
        description: "No private branch",
        priceUsdc: "5.000000",
        billingPeriodDays: 30,
        grantsPrivateBranch: false,
      },
    });
    const basicTierId = basicTierRes.json().tier.id as string;

    const addSpy = vi.spyOn(OctokitClient.prototype, "addCollaborator").mockResolvedValue({
      ok: true,
      changed: true,
      status: "added",
      sourceMode: "live",
    });
    const removeSpy = vi.spyOn(OctokitClient.prototype, "removeCollaborator").mockResolvedValue({
      ok: true,
      changed: true,
      status: "removed",
      sourceMode: "live",
    });

    try {
      // Subscribe to private tier
      const subTx1 = randomHex32();
      const verifySpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
        receipt: {} as never,
        log: {} as never,
        logIndex: 0,
        blockNumber: 600,
        contractAddress: blockchainClient.contractAddresses.patronageVault,
        eventName: "Subscribed",
        args: {
          projectId: proj.onChainProjectId,
          subscriber: bob.user.walletAddress!,
          tierId: "1",
          amount: "10000000",
        },
      });
      const sub1 = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/subscribe`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { tierId: privTierId, paymentRail: "USDC_ONCHAIN", txHash: subTx1 },
      });
      verifySpy.mockRestore();
      expect(sub1.statusCode).toBe(201);

      // Downgrade to basic tier -> must revoke collaborator & mark APPROVED request REVOKED
      const subTx2 = randomHex32();
      const verifySpy2 = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
        receipt: {} as never,
        log: {} as never,
        logIndex: 0,
        blockNumber: 601,
        contractAddress: blockchainClient.contractAddresses.patronageVault,
        eventName: "Subscribed",
        args: {
          projectId: proj.onChainProjectId,
          subscriber: bob.user.walletAddress!,
          tierId: "2",
          amount: "5000000",
        },
      });
      const sub2 = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/subscribe`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { tierId: basicTierId, paymentRail: "USDC_ONCHAIN", txHash: subTx2 },
      });
      verifySpy2.mockRestore();
      expect(sub2.statusCode).toBe(201);
      expect(removeSpy).toHaveBeenCalled();

      const [reqAfterDowngrade] = await db
        .select()
        .from(patronAccessRequests)
        .where(
          and(
            eq(patronAccessRequests.projectId, proj.id),
            eq(patronAccessRequests.patronId, bob.user.id),
          ),
        )
        .limit(1);
      expect(reqAfterDowngrade?.status).toBe("REVOKED");

      // R3-SEC-LOW-06: FROZEN project still allows manual revoke & expired revocation, and leaves APPROVED if GitHub fails
      await db
        .update(patronAccessRequests)
        .set({ status: "APPROVED" })
        .where(eq(patronAccessRequests.id, reqAfterDowngrade!.id));
      await db.update(projects).set({ discoveryStatus: "FROZEN" }).where(eq(projects.id, proj.id));

      removeSpy.mockResolvedValueOnce({
        ok: false,
        changed: false,
        status: "failed",
        sourceMode: "live",
      });
      const failRevoke = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/patron-access-requests/${reqAfterDowngrade!.id}/revoke`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(failRevoke.statusCode).toBe(502);
      const [stillApproved] = await db
        .select({ status: patronAccessRequests.status })
        .from(patronAccessRequests)
        .where(eq(patronAccessRequests.id, reqAfterDowngrade!.id))
        .limit(1);
      expect(stillApproved?.status).toBe("APPROVED");

      removeSpy.mockResolvedValueOnce({
        ok: true,
        changed: true,
        status: "removed",
        sourceMode: "live",
      });
      const okRevoke = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/patron-access-requests/${reqAfterDowngrade!.id}/revoke`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(okRevoke.statusCode).toBe(200);
      expect(okRevoke.json().accessRequest.status).toBe("REVOKED");

      // Also verify revokeExpiredSubscriptions works on FROZEN projects
      await db
        .update(subscriptions)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(subscriptions.projectId, proj.id));
      await revokeExpiredSubscriptions();
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("R3-SEC-MED-09: multicall two Subscribed events in one tx persist at logIndex 1 & 2, and reorg rolls back BountyRefunded & orphaned forkEdges", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const proj = await createTestProject(alice.token, { status: "PUBLIC" });

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Multi Tier",
        description: "Multicall test",
        priceUsdc: "5.000000",
        billingPeriodDays: 30,
      },
    });
    expect(tierRes.statusCode).toBe(201);

    const cursorId = `forkplay-indexer-${env.CHAIN_ID}`;
    const [origCursor] = await db
      .select()
      .from(onChainCursors)
      .where(eq(onChainCursors.id, cursorId))
      .limit(1);

    const batchTxHash = randomHex32();
    const mkSubscribedLog = (logIndex: number) => ({
      address: blockchainClient.contractAddresses.patronageVault,
      topics: encodeEventTopics({
        abi: patronageVaultAbi,
        eventName: "Subscribed",
        args: {
          projectId: proj.onChainProjectId as Hex,
          subscriber: bob.user.walletAddress! as `0x${string}`,
          tierId: 1n,
        },
      }),
      data: encodeAbiParameters(
        [
          { type: "uint256" },
          { type: "uint64" },
          { type: "address" },
          { type: "uint16" },
          { type: "uint256" },
        ],
        [5_000_000n, BigInt(Math.floor(Date.now() / 1000) + 30 * 86400), ZERO_ADDRESS, 0, 0n],
      ),
      transactionHash: batchTxHash,
      logIndex,
      blockNumber: 1200n,
    });

    await db
      .insert(onChainCursors)
      .values({
        id: cursorId,
        chainId: env.CHAIN_ID,
        lastProcessedBlock: 1199,
        blockHash: `0x${"a".repeat(64)}`,
      })
      .onConflictDoUpdate({
        target: onChainCursors.id,
        set: { lastProcessedBlock: 1199, blockHash: `0x${"a".repeat(64)}` },
      });

    const rpcSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(1205n);
    const feeReadSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockResolvedValue(0n);
    const getBlockSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockResolvedValue({ hash: `0x${"a".repeat(64)}` } as never);
    const getLogsSpy = vi
      .spyOn(blockchainClient.publicClient, "getLogs")
      .mockResolvedValue([mkSubscribedLog(1), mkSubscribedLog(2)] as never);

    try {
      const pollRes = await blockchainClient.pollChainEvents();
      expect(pollRes.processedLogs).toBe(2);

      const payments = await db
        .select()
        .from(subscriptionPayments)
        .where(eq(subscriptionPayments.txHash, batchTxHash.toLowerCase()));
      expect(payments).toHaveLength(2);
      expect(payments.map((p) => p.logIndex).sort()).toEqual([1, 2]);
    } finally {
      rpcSpy.mockRestore();
      feeReadSpy.mockRestore();
      getBlockSpy.mockRestore();
      getLogsSpy.mockRestore();
      await db.delete(indexedEvents).where(eq(indexedEvents.txHash, batchTxHash.toLowerCase()));
      if (origCursor) {
        await db
          .insert(onChainCursors)
          .values(origCursor)
          .onConflictDoUpdate({ target: onChainCursors.id, set: origCursor });
      } else {
        await db.delete(onChainCursors).where(eq(onChainCursors.id, cursorId));
      }
    }

    // Reorg rollback of BountyRefunded + orphaned forkEdges & child splitConfigs/splitRecipients
    const childProj = await createTestProject(bob.token, { status: "PUBLIC" });
    await db.insert(forkEdges).values({
      parentProjectId: proj.id,
      childProjectId: childProj.id,
      forkType: "MOD",
      verifiedLineage: true,
      badge: "SPLIT_COMPLIANT",
      upstreamBps: 1000,
    });
    const [childSplitCfg] = await db
      .select()
      .from(splitConfigs)
      .where(eq(splitConfigs.projectId, childProj.id))
      .limit(1);
    if (childSplitCfg) {
      await db
        .update(splitConfigs)
        .set({ depth: 1, totalBps: 10_000 })
        .where(eq(splitConfigs.id, childSplitCfg.id));
      await db.delete(splitRecipients).where(eq(splitRecipients.splitConfigId, childSplitCfg.id));
      await db.insert(splitRecipients).values([
        {
          splitConfigId: childSplitCfg.id,
          recipientProjectId: childProj.id,
          recipientAddress: bob.user.walletAddress!,
          role: "CREATOR",
          bps: 9000,
          depthFromChild: 0,
        },
        {
          splitConfigId: childSplitCfg.id,
          recipientProjectId: proj.id,
          recipientAddress: alice.user.walletAddress!,
          role: "UPSTREAM",
          bps: 1000,
          depthFromChild: 1,
        },
      ]);
    }
    const onChainBountyId = computeOnChainBountyId("nora-reef", proj.slug, 999);
    const [bountyRow] = await db
      .insert(bounties)
      .values({
        projectId: proj.id,
        creatorId: alice.user.id,
        githubIssueOwner: "nora-reef",
        githubIssueRepo: proj.slug,
        githubIssueNumber: 999,
        title: "Reorg Bounty",
        description: "Testing refund rollback",
        deadline: new Date(Date.now() + 86400_000),
        status: "OPEN",
        totalEscrowedUsdc: "0",
        onChainBountyId,
      })
      .returning();
    createdBountyIds.push(bountyRow!.id);

    const refundTx = randomHex32().toLowerCase();
    await db.insert(bountyContributions).values({
      bountyId: bountyRow!.id,
      contributorId: bob.user.id,
      contributorWallet: bob.user.walletAddress!,
      amountUsdc: "25.000000",
      txHash: randomHex32().toLowerCase(),
      refunded: true,
      refundTxHash: refundTx,
    });

    await db.insert(indexedEvents).values([
      {
        chainId: env.CHAIN_ID,
        contractAddress: blockchainClient.contractAddresses.bountyEscrow.toLowerCase(),
        eventName: "BountyRefunded",
        txHash: refundTx,
        logIndex: 0,
        blockNumber: 1201,
        payloadJson: { bountyId: onChainBountyId },
        processedAt: new Date(),
      },
      {
        chainId: env.CHAIN_ID,
        contractAddress: blockchainClient.contractAddresses.revenueSplitDag.toLowerCase(),
        eventName: "UpstreamSplitAttached",
        txHash: randomHex32().toLowerCase(),
        logIndex: 0,
        blockNumber: 1202,
        payloadJson: { childId: childProj.onChainProjectId },
        processedAt: new Date(),
      },
    ]);

    await db
      .insert(onChainCursors)
      .values({
        id: cursorId,
        chainId: env.CHAIN_ID,
        lastProcessedBlock: 1203,
        blockHash: `0x${"b".repeat(64)}`,
      })
      .onConflictDoUpdate({
        target: onChainCursors.id,
        set: { lastProcessedBlock: 1203, blockHash: `0x${"b".repeat(64)}` },
      });

    const rpcSpy2 = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(1205n);
    const getBlockSpy2 = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockResolvedValue({ hash: `0x${"c".repeat(64)}` } as never);
    const getLogsSpy2 = vi.spyOn(blockchainClient.publicClient, "getLogs").mockResolvedValue([]);
    const readSpy2 = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockImplementation(async (params) => {
        if (params.functionName === "protocolFeeBps") return 0n;
        if (params.functionName === "bounties")
          return [25_000_000n, 0n, ZERO_ADDRESS, 0, false, 0n];
        if (params.functionName === "pendingAttachments") return [ZERO_BYTES32, 0, 0n, false];
        if (params.functionName === "nodes") {
          return [bob.user.walletAddress!, ZERO_BYTES32, ZERO_BYTES32, 0, 1000, 0, true];
        }
        return 0n;
      });

    try {
      await blockchainClient.pollChainEvents();

      const [contribAfter] = await db
        .select()
        .from(bountyContributions)
        .where(eq(bountyContributions.bountyId, bountyRow!.id))
        .limit(1);
      expect(contribAfter?.refunded).toBe(false);
      expect(contribAfter?.refundTxHash).toBeNull();

      const edgesAfter = await db
        .select()
        .from(forkEdges)
        .where(eq(forkEdges.childProjectId, childProj.id));
      expect(edgesAfter).toHaveLength(0);

      const [childCfgAfter] = await db
        .select()
        .from(splitConfigs)
        .where(eq(splitConfigs.projectId, childProj.id))
        .limit(1);
      expect(childCfgAfter?.depth).toBe(0);
      expect(childCfgAfter?.totalBps).toBe(10_000);
      const childRecipsAfter = childCfgAfter
        ? await db
            .select()
            .from(splitRecipients)
            .where(eq(splitRecipients.splitConfigId, childCfgAfter.id))
        : [];
      expect(childRecipsAfter).toHaveLength(1);
      expect(childRecipsAfter[0]?.role).toBe("CREATOR");
      expect(childRecipsAfter[0]?.bps).toBe(10_000);
    } finally {
      rpcSpy2.mockRestore();
      getBlockSpy2.mockRestore();
      getLogsSpy2.mockRestore();
      readSpy2.mockRestore();
      if (origCursor) {
        await db
          .insert(onChainCursors)
          .values(origCursor)
          .onConflictDoUpdate({ target: onChainCursors.id, set: origCursor });
      } else {
        await db.delete(onChainCursors).where(eq(onChainCursors.id, cursorId));
      }
    }
  });

  it("R3-SEC-MED-10 & UX-BLOCK-02: guest GET /checkout-sessions/:id for anonymous donation, Stripe cancel_url slug, and webhook FROZEN rejection", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const proj = await createTestProject(alice.token, { status: "PUBLIC" });

    // 1. Guest anonymous donation checkout session can be polled without auth (200)
    const anonSessRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/checkout-session`,
      payload: { kind: "DONATION", provider: "FIAT_ADAPTER", amountUsdc: "5.00" },
    });
    expect(anonSessRes.statusCode).toBe(201);
    const anonExtId = anonSessRes.json().externalPaymentId as string;
    createdSessionIds.push(anonExtId);

    const guestGetAnon = await app.inject({
      method: "GET",
      url: `/api/checkout-sessions/${anonExtId}`,
    });
    expect(guestGetAnon.statusCode).toBe(200);
    expect(guestGetAnon.json().projectSlug).toBe(proj.slug);

    // 2. Guest cannot inspect authenticated user's session (401)
    const authSessRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/checkout-session`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { kind: "DONATION", provider: "FIAT_ADAPTER", amountUsdc: "5.00" },
    });
    const authExtId = authSessRes.json().externalPaymentId as string;
    createdSessionIds.push(authExtId);

    const guestGetAuth = await app.inject({
      method: "GET",
      url: `/api/checkout-sessions/${authExtId}`,
    });
    expect(guestGetAuth.statusCode).toBe(401);

    // 3. Stripe cancel_url includes ?slug=...
    const prevStripeKey = env.STRIPE_SECRET_KEY;
    const realFetch = globalThis.fetch;
    let capturedBody = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://api.stripe.com/v1/checkout/sessions") {
        capturedBody = String(init?.body ?? "");
        const sid = `cs_test_${randomUUID().slice(0, 10)}`;
        createdSessionIds.push(sid);
        return new Response(
          JSON.stringify({
            id: sid,
            url: `https://checkout.stripe.com/${sid}`,
            currency: "usd",
            amount_total: 500,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return realFetch(input, init);
    });
    try {
      (env as { STRIPE_SECRET_KEY: string }).STRIPE_SECRET_KEY = "sk_test_r3";
      const stripeSess = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/checkout-session`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { kind: "DONATION", provider: "FIAT_ADAPTER", amountUsdc: "5.00" },
      });
      expect(stripeSess.statusCode).toBe(201);
      expect(decodeURIComponent(capturedBody)).toContain(`/checkout/cancel?slug=${proj.slug}`);
    } finally {
      fetchSpy.mockRestore();
      (env as { STRIPE_SECRET_KEY: string }).STRIPE_SECRET_KEY = prevStripeKey;
    }

    // 4. Stripe webhook rejects FROZEN project (403)
    await db.update(projects).set({ discoveryStatus: "FROZEN" }).where(eq(projects.id, proj.id));
    const prevStripeWh = env.STRIPE_WEBHOOK_SECRET;
    (env as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET = "whsec_r3_frozen";
    try {
      const payloadStr = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: "checkout.session.completed",
        data: {
          object: { id: authExtId, payment_status: "paid", currency: "usd", amount_total: 500 },
        },
      });
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", "whsec_r3_frozen")
        .update(`${t}.${payloadStr}`)
        .digest("hex");
      const whRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/stripe",
        headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${sig}` },
        payload: payloadStr,
      });
      expect(whRes.statusCode).toBe(403);
    } finally {
      (env as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET = prevStripeWh;
    }
  });

  it("R3-SEC-LOW-02, R3-SEC-LOW-03 & R3-SEC-LOW-08: registration-sig visibility & depth floor, offline scheduler preserves attempts, and uniform 404 across 5 endpoints", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");

    const draftProj = await createTestProject(alice.token, { status: "DRAFT" });
    const pendingProj = await createTestProject(alice.token, { status: "PENDING_BOND" });

    // R3-SEC-LOW-02: hidden DRAFT parentSlug returns 404; depth>=2 enforces rootFloor + MIN_DIRECT_PARENT_BPS
    const hiddenSigRes = await app.inject({
      method: "POST",
      url: "/api/projects/registration-sig",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        slug: `child-${randomUUID().slice(0, 8)}`,
        parentSlug: draftProj.slug,
        upstreamBps: 1000,
        minUpstreamBps: 1000,
      },
    });
    expect(hiddenSigRes.statusCode).toBe(404);

    const rootPub = await createTestProject(alice.token, {
      status: "PUBLIC",
      minUpstreamBps: 1000,
    });
    const childPub = await createTestProject(bob.token, { status: "PUBLIC", minUpstreamBps: 1000 });
    await db.insert(forkEdges).values({
      parentProjectId: rootPub.id,
      childProjectId: childPub.id,
      forkType: "MOD",
      verifiedLineage: true,
      badge: "SPLIT_COMPLIANT",
      upstreamBps: 1000,
    });
    const lowGrandchildSig = await app.inject({
      method: "POST",
      url: "/api/projects/registration-sig",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        slug: `gc-${randomUUID().slice(0, 8)}`,
        parentSlug: childPub.slug,
        upstreamBps: 1000,
        minUpstreamBps: 1000,
      },
    });
    expect(lowGrandchildSig.statusCode).toBe(400);

    // R3-SEC-LOW-03: offline RPC returns 0 without incrementing pending_split_attachments.attempts
    const [att] = await db
      .insert(pendingSplitAttachments)
      .values({
        childProjectId: childPub.id,
        parentProjectId: rootPub.id,
        onChainChildId: childPub.onChainProjectId,
        onChainParentId: rootPub.onChainProjectId,
        upstreamBps: 1500,
        executeAfter: new Date(Date.now() - 60_000),
        status: "SCHEDULED",
        attempts: 2,
      })
      .returning();

    const offlineRpcSpy = vi
      .spyOn(blockchainClient, "isRpcAvailable")
      .mockResolvedValue({ ok: false, error: "offline" });
    try {
      const count = await runScheduledSplitAttachmentsJob();
      expect(count).toBe(0);
      const [afterAtt] = await db
        .select({ attempts: pendingSplitAttachments.attempts })
        .from(pendingSplitAttachments)
        .where(eq(pendingSplitAttachments.id, att!.id))
        .limit(1);
      expect(afterAtt?.attempts).toBe(2);
    } finally {
      offlineRpcSpy.mockRestore();
      await db.delete(pendingSplitAttachments).where(eq(pendingSplitAttachments.id, att!.id));
    }

    // R3-SEC-LOW-08: uniform 404 across all 5 endpoints for both DRAFT and PENDING_BOND
    for (const target of [draftProj, pendingProj]) {
      const checkLocalRes = await app.inject({
        method: "POST",
        url: "/api/provenance/check-local",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          parentSlug: target.slug,
          files: [{ path: "src/main.ts", content: "console.log('hi');" }],
        },
      });
      expect(checkLocalRes.statusCode).toBe(404);

      const malwareRes = await app.inject({
        method: "POST",
        url: `/api/projects/${target.slug}/malware-reports`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { category: "MALWARE", reason: "Probing hidden project" },
      });
      expect(malwareRes.statusCode).toBe(404);

      const analyticsRes = await app.inject({
        method: "GET",
        url: `/api/projects/${target.slug}/analytics`,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      expect(analyticsRes.statusCode).toBe(404);

      const bountyRes = await app.inject({
        method: "POST",
        url: "/api/bounties",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          projectSlug: target.slug,
          githubIssueOwner: "nora-reef",
          githubIssueRepo: target.slug,
          githubIssueNumber: 123,
          title: "Probe bounty",
          description: "Should fail 404 on hidden project",
          deadline: new Date(Date.now() + 86400_000).toISOString(),
        },
      });
      expect(bountyRes.statusCode).toBe(404);

      const forkRes = await app.inject({
        method: "POST",
        url: `/api/projects/${target.slug}/forks`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          slug: `probe-fork-${randomUUID().slice(0, 8)}`,
          title: "Probe fork",
          description: "Should fail 404 on hidden project",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "sol-whale",
          githubRepo: "probe-fork",
          forkType: "MOD",
          upstreamBps: 1000,
          defaultMinUpstreamBps: 1000,
        },
      });
      expect(forkRes.statusCode).toBe(404);
    }
  });

  it("UX-HIGH-02, UX-HIGH-05, UX-HIGH-06 & UX-HIGH-07: bio edit without re-sign, viewerContext liked/bookmarked/bondReleaseEligibleAt, recipient capability flags, and notification channel delete", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const proj = await createTestProject(alice.token, { status: "PUBLIC" });

    // UX-HIGH-02: creator with separate payoutAddress can edit bio without payoutSignature
    const altAccount = privateKeyToAccount(`0x${"9".repeat(64)}` as Hex);
    const sig = await altAccount.signMessage({
      message: buildCreatorPayoutSigningMessage(bob.user.id, altAccount.address),
    });
    const setAltRes = await app.inject({
      method: "PUT",
      url: "/api/creators/me",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        bio: "Initial bio with Safe",
        payoutAddress: altAccount.address,
        payoutSignature: sig,
      },
    });
    expect(setAltRes.statusCode).toBe(200);

    const editBioRes = await app.inject({
      method: "PUT",
      url: "/api/creators/me",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        bio: "Updated bio without re-signing",
        payoutAddress: altAccount.address,
      },
    });
    expect(editBioRes.statusCode).toBe(200);
    expect(editBioRes.json().profile.bio).toBe("Updated bio without re-signing");

    // Restore bob's original payoutAddress
    await db
      .update(creatorProfiles)
      .set({ payoutAddress: bob.user.walletAddress! })
      .where(eq(creatorProfiles.userId, bob.user.id));

    // UX-HIGH-05: viewerContext returns liked, bookmarked, bondReleaseEligibleAt
    await db.update(projects).set({ listingBondStatus: "BONDED" }).where(eq(projects.id, proj.id));
    const likeRes = await app.inject({
      method: "POST",
      url: "/api/interactions",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { projectSlug: proj.slug, eventType: "LIKE", active: true },
    });
    expect(likeRes.statusCode).toBe(200);
    const hubRes = await app.inject({
      method: "GET",
      url: `/api/projects/${proj.slug}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(hubRes.statusCode).toBe(200);
    expect(hubRes.json().viewerContext.liked).toBe(true);
    expect(hubRes.json().viewerContext.bookmarked).toBe(false);
    expect(typeof hubRes.json().viewerContext.bondReleaseEligibleAt).toBe("string");

    // UX-HIGH-06: /api/transfers/recipients exposes capability booleans without raw addresses
    const recipRes = await app.inject({
      method: "GET",
      url: "/api/transfers/recipients?q=sol_ton",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(recipRes.statusCode).toBe(200);
    const recips = recipRes.json().recipients as Array<Record<string, unknown>>;
    expect(recips.length).toBeGreaterThanOrEqual(1);
    for (const r of recips) {
      expect(r.walletAddress).toBeUndefined();
      expect(r.tonWalletAddress).toBeUndefined();
      expect(typeof r.hasTonWallet).toBe("boolean");
      expect(typeof r.hasEvmWallet).toBe("boolean");
      expect(typeof r.hasTelegram).toBe("boolean");
    }

    // UX-HIGH-07: PUT /notifications/channels has user-friendly instructions (no POST /api/...) & DELETE removes channel
    const putChanRes = await app.inject({
      method: "PUT",
      url: "/api/notifications/channels",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        channel: "EMAIL",
        endpointOrTarget: `r3-test-${randomUUID().slice(0, 6)}@example.com`,
        enabled: true,
      },
    });
    expect(putChanRes.statusCode).toBe(200);
    expect(putChanRes.json().verificationInstructions).not.toContain("/api/");

    const delChanRes = await app.inject({
      method: "DELETE",
      url: "/api/notifications/channels/EMAIL",
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(delChanRes.statusCode).toBe(200);
    expect(delChanRes.json().deleted).toBe(true);

    const remainingChans = await db
      .select()
      .from(notificationChannelConfigs)
      .where(
        and(
          eq(notificationChannelConfigs.userId, bob.user.id),
          eq(notificationChannelConfigs.channel, "EMAIL"),
        ),
      );
    expect(remainingChans).toHaveLength(0);
  });

  it("Gate 2 fixes: period-shortening expiry clamp, recipientUser address/username parity, depth>=2 400 guards, Tribute renewal/cancel hardening, proposal 404, and SANDBOX_BUNDLE gating", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const mod = await devLogin("forkplay-mod");

    // 1. R3-SEC-LOW-01: shortening billing period ($10/365d -> $10/1d) triggers pro-rata conversion instead of free extension
    const nowMs = Date.now();
    const dayMs = 86_400_000;
    const shortenedExp = computeSubscriptionExpiryMs({
      nowMs,
      existing: {
        tierId: "t1",
        expiresAt: new Date(nowMs + 300 * dayMs),
        amountUsdc: "10.000000",
        paidRateUsdc: "10.000000",
        paidPeriodDays: 365,
      },
      newTier: { id: "t1", priceUsdc: "10.000000", billingPeriodDays: 1 },
      oldTier: { priceUsdc: "10.000000", billingPeriodDays: 365 },
    });
    expect(shortenedExp).toBeLessThan(nowMs + 5 * dayMs);

    // 2. R3-SEC-HIGH-04: recipientUser + mismatched recipientAddress / recipientTelegramUsername rejected 400
    const badTonRes = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_TON",
        asset: "TON",
        amount: "1.0",
        recipientUserId: bob.user.id,
        recipientAddress: "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c",
      },
    });
    expect(badTonRes.statusCode).toBe(400);

    const badEvmRes = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "EVM_USDC_P2P",
        asset: "USDC",
        amount: "2.00",
        recipientUserId: bob.user.id,
        recipientAddress: alice.user.walletAddress!,
      },
    });
    expect(badEvmRes.statusCode).toBe(400);

    const badTgUserRes = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_PAY",
        asset: "USDT",
        amount: "2.00",
        recipientUserId: bob.user.id,
        recipientTelegramUsername: "wrong_tg_handle_999",
      },
    });
    expect(badTgUserRes.statusCode).toBe(400);

    // 3. R3-SEC-LOW-02 sister 500 fix: depth >= 2 fork & RESOLVED_ATTACH_SPLIT below requiredUpstreamBps return 400 (not 500)
    const rootProj = await createTestProject(alice.token, {
      status: "PUBLIC",
      minUpstreamBps: 2000,
    });
    const childForkSlug = `g2-child-${randomUUID().slice(0, 8)}`;
    const childForkRes = await app.inject({
      method: "POST",
      url: `/api/projects/${rootProj.slug}/forks`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        slug: childForkSlug,
        title: "Gate 2 Child",
        description: "Depth 1 fork",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "sol-whale",
        githubRepo: childForkSlug,
        forkType: "MOD",
        upstreamBps: 2000,
        defaultMinUpstreamBps: 2000,
      },
    });
    expect(childForkRes.statusCode).toBe(201);
    const childForkId = childForkRes.json().project.id as string;
    createdProjectIds.push(childForkId);
    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC" })
      .where(eq(projects.id, childForkId));

    const grandFailRes = await app.inject({
      method: "POST",
      url: `/api/projects/${childForkSlug}/forks`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: `g2-grand-${randomUUID().slice(0, 8)}`,
        title: "Gate 2 Grandchild Too Low",
        description: "Should fail 400 instead of 500",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: `g2-grand-${randomUUID().slice(0, 6)}`,
        forkType: "MOD",
        upstreamBps: 2000,
        defaultMinUpstreamBps: 2000,
      },
    });
    expect(grandFailRes.statusCode).toBe(400);

    const candProj = await createTestProject(alice.token, { status: "SUSPECTED_PARASITE" });
    const [candDispute] = await db
      .insert(disputes)
      .values({
        projectId: candProj.id,
        reporterId: bob.user.id,
        reason: "Gate 2 depth>=2 resolve validation",
        status: "OPEN",
      })
      .returning();
    createdDisputeIds.push(candDispute!.id);

    const resolveTooLow = await app.inject({
      method: "POST",
      url: `/api/disputes/${candDispute!.id}/resolve`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {
        outcome: "RESOLVED_ATTACH_SPLIT",
        resolution: "Should fail 400 cleanly",
        parentProjectSlug: childForkSlug,
        upstreamBps: 2000,
      },
    });
    expect(resolveTooLow.statusCode).toBe(400);

    // 4. R3-SEC-HIGH-05 / MED-10: renewed_subscription uses renewalAmountUsdc fallback (not mutable tier.priceUsdc) & cancelled prioritizes ACTIVE row
    const prevTrib = env.TRIBUTE_API_KEY;
    (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = "gate2-trib-secret";
    try {
      const [tierRow] = await db
        .insert(projectTiers)
        .values({
          projectId: rootProj.id,
          name: "Gate2 Tier",
          description: "Mutable price test",
          priceUsdc: "5.000000",
          billingPeriodDays: 30,
          sortOrder: 0,
          isActive: true,
        })
        .returning();
      const subExt = `sub_g2_${randomUUID().slice(0, 8)}`;
      const [oldCancelled] = await db
        .insert(subscriptions)
        .values({
          projectId: rootProj.id,
          tierId: tierRow!.id,
          subscriberId: bob.user.id,
          paymentRail: "TELEGRAM_TRIBUTE",
          amountUsdc: "5.000000",
          paidRateUsdc: "5.000000",
          paidPeriodDays: 30,
          externalSubscriptionId: subExt,
          status: "CANCELLED",
          startedAt: new Date(Date.now() - 31 * 86_400_000),
          expiresAt: new Date(Date.now() - 86_400_000),
          createdAt: new Date(Date.now() - 10_000),
        })
        .returning();
      const [activeSub] = await db
        .insert(subscriptions)
        .values({
          projectId: rootProj.id,
          tierId: tierRow!.id,
          subscriberId: bob.user.id,
          paymentRail: "TELEGRAM_TRIBUTE",
          amountUsdc: "5.000000",
          paidRateUsdc: null,
          paidPeriodDays: 30,
          externalSubscriptionId: subExt,
          status: "ACTIVE",
          startedAt: new Date(Date.now() - 20 * 86_400_000),
          expiresAt: new Date(Date.now() + 10 * 86_400_000),
        })
        .returning();
      expect(oldCancelled?.id).not.toBe(activeSub?.id);

      // Creator mutates tier price to 25 USDC before renewal arrives at 5 USD
      await db
        .update(projectTiers)
        .set({ priceUsdc: "25.000000" })
        .where(eq(projectTiers.id, tierRow!.id));

      const renRaw = Buffer.from(
        JSON.stringify({
          name: "renewed_subscription",
          created_at: new Date().toISOString(),
          sent_at: new Date().toISOString(),
          payload: {
            subscription_id: subExt,
            amount: 500,
            currency: "USD",
            expires_at: new Date(Date.now() + 40 * 86_400_000).toISOString(),
          },
        }),
        "utf8",
      );
      const renSig = createHmac("sha256", "gate2-trib-secret").update(renRaw).digest("hex");
      const renRes = await handleTributeWebhook({
        signatureHeader: renSig,
        rawBody: renRaw,
        body: JSON.parse(renRaw.toString("utf8")),
      });
      expect(renRes.ok).toBe(true);

      const [afterRen] = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.id, activeSub!.id))
        .limit(1);
      expect(afterRen?.paidRateUsdc).toBe("5.000000");

      const canRaw = Buffer.from(
        JSON.stringify({
          name: "cancelled_subscription",
          created_at: new Date().toISOString(),
          sent_at: new Date().toISOString(),
          payload: { subscription_id: subExt },
        }),
        "utf8",
      );
      const canSig = createHmac("sha256", "gate2-trib-secret").update(canRaw).digest("hex");
      const canRes = await handleTributeWebhook({
        signatureHeader: canSig,
        rawBody: canRaw,
        body: JSON.parse(canRaw.toString("utf8")),
      });
      expect(canRes.ok).toBe(true);
      expect(canRes.subscriptionId).toBe(activeSub!.id);

      const [afterCan] = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.id, activeSub!.id))
        .limit(1);
      expect(afterCan?.status).toBe("CANCELLED");
    } finally {
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = prevTrib;
    }

    // 5. Defense-in-depth: POST /proposals on DRAFT returns 404 for non-creator, and SANDBOX_BUNDLE on FROZEN rejects 403
    const draftProj = await createTestProject(alice.token, { status: "DRAFT" });
    const propRes = await app.inject({
      method: "POST",
      url: `/api/projects/${draftProj.slug}/proposals`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        title: "Hidden draft proposal",
        description: "Should be 404 not 403",
        votingMode: "QUADRATIC_PATRON",
      },
    });
    expect(propRes.statusCode).toBe(404);

    const frozenProj = await createTestProject(alice.token, { status: "FROZEN" });
    const sbKey = `clean/sandbox-g2-${randomUUID()}.zip`;
    const sbStorage = storageAdapterModule.getStorageAdapter();
    await sbStorage.putObject({
      key: sbKey,
      body: Buffer.from("PK\x05\x06" + "\0".repeat(18), "binary"),
      contentType: "application/zip",
      purpose: "SANDBOX_BUNDLE",
    });
    const [sbAsset] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId: alice.user.id,
        projectId: null,
        storageBackend: "LOCAL",
        originalFilename: "sandbox.zip",
        mimeType: "application/zip",
        sizeBytes: 22,
        sha256: randomUUID().replace(/-/g, "").padEnd(64, "0"),
        storageKey: sbKey,
        publicUrl: `/api/uploads/files/${sbKey}`,
        scanStatus: "CLEAN",
        scanEngine: "mock",
        scanDetailJson: { purpose: "SANDBOX_BUNDLE" },
      })
      .returning();
    createdAssetIds.push(sbAsset!.id);
    await db.insert(projectSandboxBuilds).values({
      projectId: frozenProj.id,
      runtimeType: "HTML5",
      entryFile: "index.html",
      bundleStorageKey: sbKey,
      filesJson: {},
    });
    const sbDownloadRes = await app.inject({
      method: "GET",
      url: `/api/uploads/files/${sbKey}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(sbDownloadRes.statusCode).toBe(403);

    // 6. Cold-start embedder wait bound: upsertProjectEmbeddingBounded resolves within ~100ms even if embedder takes 600ms
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    const slowEmbedSpy = vi
      .spyOn(semanticSearchModule, "upsertProjectEmbedding")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            slowTimer = setTimeout(() => resolve(null), 600);
            slowTimer.unref?.();
          }),
      );
    try {
      const startMs = Date.now();
      await upsertProjectEmbeddingBounded(rootProj.id, 100);
      expect(Date.now() - startMs).toBeLessThan(400);
      expect(slowEmbedSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (slowTimer !== undefined) clearTimeout(slowTimer);
      slowEmbedSpy.mockRestore();
    }
  });
});
