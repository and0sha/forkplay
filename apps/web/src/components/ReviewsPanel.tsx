"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Clock, MessageSquare, Star } from "lucide-react";
import type { ProjectReviewsResponse } from "@forkplay/shared";
import { translate, type Locale } from "@forkplay/shared/i18n";
import { withCsrfHeaders } from "@/lib/api";
import { useAuth } from "@/components/Providers";
import { playKeyClick } from "@/lib/sfx";
import { cn, formatPlaytime, formatRelativeDate } from "@/lib/utils";

export interface ReviewsPanelProps {
  slug: string;
  isCreator?: boolean;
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

function formatSecondsBadge(seconds: number, locale: Locale): string {
  if (seconds < 60) return `${seconds}s`;
  return formatPlaytime(seconds, locale);
}

export function ReviewsPanel({ slug, isCreator = false, locale = "en" }: ReviewsPanelProps) {
  const { user, openAuthModal } = useAuth();
  const [data, setData] = useState<ProjectReviewsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [rating, setRating] = useState<number>(5);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  const loadReviews = useCallback(
    async (externalSignal?: AbortSignal) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const signal = externalSignal ?? controller.signal;

      setLoading(true);
      setError(null);
      try {
        const res = await fetchJson<ProjectReviewsResponse>(
          `/api/projects/${encodeURIComponent(slug)}/reviews`,
          { signal },
        );
        if (signal.aborted) return;
        setData(res);
        if (user) {
          const mine = res.reviews.find((r) => r.author.id === user.id);
          if (mine) {
            setRating(mine.rating);
            setTitle(mine.title);
            setBody(mine.body);
          }
        }
      } catch (err) {
        if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load reviews");
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
    [slug, user],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadReviews(controller.signal);
    return () => {
      controller.abort();
      abortRef.current?.abort();
    };
  }, [loadReviews]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fetchJson(`/api/projects/${encodeURIComponent(slug)}/reviews`, {
        method: "POST",
        body: JSON.stringify({
          rating,
          title: title.trim(),
          body: body.trim(),
        }),
      });
      await loadReviews();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit review");
    } finally {
      setBusy(false);
    }
  }

  const minSeconds = data?.minPlaytimeSeconds ?? 60;
  const actualSeconds = data?.viewerVerifiedPlaytimeSeconds ?? 0;

  return (
    <section className="hw-plate min-w-0 p-5" aria-labelledby="reviews-panel-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <MessageSquare className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
          <h2
            id="reviews-panel-heading"
            className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]"
          >
            {translate(locale, "project.reviews")}
          </h2>
          {data ? (
            <span className="rounded border border-[#bdbdb4] bg-[#ecece6] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#3a3e44]">
              {data.totalReviews}
            </span>
          ) : null}
        </div>

        {data ? (
          <div className="flex items-center gap-2 font-mono text-xs font-bold text-[#181a1d]">
            <Star className="h-3.5 w-3.5 fill-[#ffd400] text-[#b83600]" aria-hidden="true" />
            <span>{data.totalReviews > 0 ? data.averageRating.toFixed(1) : "—"}</span>
            <span className="hw-dots hidden h-3 w-10 sm:inline-block" aria-hidden="true" />
          </div>
        ) : null}
      </div>

      {error ? (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-[#d67a8a] bg-[#fde2e6] p-2.5 text-xs font-medium text-[#841426]"
        >
          {error}
        </div>
      ) : null}

      {/* Playtime Gate Status / Review Composer */}
      <div className="hw-well mt-4 p-4">
        {!user ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 font-mono text-xs text-[#2d3138]">
              <Clock className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
              <span>
                {translate(locale, "project.playtimeRequired")} ({minSeconds}s)
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                playKeyClick();
                openAuthModal();
              }}
              className="hw-btn-pill min-h-8 rounded-lg px-3 font-mono text-[11px] font-bold uppercase"
            >
              {translate(locale, "nav.signIn")}
            </button>
          </div>
        ) : isCreator ? (
          <div className="font-mono text-xs text-[#45494f]">
            {translate(locale, "project.playtimeRequired")}: {minSeconds}s · Creator
          </div>
        ) : !data?.viewerCanReview ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 font-mono text-xs text-[#2d3138]">
              <Clock className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
              <span className="font-bold uppercase">
                {translate(locale, "project.playtimeRequired")}
              </span>
            </div>
            <span className="rounded border border-[#c9a32a] bg-[#fff1b8] px-2 py-0.5 font-mono text-xs font-bold text-[#5c3d00]">
              {actualSeconds}s / {minSeconds}s
            </span>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1" role="group" aria-label="Star rating">
                {[1, 2, 3, 4, 5].map((star) => (
                  <button
                    key={star}
                    type="button"
                    aria-label={`${star} star${star > 1 ? "s" : ""}`}
                    aria-pressed={rating >= star}
                    onClick={() => {
                      playKeyClick();
                      setRating(star);
                    }}
                    className="rounded p-1 hover:bg-[#e5e5de]"
                  >
                    <Star
                      className={cn(
                        "h-5 w-5",
                        rating >= star ? "fill-[#ffd400] text-[#b83600]" : "text-[#9c9c92]",
                      )}
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </div>
              <span className="rounded border border-[#78a68a] bg-[#d4e8da] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#114429]">
                {formatSecondsBadge(actualSeconds, locale)} verified
              </span>
            </div>

            <input
              type="text"
              required
              minLength={2}
              maxLength={120}
              aria-label="Review headline"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Headline"
              className="hw-input min-h-9 w-full px-3 text-sm"
            />

            <textarea
              required
              minLength={10}
              maxLength={4000}
              rows={3}
              aria-label="Review body"
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Gameplay, physics, or fork quality..."
              className="hw-input w-full px-3 py-2 text-sm"
            />

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={busy}
                className="hw-btn-orange min-h-9 rounded-lg px-4 font-mono text-xs font-bold uppercase"
              >
                {busy ? translate(locale, "common.loading") : "Rate"}
              </button>
            </div>
          </form>
        )}
      </div>

      {loading ? (
        <p className="mt-4 font-mono text-xs text-[#45494f]">
          {translate(locale, "common.loading")}
        </p>
      ) : !data || data.reviews.length === 0 ? (
        <div className="mt-3 text-xs text-[#45494f]">No verified reviews yet.</div>
      ) : (
        <ul className="mt-4 space-y-3">
          {data.reviews.map((rev) => (
            <li
              key={rev.id}
              className="min-w-0 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <div
                    className="flex items-center gap-0.5"
                    aria-label={`${rev.rating} of 5 stars`}
                  >
                    {[1, 2, 3, 4, 5].map((star) => (
                      <Star
                        key={star}
                        className={cn(
                          "h-3.5 w-3.5",
                          rev.rating >= star ? "fill-[#ffd400] text-[#b83600]" : "text-[#c4c4bb]",
                        )}
                        aria-hidden="true"
                      />
                    ))}
                  </div>
                  <h3 className="text-sm font-bold text-[#181a1d]">{rev.title}</h3>
                </div>

                <span className="inline-flex items-center gap-1 rounded border border-[#78a68a] bg-[#d4e8da] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#114429]">
                  <Clock className="h-3 w-3" aria-hidden="true" />
                  {formatSecondsBadge(rev.verifiedPlaytimeSecondsAtPost, locale)}
                </span>
              </div>

              <p className="mt-2 break-words text-sm text-[#2d3138]">{rev.body}</p>

              <div className="mt-2 font-mono text-[11px] text-[#4e5258]">
                {rev.author.displayName}
                {rev.author.githubLogin ? ` (@${rev.author.githubLogin})` : ""} ·{" "}
                {formatRelativeDate(rev.createdAt, locale)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
