"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Edit3, FileText, Lock, Plus, Trash2 } from "lucide-react";
import type { DevlogItem, DevlogVisibility } from "@forkplay/shared";
import { translate, type Locale } from "@forkplay/shared/i18n";
import { withCsrfHeaders } from "@/lib/api";
import { useAuth } from "@/components/Providers";
import { playKeyClick } from "@/lib/sfx";
import { cn, formatRelativeDate } from "@/lib/utils";

export interface DevlogsPanelProps {
  slug: string;
  isCreatorOrMod?: boolean;
  isActivePatron?: boolean;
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

function MarkdownBlocks({ markdown }: { markdown: string }) {
  const lines = markdown.split(/\r?\n/);
  return (
    <div className="space-y-1.5 text-sm leading-relaxed text-[#2d3138]">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={idx} className="h-1" aria-hidden="true" />;
        if (trimmed.startsWith("### ")) {
          return (
            <h3 key={idx} className="pt-1 font-mono text-xs font-bold uppercase text-[#181a1d]">
              {trimmed.slice(4)}
            </h3>
          );
        }
        if (trimmed.startsWith("## ") || trimmed.startsWith("# ")) {
          const text = trimmed.startsWith("## ") ? trimmed.slice(3) : trimmed.slice(2);
          return (
            <h3 key={idx} className="pt-1 text-sm font-bold text-[#181a1d]">
              {text}
            </h3>
          );
        }
        if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#c93b00]" />
              <span>{trimmed.slice(2)}</span>
            </div>
          );
        }
        return (
          <p key={idx} className="break-words">
            {line}
          </p>
        );
      })}
    </div>
  );
}

export function DevlogsPanel({
  slug,
  isCreatorOrMod = false,
  isActivePatron = false,
  locale = "en",
}: DevlogsPanelProps) {
  const { user, openAuthModal } = useAuth();
  const [devlogs, setDevlogs] = useState<DevlogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [composerOpen, setComposerOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [bodyMarkdown, setBodyMarkdown] = useState("");
  const [visibility, setVisibility] = useState<DevlogVisibility>("PUBLIC");
  const [releaseTag, setReleaseTag] = useState("");
  const [coverMediaUrl, setCoverMediaUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const loadDevlogs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchJson<{ devlogs: DevlogItem[] }>(
        `/api/projects/${encodeURIComponent(slug)}/devlogs`,
      );
      setDevlogs(data.devlogs ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load devlogs");
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    void loadDevlogs();
  }, [loadDevlogs, user?.id, isActivePatron]);

  function resetForm() {
    setEditingId(null);
    setTitle("");
    setBodyMarkdown("");
    setVisibility("PUBLIC");
    setReleaseTag("");
    setCoverMediaUrl("");
  }

  function startEdit(item: DevlogItem) {
    setEditingId(item.id);
    setTitle(item.title);
    setBodyMarkdown(item.bodyMarkdown ?? "");
    setVisibility(item.visibility);
    setReleaseTag(item.releaseTag ?? "");
    setCoverMediaUrl(item.coverMediaUrl ?? "");
    setComposerOpen(true);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const payload = {
        title: title.trim(),
        bodyMarkdown: bodyMarkdown.trim(),
        visibility,
        releaseTag: releaseTag.trim() ? releaseTag.trim() : null,
        coverMediaUrl: coverMediaUrl.trim() ? coverMediaUrl.trim() : null,
      };

      if (editingId) {
        await fetchJson(
          `/api/projects/${encodeURIComponent(slug)}/devlogs/${encodeURIComponent(editingId)}`,
          {
            method: "PATCH",
            body: JSON.stringify(payload),
          },
        );
      } else {
        await fetchJson(`/api/projects/${encodeURIComponent(slug)}/devlogs`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
      }
      resetForm();
      setComposerOpen(false);
      await loadDevlogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save devlog");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(devlogId: string) {
    setBusy(true);
    setError(null);
    try {
      await fetchJson(
        `/api/projects/${encodeURIComponent(slug)}/devlogs/${encodeURIComponent(devlogId)}`,
        { method: "DELETE" },
      );
      setConfirmDeleteId(null);
      await loadDevlogs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete devlog");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="hw-plate min-w-0 p-5" aria-labelledby="devlogs-panel-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <FileText className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
          <h2
            id="devlogs-panel-heading"
            className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]"
          >
            {translate(locale, "project.devlogs")}
          </h2>
          <span className="rounded border border-[#bdbdb4] bg-[#ecece6] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#3a3e44]">
            {devlogs.length}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {isCreatorOrMod ? (
            <button
              type="button"
              onClick={() => {
                playKeyClick();
                if (composerOpen && editingId) {
                  resetForm();
                } else {
                  setComposerOpen((prev) => !prev);
                }
              }}
              className="hw-btn-orange inline-flex min-h-8 items-center gap-1 rounded-lg px-3 font-mono text-[11px] font-bold uppercase"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {composerOpen ? translate(locale, "common.close") : "Post"}
            </button>
          ) : null}
          <span className="hw-dots hidden h-3 w-10 sm:inline-block" aria-hidden="true" />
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

      {isCreatorOrMod && composerOpen ? (
        <form onSubmit={handleSubmit} className="hw-well mt-4 space-y-3 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="devlog-title"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Title
              </label>
              <input
                id="devlog-title"
                type="text"
                required
                minLength={3}
                maxLength={160}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Update title"
                className="hw-input min-h-9 w-full px-3 text-sm"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label
                  htmlFor="devlog-visibility"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  Access
                </label>
                <select
                  id="devlog-visibility"
                  value={visibility}
                  onChange={(e) => setVisibility(e.target.value as DevlogVisibility)}
                  className="hw-input min-h-9 w-full px-2.5 font-mono text-xs"
                >
                  <option value="PUBLIC">Public</option>
                  <option value="PATRON_ONLY">{translate(locale, "project.lockedPatron")}</option>
                </select>
              </div>
              <div>
                <label
                  htmlFor="devlog-release-tag"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  Tag
                </label>
                <input
                  id="devlog-release-tag"
                  type="text"
                  maxLength={64}
                  value={releaseTag}
                  onChange={(e) => setReleaseTag(e.target.value)}
                  placeholder="v1.0"
                  className="hw-input min-h-9 w-full px-2.5 font-mono text-xs"
                />
              </div>
            </div>
          </div>

          <div>
            <label
              htmlFor="devlog-cover-url"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Media URL
            </label>
            <input
              id="devlog-cover-url"
              type="text"
              value={coverMediaUrl}
              onChange={(e) => setCoverMediaUrl(e.target.value)}
              placeholder="/media/... or https://..."
              className="hw-input min-h-9 w-full px-3 font-mono text-xs"
            />
          </div>

          <div>
            <label
              htmlFor="devlog-body"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Markdown
            </label>
            <textarea
              id="devlog-body"
              required
              minLength={10}
              maxLength={20000}
              rows={4}
              value={bodyMarkdown}
              onChange={(e) => setBodyMarkdown(e.target.value)}
              placeholder="Write patch notes, shader breakdown, or patron preview..."
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                playKeyClick();
                resetForm();
                setComposerOpen(false);
              }}
              className="hw-btn-pill min-h-9 rounded-lg px-3 font-mono text-xs font-bold uppercase"
            >
              {translate(locale, "common.cancel")}
            </button>
            <button
              type="submit"
              disabled={busy}
              className="hw-btn-orange min-h-9 rounded-lg px-4 font-mono text-xs font-bold uppercase"
            >
              {busy ? translate(locale, "common.loading") : translate(locale, "common.save")}
            </button>
          </div>
        </form>
      ) : null}

      {loading ? (
        <p className="mt-4 font-mono text-xs text-[#45494f]">
          {translate(locale, "common.loading")}
        </p>
      ) : devlogs.length === 0 ? (
        <div className="hw-well mt-4 p-4 text-xs text-[#45494f]">No devlogs published yet.</div>
      ) : (
        <ul className="mt-4 space-y-3">
          {devlogs.map((item) => (
            <li
              key={item.id}
              className="min-w-0 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="truncate text-base font-bold text-[#181a1d]">{item.title}</h3>
                    <span
                      className={cn(
                        "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase",
                        item.visibility === "PATRON_ONLY"
                          ? "border-[#c9a32a] bg-[#fff1b8] text-[#5c3d00]"
                          : "border-[#78a68a] bg-[#d4e8da] text-[#114429]",
                      )}
                    >
                      {item.visibility === "PATRON_ONLY" ? (
                        <>
                          <Lock className="h-3 w-3" aria-hidden="true" />
                          {translate(locale, "project.lockedPatron")}
                        </>
                      ) : (
                        "PUBLIC"
                      )}
                    </span>
                    {item.releaseTag ? (
                      <span className="rounded border border-[#bdbdb4] bg-[#ecece6] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#2d3138]">
                        {item.releaseTag}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-[#4e5258]">
                    {item.authorName} · {formatRelativeDate(item.createdAt, locale)}
                  </div>
                </div>

                {isCreatorOrMod ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        startEdit(item);
                      }}
                      aria-label={`${translate(locale, "common.edit")} ${item.title}`}
                      className="hw-btn-pill inline-flex min-h-8 items-center gap-1 rounded-md px-2 font-mono text-[10px] font-bold uppercase"
                    >
                      <Edit3 className="h-3 w-3" aria-hidden="true" />
                      {translate(locale, "common.edit")}
                    </button>
                    {confirmDeleteId === item.id ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            playKeyClick();
                            void handleDelete(item.id);
                          }}
                          className="hw-btn-danger inline-flex min-h-8 items-center gap-1 rounded-md px-2 font-mono text-[10px] font-bold uppercase"
                        >
                          {translate(locale, "common.confirmDelete")}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            playKeyClick();
                            setConfirmDeleteId(null);
                          }}
                          className="hw-btn-pill inline-flex min-h-8 items-center rounded-md px-2 font-mono text-[10px] font-bold uppercase"
                        >
                          {translate(locale, "common.cancel")}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          playKeyClick();
                          setConfirmDeleteId(item.id);
                        }}
                        aria-label={`${translate(locale, "common.delete")} ${item.title}`}
                        className="hw-btn-pill inline-flex min-h-8 items-center gap-1 rounded-md px-2 font-mono text-[10px] font-bold uppercase text-[#841426]"
                      >
                        <Trash2 className="h-3 w-3" aria-hidden="true" />
                        {translate(locale, "common.delete")}
                      </button>
                    )}
                  </div>
                ) : null}
              </div>

              {item.locked ? (
                <div className="hw-lcd mt-3 flex flex-wrap items-center justify-between gap-2 px-3.5 py-3">
                  <div className="flex items-center gap-2 font-mono text-xs font-bold text-[#112418]">
                    <Lock className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
                    <span>{translate(locale, "project.lockedPatron")}</span>
                  </div>
                  {!user ? (
                    <button
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        openAuthModal();
                      }}
                      className="hw-btn-pill rounded px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
                    >
                      {translate(locale, "nav.signIn")}
                    </button>
                  ) : (
                    <span className="font-mono text-[10px] uppercase text-[#1f422c]">
                      {translate(locale, "project.subscribe")}
                    </span>
                  )}
                </div>
              ) : (
                <div className="mt-3 space-y-3">
                  {item.coverMediaUrl ? (
                    <div className="overflow-hidden rounded-lg border border-[#c4c4bb] bg-[#181a1d]">
                      <img
                        src={item.coverMediaUrl}
                        alt={item.title}
                        className="max-h-60 w-full object-cover"
                      />
                    </div>
                  ) : null}
                  {item.bodyMarkdown ? <MarkdownBlocks markdown={item.bodyMarkdown} /> : null}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
