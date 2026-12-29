"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Maximize2, Radio, RefreshCw, ShieldCheck, Trophy, Zap } from "lucide-react";
import {
  CreateGhostReplayRequestSchema,
  CreateRoomRequestSchema,
  JoinRoomRequestSchema,
  RoomCodeSchema,
  SandboxPostMessageSchema,
  SlotKeySchema,
  UpsertCloudSaveRequestSchema,
  type CloudSaveRecord,
  type CreateOrJoinRoomResponse,
  type GhostReplay,
  type IceServerConfig,
  type MigratableParentSave,
  type MultiplayerPeerSummary,
  type MultiplayerRoomMode,
  type MultiplayerRoomSummary,
  type SandboxRuntimeType,
  type UserSummary,
} from "@forkplay/shared";
import { getDictionary, type Locale } from "@forkplay/shared/i18n";
import { api, withCsrfHeaders } from "@/lib/api";
import { playKeyClick } from "@/lib/sfx";
import { cn } from "@/lib/utils";
import { DialogModal } from "@/components/DialogModal";

export interface PlaySandboxModalProps {
  open: boolean;
  onClose: () => void;
  projectSlug: string;
  projectTitle: string;
  launchUrl: string;
  runtimeType?: SandboxRuntimeType;
  allowPointerLock?: boolean;
  user?: UserSummary | null;
  locale?: Locale;
  initialRoomSession?: CreateOrJoinRoomResponse | null;
  onPlaytimeRecorded?: (addedSeconds: number) => void;
  onScoreSubmitted?: (boardKey: string, score: number) => void;
  onAchievementUnlocked?: (code: string) => void;
  onCloudSaveUpdated?: () => void;
  onMultiplayerUpdated?: () => void;
}

const MAX_PENDING_SDK_RPCS = 32;

const SANDBOX_MP_ARIA: Record<
  Locale,
  {
    p2pToggleAria: string;
    consentAria: string;
  }
> = {
  en: {
    p2pToggleAria: "Toggle P2P WebRTC transport (shares IP with peers when enabled)",
    consentAria: "Multiplayer connection confirmation",
  },
  ru: {
    p2pToggleAria: "Включить P2P WebRTC (при включении раскрывает IP пирам)",
    consentAria: "Подтверждение подключения к комнате",
  },
  ja: {
    p2pToggleAria: "P2P WebRTC 通信を切り替え（有効時はピアにIPを共有）",
    consentAria: "マルチプレイ接続の確認",
  },
};

interface PendingMultiplayerConsent {
  action: "create" | "join";
  roomCode: string;
  roomName: string;
  mode: MultiplayerRoomMode;
  resolve: (allowed: boolean) => void;
}

interface HostMultiplayerState {
  roomCode: string;
  peerId: string;
  displayName: string;
  joinToken: string;
  mode: MultiplayerRoomMode;
  serverMode: MultiplayerRoomMode;
  iceServers: IceServerConfig[];
  serverIceServers: IceServerConfig[];
  ws: WebSocket | null;
  peers: MultiplayerPeerSummary[];
  rtcPeers: Map<string, RTCPeerConnection>;
  dataChannels: Map<string, RTCDataChannel>;
}

function formatMmSs(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function normalizeOriginOrEmpty(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

function resolveSandboxLaunchUrl(launchUrl: string, healthSandboxUrl?: string): string {
  const trimmed = launchUrl.trim();
  if (!trimmed.startsWith("/api/sandbox/")) {
    return trimmed;
  }
  const configuredOrigin =
    normalizeOriginOrEmpty(process.env.NEXT_PUBLIC_SANDBOX_URL) ||
    normalizeOriginOrEmpty(healthSandboxUrl) ||
    normalizeOriginOrEmpty(process.env.NEXT_PUBLIC_API_URL);
  if (configuredOrigin) {
    return `${configuredOrigin}${trimmed}`;
  }
  if (
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")
  ) {
    return `${window.location.protocol}//${window.location.hostname}:3001${trimmed}`;
  }
  return `http://127.0.0.1:3001${trimmed}`;
}

// Strip all PII / secrets before crossing postMessage boundary to opaque null-origin iframe
function sanitizeCloudSaveForIframe(save: CloudSaveRecord) {
  return {
    id: save.id,
    projectSlug: save.projectSlug,
    slotKey: save.slotKey,
    revision: save.revision,
    schemaVersion: save.schemaVersion,
    migratedFromProjectSlug: save.migratedFromProjectSlug ?? null,
    stateJson: save.stateJson,
    stateSha256: save.stateSha256,
    sizeBytes: save.sizeBytes,
    playtimeSeconds: save.playtimeSeconds,
    createdAt: save.createdAt,
    updatedAt: save.updatedAt,
  };
}

function sanitizeMigratableSaveForIframe(item: MigratableParentSave) {
  return {
    saveId: item.saveId,
    sourceProjectSlug: item.sourceProjectSlug,
    sourceProjectTitle: item.sourceProjectTitle,
    slotKey: item.slotKey,
    revision: item.revision,
    schemaVersion: item.schemaVersion,
    sizeBytes: item.sizeBytes,
    playtimeSeconds: item.playtimeSeconds,
    depth: item.depth,
    updatedAt: item.updatedAt,
  };
}

function sanitizeGhostForIframe(ghost: GhostReplay) {
  return {
    id: ghost.id,
    projectSlug: ghost.projectSlug,
    projectTitle: ghost.projectTitle,
    displayName: ghost.displayName,
    boardKey: ghost.boardKey,
    title: ghost.title,
    durationMs: ghost.durationMs,
    score: ghost.score,
    tickRateHz: ghost.tickRateHz,
    framesJson: ghost.framesJson,
    framesSha256: ghost.framesSha256,
    metadataJson: ghost.metadataJson,
    scope: ghost.scope,
    createdAt: ghost.createdAt,
  };
}

function sanitizeRoomSummaryForIframe(room: MultiplayerRoomSummary) {
  return {
    roomCode: room.roomCode,
    projectSlug: room.projectSlug,
    projectTitle: room.projectTitle,
    hostPeerId: room.hostPeerId,
    name: room.name,
    mode: room.mode,
    maxPlayers: room.maxPlayers,
    activePlayers: room.activePlayers,
    isPublic: room.isPublic,
    allowForks: room.allowForks,
    hasPassword: room.hasPassword,
    status: room.status,
    metadataJson: room.metadataJson,
    createdAt: room.createdAt,
    expiresAt: room.expiresAt,
  };
}

function sanitizeSessionForIframe(res: CreateOrJoinRoomResponse) {
  return {
    room: sanitizeRoomSummaryForIframe(res.room),
    roomCode: res.room.roomCode,
    peerId: res.peerId,
    displayName: res.displayName,
    mode: res.room.mode,
    peers: res.peers.map((p) => ({
      peerId: p.peerId,
      displayName: p.displayName,
      isHost: p.isHost,
    })),
  };
}

export function PlaySandboxModal({
  open,
  onClose,
  projectSlug,
  projectTitle,
  launchUrl,
  runtimeType = "HTML5",
  allowPointerLock = true,
  user = null,
  locale = "en",
  initialRoomSession = null,
  onPlaytimeRecorded,
  onScoreSubmitted,
  onAchievementUnlocked,
  onCloudSaveUpdated,
  onMultiplayerUpdated,
}: PlaySandboxModalProps) {
  const t = getDictionary(locale);
  const mpAria = SANDBOX_MP_ARIA[locale] ?? SANDBOX_MP_ARIA.en;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const readyFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [reloadNonce, setReloadNonce] = useState(0);
  const [gameReady, setGameReady] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [verifiedSeconds, setVerifiedSeconds] = useState(0);
  const [sdkNotice, setSdkNotice] = useState<string | null>(null);
  const [useP2pWebRtc, setUseP2pWebRtc] = useState(false);
  const [healthSandboxUrl, setHealthSandboxUrl] = useState("");
  const [healthResolved, setHealthResolved] = useState(() =>
    Boolean(process.env.NEXT_PUBLIC_SANDBOX_URL?.trim()),
  );
  const [pendingConsent, setPendingConsent] = useState<PendingMultiplayerConsent | null>(null);
  const [activeRoomBanner, setActiveRoomBanner] = useState<{
    roomCode: string;
    peerCount: number;
    mode: MultiplayerRoomMode;
  } | null>(null);

  const sessionTokenRef = useRef<string | null>(null);
  const lastHeartbeatAtRef = useRef<number>(0);
  const elapsedSecondsRef = useRef<number>(0);
  const pendingRpcCountRef = useRef<number>(0);
  const mpStateRef = useRef<HostMultiplayerState | null>(null);
  const useP2pWebRtcRef = useRef<boolean>(false);
  const pendingConsentRef = useRef<PendingMultiplayerConsent | null>(null);
  const hostInitiatedRoomsRef = useRef<Set<string>>(new Set());
  const iframeBootedRef = useRef<boolean>(false);
  const iframeEpochRef = useRef<number>(0);

  const onPlaytimeRecordedRef = useRef(onPlaytimeRecorded);
  const onScoreSubmittedRef = useRef(onScoreSubmitted);
  const onAchievementUnlockedRef = useRef(onAchievementUnlocked);
  const onCloudSaveUpdatedRef = useRef(onCloudSaveUpdated);
  const onMultiplayerUpdatedRef = useRef(onMultiplayerUpdated);

  useEffect(() => {
    if (process.env.NEXT_PUBLIC_SANDBOX_URL?.trim()) {
      setHealthResolved(true);
      return;
    }
    let cancelled = false;
    void api
      .health()
      .then((h) => {
        if (cancelled) return;
        const url = h.features?.sandboxPublicUrl?.trim();
        if (url) {
          setHealthSandboxUrl(url);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) {
          setHealthResolved(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    elapsedSecondsRef.current = elapsedSeconds;
  }, [elapsedSeconds]);

  useEffect(() => {
    onPlaytimeRecordedRef.current = onPlaytimeRecorded;
  }, [onPlaytimeRecorded]);
  useEffect(() => {
    onScoreSubmittedRef.current = onScoreSubmitted;
  }, [onScoreSubmitted]);
  useEffect(() => {
    onAchievementUnlockedRef.current = onAchievementUnlocked;
  }, [onAchievementUnlocked]);
  useEffect(() => {
    onCloudSaveUpdatedRef.current = onCloudSaveUpdated;
  }, [onCloudSaveUpdated]);
  useEffect(() => {
    onMultiplayerUpdatedRef.current = onMultiplayerUpdated;
  }, [onMultiplayerUpdated]);

  const resolvePendingConsent = useCallback((allowed: boolean) => {
    const current = pendingConsentRef.current;
    if (!current) return;
    pendingConsentRef.current = null;
    setPendingConsent(null);
    current.resolve(allowed);
  }, []);

  const requestMultiplayerConsent = useCallback(
    (req: Omit<PendingMultiplayerConsent, "resolve">): Promise<boolean> => {
      if (pendingConsentRef.current) {
        return Promise.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        const entry: PendingMultiplayerConsent = {
          ...req,
          resolve,
        };
        pendingConsentRef.current = entry;
        setPendingConsent(entry);
      });
    },
    [],
  );

  const postToIframe = useCallback((payload: unknown) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(payload, "*");
    } catch {
      // Ignore postMessage errors if iframe is navigating
    }
  }, []);

  const teardownMultiplayerSession = useCallback(async (sendLeaveRequest: boolean) => {
    const mp = mpStateRef.current;
    if (!mp) return;
    mpStateRef.current = null;
    setActiveRoomBanner(null);

    for (const dc of mp.dataChannels.values()) {
      try {
        dc.close();
      } catch {
        // Ignore
      }
    }
    mp.dataChannels.clear();

    for (const pc of mp.rtcPeers.values()) {
      try {
        pc.close();
      } catch {
        // Ignore
      }
    }
    mp.rtcPeers.clear();

    if (mp.ws) {
      try {
        mp.ws.close(1000, "Session closed");
      } catch {
        // Ignore
      }
      mp.ws = null;
    }

    if (sendLeaveRequest) {
      try {
        await api.leaveMultiplayerRoom(mp.roomCode, { joinToken: mp.joinToken });
        onMultiplayerUpdatedRef.current?.();
      } catch {
        // Non-fatal
      }
    }
  }, []);

  const getOrCreatePeerConnection = useCallback(
    (
      mp: HostMultiplayerState,
      remotePeerId: string,
      createChannel: boolean,
    ): RTCPeerConnection | null => {
      if (
        typeof RTCPeerConnection === "undefined" ||
        mp.mode === "WS_RELAY" ||
        !useP2pWebRtcRef.current
      ) {
        return null;
      }

      const existing = mp.rtcPeers.get(remotePeerId);
      if (existing) return existing;

      const pc = new RTCPeerConnection({ iceServers: mp.iceServers });
      mp.rtcPeers.set(remotePeerId, pc);

      const wireDataChannel = (dc: RTCDataChannel) => {
        mp.dataChannels.set(remotePeerId, dc);
        dc.onmessage = (evt) => {
          try {
            const parsed = JSON.parse(String(evt.data)) as {
              type?: string;
              payload?: unknown;
              ts?: number;
            };
            postToIframe({
              source: "forkplay-host",
              type: "SDK_NET_EVENT",
              event: "message",
              data: {
                type: parsed.type || "GAME_EVENT",
                fromPeerId: remotePeerId,
                payload: parsed.payload,
                ts: parsed.ts ?? Date.now(),
                transport: "webrtc",
              },
            });
          } catch {
            // Ignore malformed peer packets
          }
        };
        dc.onclose = () => {
          if (mp.dataChannels.get(remotePeerId) === dc) {
            mp.dataChannels.delete(remotePeerId);
          }
        };
      };

      pc.onicecandidate = (evt) => {
        if (evt.candidate && mp.ws && mp.ws.readyState === WebSocket.OPEN) {
          mp.ws.send(
            JSON.stringify({
              type: "RTC_ICE_CANDIDATE",
              targetPeerId: remotePeerId,
              payload: evt.candidate.toJSON(),
            }),
          );
        }
      };

      pc.ondatachannel = (evt) => {
        wireDataChannel(evt.channel);
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          pc.close();
          if (mp.rtcPeers.get(remotePeerId) === pc) {
            mp.rtcPeers.delete(remotePeerId);
          }
          mp.dataChannels.delete(remotePeerId);
        }
      };

      if (createChannel) {
        const dc = pc.createDataChannel("forkplay", { ordered: true });
        wireDataChannel(dc);
      }

      return pc;
    },
    [postToIframe],
  );

  const sendRtcOfferToPeer = useCallback(
    async (mp: HostMultiplayerState, remotePeerId: string) => {
      if (
        mpStateRef.current !== mp ||
        mp.mode === "WS_RELAY" ||
        !useP2pWebRtcRef.current ||
        !mp.ws ||
        mp.ws.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      const pc = getOrCreatePeerConnection(mp, remotePeerId, true);
      if (!pc) return;
      try {
        const offer = await pc.createOffer();
        if (mpStateRef.current !== mp) {
          pc.close();
          return;
        }
        await pc.setLocalDescription(offer);
        if (mpStateRef.current === mp && mp.ws && mp.ws.readyState === WebSocket.OPEN) {
          mp.ws.send(
            JSON.stringify({
              type: "RTC_OFFER",
              targetPeerId: remotePeerId,
              payload: offer,
            }),
          );
        }
      } catch {
        // Non-fatal: WS relay fallback remains active
      }
    },
    [getOrCreatePeerConnection],
  );

  const connectMultiplayerSession = useCallback(
    async (res: CreateOrJoinRoomResponse) => {
      await teardownMultiplayerSession(false);

      const effectiveMode: MultiplayerRoomMode = useP2pWebRtcRef.current
        ? res.room.mode
        : "WS_RELAY";
      const effectiveIceServers = effectiveMode === "WS_RELAY" ? [] : res.iceServers;

      const mp: HostMultiplayerState = {
        roomCode: res.room.roomCode,
        peerId: res.peerId,
        displayName: res.displayName,
        joinToken: res.joinToken,
        mode: effectiveMode,
        serverMode: res.room.mode,
        iceServers: effectiveIceServers,
        serverIceServers: res.iceServers,
        ws: null,
        peers: res.peers,
        rtcPeers: new Map(),
        dataChannels: new Map(),
      };
      mpStateRef.current = mp;
      setActiveRoomBanner({
        roomCode: res.room.roomCode,
        peerCount: res.peers.length,
        mode: effectiveMode,
      });

      const ws = new WebSocket(res.wsUrl);
      mp.ws = ws;

      ws.onopen = () => {
        if (mpStateRef.current !== mp) {
          try {
            ws.close(1000, "Session closed");
          } catch {
            // Ignore
          }
          return;
        }
        try {
          ws.send(JSON.stringify({ type: "AUTH", token: res.joinToken }));
        } catch {
          // Ignore send failure if socket closed immediately
        }
      };

      const initiateRtcOfferIfNeeded = async (remotePeerId: string) => {
        if (mp.peerId >= remotePeerId) {
          return;
        }
        await sendRtcOfferToPeer(mp, remotePeerId);
      };

      ws.onmessage = (evt) => {
        if (mpStateRef.current !== mp) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(evt.data)) as Record<string, unknown>;
        } catch {
          return;
        }

        const msgType = typeof msg.type === "string" ? msg.type : "";
        if (msgType === "ROOM_STATE") {
          const peers = Array.isArray(msg.peers) ? (msg.peers as MultiplayerPeerSummary[]) : [];
          mp.peers = peers;
          setActiveRoomBanner({
            roomCode: mp.roomCode,
            peerCount: peers.length,
            mode: mp.mode,
          });
          postToIframe({
            source: "forkplay-host",
            type: "SDK_NET_EVENT",
            event: "peerChange",
            data: {
              peers: peers.map((p) => ({
                peerId: p.peerId,
                displayName: p.displayName,
                isHost: p.isHost,
              })),
            },
          });
          for (const p of peers) {
            if (p.peerId !== mp.peerId) {
              void initiateRtcOfferIfNeeded(p.peerId);
            }
          }
          return;
        }

        if (msgType === "PEER_JOINED") {
          const peers = Array.isArray(msg.peers)
            ? (msg.peers as MultiplayerPeerSummary[])
            : mp.peers;
          const joined = msg.peer as MultiplayerPeerSummary | undefined;
          mp.peers = peers;
          setActiveRoomBanner({
            roomCode: mp.roomCode,
            peerCount: peers.length,
            mode: mp.mode,
          });
          postToIframe({
            source: "forkplay-host",
            type: "SDK_NET_EVENT",
            event: "peerChange",
            data: {
              joinedPeer: joined
                ? { peerId: joined.peerId, displayName: joined.displayName }
                : null,
              peers: peers.map((p) => ({
                peerId: p.peerId,
                displayName: p.displayName,
                isHost: p.isHost,
              })),
            },
          });
          if (joined && joined.peerId !== mp.peerId) {
            void initiateRtcOfferIfNeeded(joined.peerId);
          }
          return;
        }

        if (msgType === "PEER_LEFT") {
          const leftPeerId = typeof msg.peerId === "string" ? msg.peerId : "";
          const peers = Array.isArray(msg.peers)
            ? (msg.peers as MultiplayerPeerSummary[])
            : mp.peers;
          mp.peers = peers;
          if (leftPeerId) {
            mp.dataChannels.get(leftPeerId)?.close();
            mp.dataChannels.delete(leftPeerId);
            mp.rtcPeers.get(leftPeerId)?.close();
            mp.rtcPeers.delete(leftPeerId);
          }
          setActiveRoomBanner({
            roomCode: mp.roomCode,
            peerCount: peers.length,
            mode: mp.mode,
          });
          postToIframe({
            source: "forkplay-host",
            type: "SDK_NET_EVENT",
            event: "peerChange",
            data: {
              leftPeerId,
              peers: peers.map((p) => ({
                peerId: p.peerId,
                displayName: p.displayName,
                isHost: p.isHost,
              })),
            },
          });
          return;
        }

        const fromPeerId = typeof msg.fromPeerId === "string" ? msg.fromPeerId : "";
        if (msgType === "RTC_OFFER" && fromPeerId && msg.payload) {
          if (mp.mode === "WS_RELAY" || !useP2pWebRtcRef.current) return;
          const pc = getOrCreatePeerConnection(mp, fromPeerId, false);
          if (!pc) return;
          void (async () => {
            try {
              await pc.setRemoteDescription(msg.payload as RTCSessionDescriptionInit);
              if (mpStateRef.current !== mp) {
                pc.close();
                return;
              }
              const answer = await pc.createAnswer();
              if (mpStateRef.current !== mp) {
                pc.close();
                return;
              }
              await pc.setLocalDescription(answer);
              if (mpStateRef.current === mp && mp.ws && mp.ws.readyState === WebSocket.OPEN) {
                mp.ws.send(
                  JSON.stringify({
                    type: "RTC_ANSWER",
                    targetPeerId: fromPeerId,
                    payload: answer,
                  }),
                );
              }
            } catch {
              // Ignore signaling failure; WS relay remains available
            }
          })();
          return;
        }

        if (msgType === "RTC_ANSWER" && fromPeerId && msg.payload) {
          if (mp.mode === "WS_RELAY" || !useP2pWebRtcRef.current) return;
          const pc = mp.rtcPeers.get(fromPeerId);
          if (!pc) return;
          void pc.setRemoteDescription(msg.payload as RTCSessionDescriptionInit).catch(() => {});
          return;
        }

        if (msgType === "RTC_ICE_CANDIDATE" && fromPeerId && msg.payload) {
          if (mp.mode === "WS_RELAY" || !useP2pWebRtcRef.current) return;
          const pc = mp.rtcPeers.get(fromPeerId);
          if (!pc) return;
          void pc.addIceCandidate(msg.payload as RTCIceCandidateInit).catch(() => {});
          return;
        }

        if (msgType === "STATE_SYNC" || msgType === "GAME_EVENT") {
          postToIframe({
            source: "forkplay-host",
            type: "SDK_NET_EVENT",
            event: "message",
            data: {
              type: msgType,
              fromPeerId,
              payload: msg.payload,
              ts: typeof msg.ts === "number" ? msg.ts : Date.now(),
              transport: "ws",
            },
          });
        }
      };

      ws.onclose = () => {
        if (mpStateRef.current === mp) {
          setActiveRoomBanner(null);
        }
      };
    },
    [getOrCreatePeerConnection, postToIframe, sendRtcOfferToPeer, teardownMultiplayerSession],
  );

  useEffect(() => {
    if (open && initialRoomSession) {
      hostInitiatedRoomsRef.current.add(initialRoomSession.room.roomCode.toUpperCase());
      void connectMultiplayerSession(initialRoomSession);
    }
  }, [open, initialRoomSession, connectMultiplayerSession]);

  const sendHeartbeat = useCallback(async (keepalive = false) => {
    const token = sessionTokenRef.current;
    if (!token) return;
    try {
      const headers = await withCsrfHeaders(
        { method: "POST" },
        "/api/telemetry/sessions/heartbeat",
      );
      headers.set("Content-Type", "application/json");
      const res = await fetch("/api/telemetry/sessions/heartbeat", {
        method: "POST",
        headers,
        credentials: "include",
        cache: "no-store",
        keepalive,
        body: JSON.stringify({ sessionToken: token }),
      });
      lastHeartbeatAtRef.current = Date.now();
      if (!res.ok) return;
      const data = (await res.json()) as {
        acceptedDeltaSeconds?: number;
        durationSeconds?: number;
      };
      if (typeof data.durationSeconds === "number") {
        setVerifiedSeconds(data.durationSeconds);
      }
      if (typeof data.acceptedDeltaSeconds === "number" && data.acceptedDeltaSeconds > 0) {
        onPlaytimeRecordedRef.current?.(data.acceptedDeltaSeconds);
      }
    } catch {
      // Telemetry failure is non-fatal for sandbox gameplay
    }
  }, []);

  // Telemetry session lifecycle & 30s auto-playtime heartbeat when tab is visible
  useEffect(() => {
    if (!open) {
      setGameReady(false);
      setElapsedSeconds(0);
      setVerifiedSeconds(0);
      setSdkNotice(null);
      setUseP2pWebRtc(false);
      useP2pWebRtcRef.current = false;
      iframeBootedRef.current = false;
      iframeEpochRef.current += 1;
      hostInitiatedRoomsRef.current.clear();
      resolvePendingConsent(false);
      pendingRpcCountRef.current = 0;
      void teardownMultiplayerSession(true);
      return;
    }

    let cancelled = false;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    sessionTokenRef.current = null;
    lastHeartbeatAtRef.current = Date.now();

    const elapsedTimer = setInterval(() => {
      if (document.visibilityState === "visible") {
        setElapsedSeconds((prev) => prev + 1);
      }
    }, 1000);

    async function startSession() {
      try {
        const headers = await withCsrfHeaders({ method: "POST" }, "/api/telemetry/sessions/start");
        headers.set("Content-Type", "application/json");
        const res = await fetch("/api/telemetry/sessions/start", {
          method: "POST",
          headers,
          credentials: "include",
          cache: "no-store",
          body: JSON.stringify({
            projectSlug,
            clientVersion: "web-sandbox-2.0",
          }),
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          sessionToken?: string;
          heartbeatIntervalSeconds?: number;
        };
        if (!data.sessionToken || cancelled) return;

        sessionTokenRef.current = data.sessionToken;
        lastHeartbeatAtRef.current = Date.now();
        const intervalMs = Math.max(15, data.heartbeatIntervalSeconds ?? 30) * 1000;

        intervalId = setInterval(() => {
          if (document.visibilityState === "visible") {
            void sendHeartbeat(false);
          }
        }, intervalMs);
      } catch {
        // Non-fatal
      }
    }

    void startSession();

    return () => {
      cancelled = true;
      clearInterval(elapsedTimer);
      if (intervalId) clearInterval(intervalId);

      const token = sessionTokenRef.current;
      const elapsedSinceLastPing = Date.now() - lastHeartbeatAtRef.current;
      if (token && elapsedSinceLastPing >= 10_000) {
        void sendHeartbeat(true);
      }
      sessionTokenRef.current = null;
      iframeBootedRef.current = false;
      iframeEpochRef.current += 1;
      hostInitiatedRoomsRef.current.clear();
      resolvePendingConsent(false);
      void teardownMultiplayerSession(true);
    };
  }, [open, projectSlug, sendHeartbeat, teardownMultiplayerSession, resolvePendingConsent]);

  // Strict postMessage bridge listener (v1.0 events + v2.0 Promise RPCs)
  useEffect(() => {
    if (!open) return;

    async function executeSdkRpc(
      method: string,
      rawParams: Record<string, unknown>,
      epoch: number,
    ): Promise<unknown> {
      switch (method) {
        case "saveState": {
          const slotKey = SlotKeySchema.parse(rawParams.slotKey ?? "autosave");
          const body = UpsertCloudSaveRequestSchema.parse({
            state: rawParams.state,
            expectedRevision: rawParams.expectedRevision,
            schemaVersion: rawParams.schemaVersion,
            playtimeSeconds: rawParams.playtimeSeconds ?? elapsedSecondsRef.current,
          });
          const res = await api.upsertCloudSave(projectSlug, slotKey, body);
          setSdkNotice(`Saved: ${slotKey} (r${res.save.revision})`);
          onCloudSaveUpdatedRef.current?.();
          return sanitizeCloudSaveForIframe(res.save);
        }

        case "loadState": {
          const slotKey = SlotKeySchema.parse(rawParams.slotKey ?? "autosave");
          const res = await api.getCloudSave(projectSlug, slotKey);
          if (res.save) {
            return sanitizeCloudSaveForIframe(res.save);
          }
          if (rawParams.inheritFromParent) {
            const list = await api.listCloudSaves(projectSlug);
            const parentMatch = list.migratableParentSaves.find((m) => m.slotKey === slotKey);
            if (parentMatch) {
              const migrated = await api.migrateCloudSave(projectSlug, {
                sourceProjectSlug: parentMatch.sourceProjectSlug,
                sourceSlotKey: parentMatch.slotKey,
                targetSlotKey: slotKey,
              });
              setSdkNotice(`Imported: ${parentMatch.sourceProjectSlug}`);
              onCloudSaveUpdatedRef.current?.();
              return sanitizeCloudSaveForIframe(migrated.save);
            }
          }
          return null;
        }

        case "listSaves": {
          const res = await api.listCloudSaves(projectSlug);
          return {
            saves: res.saves.map(sanitizeCloudSaveForIframe),
            migratableParentSaves: res.migratableParentSaves.map(sanitizeMigratableSaveForIframe),
          };
        }

        case "migrateSave": {
          const sourceProjectSlug = String(rawParams.sourceProjectSlug ?? "");
          const sourceSlotKey = SlotKeySchema.parse(rawParams.sourceSlotKey ?? "autosave");
          const targetSlotKey = rawParams.targetSlotKey
            ? SlotKeySchema.parse(rawParams.targetSlotKey)
            : undefined;
          const res = await api.migrateCloudSave(projectSlug, {
            sourceProjectSlug,
            sourceSlotKey,
            ...(targetSlotKey ? { targetSlotKey } : {}),
          });
          setSdkNotice(`Imported: ${sourceProjectSlug}`);
          onCloudSaveUpdatedRef.current?.();
          return {
            save: sanitizeCloudSaveForIframe(res.save),
            appliedMigration: res.appliedMigration,
          };
        }

        case "saveGhost": {
          const body = CreateGhostReplayRequestSchema.parse(rawParams);
          const res = await api.createGhostReplay(projectSlug, body);
          setSdkNotice(`Ghost: ${res.ghost.score}`);
          onCloudSaveUpdatedRef.current?.();
          return sanitizeGhostForIframe(res.ghost);
        }

        case "loadGhosts": {
          const boardKey = String(rawParams.boardKey ?? "default");
          const scope = rawParams.scope === "local" ? "local" : "lineage";
          const limit =
            typeof rawParams.limit === "number" && Number.isFinite(rawParams.limit)
              ? rawParams.limit
              : 20;
          const ghosts = await api.listGhostReplays(projectSlug, { boardKey, scope, limit });
          return ghosts.map(sanitizeGhostForIframe);
        }

        case "lobby.listRooms": {
          const includeForks = rawParams.includeForks !== false;
          const rooms = await api.listMultiplayerRooms(projectSlug, includeForks);
          return rooms.map(sanitizeRoomSummaryForIframe);
        }

        case "lobby.createRoom": {
          const body = CreateRoomRequestSchema.parse(rawParams);
          const allowed = await requestMultiplayerConsent({
            action: "create",
            roomCode: body.name,
            roomName: body.name,
            mode: body.mode,
          });
          if (!allowed || epoch !== iframeEpochRef.current) {
            throw new Error("Multiplayer room creation denied by user");
          }
          const created = await api.createMultiplayerRoom(projectSlug, body);
          if (epoch !== iframeEpochRef.current) {
            void api
              .leaveMultiplayerRoom(created.room.roomCode, { joinToken: created.joinToken })
              .catch(() => {});
            throw new Error("Sandbox navigated before room connection completed");
          }
          await connectMultiplayerSession(created);
          setSdkNotice(`Room: ${created.room.roomCode}`);
          onMultiplayerUpdatedRef.current?.();
          return sanitizeSessionForIframe(created);
        }

        case "lobby.joinRoom": {
          const roomCode = RoomCodeSchema.parse(rawParams.roomCode ?? "");
          const body = JoinRoomRequestSchema.parse({
            password: rawParams.password,
            peerDisplayName: rawParams.peerDisplayName,
            expectedProjectSlug: projectSlug,
          });
          const hostInitiated = hostInitiatedRoomsRef.current.has(roomCode);
          if (!hostInitiated) {
            const publicRooms = await api.listMultiplayerRooms(projectSlug, true).catch(() => []);
            const matchedRoom = publicRooms.find((r) => r.roomCode.toUpperCase() === roomCode);
            const allowed = await requestMultiplayerConsent({
              action: "join",
              roomCode,
              roomName: matchedRoom?.name ?? roomCode,
              mode: matchedRoom?.mode ?? "HYBRID",
            });
            if (!allowed || epoch !== iframeEpochRef.current) {
              throw new Error("Multiplayer room connection denied by user");
            }
          }
          const joined = await api.joinMultiplayerRoom(roomCode, body);
          if (epoch !== iframeEpochRef.current) {
            void api
              .leaveMultiplayerRoom(joined.room.roomCode, { joinToken: joined.joinToken })
              .catch(() => {});
            throw new Error("Sandbox navigated before room connection completed");
          }
          await connectMultiplayerSession(joined);
          setSdkNotice(`Joined: ${joined.room.roomCode}`);
          onMultiplayerUpdatedRef.current?.();
          return sanitizeSessionForIframe(joined);
        }

        case "lobby.leaveRoom": {
          await teardownMultiplayerSession(true);
          setSdkNotice("Left room");
          return { left: true };
        }

        case "net.send": {
          const mp = mpStateRef.current;
          if (!mp || !mp.ws || mp.ws.readyState !== WebSocket.OPEN) {
            throw new Error("Not connected to a multiplayer room");
          }
          const msgType = rawParams.type === "STATE_SYNC" ? "STATE_SYNC" : "GAME_EVENT";
          const targetPeerId =
            typeof rawParams.targetPeerId === "string" && rawParams.targetPeerId
              ? rawParams.targetPeerId
              : undefined;
          const packet = {
            type: msgType,
            ...(targetPeerId ? { targetPeerId } : {}),
            payload: rawParams.payload ?? null,
          };

          if (targetPeerId) {
            const dc = mp.dataChannels.get(targetPeerId);
            if (mp.mode !== "WS_RELAY" && dc && dc.readyState === "open") {
              dc.send(
                JSON.stringify({
                  type: msgType,
                  payload: rawParams.payload ?? null,
                  ts: Date.now(),
                }),
              );
              return { sent: true, transport: "webrtc" };
            }
            mp.ws.send(JSON.stringify(packet));
            return { sent: true, transport: "ws" };
          }

          let sentViaRtc = false;
          let needsWsFallback = mp.mode === "WS_RELAY";
          if (mp.mode !== "WS_RELAY") {
            const remotePeers = mp.peers.filter((p) => p.peerId !== mp.peerId);
            for (const p of remotePeers) {
              const dc = mp.dataChannels.get(p.peerId);
              if (dc && dc.readyState === "open") {
                dc.send(
                  JSON.stringify({
                    type: msgType,
                    payload: rawParams.payload ?? null,
                    ts: Date.now(),
                  }),
                );
                sentViaRtc = true;
              } else {
                needsWsFallback = true;
              }
            }
          }
          if (needsWsFallback) {
            mp.ws.send(JSON.stringify(packet));
          }
          return { sent: true, transport: sentViaRtc && !needsWsFallback ? "webrtc" : "ws" };
        }

        default:
          throw new Error(`Unsupported ForkPlay SDK RPC method: ${method}`);
      }
    }

    function handleMessage(event: MessageEvent) {
      if (event.origin !== "null" || event.source !== iframeRef.current?.contentWindow) {
        return;
      }

      const parsed = SandboxPostMessageSchema.safeParse(event.data);
      if (!parsed.success) {
        return;
      }

      const msg = parsed.data;
      if (msg.type === "GAME_READY") {
        setGameReady(true);
        return;
      }

      if (msg.type === "SCORE_SUBMIT") {
        const { boardKey, score, metadata } = msg.payload;
        if (!user) {
          setSdkNotice(`${boardKey}: ${score} (Sign in to save)`);
          return;
        }

        setSdkNotice(`${boardKey}: ${score}`);
        void (async () => {
          try {
            const url = `/api/projects/${encodeURIComponent(projectSlug)}/leaderboards/${encodeURIComponent(boardKey)}/scores`;
            const headers = await withCsrfHeaders({ method: "POST" }, url);
            headers.set("Content-Type", "application/json");
            const res = await fetch(url, {
              method: "POST",
              headers,
              credentials: "include",
              cache: "no-store",
              body: JSON.stringify({ score, metadata }),
            });
            if (res.ok) {
              onScoreSubmittedRef.current?.(boardKey, score);
            }
          } catch {
            // Non-fatal if leaderboard endpoint or board is absent
          }
        })();
        return;
      }

      if (msg.type === "ACHIEVEMENT_UNLOCK") {
        const { code } = msg.payload;
        if (!user) {
          setSdkNotice(`${code} (Sign in to save)`);
          return;
        }

        setSdkNotice(`Badge: ${code}`);
        void (async () => {
          try {
            const url = `/api/projects/${encodeURIComponent(projectSlug)}/achievements/${encodeURIComponent(code)}/unlock`;
            const headers = await withCsrfHeaders({ method: "POST" }, url);
            const res = await fetch(url, {
              method: "POST",
              headers,
              credentials: "include",
              cache: "no-store",
            });
            if (res.ok) {
              onAchievementUnlockedRef.current?.(code);
            }
          } catch {
            // Non-fatal
          }
        })();
        return;
      }

      if (msg.type === "SDK_RPC_REQUEST") {
        const { requestId, method, params } = msg;
        if (pendingRpcCountRef.current >= MAX_PENDING_SDK_RPCS) {
          postToIframe({
            source: "forkplay-host",
            type: "SDK_RPC_RESPONSE",
            requestId,
            ok: false,
            error: "Too many pending SDK RPC requests",
          });
          return;
        }

        const requestEpoch = iframeEpochRef.current;
        pendingRpcCountRef.current += 1;
        void executeSdkRpc(method, params, requestEpoch)
          .then((result) => {
            if (requestEpoch !== iframeEpochRef.current) return;
            postToIframe({
              source: "forkplay-host",
              type: "SDK_RPC_RESPONSE",
              requestId,
              ok: true,
              result,
            });
          })
          .catch((err) => {
            if (requestEpoch !== iframeEpochRef.current) return;
            postToIframe({
              source: "forkplay-host",
              type: "SDK_RPC_RESPONSE",
              requestId,
              ok: false,
              error: err instanceof Error ? err.message : "SDK RPC failed",
            });
          })
          .finally(() => {
            if (requestEpoch !== iframeEpochRef.current) return;
            pendingRpcCountRef.current = Math.max(0, pendingRpcCountRef.current - 1);
          });
      }
    }

    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, [
    open,
    projectSlug,
    user,
    postToIframe,
    connectMultiplayerSession,
    teardownMultiplayerSession,
    requestMultiplayerConsent,
  ]);

  function handleToggleP2pWebRtc() {
    playKeyClick();
    setUseP2pWebRtc((prev) => {
      const next = !prev;
      useP2pWebRtcRef.current = next;
      const mp = mpStateRef.current;
      if (mp) {
        if (!next) {
          for (const dc of mp.dataChannels.values()) {
            try {
              dc.close();
            } catch {
              // Ignore
            }
          }
          mp.dataChannels.clear();
          for (const pc of mp.rtcPeers.values()) {
            try {
              pc.close();
            } catch {
              // Ignore
            }
          }
          mp.rtcPeers.clear();
          mp.mode = "WS_RELAY";
          mp.iceServers = [];
        } else {
          mp.mode = mp.serverMode;
          mp.iceServers = mp.serverIceServers;
          if (mp.mode !== "WS_RELAY") {
            for (const peer of mp.peers) {
              if (peer.peerId !== mp.peerId && !mp.rtcPeers.has(peer.peerId)) {
                void sendRtcOfferToPeer(mp, peer.peerId);
              }
            }
          }
        }
        setActiveRoomBanner({
          roomCode: mp.roomCode,
          peerCount: mp.peers.length,
          mode: mp.mode,
        });
      }
      return next;
    });
  }

  function scheduleReadyFallback() {
    if (readyFallbackTimerRef.current) {
      clearTimeout(readyFallbackTimerRef.current);
    }
    readyFallbackTimerRef.current = setTimeout(() => {
      setGameReady(true);
    }, 1200);
  }

  useEffect(() => {
    if (!open && readyFallbackTimerRef.current) {
      clearTimeout(readyFallbackTimerRef.current);
      readyFallbackTimerRef.current = null;
    }
    return () => {
      if (readyFallbackTimerRef.current) {
        clearTimeout(readyFallbackTimerRef.current);
        readyFallbackTimerRef.current = null;
      }
    };
  }, [open]);

  function handleIframeLoad() {
    if (!open) return;
    if (!iframeBootedRef.current) {
      iframeBootedRef.current = true;
      scheduleReadyFallback();
      return;
    }
    iframeEpochRef.current += 1;
    pendingRpcCountRef.current = 0;
    hostInitiatedRoomsRef.current.clear();
    resolvePendingConsent(false);
    setGameReady(false);
    setSdkNotice(null);
    void teardownMultiplayerSession(true);
    scheduleReadyFallback();
  }

  function handleFullscreen() {
    playKeyClick();
    const target = iframeRef.current ?? containerRef.current;
    if (target && typeof target.requestFullscreen === "function") {
      void target.requestFullscreen().catch(() => {});
    }
  }

  function handleReload() {
    playKeyClick();
    if (readyFallbackTimerRef.current) {
      clearTimeout(readyFallbackTimerRef.current);
      readyFallbackTimerRef.current = null;
    }
    iframeBootedRef.current = false;
    iframeEpochRef.current += 1;
    hostInitiatedRoomsRef.current.clear();
    resolvePendingConsent(false);
    setGameReady(false);
    pendingRpcCountRef.current = 0;
    void teardownMultiplayerSession(true);
    setReloadNonce((n) => n + 1);
  }

  const sandboxAttr = allowPointerLock ? "allow-scripts allow-pointer-lock" : "allow-scripts";
  const resolvedLaunchUrl = resolveSandboxLaunchUrl(launchUrl, healthSandboxUrl);
  const iframeSrc =
    open && healthResolved
      ? `${resolvedLaunchUrl}${resolvedLaunchUrl.includes("?") ? "&" : "?"}v=${reloadNonce}`
      : "about:blank";
  const transportLabel = useP2pWebRtc ? t.sdk.p2pNotice : t.sdk.relayNotice;

  useEffect(() => {
    iframeBootedRef.current = false;
  }, [open, resolvedLaunchUrl, reloadNonce]);

  return (
    <DialogModal
      open={open}
      onClose={onClose}
      title={`${t.deck.playNow} // ${projectTitle}`}
      subtitle={`${runtimeType} · ${transportLabel}`}
      maxWidthClass="max-w-5xl"
    >
      <div className="space-y-3">
        {/* Hardware Telemetry & Control Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#bdbdb4] bg-[#e5e5de] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="hw-lcd flex items-center gap-2 px-2.5 py-1 font-mono text-[11px] font-bold text-[#112418]">
              <span
                className={cn(
                  "inline-block h-2 w-2 rounded-full",
                  gameReady
                    ? "bg-[#0b6b49] shadow-[0_0_6px_#0f8a5f]"
                    : "bg-[#eab800] shadow-[0_0_6px_#ffd400]",
                )}
                aria-hidden="true"
              />
              <span>{gameReady ? "LIVE" : "BOOTING"}</span>
              <span className="tabular-nums opacity-80">{formatMmSs(elapsedSeconds)}</span>
              {verifiedSeconds > 0 ? (
                <span className="rounded bg-[#112418]/10 px-1.5 py-0.5 text-[10px]">
                  +{verifiedSeconds}s
                </span>
              ) : null}
            </div>

            <span className="inline-flex items-center gap-1 rounded-md border border-[#bdbdb4] bg-[#f4f4f0] px-2 py-1 font-mono text-[10px] font-bold uppercase text-[#3a3e44]">
              <ShieldCheck className="h-3 w-3 text-[#0b6b49]" aria-hidden="true" />
              {transportLabel}
            </span>

            {activeRoomBanner ? (
              <span className="inline-flex items-center gap-1.5 rounded-md border border-[#78a68a] bg-[#d4e8da] px-2 py-1 font-mono text-[10px] font-bold uppercase text-[#114429]">
                <Radio className="h-3 w-3" aria-hidden="true" />
                {activeRoomBanner.roomCode} · {activeRoomBanner.peerCount}P ·{" "}
                {activeRoomBanner.mode === "WS_RELAY" ? t.sdk.relayNotice : t.sdk.p2pNotice}
              </span>
            ) : null}

            {sdkNotice ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-[#c9a32a] bg-[#fff1b8] px-2 py-1 font-mono text-[10px] font-bold text-[#5c3d00]">
                <Trophy className="h-3 w-3" aria-hidden="true" />
                {sdkNotice}
              </span>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              role="switch"
              aria-checked={useP2pWebRtc}
              aria-label={mpAria.p2pToggleAria}
              onClick={handleToggleP2pWebRtc}
              className={cn(
                "inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[10px] font-bold uppercase transition",
                useP2pWebRtc
                  ? "border-[#c93b00] bg-[#fff3ec] text-[#a33000]"
                  : "border-[#bdbdb4] bg-[#f4f4f0] text-[#3a3e44]",
              )}
            >
              <span
                className={cn(
                  "inline-block h-2 w-2 rounded-full",
                  useP2pWebRtc ? "bg-[#c93b00] shadow-[0_0_5px_#ff5500]" : "bg-[#9c9c92]",
                )}
                aria-hidden="true"
              />
              <span>{useP2pWebRtc ? t.sdk.p2pOn : t.sdk.p2pOff}</span>
            </button>
            <button
              type="button"
              onClick={handleReload}
              className="hw-btn-pill inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 py-1 font-mono text-[11px] font-bold uppercase"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Reset
            </button>
            <button
              type="button"
              onClick={handleFullscreen}
              className="hw-btn-dark inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 py-1 font-mono text-[11px] font-bold uppercase"
            >
              <Maximize2 className="h-3.5 w-3.5 text-[#ffd400]" aria-hidden="true" />
              Fullscreen
            </button>
          </div>
        </div>

        {pendingConsent ? (
          <div
            role="region"
            aria-live="polite"
            aria-label={mpAria.consentAria}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-[#c93b00] bg-[#fff3ec] px-3 py-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.8)]"
          >
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs font-bold text-[#181a1d]">
              <Radio className="h-3.5 w-3.5 text-[#c93b00]" aria-hidden="true" />
              <span className="rounded bg-[#c93b00] px-1.5 py-0.5 text-[10px] uppercase text-white">
                {pendingConsent.action === "create" ? t.sdk.host : t.sdk.join}
              </span>
              <span>
                {t.sdk.room}: {pendingConsent.roomCode}
              </span>
              {pendingConsent.action === "join" && pendingConsent.roomName ? (
                <span className="font-normal text-[#45494f]">({pendingConsent.roomName})</span>
              ) : null}
              <span className="rounded bg-[#25282c] px-1.5 py-0.5 text-[10px] text-[#ffd400]">
                {useP2pWebRtc && pendingConsent.mode !== "WS_RELAY"
                  ? t.sdk.p2pNotice
                  : t.sdk.relayNotice}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  resolvePendingConsent(true);
                }}
                className="hw-btn-orange min-h-8 rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
              >
                {t.sdk.allow}
              </button>
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  resolvePendingConsent(false);
                }}
                className="hw-btn-pill min-h-8 rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase text-[#841426]"
              >
                {t.sdk.deny}
              </button>
            </div>
          </div>
        ) : null}

        {/* Sandboxed Game Viewport (strictly omits allow-same-origin) */}
        <div
          ref={containerRef}
          className="relative aspect-video max-h-[58dvh] w-full overflow-hidden rounded-xl border-2 border-[#25282c] bg-[#101316] shadow-[inset_0_2px_10px_rgba(0,0,0,0.8)]"
        >
          {open ? (
            <iframe
              ref={iframeRef}
              src={iframeSrc}
              sandbox={sandboxAttr}
              allow="fullscreen"
              onLoad={handleIframeLoad}
              title={`${projectTitle} Playable Sandbox`}
              className="h-full w-full border-0"
            />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-wider text-[#4e5258]">
          <span className="inline-flex min-w-0 items-center gap-1.5 break-words">
            <Zap className="h-3 w-3 shrink-0 text-[#c93b00]" aria-hidden="true" />
            {t.project.playtimeSdk}
          </span>
          <span className="min-w-0 break-words">{transportLabel}</span>
        </div>
      </div>
    </DialogModal>
  );
}
