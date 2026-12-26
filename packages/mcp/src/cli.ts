#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { BountyStatus, ForkType } from "@forkplay/shared";
import type { Hex } from "viem";
import {
  ForkPlayApiClient,
  runLocalWinnowingCheck,
  signAndOptionallySubmitBountyPr,
} from "./client.js";
import { attachMcpStdioTransport, createForkPlayMcpServer } from "./server.js";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line: string) => process.stdout.write(`${line}\n`),
  stderr: (line: string) => process.stderr.write(`${line}\n`),
};

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    if (eqIdx !== -1) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      flags[key] = val;
      continue;
    }

    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }

  return { positionals, flags };
}

function getStringFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const val = flags[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function printHelp(io: CliIo): void {
  io.stdout(
    [
      "ForkPlay Agent CLI & MCP Server (@forkplay/mcp)",
      "",
      "Usage:",
      "  forkplay bounties [--project <slug>] [--status OPEN] [--api <url>]",
      "  forkplay context <slug> [--write-manifest] [--out <path>] [--api <url>]",
      "  forkplay check [dir] [--parent <slug>] [--api <url>]",
      "  forkplay sign-pr --bounty <id> --pr <num> [--url <prUrl>] [--submit] [--ai] [--key <hex>]",
      "  forkplay fork --parent <slug> --owner <ghOwner> --repo <ghRepo> [--manifest forkplay.json] [--bps <num>]",
      "  forkplay mcp [--api <url>]",
    ].join("\n"),
  );
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const { positionals, flags } = parseCliArgs(argv);
  const command = positionals[0];

  if (!command || command === "help" || flags.help) {
    printHelp(io);
    return 0;
  }

  const apiBaseUrl = getStringFlag(flags, "api");
  const token = getStringFlag(flags, "token");
  const client = new ForkPlayApiClient({ apiBaseUrl, token });

  try {
    switch (command) {
      case "bounties": {
        const projectSlug = getStringFlag(flags, "project");
        const status = getStringFlag(flags, "status") as BountyStatus | undefined;
        const res = await client.listBounties({ projectSlug, status });
        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }

      case "context": {
        const slug = positionals[1] ?? getStringFlag(flags, "slug");
        if (!slug) {
          io.stderr("Error: missing project <slug> for `forkplay context`");
          return 1;
        }
        const ctx = await client.getProjectContext(slug);
        if (flags["write-manifest"]) {
          const outPath = path.resolve(getStringFlag(flags, "out") ?? "forkplay.json");
          await writeFile(
            outPath,
            `${JSON.stringify(ctx.forkManifestTemplate, null, 2)}\n`,
            "utf8",
          );
          io.stderr(`Wrote fork manifest template to ${outPath}`);
        }
        io.stdout(JSON.stringify(ctx, null, 2));
        return 0;
      }

      case "check": {
        const targetDir = positionals[1] ?? ".";
        const parentSlug = getStringFlag(flags, "parent");
        const outcome = await runLocalWinnowingCheck({
          targetDir,
          parentSlug,
          apiClient: client,
        });

        io.stdout(JSON.stringify(outcome, null, 2));

        if (outcome.manifestError) {
          io.stderr(`Invalid forkplay.json: ${outcome.manifestError}`);
          return 2;
        }
        if (outcome.checkResult.isSuspectedParasite) {
          io.stderr(
            `Provenance check failed: high Winnowing/SimHash similarity to "${outcome.checkResult.highestMatch?.matchedProjectSlug ?? "existing project"}" without an upstream split declaration.`,
          );
          return 3;
        }
        return 0;
      }

      case "sign-pr": {
        const bountyId = getStringFlag(flags, "bounty");
        const prRaw = getStringFlag(flags, "pr");
        const prNumber = prRaw ? Number.parseInt(prRaw, 10) : NaN;
        const privateKey = (getStringFlag(flags, "key") ??
          process.env.FORKPLAY_PRIVATE_KEY?.trim()) as Hex | undefined;

        if (!bountyId || !Number.isFinite(prNumber) || prNumber <= 0) {
          io.stderr("Error: --bounty <uuid> and positive --pr <number> are required");
          return 1;
        }
        if (!privateKey) {
          io.stderr("Error: --key <0x...> or FORKPLAY_PRIVATE_KEY env var is required");
          return 1;
        }

        const result = await signAndOptionallySubmitBountyPr({
          bountyId,
          prNumber,
          privateKey,
          prUrl: getStringFlag(flags, "url"),
          aiAgentAssisted: Boolean(flags.ai),
          submit: Boolean(flags.submit),
          apiClient: client,
        });

        io.stdout(JSON.stringify(result, null, 2));
        return 0;
      }

      case "fork": {
        const parentSlug = getStringFlag(flags, "parent");
        const githubOwner = getStringFlag(flags, "owner");
        const githubRepo = getStringFlag(flags, "repo");
        if (!parentSlug || !githubOwner || !githubRepo) {
          io.stderr("Error: --parent <slug>, --owner <ghOwner>, and --repo <ghRepo> are required");
          return 1;
        }

        const server = createForkPlayMcpServer({ apiBaseUrl, token });
        const bpsRaw = getStringFlag(flags, "bps");
        const upstreamBps = bpsRaw ? Number.parseInt(bpsRaw, 10) : undefined;
        const forkType = getStringFlag(flags, "type") as ForkType | undefined;

        const res = await server.executeTool("register_fork", {
          parentSlug,
          manifestPath: getStringFlag(flags, "manifest"),
          targetDir: getStringFlag(flags, "dir"),
          slug: getStringFlag(flags, "slug"),
          title: getStringFlag(flags, "title"),
          description: getStringFlag(flags, "description"),
          engine: getStringFlag(flags, "engine"),
          language: getStringFlag(flags, "language"),
          githubOwner,
          githubRepo,
          forkType,
          upstreamBps,
          privateKey: getStringFlag(flags, "key"),
        });

        io.stdout(JSON.stringify(res, null, 2));
        return 0;
      }

      case "mcp": {
        const server = createForkPlayMcpServer({ apiBaseUrl, token });
        attachMcpStdioTransport(server, process.stdin, process.stdout);
        return 0;
      }

      default:
        io.stderr(`Unknown command: ${command}`);
        printHelp(io);
        return 1;
    }
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function resolveScriptPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(resolveScriptPath(process.argv[1])).href;

if (isMainModule) {
  const exitCode = await runCli(process.argv.slice(2));
  if (process.argv[2] !== "mcp" && exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
