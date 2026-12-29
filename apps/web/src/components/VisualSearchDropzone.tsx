"use client";

import Link from "next/link";
import { useRef, useState, type DragEvent } from "react";
import { ImagePlus, Search, Sparkles, Upload } from "lucide-react";
import type { VisualSearchResponse, VisualSearchResult } from "@forkplay/shared";
import { withCsrfHeaders } from "@/lib/api";
import { cn, getProjectCoverUrl } from "@/lib/utils";
import { playKeyClick } from "@/lib/sfx";
import { useT } from "./I18nProvider";

export interface VisualPresetCover {
  slug: string;
  label: string;
  url: string;
}

const FALLBACK_PRESET_COVERS: readonly VisualPresetCover[] = [
  { slug: "coral-drift", label: "Coral", url: "/covers/coral-drift.jpg" },
  { slug: "whale-slam", label: "Whale", url: "/covers/whale-slam.jpg" },
  { slug: "juniwick-planets", label: "Planets", url: "/covers/juniwick-planets.jpg" },
  { slug: "eyes-of-a-squirrel", label: "Forest", url: "/covers/eyes-of-a-squirrel.jpg" },
];

interface VisualSearchDropzoneProps {
  limit?: number;
  presetCovers?: VisualPresetCover[];
  onSelectProject?: (slug: string) => void;
  className?: string;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("Failed to read image file"));
    reader.readAsDataURL(file);
  });
}

export function VisualSearchDropzone({
  limit = 6,
  presetCovers,
  onSelectProject,
  className,
}: VisualSearchDropzoneProps) {
  const { dict } = useT();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const presets = presetCovers && presetCovers.length > 0 ? presetCovers : FALLBACK_PRESET_COVERS;

  const [dragging, setDragging] = useState(false);
  const [imageUrlInput, setImageUrlInput] = useState("");
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const [textHint, setTextHint] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<VisualSearchResponse | null>(null);

  async function runVisualSearch(payload: {
    file?: File;
    imageDataUrl?: string;
    imageUrl?: string;
    query?: string;
  }) {
    setLoading(true);
    setError(null);
    try {
      let res: Response;
      if (payload.file) {
        const form = new FormData();
        form.append("file", payload.file);
        form.append("limit", String(limit));
        if (payload.query?.trim()) {
          form.append("query", payload.query.trim());
        }
        const headers = await withCsrfHeaders({ method: "POST" }, "/api/search/visual");
        res = await fetch("/api/search/visual", {
          method: "POST",
          headers,
          body: form,
          credentials: "include",
        });
      } else {
        const headers = await withCsrfHeaders({ method: "POST" }, "/api/search/visual");
        headers.set("Content-Type", "application/json");
        res = await fetch("/api/search/visual", {
          method: "POST",
          headers,
          credentials: "include",
          body: JSON.stringify({
            ...(payload.imageDataUrl ? { imageDataUrl: payload.imageDataUrl } : {}),
            ...(payload.imageUrl ? { imageUrl: payload.imageUrl } : {}),
            ...(payload.query?.trim() ? { query: payload.query.trim() } : {}),
            limit,
          }),
        });
      }

      const json = (await res.json().catch(() => null)) as
        (VisualSearchResponse & { error?: { message?: string } }) | null;

      if (!res.ok || !json) {
        throw new Error(json?.error?.message || `Visual search failed (${res.status})`);
      }

      setResponse(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Visual search failed");
    } finally {
      setLoading(false);
    }
  }

  async function handleFileSelected(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("Please select an image file (PNG, JPEG, WebP, GIF, SVG)");
      return;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      setPreviewSrc(dataUrl);
      setImageUrlInput("");
      await runVisualSearch({ file, query: textHint });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load image");
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    void handleFileSelected(file);
  }

  function handlePresetClick(presetUrl: string) {
    playKeyClick();
    setImageUrlInput(presetUrl);
    setPreviewSrc(presetUrl);
    void runVisualSearch({ imageUrl: presetUrl, query: textHint });
  }

  function handleUrlSubmit(e: React.FormEvent) {
    e.preventDefault();
    const targetUrl = imageUrlInput.trim();
    if (!targetUrl && !previewSrc) {
      setError("Select a screenshot, preset, or image URL");
      return;
    }
    playKeyClick();
    if (targetUrl) {
      setPreviewSrc(targetUrl);
      void runVisualSearch({ imageUrl: targetUrl, query: textHint });
    } else if (previewSrc?.startsWith("data:")) {
      void runVisualSearch({ imageDataUrl: previewSrc, query: textHint });
    }
  }

  return (
    <div className={cn("min-w-0 space-y-4", className)}>
      <div className="hw-well p-3.5 sm:p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-stretch">
          {/* Dropzone / Preview */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={cn(
              "flex min-h-[120px] min-w-0 flex-1 flex-col items-center justify-center rounded-xl border-2 border-dashed p-3 text-center transition-colors",
              dragging
                ? "border-[#c93b00] bg-[#fff3ec]"
                : "border-[#9c9c92] bg-[#f4f4f0] hover:border-[#6e7278]",
            )}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
              className="hidden"
              onChange={(e) => void handleFileSelected(e.target.files?.[0])}
            />

            {previewSrc ? (
              <div className="flex w-full min-w-0 items-center gap-3">
                <img
                  src={previewSrc}
                  alt="Query preview"
                  className="h-20 w-20 shrink-0 rounded-lg border border-[#b5b5ac] object-cover"
                />
                <div className="min-w-0 flex-1 text-left">
                  <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#4e5258]">
                    {dict.search.visual}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      playKeyClick();
                      fileInputRef.current?.click();
                    }}
                    className="hw-btn-pill mt-2 inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 py-1 font-mono text-[11px] font-bold uppercase"
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    {dict.search.dropScreenshot}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  fileInputRef.current?.click();
                }}
                className="flex cursor-pointer flex-col items-center gap-2 text-[#3a3e44]"
              >
                <ImagePlus className="h-6 w-6 text-[#c93b00]" aria-hidden="true" />
                <span className="font-mono text-xs font-bold uppercase tracking-wider">
                  {dict.search.dropScreenshot}
                </span>
              </button>
            )}
          </div>

          {/* URL + Preset Controls */}
          <form
            onSubmit={handleUrlSubmit}
            className="flex min-w-0 flex-1 flex-col justify-between gap-2.5"
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                type="text"
                value={imageUrlInput}
                onChange={(e) => setImageUrlInput(e.target.value)}
                placeholder="/covers/coral-drift.jpg"
                aria-label="Image URL"
                className="hw-input min-h-9 min-w-0 px-2.5 py-1.5 font-mono text-xs"
              />
              <input
                type="text"
                value={textHint}
                onChange={(e) => setTextHint(e.target.value)}
                placeholder={dict.search.keyword}
                aria-label="Visual query hint"
                className="hw-input min-h-9 min-w-0 px-2.5 py-1.5 font-mono text-xs"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {presets.map((preset) => (
                  <button
                    key={preset.slug}
                    type="button"
                    onClick={() => handlePresetClick(preset.url)}
                    data-active={imageUrlInput === preset.url}
                    className="hw-btn-pill min-h-7 rounded px-2 py-1 font-mono text-[10px] font-bold uppercase"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <button
                type="submit"
                disabled={loading}
                className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-md px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
              >
                <Search className="h-3.5 w-3.5" aria-hidden="true" />
                {loading ? dict.common.loading : dict.search.visualMatch}
              </button>
            </div>
          </form>
        </div>

        {/* Query Palette Chips */}
        {response ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#c4c4bb] pt-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 font-mono text-[10px] font-bold uppercase tracking-wider text-[#4e5258]">
                <Sparkles className="h-3 w-3 text-[#a33000]" aria-hidden="true" />
                {dict.search.visualMatch}
              </span>
              {response.queryPalette.map((hex) => (
                <span
                  key={hex}
                  className="inline-flex items-center gap-1 rounded border border-[#bdbdb4] bg-[#f4f4f0] px-1.5 py-0.5 font-mono text-[10px] text-[#181a1d]"
                >
                  <span
                    className="inline-block h-2.5 w-2.5 rounded-sm border border-black/20"
                    style={{ backgroundColor: hex }}
                    aria-hidden="true"
                  />
                  {hex}
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="mt-2.5 rounded-lg border border-[#d67a8a] bg-[#fde2e6] px-3 py-2 font-mono text-xs text-[#841426]"
          >
            {error}
          </div>
        ) : null}
      </div>

      {/* Results Grid / Empty State */}
      {response && response.results.length === 0 ? (
        <div className="hw-plate p-6 text-center text-sm font-medium text-[#45494f]">
          {dict.search.noVisualResults}
        </div>
      ) : response && response.results.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {response.results.map((item: VisualSearchResult) => {
            const projectWithMedia = item.project as VisualSearchResult["project"] & {
              coverMediaUrl?: string | null;
              hasSandbox?: boolean;
            };
            const thumb =
              item.matchedMediaUrl ||
              getProjectCoverUrl(projectWithMedia.slug, projectWithMedia.coverMediaUrl);
            const pct = Math.round(item.visualSimilarity * 100);
            return (
              <article
                key={item.project.id}
                className="hw-plate flex min-w-0 flex-col justify-between p-3"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <div className="h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-[#9c9c92] bg-[#181a1d]">
                    {thumb ? (
                      <img
                        src={thumb}
                        alt={`${item.project.title} preview`}
                        className="h-full w-full object-cover"
                      />
                    ) : null}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="rounded bg-[#ffe5d6] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#8c2b00]">
                        {pct}% {dict.search.visualMatch}
                      </span>
                      <span className="truncate font-mono text-[10px] uppercase text-[#4e5258]">
                        {item.project.engine}
                      </span>
                    </div>
                    <h3 className="mt-1 truncate text-sm font-bold text-[#181a1d]">
                      <Link
                        href={`/projects/${encodeURIComponent(item.project.slug)}`}
                        onClick={() => onSelectProject?.(item.project.slug)}
                        className="hover:text-[#c93b00]"
                      >
                        {item.project.title}
                      </Link>
                    </h3>
                    <p className="mt-0.5 line-clamp-2 font-mono text-[10px] text-[#45494f]">
                      {item.explanation}
                    </p>
                  </div>
                </div>

                {item.matchedPalette.length > 0 ? (
                  <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[#d0d0c8] pt-2">
                    <div className="flex items-center gap-1">
                      {item.matchedPalette.slice(0, 4).map((hex) => (
                        <span
                          key={hex}
                          title={hex}
                          className="inline-block h-3 w-5 rounded border border-black/15"
                          style={{ backgroundColor: hex }}
                        />
                      ))}
                    </div>
                    <Link
                      href={`/projects/${encodeURIComponent(item.project.slug)}`}
                      className="hw-btn-dark rounded px-2 py-1 font-mono text-[10px] font-bold uppercase"
                    >
                      {dict.deck.open}
                    </Link>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
