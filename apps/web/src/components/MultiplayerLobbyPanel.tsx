"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Check, Copy, Lock, Plus, Radio, RefreshCw, Users } from "lucide-react";
import type {
  CreateOrJoinRoomResponse,
  MultiplayerRoomMode,
  MultiplayerRoomSummary,
} from "@forkplay/shared";
import { api } from "@/lib/api";
import { useT } from "@/components/I18nProvider";
import { playKeyClick } from "@/lib/sfx";

export interface MultiplayerLobbyPanelProps {
  slug: string;
  canPlaySandbox?: boolean;
  onSessionReady?: (session: CreateOrJoinRoomResponse) => void;
}

export function MultiplayerLobbyPanel({
  slug,
  canPlaySandbox = false,
  onSessionReady,
}: MultiplayerLobbyPanelProps) {
  const { dict } = useT();
  const [rooms, setRooms] = useState<MultiplayerRoomSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [hostFormOpen, setHostFormOpen] = useState(false);
  const [roomName, setRoomName] = useState("");
  const [mode, setMode] = useState<MultiplayerRoomMode>("HYBRID");
  const [maxPlayers, setMaxPlayers] = useState("4");
  const [password, setPassword] = useState("");
  const [allowForks, setAllowForks] = useState(true);
  const [isPrivate, setIsPrivate] = useState(false);

  const [activeSession, setActiveSession] = useState<CreateOrJoinRoomResponse | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [joinPasswords, setJoinPasswords] = useState<Record<string, string>>({});

  const loadRooms = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api.listMultiplayerRooms(slug, true);
      setRooms(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load lobby");
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    void loadRooms();
  }, [loadRooms]);

  async function handleCreateRoom(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const created = await api.createMultiplayerRoom(slug, {
        name: roomName.trim(),
        mode,
        maxPlayers: Math.max(2, Math.min(16, Number.parseInt(maxPlayers, 10) || 4)),
        isPublic: !isPrivate,
        allowForks,
        ...(password.trim() ? { password: password.trim() } : {}),
        metadata: {},
      });
      setActiveSession(created);
      setHostFormOpen(false);
      setRoomName("");
      setPassword("");
      await loadRooms();
      if (canPlaySandbox) {
        onSessionReady?.(created);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to host room");
    } finally {
      setBusy(false);
    }
  }

  async function handleJoinRoom(room: MultiplayerRoomSummary) {
    setBusy(true);
    setError(null);
    try {
      const pwd = joinPasswords[room.roomCode]?.trim();
      const joined = await api.joinMultiplayerRoom(room.roomCode, {
        ...(pwd ? { password: pwd } : {}),
      });
      setActiveSession(joined);
      await loadRooms();
      if (canPlaySandbox) {
        onSessionReady?.(joined);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to join room");
    } finally {
      setBusy(false);
    }
  }

  async function handleLeaveRoom() {
    if (!activeSession) return;
    setBusy(true);
    setError(null);
    try {
      await api.leaveMultiplayerRoom(activeSession.room.roomCode, {
        joinToken: activeSession.joinToken,
      });
      setActiveSession(null);
      await loadRooms();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to leave room");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyRoomCode(roomCode: string) {
    try {
      await navigator.clipboard.writeText(roomCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setError("Clipboard copy failed");
    }
  }

  function formatTransportMode(m: MultiplayerRoomMode): string {
    if (m === "WS_RELAY") return dict.sdk.relayNotice;
    if (m === "WEBRTC_MESH") return dict.sdk.p2pNotice;
    return "Hybrid";
  }

  return (
    <section className="hw-plate min-w-0 p-5" aria-labelledby="multiplayer-lobby-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Radio className="h-4 w-4 text-[#0b6b49]" aria-hidden="true" />
          <h2
            id="multiplayer-lobby-heading"
            className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]"
          >
            {dict.sdk.lobby}
          </h2>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              playKeyClick();
              void loadRooms();
            }}
            aria-label="Refresh"
            className="hw-btn-pill inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            {dict.common.refresh}
          </button>
          <button
            type="button"
            onClick={() => {
              playKeyClick();
              setHostFormOpen((v) => !v);
            }}
            className="hw-btn-orange inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
          >
            <Plus className="h-3 w-3" aria-hidden="true" />
            {dict.sdk.createRoom}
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

      {activeSession ? (
        <div className="hw-lcd mt-3 flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
          <div className="min-w-0 font-mono">
            <div className="font-bold text-[#112418]">
              {activeSession.room.name} ({activeSession.room.roomCode})
            </div>
            <div className="text-[10px] text-[#1f422c]">
              {activeSession.peerId} · {formatTransportMode(activeSession.room.mode)}
              {!activeSession.room.isPublic ? ` · ${dict.sdk.privateRoom}` : ""}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                playKeyClick();
                void handleCopyRoomCode(activeSession.room.roomCode);
              }}
              className="hw-btn-pill inline-flex min-h-8 items-center gap-1 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
            >
              {copiedCode ? (
                <Check className="h-3 w-3 text-[#0b6b49]" aria-hidden="true" />
              ) : (
                <Copy className="h-3 w-3" aria-hidden="true" />
              )}
              {copiedCode ? dict.common.copied : dict.sdk.copyCode}
            </button>
            {canPlaySandbox ? (
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  onSessionReady?.(activeSession);
                }}
                className="hw-btn-dark min-h-8 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
              >
                {dict.project.playNow}
              </button>
            ) : null}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                playKeyClick();
                void handleLeaveRoom();
              }}
              className="hw-btn-pill min-h-8 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase text-[#841426]"
            >
              {dict.sdk.leaveRoom}
            </button>
          </div>
        </div>
      ) : null}

      {hostFormOpen ? (
        <form onSubmit={handleCreateRoom} className="hw-well mt-3 space-y-2.5 p-3">
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              type="text"
              required
              minLength={2}
              maxLength={80}
              aria-label="Room name"
              value={roomName}
              onChange={(e) => setRoomName(e.target.value)}
              placeholder="Room name"
              className="hw-input min-h-8 px-2.5 text-xs"
            />
            <select
              aria-label="Transport mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as MultiplayerRoomMode)}
              className="hw-input min-h-8 px-2.5 font-mono text-xs"
            >
              <option value="HYBRID">Hybrid ({dict.sdk.relayNotice})</option>
              <option value="WS_RELAY">{dict.sdk.relayNotice}</option>
              <option value="WEBRTC_MESH">{dict.sdk.p2pNotice}</option>
            </select>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <input
              type="number"
              min={2}
              max={16}
              aria-label="Max players"
              value={maxPlayers}
              onChange={(e) => setMaxPlayers(e.target.value)}
              placeholder="Max players"
              className="hw-input min-h-8 px-2.5 font-mono text-xs"
            />
            <input
              type="password"
              aria-label="Room password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password (optional)"
              className="hw-input min-h-8 px-2.5 text-xs"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5 font-mono text-[11px] text-[#2d3138]">
                <input
                  type="checkbox"
                  checked={allowForks}
                  onChange={(e) => setAllowForks(e.target.checked)}
                />
                <span>Allow Forks</span>
              </label>
              <label className="flex items-center gap-1.5 font-mono text-[11px] text-[#2d3138]">
                <input
                  type="checkbox"
                  checked={isPrivate}
                  onChange={(e) => setIsPrivate(e.target.checked)}
                />
                <span>{dict.sdk.privateRoom}</span>
              </label>
            </div>
            <button
              type="submit"
              disabled={busy}
              className="hw-btn-orange min-h-8 rounded-lg px-3 font-mono text-[11px] font-bold uppercase"
            >
              {busy ? dict.common.loading : dict.sdk.createRoom}
            </button>
          </div>
        </form>
      ) : null}

      <div className="mt-3">
        {loading ? (
          <p className="font-mono text-xs text-[#45494f]">{dict.common.loading}</p>
        ) : rooms.length === 0 ? (
          <div className="hw-well p-3 text-xs text-[#45494f]">
            No open multiplayer rooms right now.
          </div>
        ) : (
          <ul className="space-y-2">
            {rooms.map((room) => (
              <li
                key={room.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2.5 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-bold text-[#181a1d]">{room.name}</span>
                    <span className="rounded bg-[#25282c] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#ffd400]">
                      {room.roomCode}
                    </span>
                    {room.hasPassword ? (
                      <Lock className="h-3 w-3 text-[#8c2b00]" aria-hidden="true" />
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[#4e5258]">
                    <span className="inline-flex items-center gap-1">
                      <Users className="h-3 w-3" aria-hidden="true" />
                      {room.activePlayers}/{room.maxPlayers}
                    </span>
                    <span>{formatTransportMode(room.mode)}</span>
                    <span>{room.projectSlug}</span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  {room.hasPassword ? (
                    <input
                      type="password"
                      aria-label={`Password for ${room.name}`}
                      value={joinPasswords[room.roomCode] ?? ""}
                      onChange={(e) =>
                        setJoinPasswords((prev) => ({ ...prev, [room.roomCode]: e.target.value }))
                      }
                      placeholder="Pass"
                      className="hw-input min-h-8 w-20 px-2 text-xs"
                    />
                  ) : null}
                  <button
                    type="button"
                    disabled={busy || room.activePlayers >= room.maxPlayers}
                    onClick={() => {
                      playKeyClick();
                      void handleJoinRoom(room);
                    }}
                    className="hw-btn-orange min-h-8 rounded-lg px-2.5 font-mono text-[10px] font-bold uppercase"
                  >
                    {dict.sdk.joinRoom}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
