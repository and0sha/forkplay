import { describe, expect, it, vi } from "vitest";
import type { Octokit } from "octokit";
import {
  createSimulatedWebhookPayload,
  OctokitClient,
  signGithubPayload,
  verifyGithubSignature,
} from "../src/github.js";

describe("GitHub Webhook Signature & Simulator", () => {
  const secret = "super-secret-webhook-key";

  it("signs and verifies GitHub HMAC-SHA256 webhook payloads", () => {
    const sim = createSimulatedWebhookPayload("pr_merged", {
      owner: "iron-studio",
      repo: "iron-hollow",
      prNumber: 17,
      issueNumber: 5,
      senderLogin: "rust-modder",
    });

    expect(sim.eventName).toBe("pull_request");
    expect(sim.payload.action).toBe("closed");
    expect((sim.payload.pull_request as { merged: boolean }).merged).toBe(true);

    const sig = signGithubPayload(sim.rawBody, secret);
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyGithubSignature(Buffer.from(sim.rawBody), sig, secret)).toBe(true);
    expect(verifyGithubSignature(sim.rawBody, sig, secret)).toBe(true);

    // Tampered payload, wrong secret, malformed headers
    expect(verifyGithubSignature(sim.rawBody + " ", sig, secret)).toBe(false);
    expect(verifyGithubSignature(sim.rawBody, sig, "wrong-secret")).toBe(false);
    expect(verifyGithubSignature(sim.rawBody, undefined, secret)).toBe(false);
    expect(verifyGithubSignature(sim.rawBody, "sha1=abc", secret)).toBe(false);
    expect(verifyGithubSignature(sim.rawBody, "sha256=deadbeef", secret)).toBe(false);
  });

  it("builds fork, pr_opened, and check_suite simulated payloads", () => {
    const fork = createSimulatedWebhookPayload("fork", {
      owner: "alice",
      repo: "void-engine",
      forkOwner: "bob",
      forkRepo: "void-coop",
    });
    expect(fork.eventName).toBe("fork");
    expect((fork.payload.forkee as { full_name: string }).full_name).toBe("bob/void-coop");

    const prOpen = createSimulatedWebhookPayload("pr_opened", {
      owner: "alice",
      repo: "void-engine",
      prNumber: 9,
      issueNumber: 3,
    });
    expect(prOpen.eventName).toBe("pull_request");
    expect((prOpen.payload.pull_request as { merged: boolean }).merged).toBe(false);

    const checkSuite = createSimulatedWebhookPayload("check_suite", {
      owner: "alice",
      repo: "void-engine",
      prNumber: 9,
      ciConclusion: "success",
    });
    expect(checkSuite.eventName).toBe("check_suite");
  });
});

describe("OctokitClient Wrapper", () => {
  it("provides clean offline fallbacks when token is omitted", async () => {
    const client = new OctokitClient();
    expect(client.isLive).toBe(false);

    const lineage = await client.getRepoLineage("alice", "iron-hollow");
    expect(lineage.sourceMode).toBe("offline");
    expect(lineage.isFork).toBe(false);

    expect(await client.getRepoCommits30d("alice", "iron-hollow")).toBe(0);

    const pr = await client.getPullRequest("alice", "iron-hollow", 12);
    expect(pr.sourceMode).toBe("offline");
    expect(pr.ciStatus).toBe("PENDING");

    const added = await client.addCollaborator("alice", "iron-hollow", "patron1");
    expect(added.ok).toBe(true);
    expect(added.sourceMode).toBe("offline");

    const removed = await client.removeCollaborator("alice", "iron-hollow", "patron1");
    expect(removed.ok).toBe(true);
    expect(removed.sourceMode).toBe("offline");

    const vis = await client.setBranchProtectionOrVisibility("alice", "iron-hollow", {
      private: false,
      protect: true,
    });
    expect(vis.ok).toBe(true);
    expect(vis.sourceMode).toBe("offline");

    const snapshot = await client.fetchRepoSourceSnapshot("alice", "iron-hollow");
    expect(snapshot).toEqual([]);
  });

  it("calls live Octokit REST endpoints cleanly when configured", async () => {
    const mockOctokit = {
      rest: {
        repos: {
          get: vi.fn().mockResolvedValue({
            data: {
              id: 12345,
              default_branch: "main",
              fork: true,
              parent: { owner: { login: "root-dev" }, name: "iron-hollow" },
              source: { owner: { login: "root-dev" }, name: "iron-hollow" },
            },
          }),
          listCommits: vi.fn().mockResolvedValue({
            data: [{ sha: "1" }, { sha: "2" }, { sha: "3" }],
          }),
          addCollaborator: vi.fn().mockResolvedValue({ status: 201 }),
          removeCollaborator: vi.fn().mockResolvedValue({ status: 204 }),
          update: vi.fn().mockResolvedValue({ status: 200 }),
          updateBranchProtection: vi.fn().mockResolvedValue({ status: 200 }),
        },
        pulls: {
          get: vi.fn().mockResolvedValue({
            data: {
              number: 7,
              title: "Fix lighting",
              body: "Fixes #1",
              state: "closed",
              merged: true,
              merge_commit_sha: "abc123",
              head: { sha: "def456" },
              user: { login: "modder" },
              html_url: "https://github.com/alice/iron-hollow/pull/7",
            },
          }),
        },
        checks: {
          listForRef: vi.fn().mockResolvedValue({
            data: {
              total_count: 1,
              check_runs: [{ status: "completed", conclusion: "success" }],
            },
          }),
        },
        git: {
          getTree: vi.fn().mockResolvedValue({
            data: {
              tree: [
                { type: "blob", path: "src/main.rs", sha: "sha1", size: 120 },
                { type: "blob", path: "README.md", sha: "sha2", size: 120 },
              ],
            },
          }),
          getBlob: vi.fn().mockResolvedValue({
            data: {
              encoding: "base64",
              content: Buffer.from('fn main() { println!("hi"); }').toString("base64"),
            },
          }),
        },
      },
    } as unknown as Octokit;

    const client = new OctokitClient({ octokit: mockOctokit });
    expect(client.isLive).toBe(true);

    const lineage = await client.getRepoLineage("bob", "iron-hollow-coop");
    expect(lineage.isFork).toBe(true);
    expect(lineage.parent).toEqual({ owner: "root-dev", repo: "iron-hollow" });

    expect(await client.getRepoCommits30d("bob", "iron-hollow-coop")).toBe(3);

    const pr = await client.getPullRequest("bob", "iron-hollow-coop", 7);
    expect(pr.merged).toBe(true);
    expect(pr.ciStatus).toBe("PASSING");

    const add = await client.addCollaborator("bob", "iron-hollow-coop", "patron");
    expect(add.changed).toBe(true);

    const rem = await client.removeCollaborator("bob", "iron-hollow-coop", "patron");
    expect(rem.changed).toBe(true);

    const vis = await client.setBranchProtectionOrVisibility("bob", "iron-hollow-coop", {
      private: false,
      protect: true,
    });
    expect(vis.updated).toBe(true);

    const files = await client.fetchRepoSourceSnapshot("bob", "iron-hollow-coop");
    expect(files).toEqual([{ path: "src/main.rs", content: 'fn main() { println!("hi"); }' }]);
  });

  it("prioritizes large meaningful source files over stub/padding files and checks collaborator permission", async () => {
    const paddingEntries = Array.from({ length: 40 }, (_, idx) => ({
      type: "blob",
      path: `aaa_pad/stub_${idx}.ts`,
      sha: `pad-${idx}`,
      size: idx < 20 ? 12 : 80, // first 20 are <64B stubs, next 20 are 80B
    }));

    const mockOctokit = {
      rest: {
        repos: {
          get: vi.fn().mockResolvedValue({ data: { default_branch: "main" } }),
          getCollaboratorPermissionLevel: vi
            .fn()
            .mockResolvedValueOnce({ data: { permission: "write", role_name: "maintain" } })
            .mockResolvedValueOnce({ data: { permission: "read", role_name: "read" } })
            .mockRejectedValueOnce(new Error("Not Found")),
        },
        git: {
          getTree: vi.fn().mockResolvedValue({
            data: {
              tree: [
                ...paddingEntries,
                { type: "blob", path: "src/engine/core.ts", sha: "real-1", size: 4200 },
                { type: "blob", path: "src/engine/physics.ts", sha: "real-2", size: 3100 },
              ],
            },
          }),
          getBlob: vi.fn().mockImplementation(async ({ file_sha }: { file_sha: string }) => ({
            data: {
              encoding: "base64",
              content: Buffer.from(`// blob ${file_sha}`).toString("base64"),
            },
          })),
        },
      },
    } as unknown as Octokit;

    const client = new OctokitClient({ octokit: mockOctokit });

    const files = await client.fetchRepoSourceSnapshot("org", "game", {
      maxFiles: 5,
      maxFilesPerDir: 3,
      concurrency: 3,
    });

    expect(files).toHaveLength(5);
    expect(files[0]!.path).toBe("src/engine/core.ts");
    expect(files[1]!.path).toBe("src/engine/physics.ts");
    expect(files.some((f) => f.path.startsWith("aaa_pad/stub_0"))).toBe(false);

    const maint = await client.getCollaboratorPermission("org", "game", "maintainer");
    expect(maint.canMerge).toBe(true);
    expect(maint.permission).toBe("maintain");

    const reader = await client.getCollaboratorPermission("org", "game", "reader");
    expect(reader.canMerge).toBe(false);
    expect(reader.permission).toBe("read");

    const outsider = await client.getCollaboratorPermission("org", "game", "outsider");
    expect(outsider.canMerge).toBe(false);
    expect(outsider.permission).toBe("none");
  });
});
