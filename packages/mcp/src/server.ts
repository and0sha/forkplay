import { lstat } from "node:fs/promises";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import {
  BountyStatusSchema,
  CoAuthorSplitsSchema,
  ForkPlayManifestSchema,
  ForkTypeSchema,
  GitHubIdentifierSchema,
  SafeHttpUrlSchema,
  SlugSchema,
  UploadPurposeSchema,
  type ForkPlayManifest,
} from "@forkplay/shared";
import type { Hex } from "viem";
import {
  collectLocalSourceFiles,
  DEFAULT_API_BASE_URL,
  ForkPlayApiClient,
  readLocalManifest,
  resolveSafeWorkspacePath,
  runLocalWinnowingCheck,
  signAndOptionallySubmitBountyPr,
  validateApiBaseUrl,
} from "./client.js";

export const PRIVATE_KEY_REGEX = /^0x[0-9a-fA-F]{64}$/;
export const MAX_JSONRPC_LINE_BYTES = 1 * 1024 * 1024;
export const MAX_STDIO_CONCURRENCY = 8;
const MAX_STDIO_PENDING_LINES = 64;

function getValidatedEnvPrivateKey(required: true): Hex;
function getValidatedEnvPrivateKey(required: false): Hex | undefined;
function getValidatedEnvPrivateKey(required: boolean): Hex | undefined {
  const raw = process.env.FORKPLAY_PRIVATE_KEY?.trim();
  if (!raw) {
    if (required) {
      throw new Error("FORKPLAY_PRIVATE_KEY environment variable is required for signing.");
    }
    return undefined;
  }
  if (!PRIVATE_KEY_REGEX.test(raw)) {
    throw new Error(
      "Invalid FORKPLAY_PRIVATE_KEY: expected a 0x-prefixed 32-byte hex private key.",
    );
  }
  return raw as Hex;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "list_bounties",
    description:
      "List open or filtered ForkPlay issue-to-PR bounties across games or for a specific project slug.",
    inputSchema: {
      type: "object",
      properties: {
        projectSlug: { type: "string", description: "Optional project slug filter" },
        status: {
          type: "string",
          enum: ["OPEN", "PENDING_SETTLEMENT", "CLAIMED", "REFUNDABLE", "CANCELLED", "EXPIRED"],
          description: "Optional bounty status filter",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_project_context",
    description:
      "Fetch the AI agent context pack, forkplay.json manifest, modding hooks, build/test commands, and open bounties for a ForkPlay project.",
    inputSchema: {
      type: "object",
      required: ["slug"],
      properties: {
        slug: { type: "string", description: "Project slug (e.g. coral-drift)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "check_provenance_winnowing",
    description:
      "Run the local Winnowing/SimHash provenance detector and forkplay.json validator on a workspace directory before fork registration.",
    inputSchema: {
      type: "object",
      required: ["targetDir"],
      properties: {
        targetDir: { type: "string", description: "Local directory containing source files" },
        parentSlug: {
          type: "string",
          description: "Declared upstream parent project slug (if creating a fork)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sign_bounty_pr",
    description:
      "Sign an EIP-191 ForkPlay bounty PR claim message using FORKPLAY_PRIVATE_KEY and optionally authenticate via SIWE and submit it to POST /api/bounties/:id/submissions.",
    inputSchema: {
      type: "object",
      required: ["bountyId", "prNumber"],
      properties: {
        bountyId: { type: "string", format: "uuid", description: "Bounty UUID" },
        prNumber: { type: "integer", minimum: 1, description: "GitHub Pull Request number" },
        prUrl: { type: "string", description: "Pull request URL (required when submit=true)" },
        aiAgentAssisted: { type: "boolean", default: true },
        coAuthorsJson: { type: "array", description: "Optional co-author wallet split entries" },
        submit: {
          type: "boolean",
          default: false,
          description: "When true, authenticates via SIWE and submits the PR claim to ForkPlay API",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "register_fork",
    description:
      "Validate forkplay.json, verify parent minUpstreamBps compliance, authenticate via SIWE (using FORKPLAY_PRIVATE_KEY when set), and register a derivative fork via POST /api/projects/:parentSlug/forks.",
    inputSchema: {
      type: "object",
      required: ["parentSlug", "githubOwner", "githubRepo"],
      properties: {
        parentSlug: { type: "string", description: "Upstream parent project slug" },
        manifestPath: { type: "string", description: "Optional path to forkplay.json" },
        targetDir: {
          type: "string",
          description: "Optional local directory to read forkplay.json & source files",
        },
        slug: { type: "string", description: "New fork slug" },
        title: { type: "string", description: "New fork title" },
        description: { type: "string", description: "New fork description (min 10 chars)" },
        engine: { type: "string" },
        language: { type: "string" },
        githubOwner: { type: "string" },
        githubRepo: { type: "string" },
        forkType: {
          type: "string",
          enum: ["MOD", "PLUGIN", "TOTAL_CONVERSION", "FORK"],
          default: "MOD",
        },
        upstreamBps: { type: "integer", minimum: 0, maximum: 5000 },
        defaultMinUpstreamBps: { type: "integer", minimum: 0, maximum: 5000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "scan_upload_file",
    description:
      "Compute SHA-256 and upload a build, sandbox bundle, cover image, or screenshot to ForkPlay AV-scanned storage via POST /api/uploads/direct.",
    inputSchema: {
      type: "object",
      required: ["filePath", "purpose"],
      properties: {
        filePath: { type: "string", description: "Local file path to upload" },
        purpose: {
          type: "string",
          enum: [
            "BUILD_BINARY",
            "SANDBOX_BUNDLE",
            "COVER_IMAGE",
            "MEDIA_SCREENSHOT",
            "MEDIA_VIDEO",
            "SOURCE_ARCHIVE",
          ],
        },
        projectSlug: { type: "string", description: "Optional associated project slug" },
      },
      additionalProperties: false,
    },
  },
];

const ListBountiesArgsSchema = z
  .object({
    projectSlug: SlugSchema.optional(),
    status: BountyStatusSchema.optional(),
  })
  .strict();

const GetProjectContextArgsSchema = z
  .object({
    slug: SlugSchema,
  })
  .strict();

const CheckProvenanceArgsSchema = z
  .object({
    targetDir: z.string().min(1),
    parentSlug: SlugSchema.optional(),
  })
  .strict();

const SignBountyPrArgsSchema = z
  .object({
    bountyId: z.string().uuid(),
    prNumber: z.coerce.number().int().positive(),
    prUrl: SafeHttpUrlSchema.optional(),
    aiAgentAssisted: z.boolean().optional().default(true),
    coAuthorsJson: CoAuthorSplitsSchema.optional().default([]),
    submit: z.boolean().optional().default(false),
  })
  .strict();

const RegisterForkArgsSchema = z
  .object({
    parentSlug: SlugSchema,
    manifestPath: z.string().min(1).optional(),
    targetDir: z.string().min(1).optional(),
    slug: SlugSchema.optional(),
    title: z.string().min(2).max(160).optional(),
    description: z.string().min(10).max(10_000).optional(),
    engine: z.string().min(1).max(80).optional(),
    language: z.string().min(1).max(80).optional(),
    githubOwner: GitHubIdentifierSchema,
    githubRepo: GitHubIdentifierSchema,
    forkType: ForkTypeSchema.optional(),
    upstreamBps: z.coerce.number().int().min(0).max(5000).optional(),
    defaultMinUpstreamBps: z.coerce.number().int().min(0).max(5000).optional(),
  })
  .strict();

const ScanUploadFileArgsSchema = z
  .object({
    filePath: z.string().min(1),
    purpose: UploadPurposeSchema,
    projectSlug: SlugSchema.optional(),
  })
  .strict();

export interface ForkPlayMcpServerOptions {
  apiBaseUrl?: string;
  token?: string;
  privateKey?: Hex;
  fetchFn?: typeof fetch;
  workspaceRoot?: string;
}

export class ForkPlayMcpServer {
  private readonly defaultApiBaseUrl: string;
  private readonly defaultToken?: string;
  private readonly defaultPrivateKey?: Hex;
  private readonly fetchFn?: typeof fetch;
  private readonly workspaceRoot: string;

  constructor(options: ForkPlayMcpServerOptions = {}) {
    const rawBase =
      options.apiBaseUrl?.trim() || process.env.FORKPLAY_API_URL?.trim() || DEFAULT_API_BASE_URL;
    this.defaultApiBaseUrl = validateApiBaseUrl(rawBase);
    this.defaultToken = options.token;
    if (options.privateKey !== undefined) {
      const trimmedKey = options.privateKey.trim();
      if (!PRIVATE_KEY_REGEX.test(trimmedKey)) {
        throw new Error(
          "Invalid privateKey option: expected a 0x-prefixed 32-byte hex private key.",
        );
      }
      this.defaultPrivateKey = trimmedKey as Hex;
    }
    this.fetchFn = options.fetchFn;
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
  }

  private getPrivateKey(required: true): Hex;
  private getPrivateKey(required: false): Hex | undefined;
  private getPrivateKey(required: boolean): Hex | undefined {
    if (this.defaultPrivateKey !== undefined) {
      return this.defaultPrivateKey;
    }
    if (required) {
      return getValidatedEnvPrivateKey(true);
    }
    return getValidatedEnvPrivateKey(false);
  }

  private getClient(): ForkPlayApiClient {
    return new ForkPlayApiClient({
      apiBaseUrl: this.defaultApiBaseUrl,
      token: this.defaultToken,
      fetchFn: this.fetchFn,
    });
  }

  async executeTool(name: string, rawArgs: unknown): Promise<unknown> {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

    switch (name) {
      case "list_bounties": {
        const parsed = ListBountiesArgsSchema.parse(args);
        const client = this.getClient();
        return client.listBounties({
          projectSlug: parsed.projectSlug,
          status: parsed.status,
        });
      }

      case "get_project_context": {
        const parsed = GetProjectContextArgsSchema.parse(args);
        const client = this.getClient();
        return client.getProjectContext(parsed.slug);
      }

      case "check_provenance_winnowing": {
        const parsed = CheckProvenanceArgsSchema.parse(args);
        const client = this.getClient();
        return runLocalWinnowingCheck({
          targetDir: parsed.targetDir,
          parentSlug: parsed.parentSlug,
          apiClient: client,
          workspaceRoot: this.workspaceRoot,
        });
      }

      case "sign_bounty_pr": {
        const parsed = SignBountyPrArgsSchema.parse(args);
        const privateKey = this.getPrivateKey(true);
        const client = this.getClient();
        return signAndOptionallySubmitBountyPr({
          bountyId: parsed.bountyId,
          prNumber: parsed.prNumber,
          privateKey,
          prUrl: parsed.prUrl,
          aiAgentAssisted: parsed.aiAgentAssisted,
          coAuthorsJson: parsed.coAuthorsJson,
          submit: parsed.submit,
          apiClient: client,
        });
      }

      case "register_fork": {
        const parsed = RegisterForkArgsSchema.parse(args);
        const privateKey = this.getPrivateKey(false);
        const client = this.getClient();
        const parentContext = await client.getProjectContext(parsed.parentSlug);
        const parentMinBps = parentContext.project.defaultMinUpstreamBps;

        let manifest: ForkPlayManifest | null = null;
        if (parsed.manifestPath) {
          manifest = await readLocalManifest(parsed.manifestPath, {
            workspaceRoot: this.workspaceRoot,
          });
        } else if (parsed.targetDir) {
          const safeTargetDir = await resolveSafeWorkspacePath(
            parsed.targetDir,
            this.workspaceRoot,
            { expectedType: "dir" },
          );
          const candidateManifestPath = path.join(safeTargetDir, "forkplay.json");
          let hasManifest = false;
          try {
            const manifestStat = await lstat(candidateManifestPath);
            if (manifestStat.isSymbolicLink()) {
              throw new Error(
                `Access denied: symbolic links are not permitted ("${candidateManifestPath}").`,
              );
            }
            hasManifest = manifestStat.isFile();
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
              throw err;
            }
          }
          if (hasManifest) {
            manifest = await readLocalManifest(candidateManifestPath, {
              workspaceRoot: this.workspaceRoot,
            });
          }
        }

        const forkSlug = parsed.slug ?? manifest?.slug;
        const forkTitle = parsed.title ?? manifest?.title;
        if (!forkSlug || !forkTitle) {
          throw new Error(
            "Both slug and title are required (via arguments or forkplay.json manifest).",
          );
        }

        const upstreamBps =
          parsed.upstreamBps ?? manifest?.upstream?.splitBps ?? Math.max(parentMinBps, 1500);
        if (upstreamBps < parentMinBps) {
          throw new Error(
            `upstreamBps (${upstreamBps}) is below parent "${parsed.parentSlug}" minimum (${parentMinBps}).`,
          );
        }

        const defaultMinUpstreamBps = Math.max(
          parentMinBps,
          parsed.defaultMinUpstreamBps ?? manifest?.minUpstreamBps ?? parentMinBps,
        );
        const forkType = parsed.forkType ?? manifest?.upstream?.forkType ?? "MOD";
        const engine = parsed.engine ?? manifest?.engine ?? parentContext.project.engine;
        const language = parsed.language ?? manifest?.language ?? parentContext.project.language;
        const description =
          parsed.description ??
          manifest?.agentContext.architectureNotes ??
          `Fork of ${parentContext.project.title} (${parsed.parentSlug})`;

        const validatedManifest = ForkPlayManifestSchema.parse({
          schemaVersion: "1.0",
          slug: forkSlug,
          title: forkTitle,
          engine,
          language,
          buildFromScratch: false,
          license: manifest?.license ?? parentContext.forkplayJson.license ?? "ForkPlay-RS-1.0",
          minUpstreamBps: defaultMinUpstreamBps,
          upstream: {
            parentSlug: parsed.parentSlug,
            parentGithub: `${parentContext.project.githubOwner}/${parentContext.project.githubRepo}`,
            forkType,
            splitBps: upstreamBps,
          },
          agentContext: manifest?.agentContext ?? parentContext.forkManifestTemplate.agentContext,
        });

        if (privateKey) {
          await client.authenticateWithPrivateKey(privateKey);
        }

        const files = parsed.targetDir
          ? await collectLocalSourceFiles(parsed.targetDir, { workspaceRoot: this.workspaceRoot })
          : undefined;

        return client.registerFork(parsed.parentSlug, {
          slug: forkSlug,
          title: forkTitle,
          description,
          engine,
          language,
          githubOwner: parsed.githubOwner,
          githubRepo: parsed.githubRepo,
          defaultBranch: "main",
          forkType,
          upstreamBps,
          defaultMinUpstreamBps,
          forkplayJson: validatedManifest,
          ...(files && files.length > 0 ? { files } : {}),
        });
      }

      case "scan_upload_file": {
        const parsed = ScanUploadFileArgsSchema.parse(args);
        const privateKey = this.getPrivateKey(false);
        const client = this.getClient();
        if (privateKey) {
          await client.authenticateWithPrivateKey(privateKey);
        }
        return client.uploadFileDirect({
          filePath: parsed.filePath,
          purpose: parsed.purpose,
          projectSlug: parsed.projectSlug,
          workspaceRoot: this.workspaceRoot,
        });
      }

      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }

  async handleJsonRpcMessage(rawMsg: unknown): Promise<JsonRpcResponse | null> {
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Invalid Request: expected JSON-RPC object",
        },
      };
    }

    const record = rawMsg as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(record, "id") && record.id !== undefined;
    const rawId = record.id;
    if (hasId && typeof rawId !== "string" && typeof rawId !== "number" && rawId !== null) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Invalid Request: invalid id type",
        },
      };
    }
    const id: string | number | null =
      typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;
    const isNotification = !hasId;

    if (
      (record.jsonrpc !== undefined && record.jsonrpc !== "2.0") ||
      typeof record.method !== "string" ||
      record.method.length === 0
    ) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32600,
          message: "Invalid Request: missing or invalid method",
        },
      };
    }

    const msg: JsonRpcRequest = {
      jsonrpc: "2.0",
      ...(hasId ? { id } : {}),
      method: record.method,
      ...(record.params && typeof record.params === "object" && !Array.isArray(record.params)
        ? { params: record.params as Record<string, unknown> }
        : {}),
    };

    if (msg.method === "notifications/initialized" || msg.method === "initialized") {
      return null;
    }

    if (msg.method === "ping") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }

    if (msg.method === "initialize") {
      if (isNotification) {
        return null;
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "@forkplay/mcp",
            version: "1.0.0",
          },
        },
      };
    }

    if (msg.method === "tools/list") {
      if (isNotification) {
        return null;
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: MCP_TOOLS,
        },
      };
    }

    if (msg.method === "tools/call") {
      const params = msg.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      if (!toolName) {
        if (isNotification) {
          return null;
        }
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: "Missing tool name in tools/call params",
          },
        };
      }

      try {
        const result = await this.executeTool(toolName, params.arguments);
        if (isNotification) {
          return null;
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(result, null, 2),
              },
            ],
            structuredContent: result,
          },
        };
      } catch (err) {
        if (isNotification) {
          return null;
        }
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: message,
              },
            ],
          },
        };
      }
    }

    if (isNotification) {
      return null;
    }

    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${msg.method}`,
      },
    };
  }
}

export function createForkPlayMcpServer(options: ForkPlayMcpServerOptions = {}): ForkPlayMcpServer {
  return new ForkPlayMcpServer(options);
}

export function attachMcpStdioTransport(
  server: ForkPlayMcpServer,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): { close: () => void } {
  let bufferChunks: Buffer[] = [];
  let bufferedLength = 0;
  let discardingOversizedLine = false;
  let inFlight = 0;
  const pendingLines: string[] = [];
  let closed = false;

  const writeError = (code: number, message: string, id: string | number | null = null) => {
    if (closed) return;
    const errResp: JsonRpcResponse = {
      jsonrpc: "2.0",
      id,
      error: { code, message },
    };
    output.write(`${JSON.stringify(errResp)}\n`);
  };

  const dispatchLine = (trimmed: string) => {
    if (closed) return;
    inFlight += 1;

    void (async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeError(-32700, "Parse error: invalid JSON");
        return;
      }

      const isNotificationPayload =
        Boolean(parsed) &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (!Object.prototype.hasOwnProperty.call(parsed, "id") ||
          (parsed as Record<string, unknown>).id === undefined) &&
        typeof (parsed as Record<string, unknown>).method === "string" &&
        ((parsed as Record<string, unknown>).method as string).length > 0;

      try {
        const response = await server.handleJsonRpcMessage(parsed);
        if (response && !closed) {
          output.write(`${JSON.stringify(response)}\n`);
        }
      } catch (err) {
        if (!isNotificationPayload) {
          writeError(-32603, err instanceof Error ? err.message : "Internal error");
        }
      }
    })().finally(() => {
      inFlight -= 1;
      if (closed) return;
      while (pendingLines.length > 0 && inFlight < MAX_STDIO_CONCURRENCY) {
        const nextLine = pendingLines.shift()!;
        dispatchLine(nextLine);
      }
      if (pendingLines.length < MAX_STDIO_PENDING_LINES) {
        input.resume();
      }
    });
  };

  const enqueueLine = (trimmed: string) => {
    if (!trimmed || closed) return;
    if (inFlight < MAX_STDIO_CONCURRENCY) {
      dispatchLine(trimmed);
      return;
    }
    if (pendingLines.length < MAX_STDIO_PENDING_LINES) {
      pendingLines.push(trimmed);
      if (pendingLines.length >= MAX_STDIO_PENDING_LINES) {
        input.pause();
      }
      return;
    }
    // Queue full: only reply if not a notification
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (!Object.prototype.hasOwnProperty.call(parsed, "id") ||
          (parsed as Record<string, unknown>).id === undefined)
      ) {
        return;
      }
      const rawId =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).id
          : null;
      const id =
        typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;
      writeError(-32000, "Server busy: concurrency limit exceeded", id);
    } catch {
      writeError(-32000, "Server busy: concurrency limit exceeded");
    }
  };

  const onData = (rawChunk: Buffer | string) => {
    if (closed) return;
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
    let offset = 0;

    while (offset < chunk.byteLength && !closed) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      if (discardingOversizedLine) {
        if (nlIdx === -1) {
          return;
        }
        discardingOversizedLine = false;
        bufferChunks = [];
        bufferedLength = 0;
        offset = nlIdx + 1;
        writeError(
          -32600,
          `Invalid Request: JSON-RPC line exceeds ${MAX_JSONRPC_LINE_BYTES} byte limit`,
        );
        continue;
      }

      if (nlIdx === -1) {
        const rem = chunk.subarray(offset);
        if (bufferedLength + rem.byteLength > MAX_JSONRPC_LINE_BYTES) {
          bufferChunks = [];
          bufferedLength = 0;
          discardingOversizedLine = true;
          return;
        }
        if (rem.byteLength > 0) {
          bufferChunks.push(Buffer.from(rem));
          bufferedLength += rem.byteLength;
        }
        return;
      }

      const segment = chunk.subarray(offset, nlIdx);
      offset = nlIdx + 1;
      const totalBytes = bufferedLength + segment.byteLength;
      if (totalBytes > MAX_JSONRPC_LINE_BYTES) {
        bufferChunks = [];
        bufferedLength = 0;
        writeError(
          -32600,
          `Invalid Request: JSON-RPC line exceeds ${MAX_JSONRPC_LINE_BYTES} byte limit`,
        );
        continue;
      }

      const lineBuf =
        bufferChunks.length === 0 ? segment : Buffer.concat([...bufferChunks, segment], totalBytes);
      bufferChunks = [];
      bufferedLength = 0;

      const trimmed = lineBuf.toString("utf8").trim();
      if (trimmed) {
        enqueueLine(trimmed);
      }
    }
  };

  const onEnd = () => {
    if (closed) return;
    if (discardingOversizedLine) {
      discardingOversizedLine = false;
      bufferChunks = [];
      bufferedLength = 0;
      writeError(
        -32600,
        `Invalid Request: JSON-RPC line exceeds ${MAX_JSONRPC_LINE_BYTES} byte limit`,
      );
      return;
    }
    if (bufferedLength > 0) {
      const remaining = Buffer.concat(bufferChunks, bufferedLength).toString("utf8").trim();
      bufferChunks = [];
      bufferedLength = 0;
      if (remaining) {
        enqueueLine(remaining);
      }
    }
  };

  input.on("data", onData);
  input.on("end", onEnd);

  return {
    close: () => {
      closed = true;
      input.off("data", onData);
      input.off("end", onEnd);
      pendingLines.length = 0;
      bufferChunks = [];
      bufferedLength = 0;
    },
  };
}
