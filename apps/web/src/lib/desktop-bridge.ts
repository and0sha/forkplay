"use client";

import type {
  DesktopActiveSession,
  DesktopStatus,
  NativeArchiveType,
  NativeInstallReceipt,
  NativeRuntime,
} from "@forkplay/shared";
import { api } from "@/lib/api";

export interface InstalledNativeGame {
  slug: string;
  version: string;
  runtime: NativeRuntime;
  sha256: string;
  entrypoint: string;
  entrypointSha256: string;
  installedAt: string;
  verified: boolean;
  running: boolean;
  installDir: string;
}

export interface InstallNativeGamePayload {
  slug: string;
  assetId?: string | null;
  version?: string | null;
  runtime: NativeRuntime;
  archiveType: NativeArchiveType;
  downloadUrl?: string | null;
  expectedSha256?: string | null;
  trustTier?: string | null;
  entrypoint: string;
  args?: string[];
}

export interface PlaytimeUpdatePayload {
  slug: string;
  sessionId: string | null;
  elapsedSeconds: number;
  heartbeatsSent: number;
  verifiedPlaytimeSeconds: number;
}

export interface GameExitedPayload {
  slug: string;
  sessionId: string | null;
  exitCode: number | null;
  elapsedSeconds: number;
  heartbeatsSent: number;
  verifiedPlaytimeSeconds: number;
}

interface TauriGlobal {
  core?: {
    invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
  event?: {
    listen?: <T>(
      event: string,
      handler: (ev: { payload: T }) => void,
    ) => Promise<() => void> | (() => void);
  };
}

interface WindowWithTauri {
  __TAURI__?: TauriGlobal;
  __TAURI_INTERNALS__?: {
    invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
}

export function isTauriDesktop(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as WindowWithTauri;
  return Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__?.core?.invoke);
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (typeof window === "undefined") {
    throw new Error("Tauri IPC is unavailable on server");
  }
  const w = window as unknown as WindowWithTauri;
  if (w.__TAURI__?.core?.invoke) {
    return w.__TAURI__.core.invoke<T>(cmd, args);
  }
  if (w.__TAURI_INTERNALS__?.invoke) {
    return w.__TAURI_INTERNALS__.invoke<T>(cmd, args);
  }
  throw new Error("Tauri IPC is unavailable outside desktop shell");
}

export async function getDesktopStatus(): Promise<DesktopStatus> {
  return tauriInvoke<DesktopStatus>("get_desktop_status");
}

export async function setDesktopAuth(token: string | null, apiBaseUrl?: string): Promise<boolean> {
  return tauriInvoke<boolean>("set_desktop_auth", {
    token,
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
  });
}

export async function syncDesktopAuth(isAuthenticated: boolean): Promise<boolean> {
  if (!isTauriDesktop()) return false;
  if (!isAuthenticated) {
    return setDesktopAuth(null);
  }
  try {
    const res = await api.getDesktopToken();
    return await setDesktopAuth(res.token);
  } catch {
    return false;
  }
}

export async function listInstalledGames(): Promise<InstalledNativeGame[]> {
  return tauriInvoke<InstalledNativeGame[]>("list_installed_games");
}

export async function installNativeGame(
  request: InstallNativeGamePayload,
): Promise<NativeInstallReceipt> {
  return tauriInvoke<NativeInstallReceipt>("install_native_game", { request });
}

export async function verifyInstalledGame(slug: string): Promise<NativeInstallReceipt> {
  return tauriInvoke<NativeInstallReceipt>("verify_installed_game", { slug });
}

export async function launchNativeGame(
  slug: string,
  extraArgs?: string[],
): Promise<DesktopActiveSession> {
  return tauriInvoke<DesktopActiveSession>("launch_native_game", {
    slug,
    ...(extraArgs ? { extraArgs } : {}),
  });
}

export async function stopNativeGame(slug: string): Promise<boolean> {
  return tauriInvoke<boolean>("stop_native_game", { slug });
}

export async function getActiveSessions(): Promise<DesktopActiveSession[]> {
  return tauriInvoke<DesktopActiveSession[]>("get_active_sessions");
}

export async function subscribeDesktopEvents(handlers: {
  onPlaytimeUpdate?: (payload: PlaytimeUpdatePayload) => void;
  onGameExited?: (payload: GameExitedPayload) => void;
}): Promise<() => void> {
  if (typeof window === "undefined") return () => undefined;
  const w = window as unknown as WindowWithTauri;
  const listen = w.__TAURI__?.event?.listen;
  if (!listen) return () => undefined;

  const unlisteners: Array<() => void> = [];
  if (handlers.onPlaytimeUpdate) {
    const u1 = await listen<PlaytimeUpdatePayload>("forkplay://playtime-update", (ev) => {
      handlers.onPlaytimeUpdate?.(ev.payload);
    });
    if (typeof u1 === "function") unlisteners.push(u1);
  }
  if (handlers.onGameExited) {
    const u2 = await listen<GameExitedPayload>("forkplay://game-exited", (ev) => {
      handlers.onGameExited?.(ev.payload);
    });
    if (typeof u2 === "function") unlisteners.push(u2);
  }

  return () => {
    for (const unlisten of unlisteners) {
      unlisten();
    }
  };
}
