import { existsSync } from "node:fs";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import {
  ApiErrorCode,
  type ForkDiffCommit,
  type ForkDiffResponse,
  type ForkPlayManifest,
} from "@forkplay/shared";
import {
  computeDeterministicForkDiff,
  OctokitClient,
  type SourceFileInput,
} from "@forkplay/provenance";
import { env } from "../config/env.js";
import { db, forkDiffs, forkEdges, projectMedia, projects } from "../db/index.js";
import { AppError } from "../utils/errors.js";

const FORK_DIFF_CACHE_TTL_MS = 15 * 60 * 1000;

const KNOWN_COVER_SLUGS = new Set([
  "coral-drift",
  "whale-slam",
  "juniwick-planets",
  "eyes-of-a-squirrel",
]);

function resolveFallbackCoverUrl(slug: string): string | null {
  if (KNOWN_COVER_SLUGS.has(slug)) {
    return `/covers/${slug}.jpg`;
  }
  const candidates = [
    path.resolve(process.cwd(), "apps/web/public/covers", `${slug}.jpg`),
    path.resolve(process.cwd(), "../web/public/covers", `${slug}.jpg`),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return `/covers/${slug}.jpg`;
    }
  }
  return null;
}

async function resolveProjectScreenshotUrl(
  projectId: string,
  slug: string,
): Promise<string | null> {
  const mediaRows = await db
    .select()
    .from(projectMedia)
    .where(eq(projectMedia.projectId, projectId))
    .orderBy(asc(projectMedia.sortOrder), asc(projectMedia.createdAt));

  const preferred =
    mediaRows.find((m) => m.kind === "SCREENSHOT") ??
    mediaRows.find((m) => m.kind === "COVER") ??
    mediaRows.find((m) => m.kind === "GIF") ??
    mediaRows[0];

  if (preferred) {
    return preferred.url;
  }

  return resolveFallbackCoverUrl(slug);
}

function synthesizeSnapshotFiles(project: {
  slug: string;
  title: string;
  description: string;
  engine: string;
  language: string;
  forkplayJson: ForkPlayManifest | null;
}): SourceFileInput[] {
  const files: SourceFileInput[] = [
    {
      path: "README.md",
      content: [
        `# ${project.title}`,
        "",
        `Engine: ${project.engine}`,
        `Language: ${project.language}`,
        "",
        project.description,
      ].join("\n"),
    },
  ];

  if (project.forkplayJson) {
    files.push({
      path: "forkplay.json",
      content: JSON.stringify(project.forkplayJson, null, 2),
    });
  }

  return files;
}

async function fetchGithubDiffContext(params: {
  parentOwner: string;
  parentRepo: string;
  childOwner: string;
  childRepo: string;
}): Promise<{
  parentFiles: SourceFileInput[];
  childFiles: SourceFileInput[];
  commits: ForkDiffCommit[];
}> {
  const token = env.GITHUB_TOKEN.trim();
  if (!token) {
    return { parentFiles: [], childFiles: [], commits: [] };
  }

  const client = new OctokitClient({ token });

  let parentFiles: SourceFileInput[] = [];
  let childFiles: SourceFileInput[] = [];
  let commits: ForkDiffCommit[] = [];

  try {
    [parentFiles, childFiles] = await Promise.all([
      client.fetchRepoSourceSnapshot(params.parentOwner, params.parentRepo, { maxFiles: 30 }),
      client.fetchRepoSourceSnapshot(params.childOwner, params.childRepo, { maxFiles: 30 }),
    ]);
  } catch {
    parentFiles = [];
    childFiles = [];
  }

  try {
    const commitRes = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(params.childOwner)}/${encodeURIComponent(params.childRepo)}/commits?per_page=10`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "user-agent": "ForkPlay-Bot/1.0",
        },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (commitRes.ok) {
      const commitData = (await commitRes.json()) as Array<{
        sha: string;
        commit?: { message?: string; author?: { name?: string; date?: string } };
        author?: { login?: string } | null;
      }>;
      commits = commitData.map((c) => ({
        sha: c.sha.slice(0, 7),
        message: (c.commit?.message?.split("\n")[0] ?? "Commit").slice(0, 160),
        author: c.commit?.author?.name ?? c.author?.login ?? params.childOwner,
        committedAt: c.commit?.author?.date ?? new Date().toISOString(),
      }));
    }
  } catch {
    commits = [];
  }

  return { parentFiles, childFiles, commits };
}

async function maybeEnhanceSummaryWithLlm(params: {
  parentTitle: string;
  childTitle: string;
  deterministicSummary: string;
  changedFiles: ForkDiffResponse["changedFiles"];
  hookChanges: ForkDiffResponse["hookChanges"];
}): Promise<{ summaryText: string; provider: string } | null> {
  const apiKey = env.EMBEDDING_API_KEY.trim();
  if (!apiKey || env.EMBEDDING_PROVIDER !== "openai") {
    return null;
  }

  const baseUrl = (env.EMBEDDING_BASE_URL.trim() || "https://api.openai.com/v1").replace(
    /\/+$/,
    "",
  );
  const filesOverview = params.changedFiles
    .slice(0, 12)
    .map((f) => `${f.status} ${f.path} (+${f.additions}/-${f.deletions})`)
    .join("; ");

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        temperature: 0.2,
        max_tokens: 140,
        messages: [
          {
            role: "system",
            content:
              "Summarize what a game fork changed relative to its parent in 1-2 crisp, factual sentences.",
          },
          {
            role: "user",
            content: [
              `Parent: ${params.parentTitle}`,
              `Fork: ${params.childTitle}`,
              `Deterministic summary: ${params.deterministicSummary}`,
              `Changed files: ${filesOverview || "none"}`,
              `Added hooks: ${params.hookChanges.added.join(", ") || "none"}`,
              `Removed hooks: ${params.hookChanges.removed.join(", ") || "none"}`,
            ].join("\n"),
          },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) return null;
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) return null;
    return { summaryText: content, provider: "openai-llm" };
  } catch {
    return null;
  }
}

export async function getOrComputeForkDiff(
  slug: string,
  options: { forceRefresh?: boolean } = {},
): Promise<ForkDiffResponse> {
  const [childProject] = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);

  if (!childProject) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" not found`);
  }

  const [edge] = await db
    .select()
    .from(forkEdges)
    .where(eq(forkEdges.childProjectId, childProject.id))
    .limit(1);

  if (!edge) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" is not a fork`);
  }

  const [parentProject] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, edge.parentProjectId))
    .limit(1);

  if (!parentProject) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, "Upstream parent project not found");
  }

  if (!options.forceRefresh) {
    const [cached] = await db
      .select()
      .from(forkDiffs)
      .where(eq(forkDiffs.childProjectId, childProject.id))
      .limit(1);

    if (
      cached &&
      cached.parentProjectId === parentProject.id &&
      Date.now() - cached.computedAt.getTime() < FORK_DIFF_CACHE_TTL_MS
    ) {
      return {
        childSlug: childProject.slug,
        parentSlug: parentProject.slug,
        summaryText: cached.summaryText,
        provider: cached.provider,
        changedFiles: cached.changedFilesJson,
        commits: cached.commitsJson,
        hookChanges: cached.hookChangesJson,
        beforeScreenshotUrl: cached.beforeScreenshotUrl,
        afterScreenshotUrl: cached.afterScreenshotUrl,
        computedAt: cached.computedAt.toISOString(),
      };
    }
  }

  const [beforeScreenshotUrl, afterScreenshotUrl, ghContext] = await Promise.all([
    resolveProjectScreenshotUrl(parentProject.id, parentProject.slug),
    resolveProjectScreenshotUrl(childProject.id, childProject.slug),
    fetchGithubDiffContext({
      parentOwner: parentProject.githubOwner,
      parentRepo: parentProject.githubRepo,
      childOwner: childProject.githubOwner,
      childRepo: childProject.githubRepo,
    }),
  ]);

  const parentFiles =
    ghContext.parentFiles.length > 0
      ? ghContext.parentFiles
      : synthesizeSnapshotFiles(parentProject);
  const childFiles =
    ghContext.childFiles.length > 0 ? ghContext.childFiles : synthesizeSnapshotFiles(childProject);

  const deterministic = computeDeterministicForkDiff({
    parentTitle: parentProject.title,
    childTitle: childProject.title,
    parentManifest: parentProject.forkplayJson,
    childManifest: childProject.forkplayJson,
    parentFiles,
    childFiles,
    commits: ghContext.commits,
  });

  const enhanced = await maybeEnhanceSummaryWithLlm({
    parentTitle: parentProject.title,
    childTitle: childProject.title,
    deterministicSummary: deterministic.summaryText,
    changedFiles: deterministic.changedFiles,
    hookChanges: deterministic.hookChanges,
  });

  const summaryText = enhanced?.summaryText ?? deterministic.summaryText;
  const provider = enhanced?.provider ?? deterministic.provider;
  const now = new Date();

  const [saved] = await db
    .insert(forkDiffs)
    .values({
      childProjectId: childProject.id,
      parentProjectId: parentProject.id,
      summaryText,
      provider,
      changedFilesJson: deterministic.changedFiles,
      commitsJson: deterministic.commits,
      hookChangesJson: deterministic.hookChanges,
      beforeScreenshotUrl,
      afterScreenshotUrl,
      computedAt: now,
    })
    .onConflictDoUpdate({
      target: forkDiffs.childProjectId,
      set: {
        parentProjectId: parentProject.id,
        summaryText,
        provider,
        changedFilesJson: deterministic.changedFiles,
        commitsJson: deterministic.commits,
        hookChangesJson: deterministic.hookChanges,
        beforeScreenshotUrl,
        afterScreenshotUrl,
        computedAt: now,
      },
    })
    .returning();

  const computedAt = saved?.computedAt ?? now;

  return {
    childSlug: childProject.slug,
    parentSlug: parentProject.slug,
    summaryText,
    provider,
    changedFiles: deterministic.changedFiles,
    commits: deterministic.commits,
    hookChanges: deterministic.hookChanges,
    beforeScreenshotUrl,
    afterScreenshotUrl,
    computedAt: computedAt.toISOString(),
  };
}
