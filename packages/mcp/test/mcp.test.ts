import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildBountyPrSigningMessage } from "@forkplay/shared";
import { compareFingerprints, fingerprintCodebase } from "@forkplay/provenance";
import { attachMcpStdioTransport, createForkPlayMcpServer, runCli } from "../src/index.js";

const TEST_PRIVATE_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const TEST_BOUNTY_ID = "11111111-1111-4111-8111-111111111111";

const PARENT_SAMPLE_CODE = `
export class CoralReefSimulation {
  stepSimulation(entities: Array<{ finPhase: number; buoyancy: number }>, dtSeconds: number): void {
    for (const actor of entities) {
      actor.finPhase += dtSeconds * 3.4;
      const lift = Math.sin(actor.finPhase) * actor.buoyancy * 0.45;
      if (lift > 100) {
        actor.finPhase = 0;
      }
    }
  }
}
`;

function waitForLine(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newlineIdx = buffer.indexOf("\n");
      if (newlineIdx !== -1) {
        stream.off("data", onData);
        resolve(buffer.slice(0, newlineIdx));
      }
    };
    stream.on("data", onData);
  });
}

describe("@forkplay/mcp server, client, and CLI", () => {
  let server: http.Server;
  let apiBaseUrl: string;
  let tempDir: string;

  const submittedPrs: Array<Record<string, unknown>> = [];
  const registeredForks: Array<Record<string, unknown>> = [];
  const uploadedPayloads: Array<Record<string, unknown>> = [];

  const parentFp = fingerprintCodebase([
    { path: "src/reef/caustic_sim.ts", content: PARENT_SAMPLE_CODE },
  ]);

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), "forkplay-mcp-test-"));

    server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      const sendJson = (
        status: number,
        body: unknown,
        extraHeaders: Record<string, string> = {},
      ) => {
        res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
        res.end(JSON.stringify(body));
      };

      if (req.method === "GET" && url.pathname === "/api/health") {
        return sendJson(200, {
          ok: true,
          chain: { chainId: 31337 },
          branding: { domain: "localhost:3000" },
        });
      }

      if (req.method === "POST" && url.pathname === "/api/auth/siwe/nonce") {
        return sendJson(
          200,
          { nonce: "testnonce12345678", issuedAt: new Date().toISOString() },
          { "set-cookie": "forkplay_siwe_nonce=testnonce12345678; Path=/; HttpOnly" },
        );
      }

      if (req.method === "POST" && url.pathname === "/api/auth/siwe/verify") {
        const cookie = req.headers.cookie ?? "";
        if (!cookie.includes("forkplay_siwe_nonce=testnonce12345678")) {
          return sendJson(401, { error: { code: "INVALID_SIGNATURE", message: "Missing cookie" } });
        }
        return sendJson(200, {
          token: "mock-jwt-token",
          user: { walletAddress: privateKeyToAccount(TEST_PRIVATE_KEY).address.toLowerCase() },
        });
      }

      if (req.method === "GET" && url.pathname === "/api/bounties") {
        return sendJson(200, {
          bounties: [
            {
              id: TEST_BOUNTY_ID,
              projectId: "22222222-2222-4222-8222-222222222222",
              title: "Add procedural kelp shader",
              description: "Implement sway vertex shader",
              githubIssueOwner: "nora-reef",
              githubIssueRepo: "coral-drift",
              githubIssueNumber: 12,
              deadline: new Date(Date.now() + 86_400_000).toISOString(),
              status: "OPEN",
              totalEscrowedUsdc: "250.000000",
              project: {
                id: "22222222-2222-4222-8222-222222222222",
                slug: "coral-drift",
                title: "Coral Drift",
                engine: "WebGL / GLSL",
              },
            },
          ],
        });
      }

      if (req.method === "GET" && url.pathname === "/api/projects/coral-drift/agent-context") {
        return sendJson(200, {
          project: {
            id: "22222222-2222-4222-8222-222222222222",
            slug: "coral-drift",
            title: "Coral Drift",
            engine: "WebGL / GLSL",
            language: "TypeScript",
            githubOwner: "nora-reef",
            githubRepo: "coral-drift",
            defaultMinUpstreamBps: 1500,
          },
          forkplayJson: {
            schemaVersion: "1.0",
            slug: "coral-drift",
            title: "Coral Drift",
            engine: "WebGL / GLSL",
            language: "TypeScript",
            buildFromScratch: true,
            license: "ForkPlay-RS-1.0",
            minUpstreamBps: 1500,
            agentContext: {
              entrypoint: "src/reef/caustic_sim.ts",
              buildCommand: "pnpm build",
              testCommand: "pnpm test",
              architectureNotes: "Underwater reef sim",
              moddingHooks: ["CoralReefSimulation::stepSimulation"],
            },
          },
          projectManifest: {
            schemaVersion: "1.0",
            slug: "coral-drift",
            title: "Coral Drift",
            engine: "WebGL / GLSL",
            language: "TypeScript",
            buildFromScratch: true,
            license: "ForkPlay-RS-1.0",
            minUpstreamBps: 1500,
            agentContext: {
              entrypoint: "src/reef/caustic_sim.ts",
              buildCommand: "pnpm build",
              testCommand: "pnpm test",
              architectureNotes: "Underwater reef sim",
              moddingHooks: ["CoralReefSimulation::stepSimulation"],
            },
          },
          forkManifestTemplate: {
            schemaVersion: "1.0",
            slug: "coral-drift-mod",
            title: "Coral Drift Mod",
            engine: "WebGL / GLSL",
            language: "TypeScript",
            buildFromScratch: false,
            license: "ForkPlay-RS-1.0",
            minUpstreamBps: 1500,
            upstream: {
              parentSlug: "coral-drift",
              parentGithub: "nora-reef/coral-drift",
              forkType: "MOD",
              splitBps: 1500,
            },
            agentContext: {
              entrypoint: "src/reef/caustic_sim.ts",
              buildCommand: "pnpm build",
              testCommand: "pnpm test",
              architectureNotes: "Derivative mod of Coral Drift",
              moddingHooks: ["CoralReefSimulation::stepSimulation"],
            },
          },
          systemPrompt: "You are an AI modding agent",
          cliSnippet: "git clone https://github.com/nora-reef/coral-drift.git",
          openBounties: [],
          protocolEndpoints: {},
        });
      }

      if (req.method === "GET" && url.pathname === "/api/projects/coral-drift/fingerprint") {
        return sendJson(200, {
          slug: "coral-drift",
          simhash64: parentFp.simhash64,
          winnowingHashes: parentFp.winnowingHashes,
          fileCount: parentFp.fileCount,
        });
      }

      if (req.method === "POST" && url.pathname === "/api/provenance/check-local") {
        const files = (jsonBody.files as Array<{ path: string; content: string }>) ?? [];
        const parentSlug =
          typeof jsonBody.parentSlug === "string" ? jsonBody.parentSlug : undefined;
        const localFp = fingerprintCodebase(files);
        const cmp = compareFingerprints(localFp, parentFp, {
          hasUpstream: parentSlug === "coral-drift",
        });
        const match =
          cmp.jaccardScore > 0
            ? {
                matchedProjectId: "22222222-2222-4222-8222-222222222222",
                matchedProjectSlug: "coral-drift",
                matchedProjectTitle: "Coral Drift",
                jaccardScore: cmp.jaccardScore,
                simhashDistance: cmp.simhashDistance,
                matchedFileCount: cmp.matchedFileCount,
                sampleMatchedHashes: cmp.sampleMatchedHashes,
                isSuspectedParasite: cmp.isSuspectedParasite,
              }
            : null;
        return sendJson(200, {
          simhash64: localFp.simhash64,
          fileCount: localFp.fileCount,
          parentSlug: parentSlug ?? null,
          hasUpstreamDeclaration: Boolean(parentSlug),
          isSuspectedParasite: cmp.isSuspectedParasite,
          highestMatch: match,
          matches: match ? [match] : [],
        });
      }

      if (req.method === "POST" && url.pathname === `/api/bounties/${TEST_BOUNTY_ID}/submissions`) {
        if (req.headers.authorization !== "Bearer mock-jwt-token") {
          return sendJson(401, { error: { code: "UNAUTHORIZED", message: "Auth required" } });
        }
        submittedPrs.push(jsonBody);
        return sendJson(201, { submission: { id: "sub-1", ...jsonBody } });
      }

      if (req.method === "POST" && url.pathname === "/api/projects/coral-drift/forks") {
        if (req.headers.authorization !== "Bearer mock-jwt-token") {
          return sendJson(401, { error: { code: "UNAUTHORIZED", message: "Auth required" } });
        }
        registeredForks.push(jsonBody);
        return sendJson(201, {
          project: { id: "child-1", slug: jsonBody.slug, title: jsonBody.title },
          forkEdge: { upstreamBps: jsonBody.upstreamBps },
          splitConfig: { depth: 1 },
          flattenedSplits: [],
        });
      }

      if (req.method === "POST" && url.pathname === "/api/uploads/direct") {
        uploadedPayloads.push(jsonBody);
        return sendJson(201, {
          asset: {
            id: "33333333-3333-4333-8333-333333333333",
            storageBackend: "LOCAL",
            storageKey: "uploads/test-shot.png",
            publicUrl: "/api/uploads/files/uploads/test-shot.png",
            originalFilename: jsonBody.filename,
            mimeType: jsonBody.mimeType,
            sizeBytes: 16,
            sha256: "a".repeat(64),
            scanStatus: "CLEAN",
            scanEngine: "heuristic",
            createdAt: new Date().toISOString(),
          },
        });
      }

      return sendJson(404, { error: { code: "NOT_FOUND", message: "Not found" } });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind mock HTTP server");
    }
    apiBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  });

  it("handles MCP JSON-RPC 2.0 lifecycle over stdio and lists all 6 tools", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const mcp = createForkPlayMcpServer({ apiBaseUrl });
    const transport = attachMcpStdioTransport(mcp, input, output);

    try {
      const p1 = waitForLine(output);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      const initResp = JSON.parse(await p1);
      expect(initResp.id).toBe(1);
      expect(initResp.result.serverInfo.name).toBe("@forkplay/mcp");

      const p2 = waitForLine(output);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      const listResp = JSON.parse(await p2);
      const toolNames = (listResp.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(toolNames).toEqual([
        "list_bounties",
        "get_project_context",
        "check_provenance_winnowing",
        "sign_bounty_pr",
        "register_fork",
        "scan_upload_file",
      ]);

      const p3 = waitForLine(output);
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_bounties", arguments: { status: "OPEN" } },
        })}\n`,
      );
      const bountiesResp = JSON.parse(await p3);
      expect(bountiesResp.result.structuredContent.bounties).toHaveLength(1);
      expect(bountiesResp.result.structuredContent.bounties[0].id).toBe(TEST_BOUNTY_ID);

      const p4 = waitForLine(output);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "unknown/method" })}\n`);
      const errResp = JSON.parse(await p4);
      expect(errResp.error.code).toBe(-32601);

      // Guard against non-object JSON payloads (null, primitives, arrays, missing method)
      const p5 = waitForLine(output);
      input.write("null\n");
      const nullResp = JSON.parse(await p5);
      expect(nullResp.error.code).toBe(-32600);

      const p6 = waitForLine(output);
      input.write("123\n");
      const numResp = JSON.parse(await p6);
      expect(numResp.error.code).toBe(-32600);

      const p7 = waitForLine(output);
      input.write("{}\n");
      const emptyObjResp = JSON.parse(await p7);
      expect(emptyObjResp.error.code).toBe(-32600);

      const directNullResp = await mcp.handleJsonRpcMessage(null);
      expect(directNullResp?.error?.code).toBe(-32600);

      // Server remains healthy and responsive after malformed JSON-RPC inputs
      const p8 = waitForLine(output);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" })}\n`);
      const pingResp = JSON.parse(await p8);
      expect(pingResp.id).toBe(5);
      expect(pingResp.result).toEqual({});
    } finally {
      transport.close();
      input.end();
      output.end();
    }
  });

  it("runs local Winnowing check pre-registration and flags unattributed copies while clearing declared forks", async () => {
    const mcp = createForkPlayMcpServer({ apiBaseUrl });

    const cloneDir = path.join(tempDir, "unattributed-clone");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(cloneDir, { recursive: true });
    await writeFile(path.join(cloneDir, "copied_sim.ts"), PARENT_SAMPLE_CODE, "utf8");

    const parasiteOutcome = (await mcp.executeTool("check_provenance_winnowing", {
      targetDir: cloneDir,
    })) as {
      checkResult: { isSuspectedParasite: boolean; highestMatch: { matchedProjectSlug: string } };
    };
    expect(parasiteOutcome.checkResult.isSuspectedParasite).toBe(true);
    expect(parasiteOutcome.checkResult.highestMatch.matchedProjectSlug).toBe("coral-drift");

    const attributedOutcome = (await mcp.executeTool("check_provenance_winnowing", {
      targetDir: cloneDir,
      parentSlug: "coral-drift",
    })) as {
      checkResult: { isSuspectedParasite: boolean; hasUpstreamDeclaration: boolean };
    };
    expect(attributedOutcome.checkResult.isSuspectedParasite).toBe(false);
    expect(attributedOutcome.checkResult.hasUpstreamDeclaration).toBe(true);
  });

  it("signs EIP-191 bounty PR claims verifiably and submits via SIWE when requested", async () => {
    const mcp = createForkPlayMcpServer({ apiBaseUrl });
    const res = (await mcp.executeTool("sign_bounty_pr", {
      bountyId: TEST_BOUNTY_ID,
      prNumber: 77,
      privateKey: TEST_PRIVATE_KEY,
      prUrl: "https://github.com/nora-reef/coral-drift/pull/77",
      submit: true,
    })) as {
      prAuthorWallet: `0x${string}`;
      message: string;
      signature: `0x${string}`;
      submitted: boolean;
    };

    expect(res.submitted).toBe(true);
    expect(res.message).toBe(buildBountyPrSigningMessage(TEST_BOUNTY_ID, 77, res.prAuthorWallet));

    const verified = await verifyMessage({
      address: res.prAuthorWallet,
      message: res.message,
      signature: res.signature,
    });
    expect(verified).toBe(true);
    expect(submittedPrs).toHaveLength(1);
  });

  it("validates forkplay.json, checks parent minUpstreamBps, registers forks, and uploads files", async () => {
    const mcp = createForkPlayMcpServer({ apiBaseUrl });

    await expect(
      mcp.executeTool("register_fork", {
        parentSlug: "coral-drift",
        slug: "too-low-split",
        title: "Too Low Split",
        githubOwner: "modder",
        githubRepo: "too-low",
        upstreamBps: 500,
        privateKey: TEST_PRIVATE_KEY,
      }),
    ).rejects.toThrow(/below parent/i);

    const regResult = (await mcp.executeTool("register_fork", {
      parentSlug: "coral-drift",
      slug: "coral-drift-neon",
      title: "Coral Drift Neon",
      description: "Bioluminescent coral reef mod with neon shaders.",
      githubOwner: "modder",
      githubRepo: "coral-drift-neon",
      upstreamBps: 2000,
      privateKey: TEST_PRIVATE_KEY,
    })) as { project: { slug: string } };

    expect(regResult.project.slug).toBe("coral-drift-neon");
    expect(registeredForks).toHaveLength(1);

    const samplePngPath = path.join(tempDir, "shot.png");
    await writeFile(samplePngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const uploadRes = (await mcp.executeTool("scan_upload_file", {
      filePath: samplePngPath,
      purpose: "MEDIA_SCREENSHOT",
      projectSlug: "coral-drift",
      privateKey: TEST_PRIVATE_KEY,
    })) as { asset: { scanStatus: string; publicUrl: string } };
    expect(uploadRes.asset.scanStatus).toBe("CLEAN");
    expect(uploadedPayloads).toHaveLength(1);
  });

  it("supports CLI subcommands (bounties, context --write-manifest, check, sign-pr)", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => err.push(l),
    };

    const manifestOut = path.join(tempDir, "generated-forkplay.json");
    const ctxCode = await runCli(
      ["context", "coral-drift", "--write-manifest", "--out", manifestOut, "--api", apiBaseUrl],
      io,
    );
    expect(ctxCode).toBe(0);
    const writtenManifest = JSON.parse(await readFile(manifestOut, "utf8"));
    expect(writtenManifest.upstream.parentSlug).toBe("coral-drift");

    const cloneDir = path.join(tempDir, "unattributed-clone");
    const checkParasiteCode = await runCli(["check", cloneDir, "--api", apiBaseUrl], io);
    expect(checkParasiteCode).toBe(3);

    const checkDeclaredCode = await runCli(
      ["check", cloneDir, "--parent", "coral-drift", "--api", apiBaseUrl],
      io,
    );
    expect(checkDeclaredCode).toBe(0);

    const signCode = await runCli(
      [
        "sign-pr",
        "--bounty",
        TEST_BOUNTY_ID,
        "--pr",
        "88",
        "--key",
        TEST_PRIVATE_KEY,
        "--api",
        apiBaseUrl,
      ],
      io,
    );
    expect(signCode).toBe(0);
  });
});
