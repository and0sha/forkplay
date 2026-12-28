"use client";

import { useCallback, useEffect, useState } from "react";
import { Bell, Check, Mail, Send, Wallet, Webhook } from "lucide-react";
import type { NotificationChannel } from "@forkplay/shared";
import { api, type NotificationChannelConfigItem, type NotificationItem } from "@/lib/api";
import { cn, formatNotificationType, formatRelativeDate } from "@/lib/utils";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

export default function NotificationsPage() {
  const { user, openAuthModal, refreshNotifications } = useAuth();
  const { locale, dict } = useT();
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [configs, setConfigs] = useState<NotificationChannelConfigItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Notifications — ForkPlay";
  }, []);

  const [channel, setChannel] = useState<NotificationChannel>("WEBHOOK");
  const [target, setTarget] = useState("");
  const [secret, setSecret] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [savingConfig, setSavingConfig] = useState(false);
  const [verifyTokens, setVerifyTokens] = useState<Record<string, string>>({});
  const [verifyingChannel, setVerifyingChannel] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listNotifications();
      setItems(res.notifications);
      setConfigs(res.channelConfigs);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign in to view your notifications.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (user) {
      void loadAll();
    } else {
      setLoading(false);
    }
  }, [user, loadAll]);

  async function handleMarkRead(id: string) {
    setError(null);
    try {
      await api.markNotificationRead(id);
      await loadAll();
      await refreshNotifications();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to mark read");
    }
  }

  async function handleSaveChannel(e: React.FormEvent) {
    e.preventDefault();
    setSavingConfig(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await api.updateNotificationChannel({
        channel,
        endpointOrTarget: target.trim(),
        ...(secret.trim() ? { secretOrToken: secret.trim() } : {}),
        enabled,
      });
      if (res.verificationTokenPreview) {
        setVerifyTokens((prev) => ({ ...prev, [channel]: res.verificationTokenPreview! }));
      }
      setFeedback(
        res.verificationRequired && res.verificationInstructions
          ? res.verificationInstructions
          : `Saved ${channel} notification channel.`,
      );
      setTarget("");
      setSecret("");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save channel config");
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleVerifyChannel(ch: NotificationChannel) {
    const token = (verifyTokens[ch] ?? "").trim();
    if (!token) return;
    setVerifyingChannel(ch);
    setError(null);
    setFeedback(null);
    try {
      await api.verifyNotificationChannel(ch, token);
      setVerifyTokens((prev) => {
        const next = { ...prev };
        delete next[ch];
        return next;
      });
      setFeedback(`${ch}: ${dict.notifications.verified}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setVerifyingChannel(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="hw-plate p-5">
        <h1 className="flex items-center gap-2.5 text-2xl font-bold text-[#181a1d] sm:text-3xl">
          <Bell className="h-6 w-6 text-[#b83600]" aria-hidden="true" />
          <span>{dict.notifications.title}</span>
        </h1>
        <p className="mt-1 text-sm text-[#45494f]">
          Forks, bounties, new pledges, and release updates.
        </p>
      </div>

      {!user ? (
        <div className="hw-plate flex flex-wrap items-center justify-between gap-4 p-6">
          <div className="space-y-1">
            <h2 className="text-base font-bold text-[#181a1d]">
              Sign In to View Your Notifications
            </h2>
            <p className="text-sm text-[#45494f]">
              Inspect your inbox and configure Webhook, Telegram, or Email delivery alerts.
            </p>
          </div>
          <button
            type="button"
            onClick={openAuthModal}
            className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-5 py-2 font-mono text-xs font-bold uppercase"
          >
            <Wallet className="h-4 w-4" aria-hidden="true" />
            Sign In
          </button>
        </div>
      ) : (
        <>
          {error ? (
            <div
              role="alert"
              className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] px-4 py-3 text-sm font-medium text-[#841426]"
            >
              {error}
            </div>
          ) : null}
          {feedback ? (
            <div
              role="status"
              aria-live="polite"
              className="hw-lcd px-4 py-3 text-sm font-semibold text-[#112418]"
            >
              {feedback}
            </div>
          ) : null}

          <div className="grid gap-6 lg:grid-cols-3">
            <section className="min-w-0 space-y-3 lg:col-span-2">
              <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                {dict.notifications.inbox} ({items.length})
              </h2>
              {loading ? (
                <div className="hw-plate h-48 animate-pulse" />
              ) : items.length === 0 ? (
                <div className="hw-plate p-6 text-sm text-[#45494f]">
                  Your notification inbox is empty.
                </div>
              ) : (
                <ul className="space-y-2.5">
                  {items.map((item) => (
                    <li
                      key={item.id}
                      className={cn("hw-plate p-4", !item.isRead && "border-[#b83600]")}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="rounded bg-[#25282c] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#ffd400]">
                              {formatNotificationType(item.type)}
                            </span>
                            <span className="font-mono text-[#45494f]">
                              {formatRelativeDate(item.createdAt, locale)}
                            </span>
                          </div>
                          <h3 className="font-bold text-[#181a1d]">{item.title}</h3>
                          <p className="text-xs text-[#45494f]">{item.body}</p>
                        </div>

                        {!item.isRead ? (
                          <button
                            type="button"
                            onClick={() => void handleMarkRead(item.id)}
                            className="hw-btn-orange inline-flex items-center gap-1 rounded-lg px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
                          >
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                            {dict.notifications.markRead}
                          </button>
                        ) : (
                          <span className="font-mono text-xs text-[#4e5258]">
                            {dict.notifications.read}
                          </span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <aside className="min-w-0 space-y-5">
              <section className="hw-plate p-5">
                <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                  {dict.notifications.channels}
                </h2>
                <form onSubmit={handleSaveChannel} className="mt-3 space-y-3">
                  <div>
                    <label
                      htmlFor="notif-ch"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      Channel
                    </label>
                    <select
                      id="notif-ch"
                      value={channel}
                      onChange={(e) => setChannel(e.target.value as NotificationChannel)}
                      className="hw-input min-h-10 w-full px-3 text-sm"
                    >
                      <option value="WEBHOOK">WEBHOOK (HMAC-SHA256)</option>
                      <option value="TELEGRAM">TELEGRAM</option>
                      <option value="EMAIL">EMAIL</option>
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="notif-target"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      Endpoint URL / Chat ID / Email
                    </label>
                    <input
                      id="notif-target"
                      required
                      value={target}
                      onChange={(e) => setTarget(e.target.value)}
                      placeholder={
                        channel === "WEBHOOK"
                          ? "https://hooks.example.com/forkplay"
                          : channel === "TELEGRAM"
                            ? "chat_id"
                            : "creator@example.com"
                      }
                      className="hw-input min-h-10 w-full px-3 text-xs"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="notif-secret"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      HMAC Secret / Bot Token (optional)
                    </label>
                    <input
                      id="notif-secret"
                      type="password"
                      value={secret}
                      onChange={(e) => setSecret(e.target.value)}
                      className="hw-input min-h-10 w-full px-3 text-xs"
                    />
                  </div>
                  <label className="flex items-center gap-2 text-xs text-[#2d3138]">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                    />
                    <span>Channel Enabled</span>
                  </label>
                  <button
                    type="submit"
                    disabled={savingConfig}
                    className="hw-btn-orange min-h-10 w-full rounded-lg px-4 font-mono text-xs font-bold uppercase"
                  >
                    {savingConfig ? dict.common.loading : dict.common.save}
                  </button>
                </form>

                {configs.length > 0 ? (
                  <ul className="mt-4 space-y-2 border-t border-[#c4c4bb] pt-3 text-xs">
                    {configs.map((c) => {
                      const requiresVerify =
                        (c.channel === "EMAIL" || c.channel === "TELEGRAM") && !c.verifiedAt;
                      const statusLabel = !c.enabled
                        ? dict.notifications.paused
                        : requiresVerify
                          ? dict.notifications.pending
                          : dict.notifications.active;
                      const statusClass = !c.enabled
                        ? "font-mono text-[#4e5258]"
                        : requiresVerify
                          ? "font-mono font-bold text-[#9e7b00]"
                          : "font-mono font-bold text-[#0b6b49]";

                      return (
                        <li
                          key={c.id}
                          className="space-y-2 rounded-lg border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-1.5 font-mono font-bold text-[#181a1d]">
                              {c.channel === "WEBHOOK" ? (
                                <Webhook
                                  className="h-3.5 w-3.5 text-[#b83600]"
                                  aria-hidden="true"
                                />
                              ) : c.channel === "TELEGRAM" ? (
                                <Send className="h-3.5 w-3.5 text-[#b83600]" aria-hidden="true" />
                              ) : (
                                <Mail className="h-3.5 w-3.5 text-[#b83600]" aria-hidden="true" />
                              )}
                              {c.channel}
                            </span>
                            <span className={statusClass}>{statusLabel}</span>
                          </div>
                          {requiresVerify ? (
                            <div className="flex items-center gap-1.5">
                              <input
                                type="text"
                                aria-label={`${c.channel} ${dict.notifications.tokenPlaceholder}`}
                                value={verifyTokens[c.channel] ?? ""}
                                onChange={(e) =>
                                  setVerifyTokens((prev) => ({
                                    ...prev,
                                    [c.channel]: e.target.value,
                                  }))
                                }
                                placeholder={dict.notifications.tokenPlaceholder}
                                className="hw-input min-h-8 min-w-0 flex-1 px-2.5 font-mono text-[11px]"
                              />
                              <button
                                type="button"
                                disabled={
                                  verifyingChannel === c.channel ||
                                  !(verifyTokens[c.channel] ?? "").trim()
                                }
                                onClick={() => void handleVerifyChannel(c.channel)}
                                className="hw-btn-orange min-h-8 shrink-0 rounded-lg px-2.5 font-mono text-[11px] font-bold uppercase"
                              >
                                {verifyingChannel === c.channel
                                  ? dict.notifications.verifying
                                  : dict.notifications.verify}
                              </button>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </section>
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
