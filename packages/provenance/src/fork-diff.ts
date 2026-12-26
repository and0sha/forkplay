import type { ForkDiffCommit, ForkDiffFileChange, ForkPlayManifest } from "@forkplay/shared";
import type { SourceFileInput } from "./detector.js";

export interface DeterministicForkDiffInput {
  parentTitle: string;
  childTitle: string;
  parentManifest?: ForkPlayManifest | null;
  childManifest?: ForkPlayManifest | null;
  parentFiles?: readonly SourceFileInput[];
  childFiles?: readonly SourceFileInput[];
  commits?: readonly ForkDiffCommit[];
}

export interface DeterministicForkDiffResult {
  summaryText: string;
  provider: string;
  changedFiles: ForkDiffFileChange[];
  commits: ForkDiffCommit[];
  hookChanges: {
    added: string[];
    removed: string[];
    preserved: string[];
  };
}

function countLineDelta(
  before: string,
  after: string,
): {
  additions: number;
  deletions: number;
  snippet?: string;
} {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);

  const beforeCounts = new Map<string, number>();
  for (const line of beforeLines) {
    beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  }

  let matched = 0;
  let firstChangedLine: string | undefined;
  const remaining = new Map(beforeCounts);
  for (const line of afterLines) {
    const cnt = remaining.get(line) ?? 0;
    if (cnt > 0) {
      remaining.set(line, cnt - 1);
      matched += 1;
    } else if (!firstChangedLine && line.trim().length > 0) {
      firstChangedLine = line.trim().slice(0, 120);
    }
  }

  const additions = Math.max(0, afterLines.length - matched);
  const deletions = Math.max(0, beforeLines.length - matched);
  return {
    additions,
    deletions,
    ...(firstChangedLine ? { snippet: `+ ${firstChangedLine}` } : {}),
  };
}

export function computeDeterministicForkDiff(
  input: DeterministicForkDiffInput,
): DeterministicForkDiffResult {
  const parentMap = new Map<string, string>();
  for (const file of input.parentFiles ?? []) {
    parentMap.set(file.path, file.content);
  }

  const childMap = new Map<string, string>();
  for (const file of input.childFiles ?? []) {
    childMap.set(file.path, file.content);
  }

  const allPaths = Array.from(new Set([...parentMap.keys(), ...childMap.keys()])).sort();
  const changedFiles: ForkDiffFileChange[] = [];

  for (const filePath of allPaths) {
    const before = parentMap.get(filePath);
    const after = childMap.get(filePath);

    if (before === undefined && after !== undefined) {
      const lines = after.split(/\r?\n/);
      const firstLine = lines
        .find((l) => l.trim().length > 0)
        ?.trim()
        .slice(0, 120);
      changedFiles.push({
        path: filePath,
        status: "added",
        additions: lines.length,
        deletions: 0,
        ...(firstLine ? { snippet: `+ ${firstLine}` } : {}),
      });
    } else if (before !== undefined && after === undefined) {
      const lines = before.split(/\r?\n/);
      changedFiles.push({
        path: filePath,
        status: "removed",
        additions: 0,
        deletions: lines.length,
      });
    } else if (before !== undefined && after !== undefined && before !== after) {
      const delta = countLineDelta(before, after);
      changedFiles.push({
        path: filePath,
        status: "modified",
        additions: delta.additions,
        deletions: delta.deletions,
        ...(delta.snippet ? { snippet: delta.snippet } : {}),
      });
    }
  }

  const parentHooks = new Set(input.parentManifest?.agentContext.moddingHooks ?? []);
  const childHooks = new Set(input.childManifest?.agentContext.moddingHooks ?? []);

  const addedHooks: string[] = [];
  const removedHooks: string[] = [];
  const preservedHooks: string[] = [];

  for (const hook of childHooks) {
    if (parentHooks.has(hook)) {
      preservedHooks.push(hook);
    } else {
      addedHooks.push(hook);
    }
  }
  for (const hook of parentHooks) {
    if (!childHooks.has(hook)) {
      removedHooks.push(hook);
    }
  }

  const commits = [...(input.commits ?? [])];
  const addedCount = changedFiles.filter((f) => f.status === "added").length;
  const modifiedCount = changedFiles.filter((f) => f.status === "modified").length;
  const removedCount = changedFiles.filter((f) => f.status === "removed").length;
  const totalAdditions = changedFiles.reduce((acc, f) => acc + f.additions, 0);
  const totalDeletions = changedFiles.reduce((acc, f) => acc + f.deletions, 0);

  const parts: string[] = [];
  if (changedFiles.length > 0) {
    const fileSummary: string[] = [];
    if (modifiedCount > 0) fileSummary.push(`${modifiedCount} modified`);
    if (addedCount > 0) fileSummary.push(`${addedCount} added`);
    if (removedCount > 0) fileSummary.push(`${removedCount} removed`);
    parts.push(
      `Changed ${changedFiles.length} file(s) (${fileSummary.join(", ")}, +${totalAdditions}/-${totalDeletions} lines) vs ${input.parentTitle}.`,
    );
  } else {
    parts.push(`Forked from ${input.parentTitle} into ${input.childTitle}.`);
  }

  if (addedHooks.length > 0) {
    parts.push(`Added modding hook(s): ${addedHooks.slice(0, 3).join(", ")}.`);
  }
  if (removedHooks.length > 0) {
    parts.push(`Removed modding hook(s): ${removedHooks.slice(0, 3).join(", ")}.`);
  }
  if (commits.length > 0) {
    parts.push(`Latest commit: "${commits[0]!.message}".`);
  } else if (
    input.childManifest?.agentContext.architectureNotes &&
    input.childManifest.agentContext.architectureNotes !==
      input.parentManifest?.agentContext.architectureNotes
  ) {
    parts.push(input.childManifest.agentContext.architectureNotes);
  }

  return {
    summaryText: parts.join(" "),
    provider: "deterministic-ast",
    changedFiles: changedFiles.slice(0, 50),
    commits: commits.slice(0, 20),
    hookChanges: {
      added: addedHooks.sort(),
      removed: removedHooks.sort(),
      preserved: preservedHooks.sort(),
    },
  };
}
