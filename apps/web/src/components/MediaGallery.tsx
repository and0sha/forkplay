"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Expand, Film, ImageIcon, Trash2 } from "lucide-react";
import type { ProjectMediaItem } from "@forkplay/shared";
import { getDictionary, type Locale } from "@forkplay/shared/i18n";
import { playKeyClick } from "@/lib/sfx";
import { cn } from "@/lib/utils";
import { DialogModal } from "@/components/DialogModal";
import { HardwarePanel } from "@/components/HardwarePrimitives";

export interface MediaGalleryProps {
  projectTitle: string;
  items: ProjectMediaItem[];
  fallbackCoverUrl?: string | null;
  canManage?: boolean;
  onDeleteMedia?: (mediaId: string) => Promise<void> | void;
  locale?: Locale;
}

function getKindBadge(kind: ProjectMediaItem["kind"]): string {
  switch (kind) {
    case "COVER":
      return "COVER";
    case "SCREENSHOT":
      return "SHOT";
    case "GIF":
      return "GIF";
    case "VIDEO":
      return "VIDEO";
  }
}

export function MediaGallery({
  projectTitle,
  items,
  fallbackCoverUrl,
  canManage = false,
  onDeleteMedia,
  locale = "en",
}: MediaGalleryProps) {
  const t = getDictionary(locale);
  const [activeIndex, setActiveIndex] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const displayItems = useMemo<ProjectMediaItem[]>(() => {
    if (items.length > 0) return items;
    if (!fallbackCoverUrl) return [];
    return [
      {
        id: "fallback-cover",
        projectId: "fallback",
        kind: "COVER",
        url: fallbackCoverUrl,
        thumbnailUrl: fallbackCoverUrl,
        storageKey: null,
        mimeType: "image/jpeg",
        width: null,
        height: null,
        durationSeconds: null,
        caption: projectTitle,
        sortOrder: 0,
        createdAt: "",
      },
    ];
  }, [items, fallbackCoverUrl, projectTitle]);

  useEffect(() => {
    if (activeIndex >= displayItems.length) {
      setActiveIndex(Math.max(0, displayItems.length - 1));
    }
  }, [activeIndex, displayItems.length]);

  const activeItem = displayItems[activeIndex] ?? null;
  const hasMultiple = displayItems.length > 1;

  function goPrev() {
    if (!hasMultiple) return;
    playKeyClick();
    setActiveIndex((prev) => (prev - 1 + displayItems.length) % displayItems.length);
  }

  function goNext() {
    if (!hasMultiple) return;
    playKeyClick();
    setActiveIndex((prev) => (prev + 1) % displayItems.length);
  }

  async function handleDelete(mediaId: string) {
    if (!onDeleteMedia || mediaId === "fallback-cover") return;
    playKeyClick();
    setDeletingId(mediaId);
    try {
      await onDeleteMedia(mediaId);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  }

  if (!activeItem) {
    return (
      <HardwarePanel header={t.project.media}>
        <div className="hw-well flex min-h-40 flex-col items-center justify-center gap-2 p-6 text-center">
          <ImageIcon className="h-6 w-6 text-[#4e5258]" aria-hidden="true" />
          <span className="font-mono text-xs font-bold uppercase text-[#4e5258]">No Media Yet</span>
        </div>
      </HardwarePanel>
    );
  }

  return (
    <>
      <HardwarePanel
        header={t.project.media}
        rightSlot={
          <div className="flex items-center gap-2">
            <span className="hw-lcd px-2 py-0.5 font-mono text-[10px] font-bold text-[#112418]">
              {activeIndex + 1} / {displayItems.length}
            </span>
            <button
              type="button"
              onClick={() => {
                playKeyClick();
                setLightboxOpen(true);
              }}
              aria-label="Open media lightbox"
              className="hw-btn-pill inline-flex min-h-7 items-center gap-1 rounded px-2 py-0.5 font-mono text-[10px] font-bold uppercase"
            >
              <Expand className="h-3 w-3" aria-hidden="true" />
              Zoom
            </button>
          </div>
        }
      >
        <div className="space-y-3">
          {/* Primary Viewport */}
          <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-[#25282c] bg-[#141619] shadow-[inset_0_2px_8px_rgba(0,0,0,0.6)]">
            {activeItem.kind === "VIDEO" ? (
              <video
                key={activeItem.id}
                src={activeItem.url}
                poster={activeItem.thumbnailUrl ?? undefined}
                controls
                playsInline
                preload="metadata"
                className="h-full w-full object-contain"
              />
            ) : (
              <img
                src={activeItem.url}
                alt={activeItem.caption || `${projectTitle} ${activeItem.kind.toLowerCase()}`}
                className="h-full w-full object-cover"
              />
            )}

            <span className="absolute left-2.5 top-2.5 rounded border border-white/20 bg-[#181a1d]/85 px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#ffd400]">
              {getKindBadge(activeItem.kind)}
            </span>

            {hasMultiple ? (
              <>
                <button
                  type="button"
                  onClick={goPrev}
                  aria-label="Previous media"
                  className="hw-btn-pill absolute left-2.5 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-[#f4f4f0]/90"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={goNext}
                  aria-label="Next media"
                  className="hw-btn-pill absolute right-2.5 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full bg-[#f4f4f0]/90"
                >
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </>
            ) : null}
          </div>

          {activeItem.caption ||
          (canManage && items.length > 0 && activeItem.id !== "fallback-cover" && onDeleteMedia) ? (
            <div className="flex items-center justify-between gap-2 px-1">
              <p className="truncate font-mono text-xs text-[#3a3e44]">
                {activeItem.caption ?? ""}
              </p>
              {canManage &&
              items.length > 0 &&
              activeItem.id !== "fallback-cover" &&
              onDeleteMedia ? (
                confirmDeleteId === activeItem.id ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={deletingId === activeItem.id}
                      onClick={() => void handleDelete(activeItem.id)}
                      className="hw-btn-danger inline-flex min-h-8 items-center gap-1 rounded px-2 py-1 font-mono text-[10px] font-bold uppercase"
                    >
                      {t.common.confirmDelete}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        setConfirmDeleteId(null);
                      }}
                      className="hw-btn-pill inline-flex min-h-8 items-center rounded px-2 py-1 font-mono text-[10px] font-bold uppercase"
                    >
                      {t.common.cancel}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={deletingId === activeItem.id}
                    onClick={() => {
                      playKeyClick();
                      setConfirmDeleteId(activeItem.id);
                    }}
                    className="hw-btn-danger inline-flex min-h-8 shrink-0 items-center gap-1 rounded px-2 py-1 font-mono text-[10px] font-bold uppercase"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    {t.common.delete}
                  </button>
                )
              ) : null}
            </div>
          ) : null}

          {/* Thumbnail Strip */}
          {hasMultiple ? (
            <div className="flex gap-2 overflow-x-auto pb-1">
              {displayItems.map((item, idx) => {
                const selected = idx === activeIndex;
                const thumbSrc = item.thumbnailUrl || item.url;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      playKeyClick();
                      setActiveIndex(idx);
                    }}
                    aria-pressed={selected}
                    aria-label={`View ${getKindBadge(item.kind)} ${idx + 1}`}
                    className={cn(
                      "group relative h-16 w-28 shrink-0 overflow-hidden rounded-lg border-2 bg-[#141619] transition",
                      selected
                        ? "border-[#c93b00] shadow-[0_0_0_1px_#c93b00]"
                        : "border-[#9c9c92] opacity-80 hover:opacity-100",
                    )}
                  >
                    {item.kind === "VIDEO" && !item.thumbnailUrl ? (
                      <div className="flex h-full w-full items-center justify-center bg-[#1e2126] text-[#ffd400]">
                        <Film className="h-5 w-5" aria-hidden="true" />
                      </div>
                    ) : (
                      <img
                        src={thumbSrc}
                        alt={item.caption || `${projectTitle} thumbnail ${idx + 1}`}
                        className="h-full w-full object-cover"
                      />
                    )}
                    <span className="absolute bottom-1 right-1 rounded bg-black/75 px-1 py-0.5 font-mono text-[9px] font-bold uppercase text-white">
                      {getKindBadge(item.kind)}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </HardwarePanel>

      {/* Lightbox Modal (renders <h2> via DialogModal, zero <h1>) */}
      <DialogModal
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        title={`${projectTitle} // ${t.project.media}`}
        subtitle={activeItem.caption ?? undefined}
        maxWidthClass="max-w-5xl"
      >
        <div className="space-y-3">
          <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-[#25282c] bg-[#101316]">
            {activeItem.kind === "VIDEO" ? (
              <video
                key={`lb-${activeItem.id}`}
                src={activeItem.url}
                poster={activeItem.thumbnailUrl ?? undefined}
                controls
                playsInline
                className="h-full w-full object-contain"
              />
            ) : (
              <img
                src={activeItem.url}
                alt={activeItem.caption || `${projectTitle} preview`}
                className="h-full w-full object-contain"
              />
            )}
          </div>
          {hasMultiple ? (
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={goPrev}
                className="hw-btn-pill inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                Prev
              </button>
              <span className="font-mono text-xs font-bold text-[#45494f]">
                {activeIndex + 1} / {displayItems.length}
              </span>
              <button
                type="button"
                onClick={goNext}
                className="hw-btn-pill inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
              >
                Next
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
      </DialogModal>
    </>
  );
}
