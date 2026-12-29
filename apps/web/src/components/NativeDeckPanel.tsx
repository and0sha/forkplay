"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Cpu, Download, Lock, Play, ShieldCheck, Square } from "lucide-react";
import type { DesktopActiveSession, NativeLaunchConfig } from "@forkplay/shared";
import { api } from "@/lib/api";
import {
  getActiveSessions,
  installNativeGame,
  isTauriDesktop,
  launchNativeGame,
  listInstalledGames,
  stopNativeGame,
  subscribeDesktopEvents,
  syncDesktopAuth,
  verifyInstalledGame,
  type InstalledNativeGame,
} from "@/lib/desktop-bridge";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";
import { playKeyClick } from "@/lib/sfx";
import { cn, formatPlaytime, toSafeHref } from "@/lib/utils";

type NativeLaunchDisplay = Omit<NativeLaunchConfig, "downloadUrl"> & {
  downloadUrl: string | null;
};

interface NativeAssetSummary {
  id: string;
  versionTag: string;
  title: string;
  url: string | null;
  sha256: string | null;
  sizeBytes: number | null;
  trustTier: string;
}

export function NativeDeckPanel({
  slug,
  refreshKey,
}: {
  slug: string;
  refreshKey?: string | number | boolean;
}) {
  const { user } = useAuth();
  const { locale, dict } = useT();
  const [desktopMode, setDesktopMode] = useState(false);
  const [gatedLocked, setGatedLocked] = useState(false);
  const [nativeLaunch, setNativeLaunch] = useState<NativeLaunchDisplay | null>(null);
  const [releaseAsset, setReleaseAsset] = useState<NativeAssetSummary | null>(null);
  const [installedGame, setInstalledGame] = useState<InstalledNativeGame | null>(null);
  const [activeSession, setActiveSession] = useState<DesktopActiveSession | null>(null);
  const [livePlaytimeSecs, setLivePlaytimeSecs] = useState<number>(0);

  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedSha, setCopiedSha] = useState(false);

  const refreshDesktopState = useCallback(async () => {
    if (!isTauriDesktop()) return;
    try {
      const [installed, sessions] = await Promise.all([listInstalledGames(), getActiveSessions()]);
      setInstalledGame(installed.find((g) => g.slug === slug) ?? null);
      const sess = sessions.find((s) => s.slug === slug) ?? null;
      setActiveSession(sess);
      if (sess) {
        setLivePlaytimeSecs(sess.verifiedPlaytimeSeconds || sess.elapsedSeconds);
      }
    } catch {
      // Desktop IPC optional if outside WebView2
    }
  }, [slug]);

  useEffect(() => {
    setDesktopMode(isTauriDesktop());
    let cancelled = false;
    const loadManifest = async () => {
      try {
        const res = await api.getProjectNativeManifest(slug);
        if (!cancelled) {
          setGatedLocked(Boolean(res.gatedLocked));
          setNativeLaunch(res.nativeLaunch);
          setReleaseAsset(res.releaseAsset);
        }
      } catch {
        if (!cancelled) {
          setGatedLocked(false);
          setNativeLaunch(null);
          setReleaseAsset(null);
        }
      } finally {
        if (!cancelled) setLoaded(true);
      }
    };
    void loadManifest();
    return () => {
      cancelled = true;
    };
  }, [slug, user?.id, refreshKey]);

  useEffect(() => {
    if (!desktopMode) return;
    void syncDesktopAuth(Boolean(user));
    void refreshDesktopState();

    let disposed = false;
    let cleanup: (() => void) | undefined;
    void subscribeDesktopEvents({
      onPlaytimeUpdate: (ev) => {
        if (disposed || ev.slug !== slug) return;
        setLivePlaytimeSecs(ev.verifiedPlaytimeSeconds || ev.elapsedSeconds);
      },
      onGameExited: (ev) => {
        if (disposed || ev.slug !== slug) return;
        setLivePlaytimeSecs(ev.verifiedPlaytimeSeconds || ev.elapsedSeconds);
        setNotice(`${dict.desktop.stop}: ${formatPlaytime(ev.elapsedSeconds, locale)}`);
        void refreshDesktopState();
      },
    }).then((fn) => {
      if (disposed) {
        fn();
        return;
      }
      cleanup = fn;
    });

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [desktopMode, user, slug, locale, dict.desktop.stop, refreshDesktopState]);

  if (!loaded || !nativeLaunch) {
    return null;
  }

  const expectedSha = releaseAsset?.sha256 || nativeLaunch.sha256 || null;
  const safeDownloadUrl = toSafeHref(nativeLaunch.downloadUrl);
  const isRunning = Boolean(activeSession) || Boolean(installedGame?.running);

  async function handleInstall() {
    if (!nativeLaunch) return;
    if (!releaseAsset?.id) {
      setError("Release asset ID is required for verified native install");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await syncDesktopAuth(Boolean(user));
      const receipt = await installNativeGame({
        slug,
        assetId: releaseAsset.id,
        runtime: nativeLaunch.runtime,
        archiveType: nativeLaunch.archiveType,
        entrypoint: nativeLaunch.entrypoint,
        args: nativeLaunch.args ?? [],
      });
      setNotice(`${dict.desktop.installed} (${receipt.version})`);
      await refreshDesktopState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Install failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerify() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const receipt = await verifyInstalledGame(slug);
      setNotice(`SHA OK: ${receipt.entrypointSha256.slice(0, 12)}…`);
      await refreshDesktopState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleLaunch() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await syncDesktopAuth(Boolean(user));
      await launchNativeGame(slug);
      setNotice(`${dict.desktop.launch}: ${slug}`);
      await refreshDesktopState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Launch failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleStop() {
    setBusy(true);
    setError(null);
    try {
      await stopNativeGame(slug);
      await refreshDesktopState();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Stop failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopySha() {
    if (!expectedSha) return;
    try {
      await navigator.clipboard.writeText(expectedSha);
      setCopiedSha(true);
      setTimeout(() => setCopiedSha(false), 1800);
    } catch {
      // ignore clipboard restriction
    }
  }

  return (
    <section className="hw-plate min-w-0 p-5" aria-labelledby="native-deck-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="native-deck-heading"
          className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]"
        >
          <Cpu className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
          {dict.desktop.nativeDeck}
        </h2>
        <span className="rounded bg-[#25282c] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#ffd400]">
          {nativeLaunch.runtime} · {nativeLaunch.versionTag}
        </span>
      </div>

      <div className="mt-3 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-3 text-xs">
        <div className="flex items-center justify-between gap-2 font-mono">
          <span className="truncate font-semibold text-[#181a1d]">{nativeLaunch.entrypoint}</span>
          {installedGame ? (
            <span
              className={cn(
                "shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-bold uppercase",
                installedGame.verified
                  ? "border-[#78a68a] bg-[#d4e8da] text-[#114429]"
                  : "border-[#d67a8a] bg-[#fde2e6] text-[#841426]",
              )}
            >
              {dict.desktop.installed}
            </span>
          ) : null}
        </div>
        {expectedSha ? (
          <button
            type="button"
            onClick={() => void handleCopySha()}
            className="mt-1.5 inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-[#45494f] hover:text-[#a33000]"
          >
            {copiedSha ? (
              <Check className="h-3.5 w-3.5 text-[#0b6b49]" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            SHA-256: {expectedSha.slice(0, 12)}…
          </button>
        ) : null}
      </div>

      {desktopMode && (isRunning || livePlaytimeSecs > 0) ? (
        <div className="hw-lcd mt-3 flex items-center justify-between px-3 py-2 font-mono text-xs">
          <span className="font-bold uppercase text-[#112418]">
            {isRunning ? "LIVE" : "SESSION"}
          </span>
          <span className="font-bold text-[#112418]">
            {formatPlaytime(livePlaytimeSecs, locale)}
          </span>
        </div>
      ) : null}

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

      {desktopMode ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {!installedGame ? (
            gatedLocked ? (
              <a
                href="#tiers"
                onClick={playKeyClick}
                className="hw-btn-yellow inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 font-mono text-xs font-bold uppercase"
              >
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                {dict.desktop.unlock}
              </a>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  playKeyClick();
                  void handleInstall();
                }}
                className="hw-btn-orange inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 font-mono text-xs font-bold uppercase"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                {dict.desktop.install}
              </button>
            )
          ) : isRunning ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                playKeyClick();
                void handleStop();
              }}
              className="hw-btn-danger inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 font-mono text-xs font-bold uppercase"
            >
              <Square className="h-3.5 w-3.5" aria-hidden="true" />
              {dict.desktop.stop}
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  playKeyClick();
                  void handleLaunch();
                }}
                className="hw-btn-orange inline-flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 font-mono text-xs font-bold uppercase"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                {dict.desktop.launch}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  playKeyClick();
                  void handleVerify();
                }}
                className="hw-btn-pill inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-3 font-mono text-xs font-bold uppercase"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-[#0b6b49]" aria-hidden="true" />
                {dict.desktop.verifySha}
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          {gatedLocked || !safeDownloadUrl ? (
            <a
              href="#tiers"
              onClick={playKeyClick}
              className="hw-btn-yellow inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 font-mono text-xs font-bold uppercase"
            >
              <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              {dict.desktop.unlock}
            </a>
          ) : (
            <a
              href={safeDownloadUrl}
              download
              onClick={playKeyClick}
              className="hw-btn-dark inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 font-mono text-xs font-bold uppercase"
            >
              <Download className="h-3.5 w-3.5 text-[#ffd400]" aria-hidden="true" />
              {dict.desktop.download}
            </a>
          )}
          <span className="font-mono text-[10px] uppercase text-[#4e5258]">
            {dict.desktop.desktopApp}
          </span>
        </div>
      )}
    </section>
  );
}
