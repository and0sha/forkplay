import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");
const routesManifestPath = path.join(rootDir, "apps", "web", ".next", "routes-manifest.json");
const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

const sandboxPublicUrl =
  process.env.SANDBOX_PUBLIC_URL?.trim() ||
  process.env.NEXT_PUBLIC_SANDBOX_URL?.trim() ||
  "http://127.0.0.1:3001";
const apiPublicUrl =
  process.env.API_PUBLIC_URL?.trim() ||
  process.env.NEXT_PUBLIC_API_URL?.trim() ||
  "http://localhost:3001";
const apiInternalUrl = process.env.API_INTERNAL_URL?.trim() || "http://127.0.0.1:3001";
const rpcUrl =
  process.env.E2E_RPC_URL?.trim() ||
  process.env.NEXT_PUBLIC_RPC_URL?.trim() ||
  process.env.RPC_URL?.trim() ||
  "http://127.0.0.1:8545";

const childEnv = {
  ...process.env,
  SANDBOX_PUBLIC_URL: sandboxPublicUrl,
  NEXT_PUBLIC_SANDBOX_URL: process.env.NEXT_PUBLIC_SANDBOX_URL?.trim() || sandboxPublicUrl,
  API_PUBLIC_URL: apiPublicUrl,
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL?.trim() || apiPublicUrl,
  API_INTERNAL_URL: apiInternalUrl,
  RPC_URL: rpcUrl,
  NEXT_PUBLIC_RPC_URL: process.env.NEXT_PUBLIC_RPC_URL?.trim() || rpcUrl,
};

function toOrigin(raw) {
  try {
    return new URL(raw).origin;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function hasCompatibleBuild() {
  if (!existsSync(routesManifestPath)) {
    return false;
  }

  try {
    const manifest = JSON.parse(readFileSync(routesManifestPath, "utf8"));
    const sandboxOrigin = toOrigin(sandboxPublicUrl);
    const rpcOrigin = toOrigin(rpcUrl);

    const headerGroups = Array.isArray(manifest.headers) ? manifest.headers : [];
    const cspValues = headerGroups.flatMap((group) =>
      Array.isArray(group.headers)
        ? group.headers
            .filter((h) => String(h.key).toLowerCase() === "content-security-policy")
            .map((h) => String(h.value || ""))
        : [],
    );

    const hasCspOrigins = cspValues.some(
      (csp) => csp.includes(sandboxOrigin) && csp.includes(rpcOrigin),
    );
    if (!hasCspOrigins) {
      return false;
    }

    const redirects = Array.isArray(manifest.redirects) ? manifest.redirects : [];
    const hasSandboxRedirect = redirects.some(
      (r) =>
        r.source === "/api/sandbox/:path*" &&
        typeof r.destination === "string" &&
        r.destination.startsWith(sandboxOrigin),
    );
    if (!hasSandboxRedirect) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

if (!hasCompatibleBuild()) {
  console.log(
    `[e2e start-web] Rebuilding @forkplay/web with E2E origins (sandbox=${sandboxPublicUrl}, rpc=${rpcUrl})...`,
  );
  const buildResult = spawnSync(pnpmCmd, ["--filter", "@forkplay/web", "build"], {
    cwd: rootDir,
    env: childEnv,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (buildResult.status !== 0) {
    process.exit(buildResult.status ?? 1);
  }
}

const server = spawn(pnpmCmd, ["--filter", "@forkplay/web", "start"], {
  cwd: rootDir,
  env: childEnv,
  stdio: "inherit",
  shell: process.platform === "win32",
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!server.killed) {
      server.kill(sig);
    }
  });
}

server.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
