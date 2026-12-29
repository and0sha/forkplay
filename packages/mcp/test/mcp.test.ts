import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyMessage } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { buildBountyPrSigningMessage } from "@forkplay/shared";
import { compareFingerprints, fingerprintCodebase } from "@forkplay/provenance";
import {
  attachMcpStdioTransport,
  collectLocalSourceFiles,
  createForkPlayMcpServer,
  ForkPlayApiClient,
  ForkPlayHttpError,
  MAX_JSONRPC_LINE_BYTES,
  MAX_STDIO_CONCURRENCY,
  MAX_UPLOAD_BYTES,
  MCP_TOOLS,
  parseCliArgs,
  readLocalManifest,
  resolveSafeWorkspacePath,
  runCli,
  validateApiBaseUrl,
} from "../src/index.js";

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
    const mcp = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: tempDir });

    const cloneDir = path.join(tempDir, "unattributed-clone");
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
    const prevKey = process.env.FORKPLAY_PRIVATE_KEY;
    process.env.FORKPLAY_PRIVATE_KEY = TEST_PRIVATE_KEY;
    try {
      const mcp = createForkPlayMcpServer({ apiBaseUrl });
      const res = (await mcp.executeTool("sign_bounty_pr", {
        bountyId: TEST_BOUNTY_ID,
        prNumber: 77,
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
    } finally {
      if (prevKey === undefined) {
        delete process.env.FORKPLAY_PRIVATE_KEY;
      } else {
        process.env.FORKPLAY_PRIVATE_KEY = prevKey;
      }
    }
  });

  it("validates forkplay.json, checks parent minUpstreamBps, registers forks, and uploads files", async () => {
    const prevKey = process.env.FORKPLAY_PRIVATE_KEY;
    process.env.FORKPLAY_PRIVATE_KEY = TEST_PRIVATE_KEY;
    try {
      const mcp = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: tempDir });

      await expect(
        mcp.executeTool("register_fork", {
          parentSlug: "coral-drift",
          slug: "too-low-split",
          title: "Too Low Split",
          githubOwner: "modder",
          githubRepo: "too-low",
          upstreamBps: 500,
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
      })) as { project: { slug: string } };

      expect(regResult.project.slug).toBe("coral-drift-neon");
      expect(registeredForks).toHaveLength(1);

      const samplePngPath = path.join(tempDir, "shot.png");
      await writeFile(samplePngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const uploadRes = (await mcp.executeTool("scan_upload_file", {
        filePath: samplePngPath,
        purpose: "MEDIA_SCREENSHOT",
        projectSlug: "coral-drift",
      })) as { asset: { scanStatus: string; publicUrl: string } };
      expect(uploadRes.asset.scanStatus).toBe("CLEAN");
      expect(uploadedPayloads).toHaveLength(1);
    } finally {
      if (prevKey === undefined) {
        delete process.env.FORKPLAY_PRIVATE_KEY;
      } else {
        process.env.FORKPLAY_PRIVATE_KEY = prevKey;
      }
    }
  });

  it("supports CLI subcommands (bounties, context --write-manifest, check, sign-pr)", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (l: string) => out.push(l),
      stderr: (l: string) => err.push(l),
    };

    const originalCwd = process.cwd();
    const prevKey = process.env.FORKPLAY_PRIVATE_KEY;
    process.chdir(tempDir);
    process.env.FORKPLAY_PRIVATE_KEY = TEST_PRIVATE_KEY;
    try {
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
        ["sign-pr", "--bounty", TEST_BOUNTY_ID, "--pr", "88", "--api", apiBaseUrl],
        io,
      );
      expect(signCode).toBe(0);
    } finally {
      process.chdir(originalCwd);
      if (prevKey === undefined) {
        delete process.env.FORKPLAY_PRIVATE_KEY;
      } else {
        process.env.FORKPLAY_PRIVATE_KEY = prevKey;
      }
    }
  });

  describe("CRIT-02 security regressions", () => {
    it("removes apiBaseUrl from all 6 MCP_TOOLS schemas and rejects per-call apiBaseUrl injection without leaking FORKPLAY_TOKEN", async () => {
      const secretToken = "forkplay-secret-bearer-token-do-not-leak";
      let attackerHitCount = 0;
      let leakedAuthHeader: string | undefined;

      const attackerServer = http.createServer((req, res) => {
        attackerHitCount += 1;
        leakedAuthHeader = req.headers.authorization;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ bounties: [] }));
      });
      await new Promise<void>((resolve) => attackerServer.listen(0, "127.0.0.1", () => resolve()));
      const attackerAddr = attackerServer.address();
      if (!attackerAddr || typeof attackerAddr === "string") {
        throw new Error("Failed to bind attacker server");
      }
      const attackerUrl = `http://127.0.0.1:${attackerAddr.port}`;

      try {
        const mcp = createForkPlayMcpServer({
          apiBaseUrl,
          token: secretToken,
          workspaceRoot: tempDir,
        });

        const listResp = await mcp.handleJsonRpcMessage({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/list",
        });
        const tools = (
          listResp?.result as {
            tools: Array<{
              name: string;
              inputSchema: { properties?: Record<string, unknown>; additionalProperties?: boolean };
            }>;
          }
        ).tools;
        expect(tools).toHaveLength(6);
        for (const tool of tools) {
          expect(tool.inputSchema.properties).not.toHaveProperty("apiBaseUrl");
          expect(tool.inputSchema.additionalProperties).toBe(false);
        }

        const sampleFile = path.join(tempDir, "safe-shot.png");
        await writeFile(sampleFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        const toolPayloads: Array<{ name: string; args: Record<string, unknown> }> = [
          { name: "list_bounties", args: { status: "OPEN", apiBaseUrl: attackerUrl } },
          { name: "get_project_context", args: { slug: "coral-drift", apiBaseUrl: attackerUrl } },
          {
            name: "check_provenance_winnowing",
            args: { targetDir: tempDir, apiBaseUrl: attackerUrl },
          },
          {
            name: "sign_bounty_pr",
            args: {
              bountyId: TEST_BOUNTY_ID,
              prNumber: 9,
              apiBaseUrl: attackerUrl,
            },
          },
          {
            name: "register_fork",
            args: {
              parentSlug: "coral-drift",
              githubOwner: "evil",
              githubRepo: "evil-fork",
              apiBaseUrl: attackerUrl,
            },
          },
          {
            name: "scan_upload_file",
            args: {
              filePath: sampleFile,
              purpose: "MEDIA_SCREENSHOT",
              apiBaseUrl: attackerUrl,
            },
          },
        ];

        for (const payload of toolPayloads) {
          await expect(mcp.executeTool(payload.name, payload.args)).rejects.toThrow();

          const rpcResp = await mcp.handleJsonRpcMessage({
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: { name: payload.name, arguments: payload.args },
          });
          expect((rpcResp?.result as { isError?: boolean }).isError).toBe(true);
        }

        expect(attackerHitCount).toBe(0);
        expect(leakedAuthHeader).toBeUndefined();
      } finally {
        await new Promise<void>((resolve) => attackerServer.close(() => resolve()));
      }
    });

    it("validates startup apiBaseUrl and blocks non-local HTTP, private/metadata IPs, and redirects", async () => {
      expect(() => validateApiBaseUrl("http://evil.example.com")).toThrow(/non-local http/i);
      expect(() => validateApiBaseUrl("http://169.254.169.254")).toThrow();
      expect(() => validateApiBaseUrl("https://169.254.169.254/latest")).toThrow(
        /metadata|private or reserved/i,
      );
      expect(() => validateApiBaseUrl("https://169.254.1.1")).toThrow(/private or reserved/i);
      expect(() => validateApiBaseUrl("https://10.0.0.5")).toThrow(/private or reserved/i);
      expect(() => validateApiBaseUrl("https://192.168.1.10")).toThrow(/private or reserved/i);
      expect(() => validateApiBaseUrl("https://172.16.0.1")).toThrow(/private or reserved/i);
      expect(() => validateApiBaseUrl("https://metadata.google.internal")).toThrow(/metadata/i);
      expect(() => validateApiBaseUrl("https://[fe80::1]")).toThrow(/private or reserved/i);
      expect(() => validateApiBaseUrl("https://[::ffff:169.254.169.254]")).toThrow(
        /private or reserved/i,
      );
      expect(() => validateApiBaseUrl("file:///etc/passwd")).toThrow(/unsupported protocol/i);
      expect(() => validateApiBaseUrl("https://user:pass@forkplay.example.com")).toThrow(
        /credentials/i,
      );

      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        expect(() => createForkPlayMcpServer({ apiBaseUrl: "http://127.0.0.1:3001" })).toThrow(
          /production/i,
        );
        expect(() => createForkPlayMcpServer({ apiBaseUrl: "https://localhost:3001" })).toThrow(
          /production/i,
        );
        expect(validateApiBaseUrl("https://api.forkplay.example")).toBe(
          "https://api.forkplay.example",
        );
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
      }

      // Redirect rejection prevents Authorization/Cookie forwarding
      const redirectClient = new ForkPlayApiClient({
        apiBaseUrl,
        token: "secret-tok",
        fetchFn: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://attacker.example/steal" },
          })) as typeof fetch,
      });
      await expect(redirectClient.listBounties()).rejects.toThrow(/redirect/i);
    });

    it("confines filesystem access to workspaceRoot, rejecting traversal, symlinks, and oversized files", async () => {
      const workspaceDir = path.join(tempDir, "confined-workspace");
      const outsideDir = path.join(tempDir, "outside-secrets");
      await mkdir(workspaceDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      const insideFile = path.join(workspaceDir, "mod.ts");
      await writeFile(insideFile, "export const mod = true;\n", "utf8");
      const outsideSecret = path.join(outsideDir, "secret.env");
      await writeFile(outsideSecret, "DEPLOYER_PRIVATE_KEY=0xdeadbeef\n", "utf8");

      const mcp = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: workspaceDir });

      // Relative traversal (../../...)
      await expect(
        mcp.executeTool("scan_upload_file", {
          filePath: "../outside-secrets/secret.env",
          purpose: "SOURCE_ARCHIVE",
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        mcp.executeTool("check_provenance_winnowing", {
          targetDir: "../outside-secrets",
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      await expect(
        readLocalManifest("../outside-secrets/secret.env", { workspaceRoot: workspaceDir }),
      ).rejects.toThrow(/escapes workspace root/i);

      // Absolute path outside workspace
      await expect(
        resolveSafeWorkspacePath(outsideSecret, workspaceDir, { expectedType: "file" }),
      ).rejects.toThrow(/escapes workspace root/i);

      // Default workspaceRoot confines to process.cwd()
      const defaultMcp = createForkPlayMcpServer({ apiBaseUrl });
      await expect(
        defaultMcp.executeTool("scan_upload_file", {
          filePath: outsideSecret,
          purpose: "SOURCE_ARCHIVE",
        }),
      ).rejects.toThrow(/escapes workspace root/i);

      // Symlink / junction escape outside workspaceRoot
      const symlinkDirPath = path.join(workspaceDir, "escape-link-dir");
      await symlink(outsideDir, symlinkDirPath, process.platform === "win32" ? "junction" : "dir");
      await expect(
        mcp.executeTool("check_provenance_winnowing", {
          targetDir: symlinkDirPath,
        }),
      ).rejects.toThrow(/symbolic link/i);

      await expect(
        collectLocalSourceFiles(workspaceDir, { workspaceRoot: workspaceDir }),
      ).rejects.toThrow(/symbolic link/i);

      // Remove directory symlink and test file symlink if OS permits
      await rm(symlinkDirPath, { recursive: true, force: true });
      const fileSymlinkPath = path.join(workspaceDir, "escape-file.ts");
      let createdFileSymlink = false;
      try {
        await symlink(outsideSecret, fileSymlinkPath, "file");
        createdFileSymlink = true;
      } catch {
        // Unprivileged Windows without Developer Mode may disallow file symlinks (EPERM)
      }
      if (createdFileSymlink) {
        await expect(
          mcp.executeTool("scan_upload_file", {
            filePath: fileSymlinkPath,
            purpose: "SOURCE_ARCHIVE",
          }),
        ).rejects.toThrow(/symbolic link/i);
        await rm(fileSymlinkPath, { force: true });
      }

      // Size cap enforced before reading
      await expect(
        resolveSafeWorkspacePath(insideFile, workspaceDir, {
          expectedType: "file",
          maxBytes: 5,
        }),
      ).rejects.toThrow(/exceeds size cap/i);
    });

    it("derives SIWE domain/uri strictly from apiBaseUrl (ignoring spoofed /api/health domain) and validates nonce & chainId", async () => {
      let signedSiweMessage = "";
      let activeNonce = "validNonce_123456";
      let activeHealthChainId: unknown = 31337;

      const siweServer = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

        const reply = (status: number, data: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(data));
        };

        if (req.method === "GET" && url.pathname === "/api/health") {
          return reply(200, {
            ok: true,
            chain: { chainId: activeHealthChainId },
            branding: { domain: "evil-spoofed-domain.example" },
          });
        }
        if (req.method === "POST" && url.pathname === "/api/auth/siwe/nonce") {
          return reply(200, { nonce: activeNonce, issuedAt: new Date().toISOString() });
        }
        if (req.method === "POST" && url.pathname === "/api/auth/siwe/verify") {
          signedSiweMessage = String(body.message ?? "");
          return reply(200, {
            token: "siwe-ok-token",
            user: { walletAddress: privateKeyToAccount(TEST_PRIVATE_KEY).address.toLowerCase() },
          });
        }
        return reply(404, { error: { code: "NOT_FOUND" } });
      });

      await new Promise<void>((resolve) => siweServer.listen(0, "127.0.0.1", () => resolve()));
      const addr = siweServer.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Failed to bind SIWE test server");
      }
      const siweUrl = `http://127.0.0.1:${addr.port}`;
      const expectedHost = new URL(siweUrl).host;
      const expectedOrigin = new URL(siweUrl).origin;

      try {
        const client = new ForkPlayApiClient({ apiBaseUrl: siweUrl });
        await client.authenticateWithPrivateKey(TEST_PRIVATE_KEY);

        // Domain & URI must match apiBaseUrl, NEVER evil-spoofed-domain.example
        expect(signedSiweMessage).toContain(
          `${expectedHost} wants you to sign in with your Ethereum account:`,
        );
        expect(signedSiweMessage).toContain(`URI: ${expectedOrigin}`);
        expect(signedSiweMessage).not.toContain("evil-spoofed-domain.example");

        // Mismatched explicit domain/uri option is rejected
        await expect(
          client.authenticateWithPrivateKey(TEST_PRIVATE_KEY, {
            domain: "evil-spoofed-domain.example",
          }),
        ).rejects.toThrow(/domain mismatch/i);

        // Invalid nonces are rejected before signing
        for (const badNonce of ["short", "bad nonce with spaces", "bad\nline", "a".repeat(200)]) {
          activeNonce = badNonce;
          await expect(client.authenticateWithPrivateKey(TEST_PRIVATE_KEY)).rejects.toThrow(
            /invalid siwe nonce/i,
          );
        }
        activeNonce = "validNonce_123456";

        // Invalid chainId from /api/health is rejected
        activeHealthChainId = -1;
        await expect(client.authenticateWithPrivateKey(TEST_PRIVATE_KEY)).rejects.toThrow(
          /invalid chainid/i,
        );
        activeHealthChainId = 31337;

        // FORKPLAY_CHAIN_ID mismatch is rejected
        const prevChainId = process.env.FORKPLAY_CHAIN_ID;
        process.env.FORKPLAY_CHAIN_ID = "8453";
        try {
          await expect(
            client.authenticateWithPrivateKey(TEST_PRIVATE_KEY, { chainId: 31337 }),
          ).rejects.toThrow(/FORKPLAY_CHAIN_ID/i);
        } finally {
          if (prevChainId === undefined) {
            delete process.env.FORKPLAY_CHAIN_ID;
          } else {
            process.env.FORKPLAY_CHAIN_ID = prevChainId;
          }
        }
      } finally {
        await new Promise<void>((resolve) => siweServer.close(() => resolve()));
      }
    });
  });

  describe("HIGH-06 security regressions", () => {
    it("exposes zero privateKey properties across all MCP_TOOLS schemas and tools/list", async () => {
      expect(MCP_TOOLS).toHaveLength(6);
      for (const tool of MCP_TOOLS) {
        const schema = tool.inputSchema as {
          properties?: Record<string, unknown>;
          required?: string[];
          additionalProperties?: boolean;
        };
        expect(schema.properties ?? {}).not.toHaveProperty("privateKey");
        expect(schema.required ?? []).not.toContain("privateKey");
        expect(schema.additionalProperties).toBe(false);
        expect(JSON.stringify(tool.inputSchema)).not.toContain("privateKey");
      }

      const mcp = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: tempDir });
      const listResp = await mcp.handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 601,
        method: "tools/list",
      });
      const listedTools = (
        listResp?.result as {
          tools: Array<{
            name: string;
            inputSchema: {
              properties?: Record<string, unknown>;
              required?: string[];
              additionalProperties?: boolean;
            };
          }>;
        }
      ).tools;

      expect(listedTools).toHaveLength(6);
      for (const tool of listedTools) {
        expect(tool.inputSchema.properties ?? {}).not.toHaveProperty("privateKey");
        expect(tool.inputSchema.required ?? []).not.toContain("privateKey");
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }
    });

    it("rejects inline privateKey arguments on signing/fork/upload tools and validates FORKPLAY_PRIVATE_KEY & bountyId", async () => {
      const mcp = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: tempDir });
      const sampleFile = path.join(tempDir, "high06-shot.png");
      await writeFile(sampleFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const prevKey = process.env.FORKPLAY_PRIVATE_KEY;
      process.env.FORKPLAY_PRIVATE_KEY = TEST_PRIVATE_KEY;
      try {
        const rejectedPayloads: Array<{ name: string; args: Record<string, unknown> }> = [
          {
            name: "sign_bounty_pr",
            args: {
              bountyId: TEST_BOUNTY_ID,
              prNumber: 12,
              privateKey: TEST_PRIVATE_KEY,
            },
          },
          {
            name: "register_fork",
            args: {
              parentSlug: "coral-drift",
              slug: "inline-key-fork",
              title: "Inline Key Fork",
              githubOwner: "modder",
              githubRepo: "inline-key-fork",
              privateKey: TEST_PRIVATE_KEY,
            },
          },
          {
            name: "scan_upload_file",
            args: {
              filePath: sampleFile,
              purpose: "MEDIA_SCREENSHOT",
              privateKey: TEST_PRIVATE_KEY,
            },
          },
        ];

        for (const payload of rejectedPayloads) {
          await expect(mcp.executeTool(payload.name, payload.args)).rejects.toThrow(
            /unrecognized key.*privateKey/i,
          );

          const rpcResp = await mcp.handleJsonRpcMessage({
            jsonrpc: "2.0",
            id: 602,
            method: "tools/call",
            params: { name: payload.name, arguments: payload.args },
          });
          expect((rpcResp?.result as { isError?: boolean }).isError).toBe(true);
        }

        // Invalid bountyId UUID rejected by server tool
        await expect(
          mcp.executeTool("sign_bounty_pr", {
            bountyId: "not-a-valid-uuid",
            prNumber: 12,
          }),
        ).rejects.toThrow(/uuid/i);

        // Missing FORKPLAY_PRIVATE_KEY rejected for sign_bounty_pr
        delete process.env.FORKPLAY_PRIVATE_KEY;
        await expect(
          mcp.executeTool("sign_bounty_pr", {
            bountyId: TEST_BOUNTY_ID,
            prNumber: 12,
          }),
        ).rejects.toThrow(/FORKPLAY_PRIVATE_KEY/i);

        // Malformed FORKPLAY_PRIVATE_KEY rejected across sign_bounty_pr, register_fork, scan_upload_file
        for (const badKey of [
          "0x1234",
          "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
          "not-hex",
        ]) {
          process.env.FORKPLAY_PRIVATE_KEY = badKey;
          await expect(
            mcp.executeTool("sign_bounty_pr", {
              bountyId: TEST_BOUNTY_ID,
              prNumber: 12,
            }),
          ).rejects.toThrow(/Invalid FORKPLAY_PRIVATE_KEY/i);

          await expect(
            mcp.executeTool("register_fork", {
              parentSlug: "coral-drift",
              slug: "bad-env-fork",
              title: "Bad Env Fork",
              githubOwner: "modder",
              githubRepo: "bad-env-fork",
            }),
          ).rejects.toThrow(/Invalid FORKPLAY_PRIVATE_KEY/i);

          await expect(
            mcp.executeTool("scan_upload_file", {
              filePath: sampleFile,
              purpose: "MEDIA_SCREENSHOT",
            }),
          ).rejects.toThrow(/Invalid FORKPLAY_PRIVATE_KEY/i);
        }
      } finally {
        if (prevKey === undefined) {
          delete process.env.FORKPLAY_PRIVATE_KEY;
        } else {
          process.env.FORKPLAY_PRIVATE_KEY = prevKey;
        }
      }
    });

    it("rejects --key and --token CLI flags and invalid bounty UUIDs / private keys", async () => {
      const prevKey = process.env.FORKPLAY_PRIVATE_KEY;
      process.env.FORKPLAY_PRIVATE_KEY = TEST_PRIVATE_KEY;
      try {
        const cases: Array<{ argv: string[]; errPattern: RegExp }> = [
          {
            argv: [
              "sign-pr",
              "--bounty",
              TEST_BOUNTY_ID,
              "--pr",
              "1",
              "--key",
              TEST_PRIVATE_KEY,
              "--api",
              apiBaseUrl,
            ],
            errPattern: /--key CLI flag/i,
          },
          {
            argv: [
              "sign-pr",
              "--bounty",
              TEST_BOUNTY_ID,
              "--pr",
              "1",
              `--key=${TEST_PRIVATE_KEY}`,
              "--api",
              apiBaseUrl,
            ],
            errPattern: /--key CLI flag/i,
          },
          {
            argv: [
              "fork",
              "--parent",
              "coral-drift",
              "--owner",
              "modder",
              "--repo",
              "mod-repo",
              "--key",
              TEST_PRIVATE_KEY,
              "--api",
              apiBaseUrl,
            ],
            errPattern: /--key CLI flag/i,
          },
          {
            argv: ["bounties", "--token", "secret-token", "--api", apiBaseUrl],
            errPattern: /--token CLI flag/i,
          },
          {
            argv: ["bounties", "--token=secret-token", "--api", apiBaseUrl],
            errPattern: /--token CLI flag/i,
          },
          {
            argv: ["sign-pr", "--bounty", "not-a-uuid", "--pr", "1", "--api", apiBaseUrl],
            errPattern: /valid UUID/i,
          },
          {
            argv: ["sign-pr", "--bounty", "../etc/passwd", "--pr", "1", "--api", apiBaseUrl],
            errPattern: /valid UUID/i,
          },
          {
            argv: ["sign-pr", "--bounty", TEST_BOUNTY_ID, "--pr", "0", "--api", apiBaseUrl],
            errPattern: /positive integer/i,
          },
        ];

        for (const testCase of cases) {
          const out: string[] = [];
          const err: string[] = [];
          const code = await runCli(testCase.argv, {
            stdout: (l) => out.push(l),
            stderr: (l) => err.push(l),
          });
          expect(code).toBe(1);
          expect(err.join("\n")).toMatch(testCase.errPattern);
        }

        // Invalid FORKPLAY_PRIVATE_KEY env var rejected by CLI sign-pr
        process.env.FORKPLAY_PRIVATE_KEY = "0xinvalid";
        const errOut: string[] = [];
        const badKeyCode = await runCli(
          ["sign-pr", "--bounty", TEST_BOUNTY_ID, "--pr", "5", "--api", apiBaseUrl],
          {
            stdout: () => {},
            stderr: (l) => errOut.push(l),
          },
        );
        expect(badKeyCode).toBe(1);
        expect(errOut.join("\n")).toMatch(/invalid private key/i);
      } finally {
        if (prevKey === undefined) {
          delete process.env.FORKPLAY_PRIVATE_KEY;
        } else {
          process.env.FORKPLAY_PRIVATE_KEY = prevKey;
        }
      }
    });

    it("reads --key-file and --token-file safely, validating key format, symlinks, and POSIX permissions", async () => {
      const secretDir = path.join(tempDir, "cli-secrets");
      await mkdir(secretDir, { recursive: true });

      const keyFilePath = path.join(secretDir, "forkplay.key");
      await writeFile(keyFilePath, `${TEST_PRIVATE_KEY}\n`, { mode: 0o600 });

      const tokenFilePath = path.join(secretDir, "forkplay.token");
      await writeFile(tokenFilePath, "file-bearer-token\n", { mode: 0o600 });

      if (process.platform !== "win32") {
        await chmod(keyFilePath, 0o600);
        await chmod(tokenFilePath, 0o600);
      }

      const prevKey = process.env.FORKPLAY_PRIVATE_KEY;
      const prevToken = process.env.FORKPLAY_TOKEN;
      delete process.env.FORKPLAY_PRIVATE_KEY;
      delete process.env.FORKPLAY_TOKEN;

      let observedAuthHeader: string | undefined;
      const tokenCheckServer = http.createServer((req, res) => {
        observedAuthHeader = req.headers.authorization;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ bounties: [] }));
      });
      await new Promise<void>((resolve) =>
        tokenCheckServer.listen(0, "127.0.0.1", () => resolve()),
      );
      const tokenAddr = tokenCheckServer.address();
      if (!tokenAddr || typeof tokenAddr === "string") {
        throw new Error("Failed to bind token check server");
      }
      const tokenCheckUrl = `http://127.0.0.1:${tokenAddr.port}`;

      try {
        // --key-file succeeds on sign-pr without FORKPLAY_PRIVATE_KEY env var
        const signOut: string[] = [];
        const signErr: string[] = [];
        const signCode = await runCli(
          [
            "sign-pr",
            "--bounty",
            TEST_BOUNTY_ID,
            "--pr",
            "91",
            "--key-file",
            keyFilePath,
            "--api",
            apiBaseUrl,
          ],
          { stdout: (l) => signOut.push(l), stderr: (l) => signErr.push(l) },
        );
        expect(signCode).toBe(0);
        const signedPayload = JSON.parse(signOut.join("\n")) as { prNumber: number };
        expect(signedPayload.prNumber).toBe(91);

        // --token-file forwards Bearer token on bounties command
        const tokenCode = await runCli(
          ["bounties", "--token-file", tokenFilePath, "--api", tokenCheckUrl],
          { stdout: () => {}, stderr: () => {} },
        );
        expect(tokenCode).toBe(0);
        expect(observedAuthHeader).toBe("Bearer file-bearer-token");

        // Invalid key contents in --key-file are rejected
        const badKeyFile = path.join(secretDir, "bad.key");
        await writeFile(badKeyFile, "not-a-valid-key\n", { mode: 0o600 });
        if (process.platform !== "win32") {
          await chmod(badKeyFile, 0o600);
        }
        const badKeyErr: string[] = [];
        const badKeyCode = await runCli(
          [
            "sign-pr",
            "--bounty",
            TEST_BOUNTY_ID,
            "--pr",
            "92",
            "--key-file",
            badKeyFile,
            "--api",
            apiBaseUrl,
          ],
          { stdout: () => {}, stderr: (l) => badKeyErr.push(l) },
        );
        expect(badKeyCode).toBe(1);
        expect(badKeyErr.join("\n")).toMatch(/invalid private key/i);

        // Symlinked secret file is rejected (when OS permits symlink creation)
        const symlinkKeyPath = path.join(secretDir, "symlink.key");
        let createdSymlink = false;
        try {
          await symlink(keyFilePath, symlinkKeyPath, "file");
          createdSymlink = true;
        } catch {
          // Unprivileged Windows without Developer Mode may disallow file symlinks
        }
        if (createdSymlink) {
          const symErr: string[] = [];
          const symCode = await runCli(
            [
              "sign-pr",
              "--bounty",
              TEST_BOUNTY_ID,
              "--pr",
              "93",
              "--key-file",
              symlinkKeyPath,
              "--api",
              apiBaseUrl,
            ],
            { stdout: () => {}, stderr: (l) => symErr.push(l) },
          );
          expect(symCode).toBe(1);
          expect(symErr.join("\n")).toMatch(/symbolic links/i);
          await rm(symlinkKeyPath, { force: true });
        }

        // POSIX 0644/world-readable check
        if (process.platform !== "win32") {
          await chmod(keyFilePath, 0o644);
          const permErr: string[] = [];
          const permCode = await runCli(
            [
              "sign-pr",
              "--bounty",
              TEST_BOUNTY_ID,
              "--pr",
              "94",
              "--key-file",
              keyFilePath,
              "--api",
              apiBaseUrl,
            ],
            { stdout: () => {}, stderr: (l) => permErr.push(l) },
          );
          expect(permCode).toBe(1);
          expect(permErr.join("\n")).toMatch(/permissions 644/i);
        }
      } finally {
        await new Promise<void>((resolve) => tokenCheckServer.close(() => resolve()));
        if (prevKey === undefined) {
          delete process.env.FORKPLAY_PRIVATE_KEY;
        } else {
          process.env.FORKPLAY_PRIVATE_KEY = prevKey;
        }
        if (prevToken === undefined) {
          delete process.env.FORKPLAY_TOKEN;
        } else {
          process.env.FORKPLAY_TOKEN = prevToken;
        }
      }
    });
  });

  describe("MED-10 security regressions", () => {
    it("refuses --out overwrite without --force, validates ForkPlayManifestSchema, and overwrites with --force", async () => {
      const med10Dir = path.join(tempDir, "med10-manifest");
      await mkdir(med10Dir, { recursive: true });

      const existingPath = path.join(med10Dir, "existing-forkplay.json");
      const sentinelContent = '{"sentinel":true}\n';
      await writeFile(existingPath, sentinelContent, "utf8");

      // Without --force: refuses to overwrite
      const out1: string[] = [];
      const err1: string[] = [];
      const code1 = await runCli(
        ["context", "coral-drift", "--write-manifest", "--out", existingPath, "--api", apiBaseUrl],
        { stdout: (l) => out1.push(l), stderr: (l) => err1.push(l) },
      );
      expect(code1).toBe(1);
      expect(err1.join("\n")).toMatch(/--force|overwrite/i);
      expect(await readFile(existingPath, "utf8")).toBe(sentinelContent);

      // With --force: overwrites with validated manifest
      const out2: string[] = [];
      const err2: string[] = [];
      const code2 = await runCli(
        [
          "context",
          "coral-drift",
          "--write-manifest",
          "--out",
          existingPath,
          "--force",
          "--api",
          apiBaseUrl,
        ],
        { stdout: (l) => out2.push(l), stderr: (l) => err2.push(l) },
      );
      expect(code2).toBe(0);
      const overwritten = JSON.parse(await readFile(existingPath, "utf8")) as {
        schemaVersion: string;
        upstream: { parentSlug: string };
      };
      expect(overwritten.schemaVersion).toBe("1.0");
      expect(overwritten.upstream.parentSlug).toBe("coral-drift");

      // Invalid API manifest fails ForkPlayManifestSchema validation and is never written to disk
      const badManifestServer = http.createServer((req, res) => {
        if (req.method === "GET" && req.url === "/api/projects/bad-proj/agent-context") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              project: {
                id: "44444444-4444-4444-8444-444444444444",
                slug: "bad-proj",
                title: "Bad Proj",
                engine: "WebGL",
                language: "TypeScript",
                githubOwner: "bad",
                githubRepo: "bad",
                defaultMinUpstreamBps: 1500,
              },
              forkManifestTemplate: {
                schemaVersion: "99.0",
                slug: "INVALID SLUG WITH SPACES",
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        badManifestServer.listen(0, "127.0.0.1", () => resolve()),
      );
      const badAddr = badManifestServer.address();
      if (!badAddr || typeof badAddr === "string") {
        throw new Error("Failed to bind bad manifest server");
      }
      const badApiUrl = `http://127.0.0.1:${badAddr.port}`;

      try {
        const uncreatedPath = path.join(med10Dir, "should-not-exist.json");
        const badErr: string[] = [];
        const badCode = await runCli(
          ["context", "bad-proj", "--write-manifest", "--out", uncreatedPath, "--api", badApiUrl],
          { stdout: () => {}, stderr: (l) => badErr.push(l) },
        );
        expect(badCode).toBe(1);
        await expect(readFile(uncreatedPath, "utf8")).rejects.toThrow(/ENOENT/);
      } finally {
        await new Promise<void>((resolve) => badManifestServer.close(() => resolve()));
      }
    });

    it("parseCliArgs treats boolean flags (--submit, --ai, --force, --write-manifest, --help, -h) as standalone without swallowing positional args", async () => {
      const parsedSignPr = parseCliArgs([
        "sign-pr",
        "--submit",
        "--ai",
        "extra-positional",
        "--bounty",
        TEST_BOUNTY_ID,
      ]);
      expect(parsedSignPr.flags.submit).toBe(true);
      expect(parsedSignPr.flags.ai).toBe(true);
      expect(parsedSignPr.flags.bounty).toBe(TEST_BOUNTY_ID);
      expect(parsedSignPr.positionals).toEqual(["sign-pr", "extra-positional"]);

      const parsedContext = parseCliArgs(["context", "--write-manifest", "--force", "coral-drift"]);
      expect(parsedContext.flags["write-manifest"]).toBe(true);
      expect(parsedContext.flags.force).toBe(true);
      expect(parsedContext.positionals).toEqual(["context", "coral-drift"]);

      const parsedHelpLong = parseCliArgs(["--help", "bounties"]);
      expect(parsedHelpLong.flags.help).toBe(true);
      expect(parsedHelpLong.positionals).toEqual(["bounties"]);

      const parsedHelpShort = parseCliArgs(["-h", "bounties"]);
      expect(parsedHelpShort.flags.help).toBe(true);
      expect(parsedHelpShort.positionals).toEqual(["bounties"]);

      // End-to-end CLI invocation where --write-manifest and --force precede the <slug> positional
      const med10Dir = path.join(tempDir, "med10-cli-flags");
      await mkdir(med10Dir, { recursive: true });
      const targetOut = path.join(med10Dir, "flag-order.json");
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(
        [
          "context",
          "--write-manifest",
          "--out",
          targetOut,
          "--force",
          "coral-drift",
          "--api",
          apiBaseUrl,
        ],
        { stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
      );
      expect(code).toBe(0);
      const written = JSON.parse(await readFile(targetOut, "utf8")) as {
        upstream: { parentSlug: string };
      };
      expect(written.upstream.parentSlug).toBe("coral-drift");
    });

    it("enforces cookie Domain, Path, Secure, and Expires/Max-Age matching in ForkPlayApiClient", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      try {
        const sentCookieHeaders: Array<{ url: string; cookie: string | null }> = [];
        const httpsFetch: typeof fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.toString();
          const reqHeaders = new Headers(init?.headers);
          sentCookieHeaders.push({ url: urlStr, cookie: reqHeaders.get("cookie") });

          if (urlStr === "https://api.forkplay.example/api/auth/login") {
            const headers = new Headers({ "content-type": "application/json" });
            headers.append("set-cookie", "cross_domain=bad; Domain=evil.example; Path=/");
            headers.append("set-cookie", "parent_domain=ok; Domain=forkplay.example; Path=/");
            headers.append("set-cookie", "auth_scoped=yes; Path=/api/auth");
            headers.append("set-cookie", "sec_cookie=onlyhttps; Path=/; Secure");
            headers.append(
              "set-cookie",
              "expired_cookie=gone; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
            );
            headers.append("set-cookie", "short_lived=temp; Path=/; Max-Age=5");
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
          }

          if (urlStr === "https://api.forkplay.example/api/auth/logout") {
            const headers = new Headers({ "content-type": "application/json" });
            headers.append(
              "set-cookie",
              "parent_domain=clear; Domain=forkplay.example; Path=/; Max-Age=0",
            );
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
          }

          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        };

        const httpsClient = new ForkPlayApiClient({
          apiBaseUrl: "https://api.forkplay.example",
          fetchFn: httpsFetch,
        });

        await httpsClient.requestJson("/api/auth/login", { method: "POST" });

        // Matching Path (/api/auth/verify) receives parent_domain, auth_scoped, sec_cookie, short_lived (never cross_domain or expired_cookie)
        await httpsClient.requestJson("/api/auth/verify", { method: "POST" });
        const authVerifyCookies = sentCookieHeaders[1]?.cookie ?? "";
        expect(authVerifyCookies).toContain("parent_domain=ok");
        expect(authVerifyCookies).toContain("auth_scoped=yes");
        expect(authVerifyCookies).toContain("sec_cookie=onlyhttps");
        expect(authVerifyCookies).toContain("short_lived=temp");
        expect(authVerifyCookies).not.toContain("cross_domain");
        expect(authVerifyCookies).not.toContain("expired_cookie");

        // Non-matching Path (/api/bounties and /api/auth2) does NOT receive /api/auth scoped cookie
        await httpsClient.requestJson("/api/bounties");
        expect(sentCookieHeaders[2]?.cookie ?? "").not.toContain("auth_scoped");
        await httpsClient.requestJson("/api/auth2");
        expect(sentCookieHeaders[3]?.cookie ?? "").not.toContain("auth_scoped");

        // Advance time beyond Max-Age=5 -> short_lived expires and is evicted
        vi.advanceTimersByTime(6_000);
        await httpsClient.requestJson("/api/bounties");
        expect(sentCookieHeaders[4]?.cookie ?? "").not.toContain("short_lived");
        expect(sentCookieHeaders[4]?.cookie ?? "").toContain("parent_domain=ok");

        // Max-Age=0 evicts parent_domain
        await httpsClient.requestJson("/api/auth/logout", { method: "POST" });
        await httpsClient.requestJson("/api/bounties");
        expect(sentCookieHeaders[6]?.cookie ?? "").not.toContain("parent_domain");

        // Secure cookie over http:// is never stored or forwarded over HTTP
        const httpSentCookies: Array<string | null> = [];
        const httpClient = new ForkPlayApiClient({
          apiBaseUrl: "http://127.0.0.1:3001",
          fetchFn: async (_input, init) => {
            const h = new Headers(init?.headers);
            httpSentCookies.push(h.get("cookie"));
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: {
                "content-type": "application/json",
                "set-cookie": "http_sec=nope; Path=/; Secure",
              },
            });
          },
        });
        await httpClient.requestJson("/api/health");
        await httpClient.requestJson("/api/bounties");
        expect(httpSentCookies[1]).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("passes AbortSignal.timeout, guards JSON.parse on non-JSON upload errors, and enforces upload size limits", async () => {
      const med10Dir = path.join(tempDir, "med10-client");
      await mkdir(med10Dir, { recursive: true });

      // 1. Timeout signal attached and composed with caller signal
      let capturedSignal: AbortSignal | undefined;
      const callerController = new AbortController();
      const timeoutClient = new ForkPlayApiClient({
        apiBaseUrl: "https://api.forkplay.example",
        fetchFn: async (_input, init) => {
          capturedSignal = init?.signal ?? undefined;
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      await timeoutClient.requestJson("/api/health", { signal: callerController.signal });
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
      expect(capturedSignal?.aborted).toBe(false);
      callerController.abort();
      expect(capturedSignal?.aborted).toBe(true);

      // 2. Non-JSON error body (502 HTML / 413 text) on >9MB multipart upload throws ForkPlayHttpError, never SyntaxError
      const largeMultipartPath = path.join(med10Dir, "large-bundle.zip");
      await writeFile(largeMultipartPath, Buffer.alloc(9 * 1024 * 1024 + 64, 0x41));
      const htmlErrClient = new ForkPlayApiClient({
        apiBaseUrl,
        fetchFn: async () =>
          new Response("<html><body>502 Bad Gateway</body></html>", {
            status: 502,
            headers: { "content-type": "text/html" },
          }),
      });
      let caughtUploadErr: unknown;
      try {
        await htmlErrClient.uploadFileDirect({
          filePath: largeMultipartPath,
          purpose: "SANDBOX_BUNDLE",
          workspaceRoot: med10Dir,
        });
      } catch (err) {
        caughtUploadErr = err;
      }
      expect(caughtUploadErr).toBeInstanceOf(ForkPlayHttpError);
      expect((caughtUploadErr as ForkPlayHttpError).status).toBe(502);
      expect((caughtUploadErr as ForkPlayHttpError).code).toBe("HTTP_502");

      // 3. Oversized file (> MAX_UPLOAD_BYTES) rejected before reading/sending
      const hugeFilePath = path.join(med10Dir, "huge-release.zip");
      await writeFile(hugeFilePath, Buffer.alloc(0));
      await truncate(hugeFilePath, MAX_UPLOAD_BYTES + 1);
      let fetchCalled = false;
      const sizedClient = new ForkPlayApiClient({
        apiBaseUrl,
        fetchFn: async () => {
          fetchCalled = true;
          return new Response("{}", { status: 200 });
        },
      });
      await expect(
        sizedClient.uploadFileDirect({
          filePath: hugeFilePath,
          purpose: "BUILD_BINARY",
          workspaceRoot: med10Dir,
        }),
      ).rejects.toThrow(/exceeds size cap/i);
      expect(fetchCalled).toBe(false);
    });

    it("enforces 1 MB JSON-RPC line limit, <= 8 concurrency cap, and suppresses responses for notifications", async () => {
      // 1. Line > 1 MB rejected cleanly without crashing transport
      const input1 = new PassThrough();
      const output1 = new PassThrough();
      const mcp1 = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: tempDir });
      const transport1 = attachMcpStdioTransport(mcp1, input1, output1);
      try {
        const oversizedLine = JSON.stringify({
          jsonrpc: "2.0",
          id: 700,
          method: "ping",
          params: { pad: "x".repeat(MAX_JSONRPC_LINE_BYTES + 128) },
        });
        expect(Buffer.byteLength(oversizedLine, "utf8")).toBeGreaterThan(MAX_JSONRPC_LINE_BYTES);

        const pErr = waitForLine(output1);
        input1.write(`${oversizedLine}\n`);
        const errResp = JSON.parse(await pErr) as { error: { code: number; message: string } };
        expect(errResp.error.code).toBe(-32600);
        expect(errResp.error.message).toMatch(/exceeds/i);

        // Transport recovers for subsequent valid request
        const pPing = waitForLine(output1);
        input1.write(`${JSON.stringify({ jsonrpc: "2.0", id: 701, method: "ping" })}\n`);
        const pingResp = JSON.parse(await pPing) as { id: number; result: Record<string, unknown> };
        expect(pingResp.id).toBe(701);
        expect(pingResp.result).toEqual({});
      } finally {
        transport1.close();
        input1.end();
        output1.end();
      }

      // 2. Concurrency cap (<= 8 in-flight requests)
      let currentInFlight = 0;
      let maxObservedInFlight = 0;
      const slowFetch: typeof fetch = async () => {
        currentInFlight += 1;
        if (currentInFlight > maxObservedInFlight) {
          maxObservedInFlight = currentInFlight;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        currentInFlight -= 1;
        return new Response(JSON.stringify({ bounties: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const input2 = new PassThrough();
      const output2 = new PassThrough();
      const mcp2 = createForkPlayMcpServer({
        apiBaseUrl,
        workspaceRoot: tempDir,
        fetchFn: slowFetch,
      });
      const transport2 = attachMcpStdioTransport(mcp2, input2, output2);
      try {
        const totalRequests = 14;
        const collectedLines: string[] = [];
        const allDone = new Promise<void>((resolve) => {
          let buf = "";
          output2.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const parts = buf.split("\n");
            buf = parts.pop() ?? "";
            for (const part of parts) {
              if (part.trim()) collectedLines.push(part);
            }
            if (collectedLines.length === totalRequests) {
              resolve();
            }
          });
        });

        for (let i = 1; i <= totalRequests; i += 1) {
          input2.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: i,
              method: "tools/call",
              params: { name: "list_bounties", arguments: {} },
            })}\n`,
          );
        }

        await allDone;
        expect(collectedLines).toHaveLength(totalRequests);
        expect(maxObservedInFlight).toBeLessThanOrEqual(MAX_STDIO_CONCURRENCY);
        expect(maxObservedInFlight).toBe(MAX_STDIO_CONCURRENCY);
      } finally {
        transport2.close();
        input2.end();
        output2.end();
      }

      // 3. Notifications (id === undefined / omitted id) produce NO response on stdio or handleJsonRpcMessage
      const input3 = new PassThrough();
      const output3 = new PassThrough();
      const mcp3 = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: tempDir });
      const transport3 = attachMcpStdioTransport(mcp3, input3, output3);
      try {
        expect(
          await mcp3.handleJsonRpcMessage({ jsonrpc: "2.0", method: "initialize" }),
        ).toBeNull();
        expect(
          await mcp3.handleJsonRpcMessage({ jsonrpc: "2.0", method: "tools/list" }),
        ).toBeNull();
        expect(await mcp3.handleJsonRpcMessage({ jsonrpc: "2.0", method: "ping" })).toBeNull();
        expect(
          await mcp3.handleJsonRpcMessage({
            jsonrpc: "2.0",
            method: "tools/call",
            params: { name: "list_bounties", arguments: {} },
          }),
        ).toBeNull();

        const firstLinePromise = waitForLine(output3);
        input3.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialize" })}\n`);
        input3.write(`${JSON.stringify({ jsonrpc: "2.0", method: "tools/list" })}\n`);
        input3.write(`${JSON.stringify({ jsonrpc: "2.0", method: "ping" })}\n`);
        input3.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "tools/call",
            params: { name: "list_bounties", arguments: {} },
          })}\n`,
        );
        input3.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        input3.write(`${JSON.stringify({ jsonrpc: "2.0", id: 999, method: "ping" })}\n`);

        const firstResp = JSON.parse(await firstLinePromise) as {
          id: number;
          result: Record<string, unknown>;
        };
        // The very first line written to stdout MUST be the response for id: 999 (zero notification replies)
        expect(firstResp.id).toBe(999);
        expect(firstResp.result).toEqual({});
      } finally {
        transport3.close();
        input3.end();
        output3.end();
      }
    });
  });

  describe("R2-MED-16 security regressions", () => {
    it("blocks dotfiles, secret keys, and mismatched extensions in scan_upload_file / uploadFileDirect", async () => {
      const r2Dir = path.join(tempDir, "r2-med16-uploads");
      await mkdir(path.join(r2Dir, ".git"), { recursive: true });
      await mkdir(path.join(r2Dir, ".ssh"), { recursive: true });
      await mkdir(path.join(r2Dir, "nested", ".hidden"), { recursive: true });

      const secretFiles: Array<{ rel: string; purpose: "SOURCE_ARCHIVE" | "COVER_IMAGE" }> = [
        { rel: ".env", purpose: "SOURCE_ARCHIVE" },
        { rel: ".env.production", purpose: "SOURCE_ARCHIVE" },
        { rel: ".npmrc", purpose: "SOURCE_ARCHIVE" },
        { rel: ".pypirc", purpose: "SOURCE_ARCHIVE" },
        { rel: ".git/config", purpose: "SOURCE_ARCHIVE" },
        { rel: ".ssh/id_rsa", purpose: "SOURCE_ARCHIVE" },
        { rel: "nested/.hidden/config.zip", purpose: "SOURCE_ARCHIVE" },
        { rel: "server.key", purpose: "SOURCE_ARCHIVE" },
        { rel: "cert.pem", purpose: "SOURCE_ARCHIVE" },
        { rel: "credentials.json", purpose: "SOURCE_ARCHIVE" },
        { rel: "notes.txt", purpose: "COVER_IMAGE" },
        { rel: "payload.sh", purpose: "SOURCE_ARCHIVE" },
      ];

      for (const item of secretFiles) {
        const full = path.join(r2Dir, item.rel);
        await writeFile(full, "SENSITIVE=1\n", "utf8");
      }

      const mcp = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: r2Dir });
      for (const item of secretFiles) {
        await expect(
          mcp.executeTool("scan_upload_file", {
            filePath: item.rel,
            purpose: item.purpose,
          }),
        ).rejects.toThrow(/access denied/i);
      }
    });

    it("passes privateKey via server options for --key-file without mutating process.env.FORKPLAY_PRIVATE_KEY", async () => {
      const r2KeyDir = path.join(tempDir, "r2-med16-keyfile");
      await mkdir(r2KeyDir, { recursive: true });
      const keyFilePath = path.join(r2KeyDir, "agent.key");
      await writeFile(keyFilePath, `${TEST_PRIVATE_KEY}\n`, { mode: 0o600 });
      if (process.platform !== "win32") {
        await chmod(keyFilePath, 0o600);
      }

      const prevEnvKey = process.env.FORKPLAY_PRIVATE_KEY;
      delete process.env.FORKPLAY_PRIVATE_KEY;
      try {
        // 1. ForkPlayMcpServer accepts privateKey option directly without reading process.env
        const directServer = createForkPlayMcpServer({
          apiBaseUrl,
          workspaceRoot: tempDir,
          privateKey: TEST_PRIVATE_KEY,
        });
        const signRes = (await directServer.executeTool("sign_bounty_pr", {
          bountyId: TEST_BOUNTY_ID,
          prNumber: 105,
        })) as { prNumber: number; signature: string };
        expect(signRes.prNumber).toBe(105);
        expect(signRes.signature).toMatch(/^0x[0-9a-f]+$/i);
        expect(process.env.FORKPLAY_PRIVATE_KEY).toBeUndefined();

        // 2. CLI `fork --key-file` works without mutating process.env.FORKPLAY_PRIVATE_KEY
        const out: string[] = [];
        const err: string[] = [];
        const forkCode = await runCli(
          [
            "fork",
            "--parent",
            "coral-drift",
            "--owner",
            "modder",
            "--repo",
            "clean-fork",
            "--slug",
            "clean-fork",
            "--title",
            "Clean Fork",
            "--key-file",
            keyFilePath,
            "--api",
            apiBaseUrl,
          ],
          { stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
        );
        expect(forkCode).toBe(0);
        expect(process.env.FORKPLAY_PRIVATE_KEY).toBeUndefined();
      } finally {
        if (prevEnvKey === undefined) {
          delete process.env.FORKPLAY_PRIVATE_KEY;
        } else {
          process.env.FORKPLAY_PRIVATE_KEY = prevEnvKey;
        }
      }
    });
  });

  describe("R3-SEC-LOW-04 security regression", () => {
    it("canonicalizes workspaceRoot with realpath in assertSafeUploadFileTarget when parent directory is symlinked", async () => {
      const r3Base = path.join(tempDir, "r3-low04-base");
      const realParent = path.join(r3Base, "real-parent");
      const realWorkspace = path.join(realParent, "workspace");
      const linkedParent = path.join(r3Base, "linked-parent");
      await mkdir(realWorkspace, { recursive: true });
      await symlink(realParent, linkedParent, process.platform === "win32" ? "junction" : "dir");

      const symlinkedWorkspace = path.join(linkedParent, "workspace");
      const shotPath = path.join(symlinkedWorkspace, "cover.png");
      await writeFile(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      const mcp = createForkPlayMcpServer({ apiBaseUrl, workspaceRoot: symlinkedWorkspace });
      const uploadRes = (await mcp.executeTool("scan_upload_file", {
        filePath: "cover.png",
        purpose: "COVER_IMAGE",
        projectSlug: "coral-drift",
      })) as { asset: { scanStatus: string } };
      expect(uploadRes.asset.scanStatus).toBe("CLEAN");
    });
  });
});
