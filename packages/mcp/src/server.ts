import { lstat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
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

const PRIVATE_KEY_REGEX = /^0x[a-fA-F0-9]{64}$/;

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
      "Sign an EIP-191 ForkPlay bounty PR claim message and optionally authenticate via SIWE and submit it to POST /api/bounties/:id/submissions.",
    inputSchema: {
      type: "object",
      required: ["bountyId", "prNumber", "privateKey"],
      properties: {
        bountyId: { type: "string", description: "Bounty UUID" },
        prNumber: { type: "integer", minimum: 1, description: "GitHub Pull Request number" },
        privateKey: { type: "string", description: "0x-prefixed 32-byte hex signing key" },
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
      "Validate forkplay.json, verify parent minUpstreamBps compliance, authenticate via SIWE, and register a derivative fork via POST /api/projects/:parentSlug/forks.",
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
        privateKey: {
          type: "string",
          description: "Optional 0x-prefixed hex key (falls back to FORKPLAY_PRIVATE_KEY)",
        },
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
        privateKey: {
          type: "string",
          description: "Optional 0x-prefixed hex key for SIWE authentication",
        },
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
    privateKey: z.string().regex(PRIVATE_KEY_REGEX, "Invalid 0x-prefixed 32-byte private key"),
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
    privateKey: z
      .string()
      .regex(PRIVATE_KEY_REGEX, "Invalid 0x-prefixed 32-byte private key")
      .optional(),
  })
  .strict();

const ScanUploadFileArgsSchema = z
  .object({
    filePath: z.string().min(1),
    purpose: UploadPurposeSchema,
    projectSlug: SlugSchema.optional(),
    privateKey: z
      .string()
      .regex(PRIVATE_KEY_REGEX, "Invalid 0x-prefixed 32-byte private key")
      .optional(),
  })
  .strict();

export interface ForkPlayMcpServerOptions {
  apiBaseUrl?: string;
  token?: string;
  fetchFn?: typeof fetch;
  workspaceRoot?: string;
}

export class ForkPlayMcpServer {
  private readonly defaultApiBaseUrl: string;
  private readonly defaultToken?: string;
  private readonly fetchFn?: typeof fetch;
  private readonly workspaceRoot: string;

  constructor(options: ForkPlayMcpServerOptions = {}) {
    const rawBase =
      options.apiBaseUrl?.trim() || process.env.FORKPLAY_API_URL?.trim() || DEFAULT_API_BASE_URL;
    this.defaultApiBaseUrl = validateApiBaseUrl(rawBase);
    this.defaultToken = options.token;
    this.fetchFn = options.fetchFn;
    this.workspaceRoot = path.resolve(options.workspaceRoot ?? process.cwd());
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
        const client = this.getClient();
        return signAndOptionallySubmitBountyPr({
          bountyId: parsed.bountyId,
          prNumber: parsed.prNumber,
          privateKey: parsed.privateKey as Hex,
          prUrl: parsed.prUrl,
          aiAgentAssisted: parsed.aiAgentAssisted,
          coAuthorsJson: parsed.coAuthorsJson,
          submit: parsed.submit,
          apiClient: client,
        });
      }

      case "register_fork": {
        const parsed = RegisterForkArgsSchema.parse(args);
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

        const privateKey = (parsed.privateKey ?? process.env.FORKPLAY_PRIVATE_KEY?.trim()) as
          Hex | undefined;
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
        const client = this.getClient();
        const privateKey = (parsed.privateKey ?? process.env.FORKPLAY_PRIVATE_KEY?.trim()) as
          Hex | undefined;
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
    const rawId = record.id;
    const id: string | number | null =
      typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;
    const isNotification = rawId === undefined;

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
      ...(rawId !== undefined ? { id } : {}),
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
  const rl = createInterface({
    input,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    void (async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: "Parse error: invalid JSON",
          },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
        return;
      }

      try {
        const response = await server.handleJsonRpcMessage(parsed);
        if (response) {
          output.write(`${JSON.stringify(response)}\n`);
        }
      } catch (err) {
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal error",
          },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
      }
    })();
  });

  return {
    close: () => rl.close(),
  };
}
