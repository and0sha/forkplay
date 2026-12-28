#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { lstat, open, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ForkPlayManifestSchema, type BountyStatus, type ForkType } from "@forkplay/shared";
import type { Hex } from "viem";
import { z } from "zod";
import {
  ForkPlayApiClient,
  runLocalWinnowingCheck,
  signAndOptionallySubmitBountyPr,
} from "./client.js";
import { attachMcpStdioTransport, createForkPlayMcpServer, PRIVATE_KEY_REGEX } from "./server.js";

const MAX_SECRET_FILE_BYTES = 8192;
const UuidSchema = z.string().uuid();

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

const BOOLEAN_CLI_FLAGS = new Set(["submit", "ai", "force", "write-manifest", "help", "h"]);

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    if (eqIdx !== -1) {
      const rawKey = token.slice(2, eqIdx);
      const key = rawKey === "h" ? "help" : rawKey;
      const val = token.slice(eqIdx + 1);
      if (BOOLEAN_CLI_FLAGS.has(rawKey)) {
        const lower = val.trim().toLowerCase();
        if (lower === "false" || lower === "0" || lower === "no") {
          flags[key] = false;
        } else {
          flags[key] = true;
        }
      } else {
        flags[key] = val;
      }
      continue;
    }

    const rawKey = token.slice(2);
    const key = rawKey === "h" ? "help" : rawKey;
    if (BOOLEAN_CLI_FLAGS.has(rawKey)) {
      flags[key] = true;
      continue;
    }

    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--") && next !== "-h") {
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

async function readSecretFromFile(filePath: string, label: string): Promise<string> {
  if (!filePath || filePath.includes("\0")) {
    throw new Error(`Invalid ${label} file path.`);
  }
  const resolvedPath = path.resolve(filePath);
  const pathStat = await lstat(resolvedPath);
  if (pathStat.isSymbolicLink()) {
    throw new Error(`Refusing ${label} file "${filePath}": symbolic links are not permitted.`);
  }
  if (!pathStat.isFile()) {
    throw new Error(`Refusing ${label} file "${filePath}": expected a regular file.`);
  }

  const fh = await open(resolvedPath, "r");
  try {
    const info = await fh.stat();
    if (!info.isFile()) {
      throw new Error(`Refusing ${label} file "${filePath}": expected a regular file.`);
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      const octalMode = (info.mode & 0o777).toString(8).padStart(3, "0");
      throw new Error(
        `Refusing ${label} file "${filePath}" with permissions ${octalMode}; file must not be group- or world-readable (expected 0600 or 0400).`,
      );
    }
    if (info.size > MAX_SECRET_FILE_BYTES) {
      throw new Error(
        `Refusing ${label} file "${filePath}": exceeds max secret file size (${MAX_SECRET_FILE_BYTES} bytes).`,
      );
    }
    const raw = (await fh.readFile("utf8")).trim();
    if (!raw) {
      throw new Error(`Refusing ${label} file "${filePath}": file is empty.`);
    }
    return raw;
  } finally {
    await fh.close();
  }
}

function printHelp(io: CliIo): void {
  io.stdout(
    [
      "ForkPlay Agent CLI & MCP Server (@forkplay/mcp)",
      "",
      "Usage:",
      "  forkplay bounties [--project <slug>] [--status OPEN] [--api <url>] [--token-file <path>]",
      "  forkplay context <slug> [--write-manifest] [--out <path>] [--force] [--api <url>] [--token-file <path>]",
      "  forkplay check [dir] [--parent <slug>] [--api <url>] [--token-file <path>]",
      "  forkplay sign-pr --bounty <uuid> --pr <num> [--url <prUrl>] [--submit] [--ai] [--key-file <path>] [--token-file <path>]",
      "  forkplay fork --parent <slug> --owner <ghOwner> --repo <ghRepo> [--manifest forkplay.json] [--bps <num>] [--key-file <path>] [--token-file <path>]",
      "  forkplay mcp [--api <url>] [--key-file <path>] [--token-file <path>]",
      "",
      "Secrets:",
      "  Provide credentials via FORKPLAY_PRIVATE_KEY / FORKPLAY_TOKEN env vars or --key-file / --token-file (never --key or --token).",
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

  if (Object.prototype.hasOwnProperty.call(flags, "key")) {
    io.stderr(
      "Error: --key CLI flag has been removed for secret hygiene. Use FORKPLAY_PRIVATE_KEY env var or --key-file <path>.",
    );
    return 1;
  }
  if (Object.prototype.hasOwnProperty.call(flags, "token")) {
    io.stderr(
      "Error: --token CLI flag has been removed for secret hygiene. Use FORKPLAY_TOKEN env var or --token-file <path>.",
    );
    return 1;
  }

  const apiBaseUrl = getStringFlag(flags, "api");

  const resolvePrivateKey = async (): Promise<Hex | undefined> => {
    let raw: string | undefined;
    if (Object.prototype.hasOwnProperty.call(flags, "key-file")) {
      const keyFile = getStringFlag(flags, "key-file");
      if (!keyFile) {
        throw new Error("--key-file requires a valid file path");
      }
      raw = await readSecretFromFile(keyFile, "private key");
    } else {
      raw = process.env.FORKPLAY_PRIVATE_KEY?.trim() || undefined;
    }
    if (!raw) {
      return undefined;
    }
    if (!PRIVATE_KEY_REGEX.test(raw)) {
      throw new Error(
        "Invalid private key: expected a 0x-prefixed 32-byte hex string in FORKPLAY_PRIVATE_KEY or --key-file.",
      );
    }
    return raw as Hex;
  };

  try {
    let token = process.env.FORKPLAY_TOKEN?.trim() || undefined;
    if (Object.prototype.hasOwnProperty.call(flags, "token-file")) {
      const tokenFile = getStringFlag(flags, "token-file");
      if (!tokenFile) {
        io.stderr("Error: --token-file requires a valid file path");
        return 1;
      }
      token = await readSecretFromFile(tokenFile, "token");
    }
    const client = new ForkPlayApiClient({ apiBaseUrl, token });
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
        const hasOutFlag = Object.prototype.hasOwnProperty.call(flags, "out");
        if (flags["write-manifest"] || hasOutFlag) {
          const explicitOut = getStringFlag(flags, "out");
          if (hasOutFlag && !explicitOut) {
            io.stderr("Error: --out requires a valid file path");
            return 1;
          }
          const rawOut = explicitOut ?? "forkplay.json";
          if (rawOut.includes("\0")) {
            io.stderr("Error: invalid --out file path");
            return 1;
          }
          const outPath = path.resolve(rawOut);
          const validatedManifest = ForkPlayManifestSchema.parse(ctx.forkManifestTemplate);
          try {
            const existingStat = await lstat(outPath);
            if (existingStat.isSymbolicLink()) {
              io.stderr(`Error: refusing to write manifest through symbolic link "${outPath}"`);
              return 1;
            }
          } catch (statErr) {
            if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
              throw statErr;
            }
          }
          try {
            await writeFile(outPath, `${JSON.stringify(validatedManifest, null, 2)}\n`, {
              encoding: "utf8",
              flag: flags.force === true ? "w" : "wx",
            });
          } catch (writeErr) {
            if ((writeErr as NodeJS.ErrnoException)?.code === "EEXIST") {
              io.stderr(`Error: refusing to overwrite existing file "${outPath}" without --force.`);
              return 1;
            }
            throw writeErr;
          }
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
        const prNumber = prRaw && /^[1-9]\d*$/.test(prRaw) ? Number.parseInt(prRaw, 10) : NaN;

        if (!bountyId || !UuidSchema.safeParse(bountyId).success) {
          io.stderr("Error: --bounty <uuid> must be a valid UUID");
          return 1;
        }
        if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
          io.stderr("Error: --pr <number> must be a positive integer");
          return 1;
        }

        const privateKey = await resolvePrivateKey();
        if (!privateKey) {
          io.stderr("Error: FORKPLAY_PRIVATE_KEY env var or --key-file <path> is required");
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

        const keyFromSource = await resolvePrivateKey();
        const prevEnvKey = process.env.FORKPLAY_PRIVATE_KEY;
        if (keyFromSource !== undefined) {
          process.env.FORKPLAY_PRIVATE_KEY = keyFromSource;
        }

        try {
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
          });

          io.stdout(JSON.stringify(res, null, 2));
          return 0;
        } finally {
          if (prevEnvKey === undefined) {
            delete process.env.FORKPLAY_PRIVATE_KEY;
          } else {
            process.env.FORKPLAY_PRIVATE_KEY = prevEnvKey;
          }
        }
      }

      case "mcp": {
        const keyFromSource = await resolvePrivateKey();
        if (keyFromSource !== undefined) {
          process.env.FORKPLAY_PRIVATE_KEY = keyFromSource;
        }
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
