import { createHmac, timingSafeEqual } from "node:crypto";
import { Octokit } from "octokit";
import type { CiStatus } from "@forkplay/shared";
import type { SourceFileInput } from "./detector.js";

const CODE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".rs",
  ".cpp",
  ".cc",
  ".cxx",
  ".c",
  ".h",
  ".hpp",
  ".gd",
  ".cs",
  ".py",
  ".go",
  ".lua",
  ".glsl",
  ".wgsl",
  ".sol",
]);

const IGNORED_PATH_SEGMENTS = ["node_modules/", "dist/", "build/", "target/", ".git/", "vendor/"];

function isCodeSourcePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (IGNORED_PATH_SEGMENTS.some((seg) => lower.includes(seg))) {
    return false;
  }
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx === -1) return false;
  return CODE_FILE_EXTENSIONS.has(lower.slice(dotIdx));
}

/**
 * Signs a GitHub webhook payload with HMAC-SHA256 (`sha256=<hex>`).
 */
export function signGithubPayload(
  payload: Buffer | string | Record<string, unknown>,
  secret: string,
): string {
  const body =
    typeof payload === "string" || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload);
  const digest = createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${digest}`;
}

/**
 * Verifies a GitHub `X-Hub-Signature-256` header using constant-time comparison.
 */
export function verifyGithubSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) {
    return false;
  }

  const trimmed = signatureHeader.trim();
  if (!trimmed.startsWith("sha256=")) {
    return false;
  }

  const providedHex = trimmed.slice("sha256=".length);
  if (!/^[a-fA-F0-9]{64}$/.test(providedHex)) {
    return false;
  }

  const expectedDigest = createHmac("sha256", secret).update(rawBody).digest();
  const providedDigest = Buffer.from(providedHex, "hex");

  if (expectedDigest.length !== providedDigest.length) {
    return false;
  }

  return timingSafeEqual(expectedDigest, providedDigest);
}

export interface RepoLineageInfo {
  owner: string;
  repo: string;
  repoId: string | null;
  defaultBranch: string;
  isFork: boolean;
  parent: { owner: string; repo: string } | null;
  source: { owner: string; repo: string } | null;
  sourceMode: "live" | "offline";
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  state: string;
  merged: boolean;
  mergeCommitSha: string | null;
  headSha: string | null;
  authorLogin: string | null;
  htmlUrl: string;
  ciStatus: CiStatus;
  sourceMode: "live" | "offline";
}

export interface CollaboratorActionResult {
  ok: boolean;
  changed: boolean;
  status: string;
  sourceMode: "live" | "offline";
}

export interface CollaboratorPermissionResult {
  permission: "admin" | "maintain" | "write" | "triage" | "read" | "none";
  canMerge: boolean;
  sourceMode: "live" | "offline";
}

export interface BranchProtectionOrVisibilityOptions {
  branch?: string;
  private?: boolean;
  isPrivate?: boolean;
  protect?: boolean;
  enforceAdmins?: boolean;
  requiredApprovingReviewCount?: number;
}

export interface BranchProtectionOrVisibilityResult {
  ok: boolean;
  updated: boolean;
  branch: string;
  private?: boolean;
  protect?: boolean;
  sourceMode: "live" | "offline";
}

export interface FetchSourceSnapshotOptions {
  ref?: string;
  maxFiles?: number;
  maxFileBytes?: number;
  minFileBytes?: number;
  maxFilesPerDir?: number;
  concurrency?: number;
}

export interface OctokitClientOptions {
  token?: string;
  octokit?: Octokit;
}

/**
 * GitHub API wrapper backed by `octokit` when `token` is provided,
 * with clean offline/fixture-safe fallbacks when running without credentials.
 */
export class OctokitClient {
  private readonly octokit: Octokit | null;

  constructor(options: OctokitClientOptions = {}) {
    if (options.octokit) {
      this.octokit = options.octokit;
    } else if (options.token && options.token.trim().length > 0) {
      this.octokit = new Octokit({ auth: options.token.trim() });
    } else {
      this.octokit = null;
    }
  }

  get isLive(): boolean {
    return this.octokit !== null;
  }

  async getRepoNumericId(owner: string, repo: string): Promise<string | null> {
    if (!this.octokit) {
      return null;
    }

    try {
      const { data } = await this.octokit.rest.repos.get({ owner, repo });
      return data?.id !== undefined ? String(data.id) : null;
    } catch {
      return null;
    }
  }

  async verifyUserRepoAdmin(
    owner: string,
    repo: string,
    userOauthToken: string,
    octokitOverride?: Octokit,
    expectedGithubId?: string | null,
  ): Promise<boolean> {
    const trimmedToken = userOauthToken.trim();
    if (!trimmedToken && !octokitOverride) {
      return false;
    }

    const userClient = octokitOverride ?? new Octokit({ auth: trimmedToken });
    try {
      if (expectedGithubId) {
        const usersApi = userClient.rest?.users as
          { getAuthenticated?: () => Promise<{ data?: { id?: number | string } }> } | undefined;
        if (typeof usersApi?.getAuthenticated === "function") {
          const authUser = await usersApi.getAuthenticated();
          const authedId = authUser?.data?.id;
          if (authedId === undefined || String(authedId) !== String(expectedGithubId)) {
            return false;
          }
        }
      }

      const { data } = await userClient.rest.repos.get({ owner, repo });
      const perms = data?.permissions as
        { admin?: boolean; maintain?: boolean; push?: boolean; pull?: boolean } | undefined;
      return perms?.admin === true;
    } catch {
      return false;
    }
  }

  async getRepoLineage(owner: string, repo: string): Promise<RepoLineageInfo> {
    if (!this.octokit) {
      return {
        owner,
        repo,
        repoId: null,
        defaultBranch: "main",
        isFork: false,
        parent: null,
        source: null,
        sourceMode: "offline",
      };
    }

    const { data } = await this.octokit.rest.repos.get({ owner, repo });
    return {
      owner,
      repo,
      repoId: String(data.id),
      defaultBranch: data.default_branch ?? "main",
      isFork: Boolean(data.fork),
      parent: data.parent
        ? {
            owner: data.parent.owner.login,
            repo: data.parent.name,
          }
        : null,
      source: data.source
        ? {
            owner: data.source.owner.login,
            repo: data.source.name,
          }
        : null,
      sourceMode: "live",
    };
  }

  async getRepoCommits30d(owner: string, repo: string): Promise<number> {
    if (!this.octokit) {
      return 0;
    }

    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    let count = 0;

    for (let page = 1; page <= 5; page += 1) {
      const { data } = await this.octokit.rest.repos.listCommits({
        owner,
        repo,
        since,
        per_page: 100,
        page,
      });
      count += data.length;
      if (data.length < 100) {
        break;
      }
    }

    return count;
  }

  async getPullRequest(owner: string, repo: string, prNumber: number): Promise<PullRequestInfo> {
    if (!this.octokit) {
      return {
        number: prNumber,
        title: `PR #${prNumber}`,
        body: "",
        state: "open",
        merged: false,
        mergeCommitSha: null,
        headSha: null,
        authorLogin: null,
        htmlUrl: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        ciStatus: "PENDING",
        sourceMode: "offline",
      };
    }

    const { data: pr } = await this.octokit.rest.pulls.get({
      owner,
      repo,
      pull_number: prNumber,
    });

    let ciStatus: CiStatus = "PENDING";
    if (pr.head?.sha) {
      try {
        const { data: checks } = await this.octokit.rest.checks.listForRef({
          owner,
          repo,
          ref: pr.head.sha,
          per_page: 50,
        });
        if (checks.total_count > 0) {
          const runs = checks.check_runs;
          const hasFailure = runs.some(
            (r) =>
              r.status === "completed" &&
              r.conclusion !== null &&
              !["success", "neutral", "skipped"].includes(r.conclusion),
          );
          const allCompletedSuccess =
            runs.length > 0 &&
            runs.every(
              (r) =>
                r.status === "completed" &&
                r.conclusion !== null &&
                ["success", "neutral", "skipped"].includes(r.conclusion),
            );
          if (hasFailure) {
            ciStatus = "FAILING";
          } else if (allCompletedSuccess) {
            ciStatus = "PASSING";
          }
        }
      } catch {
        ciStatus = "PENDING";
      }
    }

    return {
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      state: pr.state,
      merged: Boolean(pr.merged),
      mergeCommitSha: pr.merge_commit_sha ?? null,
      headSha: pr.head?.sha ?? null,
      authorLogin: pr.user?.login ?? null,
      htmlUrl: pr.html_url,
      ciStatus,
      sourceMode: "live",
    };
  }

  async addCollaborator(
    owner: string,
    repo: string,
    username: string,
    permission: "pull" | "triage" | "push" | "maintain" | "admin" = "pull",
  ): Promise<CollaboratorActionResult> {
    if (!this.octokit) {
      return {
        ok: true,
        changed: false,
        status: "offline_skipped",
        sourceMode: "offline",
      };
    }

    const res = await this.octokit.rest.repos.addCollaborator({
      owner,
      repo,
      username,
      permission,
    });

    return {
      ok: res.status >= 200 && res.status < 300,
      changed: res.status === 201 || res.status === 204,
      status: res.status === 201 ? "invited" : "collaborator_active",
      sourceMode: "live",
    };
  }

  async removeCollaborator(
    owner: string,
    repo: string,
    username: string,
  ): Promise<CollaboratorActionResult> {
    if (!this.octokit) {
      return {
        ok: true,
        changed: false,
        status: "offline_skipped",
        sourceMode: "offline",
      };
    }

    const res = await this.octokit.rest.repos.removeCollaborator({
      owner,
      repo,
      username,
    });

    return {
      ok: res.status >= 200 && res.status < 300,
      changed: res.status === 204,
      status: "removed",
      sourceMode: "live",
    };
  }

  async getCollaboratorPermission(
    owner: string,
    repo: string,
    username: string,
  ): Promise<CollaboratorPermissionResult> {
    if (!this.octokit) {
      return {
        permission: "none",
        canMerge: false,
        sourceMode: "offline",
      };
    }

    try {
      const { data } = await this.octokit.rest.repos.getCollaboratorPermissionLevel({
        owner,
        repo,
        username,
      });
      const rawRole = (data.role_name ?? data.permission ?? "none").toLowerCase();
      const normalized: CollaboratorPermissionResult["permission"] =
        rawRole === "admin" ||
        rawRole === "maintain" ||
        rawRole === "write" ||
        rawRole === "triage" ||
        rawRole === "read"
          ? rawRole
          : "none";
      const canMerge =
        normalized === "admin" || normalized === "maintain" || normalized === "write";
      return {
        permission: normalized,
        canMerge,
        sourceMode: "live",
      };
    } catch {
      return {
        permission: "none",
        canMerge: false,
        sourceMode: "live",
      };
    }
  }

  async setBranchProtectionOrVisibility(
    owner: string,
    repo: string,
    options: BranchProtectionOrVisibilityOptions,
  ): Promise<BranchProtectionOrVisibilityResult> {
    const branch = options.branch ?? "main";
    const desiredPrivate = options.isPrivate ?? options.private;

    if (!this.octokit) {
      return {
        ok: true,
        updated: false,
        branch,
        private: desiredPrivate,
        protect: options.protect,
        sourceMode: "offline",
      };
    }

    let updated = false;

    if (desiredPrivate !== undefined) {
      await this.octokit.rest.repos.update({
        owner,
        repo,
        private: desiredPrivate,
      });
      updated = true;
    }

    if (options.protect === true) {
      await this.octokit.rest.repos.updateBranchProtection({
        owner,
        repo,
        branch,
        required_status_checks: null,
        enforce_admins: options.enforceAdmins ?? false,
        required_pull_request_reviews: {
          required_approving_review_count: options.requiredApprovingReviewCount ?? 1,
        },
        restrictions: null,
      });
      updated = true;
    } else if (options.protect === false) {
      try {
        await this.octokit.rest.repos.deleteBranchProtection({
          owner,
          repo,
          branch,
        });
        updated = true;
      } catch {
        // Branch protection may already be absent
      }
    }

    return {
      ok: true,
      updated,
      branch,
      private: desiredPrivate,
      protect: options.protect,
      sourceMode: "live",
    };
  }

  async fetchRepoSourceSnapshot(
    owner: string,
    repo: string,
    options: FetchSourceSnapshotOptions = {},
  ): Promise<SourceFileInput[]> {
    if (!this.octokit) {
      return [];
    }

    const maxFiles = options.maxFiles ?? 120;
    const maxFileBytes = options.maxFileBytes ?? 250_000;
    const minFileBytes = options.minFileBytes ?? 64;
    const maxFilesPerDir = options.maxFilesPerDir ?? 25;
    const concurrency = Math.max(1, options.concurrency ?? 6);

    let ref = options.ref;
    if (!ref) {
      const repoRes = await this.octokit.rest.repos.get({ owner, repo });
      ref = repoRes.data.default_branch ?? "main";
    }

    const treeRes = await this.octokit.rest.git.getTree({
      owner,
      repo,
      tree_sha: ref,
      recursive: "true",
    });

    const filtered = treeRes.data.tree
      .filter((entry) => {
        const size = entry.size ?? 0;
        return (
          entry.type === "blob" &&
          Boolean(entry.path) &&
          Boolean(entry.sha) &&
          size >= minFileBytes &&
          size <= maxFileBytes &&
          isCodeSourcePath(entry.path!)
        );
      })
      .sort((a, b) => {
        const sizeDiff = (b.size ?? 0) - (a.size ?? 0);
        if (sizeDiff !== 0) return sizeDiff;
        return (a.path ?? "").localeCompare(b.path ?? "");
      });

    // Prioritize diverse directories first so padded directories cannot crowd out real code
    const dirCounts = new Map<string, number>();
    const selected: typeof filtered = [];
    const overflow: typeof filtered = [];

    for (const entry of filtered) {
      const path = entry.path!;
      const slashIdx = path.lastIndexOf("/");
      const dir = slashIdx === -1 ? "." : path.slice(0, slashIdx);
      const count = dirCounts.get(dir) ?? 0;
      if (count < maxFilesPerDir) {
        dirCounts.set(dir, count + 1);
        selected.push(entry);
        if (selected.length >= maxFiles) break;
      } else {
        overflow.push(entry);
      }
    }

    if (selected.length < maxFiles && overflow.length > 0) {
      for (const entry of overflow) {
        selected.push(entry);
        if (selected.length >= maxFiles) break;
      }
    }

    const files: SourceFileInput[] = [];
    for (let i = 0; i < selected.length; i += concurrency) {
      const batch = selected.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (entry) => {
          const blobRes = await this.octokit!.rest.git.getBlob({
            owner,
            repo,
            file_sha: entry.sha!,
          });
          const encoding = blobRes.data.encoding === "base64" ? "base64" : "utf8";
          const content = Buffer.from(blobRes.data.content, encoding).toString("utf8");
          return {
            path: entry.path!,
            content,
          };
        }),
      );
      files.push(...batchResults);
    }

    return files;
  }
}

export type SimulatedWebhookEventType = "fork" | "pr_opened" | "pr_merged" | "check_suite";

export interface SimulatedWebhookParams {
  owner: string;
  repo: string;
  prNumber?: number;
  issueNumber?: number;
  forkOwner?: string;
  forkRepo?: string;
  senderLogin?: string;
  title?: string;
  body?: string;
  ciConclusion?: "success" | "failure" | "neutral";
}

export interface SimulatedWebhookPayload {
  eventName: "fork" | "pull_request" | "check_suite";
  payload: Record<string, unknown>;
  rawBody: string;
}

/**
 * Generates a realistic GitHub webhook payload for local testing and E2E simulation.
 */
export function createSimulatedWebhookPayload(
  eventType: SimulatedWebhookEventType,
  params: SimulatedWebhookParams,
): SimulatedWebhookPayload {
  const { owner, repo } = params;
  const fullName = `${owner}/${repo}`;
  const repository = {
    name: repo,
    full_name: fullName,
    html_url: `https://github.com/${fullName}`,
    owner: { login: owner },
  };

  if (eventType === "fork") {
    const forkOwner = params.forkOwner ?? params.senderLogin ?? "indie-modder";
    const forkRepo = params.forkRepo ?? `${repo}-fork`;
    const payload = {
      forkee: {
        name: forkRepo,
        full_name: `${forkOwner}/${forkRepo}`,
        html_url: `https://github.com/${forkOwner}/${forkRepo}`,
        owner: { login: forkOwner },
      },
      repository,
      sender: { login: params.senderLogin ?? forkOwner },
    };
    return {
      eventName: "fork",
      payload,
      rawBody: JSON.stringify(payload),
    };
  }

  if (eventType === "check_suite") {
    const prNumber = params.prNumber ?? 1;
    const conclusion = params.ciConclusion ?? "success";
    const payload = {
      action: "completed",
      check_suite: {
        status: "completed",
        conclusion,
        pull_requests: [{ number: prNumber }],
      },
      repository,
      sender: { login: params.senderLogin ?? owner },
    };
    return {
      eventName: "check_suite",
      payload,
      rawBody: JSON.stringify(payload),
    };
  }

  const prNumber = params.prNumber ?? 42;
  const issueNumber = params.issueNumber ?? 1;
  const isMerged = eventType === "pr_merged";
  const authorLogin = params.senderLogin ?? "bounty-hunter";
  const body = params.body ?? `Implements fix for issue.\n\nFixes #${issueNumber}`;

  const payload = {
    action: isMerged ? "closed" : "opened",
    number: prNumber,
    pull_request: {
      number: prNumber,
      state: isMerged ? "closed" : "open",
      merged: isMerged,
      merge_commit_sha: isMerged ? "0123456789abcdef0123456789abcdef01234567" : null,
      title: params.title ?? `Fix #${issueNumber} (PR #${prNumber})`,
      body,
      html_url: `https://github.com/${fullName}/pull/${prNumber}`,
      user: { login: authorLogin },
      merged_by: isMerged ? { login: owner } : null,
      head: {
        sha: "abcdef0123456789abcdef0123456789abcdef01",
      },
    },
    repository,
    sender: { login: isMerged ? owner : authorLogin },
  };

  return {
    eventName: "pull_request",
    payload,
    rawBody: JSON.stringify(payload),
  };
}
