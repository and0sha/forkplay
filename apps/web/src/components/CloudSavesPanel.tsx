"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Ghost, HardDrive, Import, Trash2 } from "lucide-react";
import type { CloudSaveRecord, GhostReplay, MigratableParentSave } from "@forkplay/shared";
import { api } from "@/lib/api";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";
import { playKeyClick } from "@/lib/sfx";
import { cn, formatRelativeDate, resolveIntlLocale } from "@/lib/utils";

export interface CloudSavesPanelProps {
  slug: string;
}

function formatBytes(bytes: number, locale?: string | null): string {
  const nf = new Intl.NumberFormat(resolveIntlLocale(locale), {
    maximumFractionDigits: bytes < 1024 ? 0 : 1,
    minimumFractionDigits: bytes < 1024 ? 0 : 1,
  });
  if (bytes < 1024) return `${nf.format(bytes)} B`;
  return `${nf.format(bytes / 1024)} KB`;
}

export function CloudSavesPanel({ slug }: CloudSavesPanelProps) {
  const { user, openAuthModal } = useAuth();
  const { locale, dict } = useT();
  const numberFmt = new Intl.NumberFormat(resolveIntlLocale(locale));
  const [activeTab, setActiveTab] = useState<"saves" | "ghosts">("saves");
  const [scope, setScope] = useState<"lineage" | "local">("lineage");

  const [saves, setSaves] = useState<CloudSaveRecord[]>([]);
  const [migratable, setMigratable] = useState<MigratableParentSave[]>([]);
  const [ghosts, setGhosts] = useState<GhostReplay[]>([]);

  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const savesTabRef = useRef<HTMLButtonElement>(null);
  const ghostsTabRef = useRef<HTMLButtonElement>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ghostsList, savesRes] = await Promise.all([
        api.listGhostReplays(slug, { scope, limit: 15 }).catch(() => [] as GhostReplay[]),
        user ? api.listCloudSaves(slug) : Promise.resolve({ saves: [], migratableParentSaves: [] }),
      ]);
      setGhosts(ghostsList);
      setSaves(savesRes.saves);
      setMigratable(savesRes.migratableParentSaves);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load saves");
    } finally {
      setLoading(false);
    }
  }, [slug, scope, user]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  async function handleImportSave(item: MigratableParentSave) {
    setBusyKey(`import:${item.saveId}`);
    setError(null);
    setNotice(null);
    try {
      const res = await api.migrateCloudSave(slug, {
        sourceProjectSlug: item.sourceProjectSlug,
        sourceSlotKey: item.slotKey,
      });
      setNotice(`Imported ${res.save.slotKey} from ${item.sourceProjectSlug}`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeleteSave(slotKey: string) {
    setBusyKey(`del:${slotKey}`);
    setError(null);
    setNotice(null);
    try {
      await api.deleteCloudSave(slug, slotKey);
      setConfirmDeleteKey(null);
      setNotice(`Deleted ${slotKey}`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setBusyKey(null);
    }
  }

  function handleTabKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const next: "saves" | "ghosts" =
        e.key === "Home"
          ? "saves"
          : e.key === "End"
            ? "ghosts"
            : activeTab === "saves"
              ? "ghosts"
              : "saves";
      playKeyClick();
      setActiveTab(next);
      if (next === "saves") savesTabRef.current?.focus();
      else ghostsTabRef.current?.focus();
    }
  }

  return (
    <section className="hw-plate min-w-0 p-5" aria-labelledby="cloud-saves-panel-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {activeTab === "saves" ? (
            <HardDrive className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
          ) : (
            <Ghost className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
          )}
          <h2
            id="cloud-saves-panel-heading"
            className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]"
          >
            {activeTab === "saves" ? dict.sdk.cloudSaves : dict.sdk.ghosts}
          </h2>
        </div>

        <div
          className="flex items-center gap-1.5"
          role="tablist"
          aria-label={`${dict.sdk.cloudSaves} / ${dict.sdk.ghosts}`}
          onKeyDown={handleTabKeyDown}
        >
          <button
            ref={savesTabRef}
            type="button"
            role="tab"
            id="cloud-saves-tab-saves"
            aria-controls="cloud-saves-panel-saves"
            aria-selected={activeTab === "saves"}
            tabIndex={activeTab === "saves" ? 0 : -1}
            onClick={() => {
              playKeyClick();
              setActiveTab("saves");
            }}
            className={cn(
              "min-h-8 rounded-lg px-2.5 font-mono text-[11px] font-bold uppercase",
              activeTab === "saves" ? "hw-btn-orange" : "hw-btn-pill",
            )}
          >
            {dict.sdk.cloudSaves}
          </button>
          <button
            ref={ghostsTabRef}
            type="button"
            role="tab"
            id="cloud-saves-tab-ghosts"
            aria-controls="cloud-saves-panel-ghosts"
            aria-selected={activeTab === "ghosts"}
            tabIndex={activeTab === "ghosts" ? 0 : -1}
            onClick={() => {
              playKeyClick();
              setActiveTab("ghosts");
            }}
            className={cn(
              "min-h-8 rounded-lg px-2.5 font-mono text-[11px] font-bold uppercase",
              activeTab === "ghosts" ? "hw-btn-orange" : "hw-btn-pill",
            )}
          >
            {dict.sdk.ghosts}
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

      {notice ? (
        <div
          role="status"
          className="hw-lcd mt-3 px-3 py-2 font-mono text-xs font-semibold text-[#112418]"
        >
          {notice}
        </div>
      ) : null}

      {loading ? (
        <p className="mt-4 font-mono text-xs text-[#45494f]">{dict.common.loading}</p>
      ) : activeTab === "saves" ? (
        <div role="tabpanel" id="cloud-saves-panel-saves" aria-labelledby="cloud-saves-tab-saves">
          {!user ? (
            <div className="hw-well mt-4 flex flex-wrap items-center justify-between gap-3 p-4 text-xs text-[#45494f]">
              <span>Sign in to sync slots and import upstream saves.</span>
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  openAuthModal();
                }}
                className="hw-btn-orange min-h-8 rounded-lg px-3 font-mono text-[11px] font-bold uppercase"
              >
                {dict.nav.signIn}
              </button>
            </div>
          ) : (
            <div className="mt-4 space-y-4">
              {migratable.length > 0 ? (
                <div className="hw-well space-y-2 p-3">
                  <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#8c2b00]">
                    Upstream Saves
                  </div>
                  <ul className="space-y-2">
                    {migratable.map((item) => (
                      <li
                        key={item.saveId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#df9470] bg-[#fff3ec] px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-bold text-[#181a1d]">
                            {item.sourceProjectTitle} · {item.slotKey}
                          </div>
                          <div className="font-mono text-[10px] text-[#4e5258]">
                            rev {item.revision} · {formatBytes(item.sizeBytes, locale)}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busyKey === `import:${item.saveId}`}
                          onClick={() => {
                            playKeyClick();
                            void handleImportSave(item);
                          }}
                          className="hw-btn-orange inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
                        >
                          <Import className="h-3 w-3" aria-hidden="true" />
                          {dict.sdk.migrateSave}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {saves.length === 0 ? (
                <div className="hw-well p-4 text-xs text-[#45494f]">
                  No cloud save slots stored yet. Play in sandbox to persist progress.
                </div>
              ) : (
                <ul className="space-y-2">
                  {saves.map((save) => (
                    <li
                      key={save.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2.5 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono font-bold text-[#181a1d]">{save.slotKey}</span>
                          <span className="rounded bg-[#25282c] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#ffd400]">
                            r{save.revision}
                          </span>
                          {save.migratedFromProjectSlug ? (
                            <span className="rounded border border-[#7cb0c4] bg-[#d7edf5] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#094359]">
                              {save.migratedFromProjectSlug}
                            </span>
                          ) : null}
                        </div>
                        <div className="font-mono text-[10px] text-[#4e5258]">
                          {formatBytes(save.sizeBytes, locale)} ·{" "}
                          {formatRelativeDate(save.updatedAt, locale)}
                        </div>
                      </div>

                      {confirmDeleteKey === save.slotKey ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busyKey === `del:${save.slotKey}`}
                            onClick={() => {
                              playKeyClick();
                              void handleDeleteSave(save.slotKey);
                            }}
                            className="hw-btn-danger inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
                          >
                            {dict.common.confirmDelete}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              playKeyClick();
                              setConfirmDeleteKey(null);
                            }}
                            className="hw-btn-pill inline-flex min-h-8 items-center rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
                          >
                            {dict.common.cancel}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={busyKey === `del:${save.slotKey}`}
                          onClick={() => {
                            playKeyClick();
                            setConfirmDeleteKey(save.slotKey);
                          }}
                          aria-label={`${dict.common.delete} ${save.slotKey}`}
                          className="hw-btn-pill inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase text-[#841426]"
                        >
                          <Trash2 className="h-3 w-3" aria-hidden="true" />
                          {dict.common.delete}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      ) : (
        <div
          role="tabpanel"
          id="cloud-saves-panel-ghosts"
          aria-labelledby="cloud-saves-tab-ghosts"
          className="mt-4 space-y-3"
        >
          <div className="flex items-center justify-between">
            <span className="font-mono text-[10px] font-bold uppercase text-[#4e5258]">
              {scope === "lineage" ? "Lineage Replays" : "Local Replays"}
            </span>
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
          </div>

          {ghosts.length === 0 ? (
            <div className="hw-well p-4 text-xs text-[#45494f]">No ghost replays yet.</div>
          ) : (
            <ul className="space-y-1.5">
              {ghosts.map((g) => (
                <li
                  key={g.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="truncate font-bold text-[#181a1d]">{g.title}</div>
                    <div className="truncate font-mono text-[10px] text-[#4e5258]">
                      {g.displayName} · {g.projectSlug} ·{" "}
                      {new Intl.NumberFormat(resolveIntlLocale(locale), {
                        minimumFractionDigits: 1,
                        maximumFractionDigits: 1,
                      }).format(g.durationMs / 1000)}
                      s
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-sm font-bold tabular-nums text-[#0b6b49]">
                    {numberFmt.format(g.score)}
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
