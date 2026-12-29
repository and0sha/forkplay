"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ExternalLink, Send, ShieldCheck, User, Wallet } from "lucide-react";
import { useAccount, useSignMessage } from "wagmi";
import { buildCreatorPayoutSigningMessage } from "@forkplay/shared";
import { api, type CreatorDetailResponse } from "@/lib/api";
import {
  formatPlaytime,
  formatUsdc,
  shortenAddress,
  shortenTonAddress,
  toSafeHref,
} from "@/lib/utils";
import { useT } from "@/components/I18nProvider";
import { ProjectCard } from "@/components/ProjectCard";
import { useAuth } from "@/components/Providers";

export default function CreatorProfilePage() {
  const params = useParams<{ handle: string }>();
  const handle = decodeURIComponent(params.handle);
  const { user } = useAuth();
  const { locale, dict } = useT();
  const { address: walletAddress } = useAccount();
  const { signMessageAsync } = useSignMessage();

  const [data, setData] = useState<CreatorDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [bio, setBio] = useState("");
  const [websiteUrl, setWebsiteUrl] = useState("");
  const [githubOrg, setGithubOrg] = useState("");
  const [payoutAddress, setPayoutAddress] = useState("");
  const [savedPayoutAddress, setSavedPayoutAddress] = useState("");
  const [payoutSignature, setPayoutSignature] = useState("");
  const [signingPayout, setSigningPayout] = useState(false);
  const [tributeUrl, setTributeUrl] = useState("");
  const [tributeDonateUrl, setTributeDonateUrl] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const cUser = data?.creator ?? data?.user;
    document.title = cUser ? `${cUser.displayName} — Creator — ForkPlay` : "Creator — ForkPlay";
  }, [data]);

  const loadCreator = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getCreator(handle);
      setData(res);
      const cUser = res.creator ?? res.user;
      const initialPayout = res.profile?.payoutAddress ?? cUser?.walletAddress ?? "";
      setBio(res.profile?.bio ?? "");
      setWebsiteUrl(res.profile?.websiteUrl ?? "");
      setGithubOrg(res.profile?.githubOrg ?? "");
      setPayoutAddress(initialPayout);
      setSavedPayoutAddress(initialPayout);
      setPayoutSignature("");
      setTributeUrl(res.profile?.tributeUrl ?? "");
      setTributeDonateUrl(res.profile?.tributeDonateUrl ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load creator profile");
    } finally {
      setLoading(false);
    }
  }, [handle]);

  useEffect(() => {
    void loadCreator();
  }, [loadCreator]);

  const normalizedPayoutInput = payoutAddress.trim().toLowerCase();
  const payoutMatchesUserWallet = Boolean(
    user?.walletAddress && user.walletAddress.toLowerCase() === normalizedPayoutInput,
  );
  const payoutUnchanged =
    Boolean(savedPayoutAddress.trim()) &&
    normalizedPayoutInput === savedPayoutAddress.trim().toLowerCase();
  const payoutChanged = !payoutUnchanged;
  const needsPayoutSignature =
    Boolean(user) && Boolean(normalizedPayoutInput) && !payoutMatchesUserWallet && payoutChanged;
  const connectedMatchesNewPayout = Boolean(
    walletAddress && walletAddress.toLowerCase() === normalizedPayoutInput,
  );

  async function handleSignPayoutAddress() {
    if (!user || !normalizedPayoutInput) return;
    if (!connectedMatchesNewPayout) {
      setError(
        `${dict.creator.sigRequired}: ${shortenAddress(normalizedPayoutInput, 6)} (${dict.account.switchChain})`,
      );
      return;
    }
    setSigningPayout(true);
    setError(null);
    try {
      const message = buildCreatorPayoutSigningMessage(user.id, normalizedPayoutInput);
      const sig = await signMessageAsync({ message });
      setPayoutSignature(sig);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to sign payout address");
    } finally {
      setSigningPayout(false);
    }
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setFeedback(null);
    try {
      let sig = payoutSignature.trim() || undefined;
      if (needsPayoutSignature && !sig && user) {
        if (connectedMatchesNewPayout) {
          const message = buildCreatorPayoutSigningMessage(user.id, normalizedPayoutInput);
          sig = await signMessageAsync({ message });
          setPayoutSignature(sig);
        } else {
          throw new Error(
            `${dict.creator.sigRequired}: ${shortenAddress(normalizedPayoutInput, 6)}`,
          );
        }
      }

      await api.updateMyCreatorProfile({
        bio,
        websiteUrl: websiteUrl.trim() || null,
        githubOrg: githubOrg.trim() || null,
        payoutAddress: payoutAddress.trim(),
        ...(sig ? { payoutSignature: sig } : {}),
        tributeUrl: tributeUrl.trim() || null,
        tributeDonateUrl: tributeDonateUrl.trim() || null,
      });
      setFeedback("Creator profile updated.");
      await loadCreator();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save creator profile");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return <div className="hw-plate h-72 animate-pulse" />;
  }

  if (!data) {
    return (
      <div className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-6 text-[#841426]">
        {error || "Creator not found"}
      </div>
    );
  }

  const creatorUser = data.creator ?? data.user!;
  const isOwner = Boolean(user && user.id === creatorUser.id);

  return (
    <div className="space-y-6">
      <section className="hw-plate p-6">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-[#25282c] text-[#ffd400]">
                <User className="h-5 w-5" aria-hidden="true" />
              </span>
              <div>
                <h1 className="text-2xl font-bold text-[#181a1d]">{creatorUser.displayName}</h1>
                <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-[#45494f]">
                  {creatorUser.githubLogin ? <span>@{creatorUser.githubLogin}</span> : null}
                  <span>·</span>
                  <span>Reputation {creatorUser.reputationScore}</span>
                </div>
              </div>
              {creatorUser.isVerifiedCreator ? (
                <span className="inline-flex items-center gap-1 rounded border border-[#78a68a] bg-[#d4e8da] px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase text-[#114429]">
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  Verified
                </span>
              ) : null}
            </div>
            <p className="max-w-2xl text-sm text-[#45494f]">
              {data.profile?.bio || "Independent open-source game creator on ForkPlay."}
            </p>
            <div className="flex flex-wrap items-center gap-2.5 pt-1 font-mono text-xs text-[#45494f]">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#181a1d]">
                <Wallet className="h-3.5 w-3.5 text-[#a33000]" aria-hidden="true" />
                {shortenAddress(data.profile?.payoutAddress || creatorUser.walletAddress, 6)}
              </span>
              {creatorUser.telegramUsername || creatorUser.tonWalletAddress ? (
                <span className="hw-lcd inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-bold text-[#112418]">
                  <Send className="h-3 w-3 text-[#0b6b49]" aria-hidden="true" />
                  {creatorUser.telegramUsername ? `@${creatorUser.telegramUsername}` : "TON"}
                  {creatorUser.tonWalletAddress
                    ? ` · ${shortenTonAddress(creatorUser.tonWalletAddress, 4)}`
                    : ""}
                </span>
              ) : null}
              <Link
                href={`/wallet?to=${encodeURIComponent(creatorUser.telegramUsername || creatorUser.githubLogin || creatorUser.id)}`}
                className="hw-btn-yellow inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
              >
                <Send className="h-3 w-3" aria-hidden="true" />
                @wallet
              </Link>
              {data.profile?.tributeUrl || data.profile?.tributeDonateUrl ? (
                <a
                  href={toSafeHref(data.profile.tributeUrl || data.profile.tributeDonateUrl) ?? "#"}
                  target="_blank"
                  rel="noreferrer"
                  className="hw-btn-pill inline-flex items-center gap-1 rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
                >
                  Tribute <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              ) : null}
              {data.profile?.websiteUrl ? (
                <a
                  href={toSafeHref(data.profile.websiteUrl) ?? "#"}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-bold text-[#a33000] hover:underline"
                >
                  Site <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              ) : null}
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-3 sm:w-80">
            <div className="hw-lcd p-3">
              <dt className="font-mono text-[9px] font-bold uppercase text-[#1f422c]">
                {dict.creator.raised}
              </dt>
              <dd className="mt-0.5 font-mono text-lg font-bold text-[#112418]">
                {formatUsdc(data.stats.totalRaisedUsdc, 2, locale)}
              </dd>
            </div>
            <div className="hw-lcd p-3">
              <dt className="font-mono text-[9px] font-bold uppercase text-[#1f422c]">
                {dict.creator.patrons}
              </dt>
              <dd className="mt-0.5 font-mono text-lg font-bold text-[#112418]">
                {data.stats.activePatronsCount ?? data.stats.totalActivePatrons ?? 0}
              </dd>
            </div>
            <div className="hw-lcd p-3">
              <dt className="font-mono text-[9px] font-bold uppercase text-[#1f422c]">
                {dict.creator.games}
              </dt>
              <dd className="mt-0.5 font-mono text-lg font-bold text-[#112418]">
                {data.stats.totalProjects}
              </dd>
            </div>
            <div className="hw-lcd p-3">
              <dt className="font-mono text-[9px] font-bold uppercase text-[#1f422c]">
                {dict.creator.playtime}
              </dt>
              <dd className="mt-0.5 font-mono text-lg font-bold text-[#112418]">
                {formatPlaytime(data.stats.totalVerifiedPlaytimeSeconds, locale)}
              </dd>
            </div>
          </dl>
        </div>
      </section>

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-3 text-sm font-medium text-[#841426]"
        >
          {error}
        </div>
      ) : null}
      {feedback ? (
        <div
          role="status"
          aria-live="polite"
          className="hw-lcd p-3 text-sm font-semibold text-[#112418]"
        >
          {feedback}
        </div>
      ) : null}

      {isOwner ? (
        <section className="hw-plate p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
              {dict.creator.editProfile}
            </h2>
            <Link
              href="/dashboard/payouts"
              className="font-mono text-xs font-bold uppercase text-[#a33000] hover:underline"
            >
              Payouts →
            </Link>
          </div>
          <form onSubmit={handleSaveProfile} className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label
                htmlFor="cr-bio"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Bio
              </label>
              <textarea
                id="cr-bio"
                rows={2}
                value={bio}
                onChange={(e) => setBio(e.target.value)}
                className="hw-input w-full px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="cr-payout"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Payout Address
              </label>
              <input
                id="cr-payout"
                required
                value={payoutAddress}
                onChange={(e) => {
                  setPayoutAddress(e.target.value);
                  setPayoutSignature("");
                }}
                className="hw-input min-h-10 w-full px-3 font-mono text-xs"
              />
            </div>
            {needsPayoutSignature && user ? (
              <div className="sm:col-span-2 rounded-xl border border-[#c9a32a] bg-[#fff9e0] p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="cr-payout-sig"
                    className="font-mono text-[10px] font-bold uppercase text-[#5c3d00]"
                  >
                    {dict.creator.payoutSignature}
                  </label>
                  <button
                    type="button"
                    disabled={signingPayout || !connectedMatchesNewPayout}
                    onClick={() => void handleSignPayoutAddress()}
                    className="hw-btn-pill min-h-8 rounded-lg px-3 font-mono text-[11px] font-bold uppercase"
                  >
                    {signingPayout ? dict.common.loading : dict.creator.signPayout}
                  </button>
                </div>
                {!connectedMatchesNewPayout ? (
                  <p className="font-mono text-[11px] font-medium text-[#5c3d00]">
                    {dict.creator.sigRequired}: {shortenAddress(normalizedPayoutInput, 6)}
                  </p>
                ) : null}
                <input
                  id="cr-payout-sig"
                  value={payoutSignature}
                  onChange={(e) => setPayoutSignature(e.target.value)}
                  placeholder="0x..."
                  className="hw-input min-h-9 w-full px-3 font-mono text-xs"
                />
                <div className="break-all font-mono text-[10px] text-[#45494f]">
                  {buildCreatorPayoutSigningMessage(user.id, normalizedPayoutInput)}
                </div>
              </div>
            ) : null}
            <div>
              <label
                htmlFor="cr-web"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Website
              </label>
              <input
                id="cr-web"
                type="url"
                value={websiteUrl}
                onChange={(e) => setWebsiteUrl(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="cr-tribute-sub"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Tribute Subscriptions URL
              </label>
              <input
                id="cr-tribute-sub"
                type="url"
                value={tributeUrl}
                onChange={(e) => setTributeUrl(e.target.value)}
                placeholder="https://t.me/tribute/app?startapp=s_..."
                className="hw-input min-h-10 w-full px-3 font-mono text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="cr-tribute-don"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Tribute Donations URL
              </label>
              <input
                id="cr-tribute-don"
                type="url"
                value={tributeDonateUrl}
                onChange={(e) => setTributeDonateUrl(e.target.value)}
                placeholder="https://t.me/tribute/app?startapp=d_..."
                className="hw-input min-h-10 w-full px-3 font-mono text-xs"
              />
            </div>
            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={saving}
                className="hw-btn-orange min-h-10 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
              >
                {saving ? dict.common.loading : dict.common.save}
              </button>
            </div>
          </form>
        </section>
      ) : null}

      <section className="space-y-4">
        <h2 className="font-mono text-base font-bold uppercase tracking-wider text-[#181a1d]">
          {dict.creator.portfolio} ({data.projects.length})
        </h2>
        {data.projects.length === 0 ? (
          <p className="text-sm text-[#45494f]">No projects published by this creator yet.</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {data.projects.map((p) => (
              <ProjectCard key={p.id} project={p} locale={locale} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
