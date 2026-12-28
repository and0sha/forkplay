"use client";

import { useRef, useState, type DragEvent } from "react";
import { ShieldAlert, ShieldCheck, Upload } from "lucide-react";
import type { UploadedAssetSummary, UploadPurpose } from "@forkplay/shared";
import { withCsrfHeaders } from "@/lib/api";
import { cn } from "@/lib/utils";
import { playKeyClick } from "@/lib/sfx";
import { useT } from "./I18nProvider";

interface AssetUploaderProps {
  purpose: UploadPurpose;
  projectSlug?: string;
  accept?: string;
  buttonLabel?: string;
  onUploaded?: (asset: UploadedAssetSummary) => void;
  onError?: (message: string) => void;
  className?: string;
}

async function computeClientSha256(file: File): Promise<string | null> {
  if (typeof window === "undefined" || !window.crypto?.subtle) {
    return null;
  }
  try {
    const buffer = await file.arrayBuffer();
    const hashBuffer = await window.crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

function formatFileBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AssetUploader({
  purpose,
  projectSlug,
  accept,
  buttonLabel,
  onUploaded,
  onError,
  className,
}: AssetUploaderProps) {
  const { dict } = useT();
  const inputRef = useRef<HTMLInputElement>(null);

  const [dragging, setDragging] = useState(false);
  const [status, setStatus] = useState<"IDLE" | "SCANNING" | "CLEAN" | "BLOCKED">("IDLE");
  const [localSha256, setLocalSha256] = useState<string | null>(null);
  const [uploadedAsset, setUploadedAsset] = useState<UploadedAssetSummary | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleFile(file: File | undefined) {
    if (!file) return;
    setStatus("SCANNING");
    setErrorMsg(null);
    setUploadedAsset(null);

    const shaPreview = await computeClientSha256(file);
    setLocalSha256(shaPreview);

    try {
      const form = new FormData();
      form.append("purpose", purpose);
      if (projectSlug) {
        form.append("projectSlug", projectSlug);
      }
      form.append("file", file);

      const headers = await withCsrfHeaders({ method: "POST" }, "/api/uploads/direct");
      const res = await fetch("/api/uploads/direct", {
        method: "POST",
        headers,
        body: form,
        credentials: "include",
      });

      const json = (await res.json().catch(() => null)) as {
        asset?: UploadedAssetSummary;
        error?: { message?: string };
      } | null;

      if (!res.ok || !json?.asset) {
        const message = json?.error?.message || `Upload blocked (${res.status})`;
        setStatus("BLOCKED");
        setErrorMsg(message);
        onError?.(message);
        return;
      }

      setStatus("CLEAN");
      setUploadedAsset(json.asset);
      setLocalSha256(json.asset.sha256);
      onUploaded?.(json.asset);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      setStatus("BLOCKED");
      setErrorMsg(message);
      onError?.(message);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragging(false);
    void handleFile(e.dataTransfer.files?.[0]);
  }

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      className={cn(
        "hw-well min-w-0 space-y-2 p-3 transition-colors",
        dragging && "border-[#c93b00] bg-[#fff3ec]",
        className,
      )}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        aria-label={buttonLabel ?? dict.upload.uploadFile}
        className="hidden"
        onChange={(e) => void handleFile(e.target.files?.[0])}
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={status === "SCANNING"}
          onClick={() => {
            playKeyClick();
            inputRef.current?.click();
          }}
          className="hw-btn-pill inline-flex min-h-9 items-center gap-1.5 rounded-md px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
        >
          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
          {buttonLabel ?? dict.upload.uploadFile}
        </button>

        <div className="flex items-center gap-2">
          <span className="font-mono text-[10px] uppercase tracking-wider text-[#4e5258]">
            {dict.upload.sha256Auto}
          </span>

          {status === "SCANNING" ? (
            <span className="rounded border border-[#c9a32a] bg-[#fff1b8] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#5c3d00]">
              {dict.upload.scanning}
            </span>
          ) : null}

          {status === "CLEAN" ? (
            <span className="inline-flex items-center gap-1 rounded border border-[#78a68a] bg-[#d4e8da] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#114429]">
              <ShieldCheck className="h-3 w-3" aria-hidden="true" />
              {dict.upload.clean}
            </span>
          ) : null}

          {status === "BLOCKED" ? (
            <span className="inline-flex items-center gap-1 rounded border border-[#d67a8a] bg-[#fde2e6] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#841426]">
              <ShieldAlert className="h-3 w-3" aria-hidden="true" />
              {dict.upload.blocked}
            </span>
          ) : null}
        </div>
      </div>

      {uploadedAsset ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#bdbdb4] bg-[#f4f4f0] px-2.5 py-1.5 font-mono text-[11px] text-[#181a1d]">
          <span className="truncate font-semibold">{uploadedAsset.originalFilename}</span>
          <span className="text-[#4e5258]">
            {formatFileBytes(uploadedAsset.sizeBytes)} · SHA256 {uploadedAsset.sha256.slice(0, 12)}…
          </span>
        </div>
      ) : localSha256 && status === "SCANNING" ? (
        <div className="font-mono text-[10px] text-[#4e5258]">
          SHA256 {localSha256.slice(0, 16)}…
        </div>
      ) : null}

      {errorMsg ? (
        <div
          role="alert"
          className="rounded-lg border border-[#d67a8a] bg-[#fde2e6] px-2.5 py-1.5 font-mono text-[11px] text-[#841426]"
        >
          {errorMsg}
        </div>
      ) : null}
    </div>
  );
}
