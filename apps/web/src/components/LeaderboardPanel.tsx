"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Award, CheckCircle2, GitFork, Lock, Plus, Trophy } from "lucide-react";
import type {
  AchievementItem,
  LeaderboardEntry,
  LeaderboardSortDirection,
  LeaderboardWithEntries,
} from "@forkplay/shared";
import { translate, type Locale } from "@forkplay/shared/i18n";
import { withCsrfHeaders } from "@/lib/api";
import { useAuth } from "@/components/Providers";
import { playKeyClick } from "@/lib/sfx";
import { cn } from "@/lib/utils";

export interface LeaderboardPanelProps {
  slug: string;
  isCreatorOrMod?: boolean;
  locale?: Locale;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = await withCsrfHeaders(init, url);
  if (init?.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, {
    ...init,
    headers,
    credentials: "include",
    cache: "no-store",
  });
  const text = await res.text();
  const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  if (!res.ok) {
    const errObj =
      parsed && typeof parsed.error === "object" && parsed.error
        ? (parsed.error as { message?: string })
        : null;
    throw new Error(errObj?.message || `Request failed (${res.status})`);
  }
  return parsed as T;
}

export function LeaderboardPanel({
  slug,
  isCreatorOrMod = false,
  locale = "en",
}: LeaderboardPanelProps) {
  const { user } = useAuth();
  const baseId = useId();
  const [activeTab, setActiveTab] = useState<"scores" | "badges">("scores");
  const [scope, setScope] = useState<"lineage" | "local">("lineage");

  const [boards, setBoards] = useState<LeaderboardWithEntries[]>([]);
  const [selectedBoardKey, setSelectedBoardKey] = useState<string>("");
  const selectedBoardKeyRef = useRef<string>("");
  const abortRef = useRef<AbortController | null>(null);
  const [scopedEntries, setScopedEntries] = useState<LeaderboardEntry[]>([]);
  const [achievements, setAchievements] = useState<AchievementItem[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Creator form: new leaderboard
  const [newBoardOpen, setNewBoardOpen] = useState(false);
  const [boardKey, setBoardKey] = useState("");
  const [boardTitle, setBoardTitle] = useState("");
  const [boardUnit, setBoardUnit] = useState("pts");
  const [boardDirection, setBoardDirection] = useState<LeaderboardSortDirection>("DESC");

  // Creator form: new achievement
  const [newBadgeOpen, setNewBadgeOpen] = useState(false);
  const [achCode, setAchCode] = useState("");
  const [achTitle, setAchTitle] = useState("");
  const [achDesc, setAchDesc] = useState("");
  const [achPoints, setAchPoints] = useState("25");

  const scoresTabRef = useRef<HTMLButtonElement>(null);
  const badgesTabRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    selectedBoardKeyRef.current = selectedBoardKey;
  }, [selectedBoardKey]);

  const loadAll = useCallback(
    async (externalSignal?: AbortSignal) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const signal = externalSignal ?? controller.signal;

      setLoading(true);
      setError(null);
      try {
        const [lbRes, achRes] = await Promise.all([
          fetchJson<{ leaderboards: LeaderboardWithEntries[] }>(
            `/api/projects/${encodeURIComponent(slug)}/leaderboards?scope=${scope}`,
            { signal },
          ),
          fetchJson<{ achievements: AchievementItem[] }>(
            `/api/projects/${encodeURIComponent(slug)}/achievements`,
            { signal },
          ),
        ]);
        if (signal.aborted) return;
        const loadedBoards = lbRes.leaderboards ?? [];
        setBoards(loadedBoards);
        setAchievements(achRes.achievements ?? []);

        if (loadedBoards.length > 0) {
          const currentKey = selectedBoardKeyRef.current;
          const nextKey = loadedBoards.some((b) => b.boardKey === currentKey)
            ? currentKey
            : loadedBoards[0]!.boardKey;
          setSelectedBoardKey(nextKey);
          const activeBoard = loadedBoards.find((b) => b.boardKey === nextKey);
          setScopedEntries(activeBoard?.entries ?? []);
        } else {
          setSelectedBoardKey("");
          setScopedEntries([]);
        }
      } catch (err) {
        if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load scores & badges");
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
    [slug, scope],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => {
      controller.abort();
      abortRef.current?.abort();
    };
  }, [loadAll, user?.id]);

  const activeBoard = boards.find((b) => b.boardKey === selectedBoardKey) ?? boards[0] ?? null;

  useEffect(() => {
    if (!activeBoard) {
      setScopedEntries([]);
      return;
    }
    setScopedEntries(activeBoard.entries);
  }, [activeBoard]);

  async function handleCreateBoard(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/projects/${encodeURIComponent(slug)}/leaderboards`, {
        method: "POST",
        body: JSON.stringify({
          boardKey: boardKey.trim().toLowerCase(),
          title: boardTitle.trim(),
          unit: boardUnit.trim() || "pts",
          sortDirection: boardDirection,
        }),
      });
      setBoardKey("");
      setBoardTitle("");
      setBoardUnit("pts");
      setNewBoardOpen(false);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create leaderboard");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateAchievement(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/projects/${encodeURIComponent(slug)}/achievements`, {
        method: "POST",
        body: JSON.stringify({
          code: achCode.trim().toLowerCase(),
          title: achTitle.trim(),
          description: achDesc.trim(),
          points: Number(achPoints) || 10,
        }),
      });
      setAchCode("");
      setAchTitle("");
      setAchDesc("");
      setAchPoints("25");
      setNewBadgeOpen(false);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create badge");
    } finally {
      setBusy(false);
    }
  }

  const unlockedCount = achievements.filter((a) => a.unlocked).length;
  const unlockedPoints = achievements
    .filter((a) => a.unlocked)
    .reduce((sum, a) => sum + a.points, 0);
  const totalPoints = achievements.reduce((sum, a) => sum + a.points, 0);

  return (
    <section className="hw-plate min-w-0 p-5" aria-labelledby="leaderboard-panel-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {activeTab === "scores" ? (
            <Trophy className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
          ) : (
            <Award className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
          )}
          <h2
            id="leaderboard-panel-heading"
            className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]"
          >
            {activeTab === "scores"
              ? translate(locale, "project.scores")
              : translate(locale, "project.badges")}
          </h2>
        </div>

        <div
          className="flex items-center gap-1.5"
          role="tablist"
          aria-label="Scores and Badges"
          onKeyDown={(e) => {
            if (
              e.key === "ArrowLeft" ||
              e.key === "ArrowRight" ||
              e.key === "Home" ||
              e.key === "End"
            ) {
              e.preventDefault();
              const next: "scores" | "badges" =
                e.key === "Home"
                  ? "scores"
                  : e.key === "End"
                    ? "badges"
                    : activeTab === "scores"
                      ? "badges"
                      : "scores";
              playKeyClick();
              setActiveTab(next);
              if (next === "scores") scoresTabRef.current?.focus();
              else badgesTabRef.current?.focus();
            }
          }}
        >
          <button
            ref={scoresTabRef}
            id={`${baseId}-tab-scores`}
            type="button"
            role="tab"
            aria-selected={activeTab === "scores"}
            aria-controls={`${baseId}-panel-scores`}
            tabIndex={activeTab === "scores" ? 0 : -1}
            onClick={() => {
              playKeyClick();
              setActiveTab("scores");
            }}
            className={cn(
              "min-h-8 rounded-lg px-2.5 font-mono text-[11px] font-bold uppercase",
              activeTab === "scores" ? "hw-btn-orange" : "hw-btn-pill",
            )}
          >
            {translate(locale, "project.scores")}
          </button>
          <button
            ref={badgesTabRef}
            id={`${baseId}-tab-badges`}
            type="button"
            role="tab"
            aria-selected={activeTab === "badges"}
            aria-controls={`${baseId}-panel-badges`}
            tabIndex={activeTab === "badges" ? 0 : -1}
            onClick={() => {
              playKeyClick();
              setActiveTab("badges");
            }}
            className={cn(
              "min-h-8 rounded-lg px-2.5 font-mono text-[11px] font-bold uppercase",
              activeTab === "badges" ? "hw-btn-orange" : "hw-btn-pill",
            )}
          >
            {translate(locale, "project.badges")}
          </button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-[#d67a8a] bg-[#fde2e6] p-2.5 text-xs font-medium text-[#841426]"
        >
          {error}
        </div>
      ) : null}

      {loading ? (
        <p className="mt-4 font-mono text-xs text-[#45494f]">
          {translate(locale, "common.loading")}
        </p>
      ) : activeTab === "scores" ? (
        <div
          id={`${baseId}-panel-scores`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-scores`}
          className="mt-4 space-y-3"
        >
          {/* Board selector + scope switch + creator add button */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {boards.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => {
                    playKeyClick();
                    setSelectedBoardKey(b.boardKey);
                  }}
                  className={cn(
                    "inline-flex min-h-8 items-center gap-1 rounded-lg border px-2.5 font-mono text-[11px] font-bold",
                    activeBoard?.boardKey === b.boardKey
                      ? "border-[#a33000] bg-[#fff3ec] text-[#8c2b00]"
                      : "border-[#bdbdb4] bg-[#f7f7f4] text-[#2d3138]",
                  )}
                >
                  <span>{b.title}</span>
                  {b.scope === "INHERITED" ? (
                    <GitFork className="h-3 w-3 text-[#094359]" aria-hidden="true" />
                  ) : null}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  setScope((s) => (s === "lineage" ? "local" : "lineage"));
                }}
                className="hw-btn-pill min-h-8 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
              >
                {scope === "lineage" ? "Lineage" : "Local"}
              </button>
              {isCreatorOrMod ? (
                <button
                  type="button"
                  onClick={() => {
                    playKeyClick();
                    setNewBoardOpen((o) => !o);
                  }}
                  aria-label="New leaderboard"
                  className="hw-btn-pill inline-flex min-h-8 items-center gap-1 rounded-lg px-2 font-mono text-[10px] font-bold uppercase"
                >
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  Add
                </button>
              ) : null}
            </div>
          </div>

          {isCreatorOrMod && newBoardOpen ? (
            <form onSubmit={handleCreateBoard} className="hw-well grid gap-2 p-3 sm:grid-cols-4">
              <input
                type="text"
                required
                pattern="^[a-z0-9-]+$"
                aria-label="Leaderboard key"
                value={boardKey}
                onChange={(e) => setBoardKey(e.target.value)}
                placeholder="board-key"
                className="hw-input min-h-8 px-2.5 font-mono text-xs"
              />
              <input
                type="text"
                required
                aria-label="Leaderboard title"
                value={boardTitle}
                onChange={(e) => setBoardTitle(e.target.value)}
                placeholder="Title"
                className="hw-input min-h-8 px-2.5 text-xs"
              />
              <div className="flex gap-1.5">
                <input
                  type="text"
                  required
                  aria-label="Score unit"
                  value={boardUnit}
                  onChange={(e) => setBoardUnit(e.target.value)}
                  placeholder="m"
                  className="hw-input min-h-8 w-16 px-2 font-mono text-xs"
                />
                <select
                  aria-label="Sort direction"
                  value={boardDirection}
                  onChange={(e) => setBoardDirection(e.target.value as LeaderboardSortDirection)}
                  className="hw-input min-h-8 flex-1 px-2 font-mono text-xs"
                >
                  <option value="DESC">DESC</option>
                  <option value="ASC">ASC</option>
                </select>
              </div>
              <button
                type="submit"
                disabled={busy}
                className="hw-btn-orange min-h-8 rounded-lg px-3 font-mono text-[11px] font-bold uppercase"
              >
                {translate(locale, "common.save")}
              </button>
            </form>
          ) : null}

          {!activeBoard ? (
            <div className="hw-well p-4 text-xs text-[#45494f]">No leaderboards yet.</div>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] uppercase text-[#4e5258]">
                <span>
                  {activeBoard.scope === "INHERITED"
                    ? `Inherited · ${activeBoard.originProjectSlug}`
                    : `Local · ${activeBoard.boardKey}`}
                </span>
                <span>
                  {activeBoard.sortDirection === "ASC" ? "Lowest Wins" : "Highest Wins"} ·{" "}
                  {activeBoard.unit}
                </span>
              </div>

              {scopedEntries.length === 0 ? (
                <div className="hw-well p-4 text-xs text-[#45494f]">No scores recorded yet.</div>
              ) : (
                <ul className="space-y-1.5">
                  {scopedEntries.map((entry) => (
                    <li
                      key={entry.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          className={cn(
                            "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded font-mono text-[11px] font-bold",
                            entry.rank === 1
                              ? "bg-[#ffd400] text-[#181a1d]"
                              : entry.rank <= 3
                                ? "bg-[#25282c] text-[#f2f2ee]"
                                : "bg-[#e5e5de] text-[#3a3e44]",
                          )}
                        >
                          #{entry.rank}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate font-bold text-[#181a1d]">
                            {entry.displayName}
                          </div>
                          <div className="truncate font-mono text-[10px] text-[#4e5258]">
                            {entry.projectSlug}
                          </div>
                        </div>
                      </div>

                      <span className="shrink-0 font-mono text-sm font-bold tabular-nums text-[#0b6b49]">
                        {entry.score} {activeBoard.unit}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      ) : (
        <div
          id={`${baseId}-panel-badges`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-badges`}
          className="mt-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="hw-lcd flex items-center gap-3 px-3 py-1.5 font-mono text-xs font-bold text-[#112418]">
              <span>
                {unlockedCount}/{achievements.length}
              </span>
              <span className="text-[#1f422c]">
                {unlockedPoints}/{totalPoints} PTS
              </span>
            </div>

            {isCreatorOrMod ? (
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  setNewBadgeOpen((o) => !o);
                }}
                aria-label="New achievement"
                className="hw-btn-pill inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
              >
                <Plus className="h-3 w-3" aria-hidden="true" />
                Add
              </button>
            ) : null}
          </div>

          {isCreatorOrMod && newBadgeOpen ? (
            <form onSubmit={handleCreateAchievement} className="hw-well space-y-2 p-3">
              <div className="grid gap-2 sm:grid-cols-3">
                <input
                  type="text"
                  required
                  pattern="^[a-z0-9_-]+$"
                  aria-label="Achievement code"
                  value={achCode}
                  onChange={(e) => setAchCode(e.target.value)}
                  placeholder="badge-code"
                  className="hw-input min-h-8 px-2.5 font-mono text-xs"
                />
                <input
                  type="text"
                  required
                  aria-label="Achievement title"
                  value={achTitle}
                  onChange={(e) => setAchTitle(e.target.value)}
                  placeholder="Title"
                  className="hw-input min-h-8 px-2.5 text-xs"
                />
                <input
                  type="number"
                  min={1}
                  max={500}
                  aria-label="Achievement points"
                  value={achPoints}
                  onChange={(e) => setAchPoints(e.target.value)}
                  placeholder="Points"
                  className="hw-input min-h-8 px-2.5 font-mono text-xs"
                />
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  minLength={4}
                  aria-label="Unlock condition"
                  value={achDesc}
                  onChange={(e) => setAchDesc(e.target.value)}
                  placeholder="Unlock condition"
                  className="hw-input min-h-8 flex-1 px-2.5 text-xs"
                />
                <button
                  type="submit"
                  disabled={busy}
                  className="hw-btn-orange min-h-8 rounded-lg px-3 font-mono text-[11px] font-bold uppercase"
                >
                  {translate(locale, "common.save")}
                </button>
              </div>
            </form>
          ) : null}

          {achievements.length === 0 ? (
            <div className="hw-well p-4 text-xs text-[#45494f]">No achievements defined yet.</div>
          ) : (
            <ul className="space-y-2">
              {achievements.map((ach) => (
                <li
                  key={ach.id}
                  className={cn(
                    "flex items-start justify-between gap-3 rounded-xl border p-3 text-xs",
                    ach.unlocked
                      ? "border-[#78a68a] bg-[#eef7f1]"
                      : "border-[#bdbdb4] bg-[#f7f7f4]",
                  )}
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span
                      className={cn(
                        "mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border",
                        ach.unlocked
                          ? "border-[#0b6b49] bg-[#d4e8da] text-[#0b6b49]"
                          : "border-[#bdbdb4] bg-[#e5e5de] text-[#4e5258]",
                      )}
                    >
                      {ach.unlocked ? (
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-bold text-[#181a1d]">{ach.title}</span>
                        {ach.scope === "INHERITED" ? (
                          <span className="rounded border border-[#7cb0c4] bg-[#d7edf5] px-1 py-0.5 font-mono text-[9px] font-bold uppercase text-[#094359]">
                            {ach.originProjectSlug}
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-[#45494f]">{ach.description}</p>
                    </div>
                  </div>

                  <span className="shrink-0 rounded bg-[#25282c] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#ffd400]">
                    +{ach.points}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
