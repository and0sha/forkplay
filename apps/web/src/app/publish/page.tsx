"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Award, Check, CheckCircle2, Copy, PlusCircle, RefreshCw, ShieldCheck } from "lucide-react";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import {
  ForkPlayManifestSchema,
  computeOnChainProjectId,
  listingAndCurationStakeAbi,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
  revenueSplitDagAbi,
  type UploadedAssetSummary,
} from "@forkplay/shared";
import { api } from "@/lib/api";
import { LICENSE_OPTIONS, inferAgentContextDefaults } from "@/lib/utils";
import { AssetUploader } from "@/components/AssetUploader";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

export default function PublishProjectPage() {
  const router = useRouter();
  const { user, contracts, openAuthModal, refreshChainBalances } = useAuth();
  const { dict } = useT();
  const { address: walletAddress, chainId } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  useEffect(() => {
    document.title = `${dict.publish.title} — ForkPlay`;
  }, [dict.publish.title]);

  const [step, setStep] = useState<1 | 2>(1);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [engine, setEngine] = useState("");
  const [language, setLanguage] = useState("");
  const [genre, setGenre] = useState("");
  const [buildFromScratch, setBuildFromScratch] = useState(true);
  const [githubOwner, setGithubOwner] = useState("");
  const [githubRepo, setGithubRepo] = useState("");
  const [minUpstreamPct, setMinUpstreamPct] = useState("10");
  const [timeDelayedEnabled, setTimeDelayedEnabled] = useState(true);
  const [license, setLicense] = useState<string>("ForkPlay-RS-1.0");

  // Agent context manifest fields
  const [entrypoint, setEntrypoint] = useState("");
  const [buildCommand, setBuildCommand] = useState("");
  const [testCommand, setTestCommand] = useState("");
  const [architectureNotes, setArchitectureNotes] = useState("");
  const [moddingHooks, setModdingHooks] = useState("");

  const [bondAmount, setBondAmount] = useState("10");
  const [uploadedCover, setUploadedCover] = useState<UploadedAssetSummary | null>(null);
  const [uploadedBuild, setUploadedBuild] = useState<UploadedAssetSummary | null>(null);
  const [savedPayoutAddress, setSavedPayoutAddress] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stepProgress, setStepProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [pendingCoverRetry, setPendingCoverRetry] = useState<UploadedAssetSummary | null>(null);
  const [pendingBuildRetry, setPendingBuildRetry] = useState<UploadedAssetSummary | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [createdSlug, setCreatedSlug] = useState<string | null>(null);
  const [copiedVouch, setCopiedVouch] = useState(false);

  const inferredAgentDefaults = inferAgentContextDefaults(engine, language);

  useEffect(() => {
    if (user?.githubLogin && !githubOwner) {
      setGithubOwner(user.githubLogin);
    }
  }, [user?.githubLogin, githubOwner]);

  useEffect(() => {
    if (!user?.id) {
      setSavedPayoutAddress(null);
      return;
    }
    let cancelled = false;
    api
      .getCreator(user.id)
      .then((res) => {
        if (!cancelled) {
          setSavedPayoutAddress(res.profile?.payoutAddress ?? null);
        }
      })
      .catch(() => {
        if (!cancelled) setSavedPayoutAddress(null);
      });
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  async function attachInitialAssets(
    targetSlug: string,
    targetTitle: string,
    coverAsset: UploadedAssetSummary | null,
    buildAsset: UploadedAssetSummary | null,
  ) {
    const failures: string[] = [];
    let failedCover: UploadedAssetSummary | null = null;
    let failedBuild: UploadedAssetSummary | null = null;

    if (coverAsset) {
      try {
        await api.addMedia(targetSlug, {
          kind: "COVER",
          url: coverAsset.publicUrl,
          storageKey: coverAsset.storageKey,
          mimeType: coverAsset.mimeType,
          caption: `${targetTitle} Cover`,
          sortOrder: 0,
        });
      } catch (err) {
        failedCover = coverAsset;
        failures.push(err instanceof Error ? err.message : "Failed to attach cover");
      }
    }

    if (buildAsset) {
      try {
        await api.createRelease(targetSlug, {
          versionTag: "v0.1.0",
          title: `${targetTitle} Initial Build`,
          kind: "BUILD_BINARY",
          uploadedAssetId: buildAsset.id,
          isGated: false,
          unlockConditionType: "NONE",
        });
      } catch (err) {
        failedBuild = buildAsset;
        failures.push(err instanceof Error ? err.message : "Failed to attach initial build");
      }
    }

    setPendingCoverRetry(failedCover);
    setPendingBuildRetry(failedBuild);
    setAttachmentError(failures.length > 0 ? failures.join(" · ") : null);
  }

  async function handleCreateDraft(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setStepProgress(null);
    setError(null);
    setAttachmentError(null);
    setFeedback(null);

    try {
      const cleanSlug = slug.trim().toLowerCase();
      const parsedPct = Number.parseFloat(minUpstreamPct);
      const minUpstreamBps = Math.max(
        0,
        Math.min(5000, Math.round((Number.isFinite(parsedPct) ? parsedPct : 10) * 100)),
      );

      const finalEntrypoint = entrypoint.trim() || inferredAgentDefaults.entrypoint;
      const finalBuild = buildCommand.trim() || inferredAgentDefaults.buildCommand;
      const finalTest = testCommand.trim() || inferredAgentDefaults.testCommand;
      const finalNotes =
        architectureNotes.trim() || `${title.trim()} (${engine.trim()} / ${language.trim()})`;
      const hooksList = moddingHooks
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean);

      const manifest = ForkPlayManifestSchema.parse({
        schemaVersion: "1.0",
        slug: cleanSlug,
        title: title.trim(),
        engine: engine.trim(),
        language: language.trim(),
        buildFromScratch,
        license: license.trim() || "ForkPlay-RS-1.0",
        minUpstreamBps,
        agentContext: {
          entrypoint: finalEntrypoint,
          buildCommand: finalBuild,
          testCommand: finalTest,
          architectureNotes: finalNotes,
          moddingHooks: hooksList,
        },
      });

      // Validate and create DB draft first so invalid fields or duplicate slugs never burn gas
      const res = await api.createProject({
        slug: cleanSlug,
        title: title.trim(),
        description: description.trim(),
        engine: engine.trim(),
        language: language.trim(),
        buildFromScratch,
        genre: genre.trim() || null,
        githubOwner: githubOwner.trim(),
        githubRepo: githubRepo.trim(),
        defaultBranch: "main",
        timeDelayedEnabled,
        defaultMinUpstreamBps: minUpstreamBps,
        forkplayJson: manifest,
      });

      await attachInitialAssets(cleanSlug, title.trim(), uploadedCover, uploadedBuild);

      setCreatedSlug(res.project.slug);
      setStep(2);
      setFeedback(
        `Draft "${res.project.title}" saved (${res.project.discoveryStatus}). Post a refundable Listing Bond or share a Vouch Link to list publicly.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create project");
    } finally {
      setBusy(false);
    }
  }

  async function handleRetryAttachments() {
    if (!createdSlug) return;
    setBusy(true);
    setAttachmentError(null);
    try {
      await attachInitialAssets(
        createdSlug,
        title.trim() || createdSlug,
        pendingCoverRetry,
        pendingBuildRetry,
      );
    } finally {
      setBusy(false);
    }
  }

  async function handlePostBondAndPublish() {
    if (!createdSlug) return;
    setBusy(true);
    setStepProgress(null);
    setError(null);
    setFeedback(null);

    try {
      if (!walletAddress || !publicClient) {
        throw new Error(
          "Connect your Web3 wallet in Account settings to post the refundable USDC listing bond.",
        );
      }
      if (chainId && chainId !== contracts.chainId) {
        throw new Error(
          `Wallet is on chain ${chainId}; switch to chain ${contracts.chainId} first.`,
        );
      }

      const amountUnits = parseUsdcToBaseUnits(bondAmount);
      const onChainId = computeOnChainProjectId(createdSlug);

      const node = (await publicClient.readContract({
        address: contracts.revenueSplitDag,
        abi: revenueSplitDagAbi,
        functionName: "nodes",
        args: [onChainId],
      })) as readonly [
        `0x${string}`,
        `0x${string}`,
        `0x${string}`,
        number,
        number,
        number,
        boolean,
      ];

      let registeredPayout = node[0];
      const isRegistered = node[6];

      if (!isRegistered) {
        setStepProgress("1/3 Register");
        const parsedPct = Number.parseFloat(minUpstreamPct);
        const minUpstreamBps = Math.max(
          0,
          Math.min(5000, Math.round((Number.isFinite(parsedPct) ? parsedPct : 10) * 100)),
        );
        const sig = await api.createSlugRegistrationSig(createdSlug, {
          ...(!savedPayoutAddress && walletAddress ? { payoutAddress: walletAddress } : {}),
          upstreamBps: 0,
          minUpstreamBps,
        });
        const regTx = await writeContractAsync({
          address: contracts.revenueSplitDag,
          abi: revenueSplitDagAbi,
          functionName: "registerProjectWithSig",
          args: [
            sig.projectId,
            sig.payout,
            sig.parentId,
            sig.upstreamBps,
            sig.minUpstreamBps,
            BigInt(sig.deadline),
            BigInt(sig.nonce),
            sig.signature,
          ],
        });
        await publicClient.waitForTransactionReceipt({ hash: regTx });
        registeredPayout = sig.payout;
      }

      const allowance = (await publicClient.readContract({
        address: contracts.mockUsdc,
        abi: mockUsdcAbi,
        functionName: "allowance",
        args: [walletAddress, contracts.listingAndCurationStake],
      })) as bigint;

      if (allowance < amountUnits) {
        setStepProgress("2/3 Approve");
        const approveHash = await writeContractAsync({
          address: contracts.mockUsdc,
          abi: mockUsdcAbi,
          functionName: "approve",
          args: [contracts.listingAndCurationStake, amountUnits],
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
      }

      setStepProgress("3/3 Bond");
      const usePostFor =
        registeredPayout && registeredPayout.toLowerCase() !== walletAddress.toLowerCase();

      const bondTx = await writeContractAsync(
        usePostFor
          ? {
              address: contracts.listingAndCurationStake,
              abi: listingAndCurationStakeAbi,
              functionName: "postListingBondFor",
              args: [onChainId, amountUnits, registeredPayout],
            }
          : {
              address: contracts.listingAndCurationStake,
              abi: listingAndCurationStakeAbi,
              functionName: "postListingBond",
              args: [onChainId, amountUnits],
            },
      );
      await publicClient.waitForTransactionReceipt({ hash: bondTx });

      await api.confirmBond(createdSlug, bondTx);
      await api.publishProject(createdSlug);
      refreshChainBalances();

      setFeedback("Listing bond verified and project published to PUBLIC Discovery!");
      router.push(`/projects/${encodeURIComponent(createdSlug)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bond/publish failed");
    } finally {
      setBusy(false);
      setStepProgress(null);
    }
  }

  async function handleModeratorVouchAndPublish() {
    if (!createdSlug || !user?.isModerator) return;
    setBusy(true);
    setError(null);
    try {
      await api.vouchProject(createdSlug, "Moderator vouch");
      await api.publishProject(createdSlug);
      setFeedback("Project vouched and published to PUBLIC Discovery!");
      router.push(`/projects/${encodeURIComponent(createdSlug)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Vouch/publish failed");
    } finally {
      setBusy(false);
    }
  }

  const vouchRelativePath = createdSlug
    ? `/projects/${encodeURIComponent(createdSlug)}?action=vouch`
    : "";

  async function handleCopyVouchLink() {
    if (!vouchRelativePath) return;
    const url =
      typeof window !== "undefined"
        ? `${window.location.origin}${vouchRelativePath}`
        : vouchRelativePath;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedVouch(true);
      setTimeout(() => setCopiedVouch(false), 2000);
    } catch {
      setError("Clipboard copy failed; select and copy the vouch link manually.");
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div className="hw-plate p-5">
        <h1 className="flex items-center gap-2.5 text-2xl font-bold text-[#181a1d] sm:text-3xl">
          <PlusCircle className="h-6 w-6 text-[#a33000]" aria-hidden="true" />
          <span>{dict.publish.title}</span>
        </h1>
        <p className="mt-1 text-sm text-[#45494f]">
          Connect your GitHub repository, configure license &amp; fork royalties, and publish to the
          catalog.
        </p>
      </div>

      {!user ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#c9a32a] bg-[#fff1b8] p-4 text-sm font-medium text-[#5c3d00]">
          <span>Sign in with your wallet or GitHub account before publishing a game.</span>
          <button
            type="button"
            onClick={openAuthModal}
            className="hw-btn-orange inline-flex min-h-9 items-center rounded-lg px-4 py-1.5 font-mono text-xs font-bold uppercase"
          >
            Sign In
          </button>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-4 text-sm font-medium text-[#841426]"
        >
          {error}
        </div>
      ) : null}
      {feedback ? (
        <div
          role="status"
          aria-live="polite"
          className="hw-lcd p-4 text-sm font-semibold text-[#112418]"
        >
          {feedback}
        </div>
      ) : null}

      <nav aria-label="Publish steps" className="flex gap-3 font-mono text-xs font-bold uppercase">
        <span
          aria-current={step === 1 ? "step" : undefined}
          className={`rounded-full border px-3.5 py-1.5 ${
            step === 1
              ? "border-[#a33000] bg-[#fff3ec] text-[#8c2b00]"
              : "border-[#bdbdb4] bg-[#ecece6] text-[#45494f]"
          }`}
        >
          1. {dict.publish.stepDetails}
        </span>
        <span
          aria-current={step === 2 ? "step" : undefined}
          className={`rounded-full border px-3.5 py-1.5 ${
            step === 2
              ? "border-[#a33000] bg-[#fff3ec] text-[#8c2b00]"
              : "border-[#bdbdb4] bg-[#ecece6] text-[#45494f]"
          }`}
        >
          2. {dict.publish.stepVerify}
        </span>
      </nav>

      {step === 1 ? (
        <form onSubmit={handleCreateDraft} className="hw-plate grid gap-4 p-6 sm:grid-cols-2">
          <div>
            <label
              htmlFor="pub-slug"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              URL Slug *
            </label>
            <input
              id="pub-slug"
              required
              pattern={"[a-z0-9\\-]+"}
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="astral-foundry"
              className="hw-input min-h-10 w-full px-3 font-mono text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="pub-title"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Game Title *
            </label>
            <input
              id="pub-title"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Astral Foundry"
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="pub-engine"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Engine *
            </label>
            <input
              id="pub-engine"
              required
              value={engine}
              onChange={(e) => setEngine(e.target.value)}
              placeholder="Godot 4, Rust/wgpu, Phaser, SDL2…"
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="pub-lang"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Language *
            </label>
            <input
              id="pub-lang"
              required
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              placeholder="Rust, GDScript, TypeScript, C++…"
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="pub-gh-owner"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              GitHub Owner *
            </label>
            <input
              id="pub-gh-owner"
              required
              value={githubOwner}
              onChange={(e) => setGithubOwner(e.target.value)}
              placeholder="your-org-or-username"
              className="hw-input min-h-10 w-full px-3 font-mono text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="pub-gh-repo"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              GitHub Repo *
            </label>
            <input
              id="pub-gh-repo"
              required
              value={githubRepo}
              onChange={(e) => setGithubRepo(e.target.value)}
              placeholder="astral-foundry"
              className="hw-input min-h-10 w-full px-3 font-mono text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="pub-genre"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Genre
            </label>
            <input
              id="pub-genre"
              value={genre}
              onChange={(e) => setGenre(e.target.value)}
              placeholder="Roguelite, Sandbox, RPG…"
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="pub-min-pct"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Min. Royalty for Future Forks (0–50%)
            </label>
            <input
              id="pub-min-pct"
              type="number"
              min={0}
              max={50}
              step={0.5}
              value={minUpstreamPct}
              onChange={(e) => setMinUpstreamPct(e.target.value)}
              className="hw-input min-h-10 w-full px-3 font-mono text-sm"
            />
          </div>
          <div className="sm:col-span-2">
            <label
              htmlFor="pub-license"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              License *
            </label>
            <select
              id="pub-license"
              value={license}
              onChange={(e) => setLicense(e.target.value)}
              className="hw-input min-h-10 w-full px-3 text-sm"
            >
              {LICENSE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-2">
            <label
              htmlFor="pub-desc"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Description *
            </label>
            <textarea
              id="pub-desc"
              required
              minLength={10}
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Describe gameplay, engine architecture, and what modders can build on top…"
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>

          {/* Agent & Modder Context (forkplay.json) */}
          <fieldset className="hw-well space-y-3 p-4 sm:col-span-2">
            <legend className="px-1 font-mono text-[11px] font-bold uppercase tracking-wider text-[#181a1d]">
              Modder &amp; AI Agent Context (forkplay.json)
            </legend>
            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label
                  htmlFor="pub-entrypoint"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  Entrypoint
                </label>
                <input
                  id="pub-entrypoint"
                  value={entrypoint}
                  onChange={(e) => setEntrypoint(e.target.value)}
                  placeholder={inferredAgentDefaults.entrypoint}
                  className="hw-input min-h-9 w-full px-3 font-mono text-xs"
                />
              </div>
              <div>
                <label
                  htmlFor="pub-build-cmd"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  Build Command
                </label>
                <input
                  id="pub-build-cmd"
                  value={buildCommand}
                  onChange={(e) => setBuildCommand(e.target.value)}
                  placeholder={inferredAgentDefaults.buildCommand}
                  className="hw-input min-h-9 w-full px-3 font-mono text-xs"
                />
              </div>
              <div>
                <label
                  htmlFor="pub-test-cmd"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  Test Command
                </label>
                <input
                  id="pub-test-cmd"
                  value={testCommand}
                  onChange={(e) => setTestCommand(e.target.value)}
                  placeholder={inferredAgentDefaults.testCommand}
                  className="hw-input min-h-9 w-full px-3 font-mono text-xs"
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="pub-arch-notes"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  Architecture Notes
                </label>
                <input
                  id="pub-arch-notes"
                  value={architectureNotes}
                  onChange={(e) => setArchitectureNotes(e.target.value)}
                  placeholder="Modular ECS core with deterministic simulation ticks"
                  className="hw-input min-h-9 w-full px-3 text-xs"
                />
              </div>
              <div>
                <label
                  htmlFor="pub-mod-hooks"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  Modding Hooks (comma-separated)
                </label>
                <input
                  id="pub-mod-hooks"
                  value={moddingHooks}
                  onChange={(e) => setModdingHooks(e.target.value)}
                  placeholder="plugins/, assets/data/, scripts/"
                  className="hw-input min-h-9 w-full px-3 font-mono text-xs"
                />
              </div>
            </div>
          </fieldset>

          {/* Optional Cover & Build Upload (Platform Storage + AV Scan + Auto SHA-256) */}
          <fieldset className="hw-well space-y-3 p-4 sm:col-span-2">
            <legend className="px-1 font-mono text-[11px] font-bold uppercase tracking-wider text-[#181a1d]">
              Optional Cover &amp; Build Upload
            </legend>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <div className="font-mono text-[10px] font-bold uppercase text-[#45494f]">
                  Cover Image
                </div>
                <AssetUploader
                  purpose="COVER_IMAGE"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  buttonLabel="Cover"
                  onUploaded={(asset) => setUploadedCover(asset)}
                />
              </div>
              <div className="space-y-1">
                <div className="font-mono text-[10px] font-bold uppercase text-[#45494f]">
                  Build Archive
                </div>
                <AssetUploader
                  purpose="BUILD_BINARY"
                  accept=".zip,.tar.gz,.tgz,.wasm,.html"
                  buttonLabel="Build"
                  onUploaded={(asset) => setUploadedBuild(asset)}
                />
              </div>
            </div>
          </fieldset>

          <div className="flex flex-wrap gap-5 sm:col-span-2">
            <label className="flex items-center gap-2 text-xs font-medium text-[#181a1d]">
              <input
                type="checkbox"
                checked={buildFromScratch}
                onChange={(e) => setBuildFromScratch(e.target.checked)}
              />
              <span>Built From Scratch (Original IP / Engine)</span>
            </label>
            <label className="flex items-center gap-2 text-xs font-medium text-[#181a1d]">
              <input
                type="checkbox"
                checked={timeDelayedEnabled}
                onChange={(e) => setTimeDelayedEnabled(e.target.checked)}
              />
              <span>Enable Scheduled Open Source</span>
            </label>
          </div>
          <div className="sm:col-span-2">
            <button
              type="submit"
              disabled={busy || !user}
              className="hw-btn-orange min-h-11 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
            >
              {busy ? dict.common.loading : dict.common.continue}
            </button>
          </div>
        </form>
      ) : (
        <div className="hw-plate space-y-4 p-6">
          <div className="flex items-center gap-2 text-[#0b6b49]">
            <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
            <h2 className="text-lg font-bold text-[#181a1d]">
              Unlock Public Discovery for{" "}
              <span className="font-mono text-[#a33000]">{createdSlug}</span>
            </h2>
          </div>

          {attachmentError ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#c9a32a] bg-[#fff1b8] p-3.5 text-xs font-medium text-[#5c3d00]"
            >
              <span>Attachment upload incomplete: {attachmentError}</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleRetryAttachments()}
                className="hw-btn-pill inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Retry
              </button>
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-3 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-4">
              <h3 className="flex items-center gap-2 font-mono text-xs font-bold uppercase text-[#181a1d]">
                <ShieldCheck className="h-4 w-4 text-[#0b6b49]" aria-hidden="true" />
                Option A: {dict.publish.postBond}
              </h3>
              <p className="text-xs text-[#45494f]">
                Anti-spam listing bond (min 10 USDC), self-releasable after 30 days of clean
                standing.
              </p>
              <div>
                <label
                  htmlFor="bond-amt"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  Bond Amount (USDC)
                </label>
                <input
                  id="bond-amt"
                  value={bondAmount}
                  onChange={(e) => setBondAmount(e.target.value)}
                  className="hw-input min-h-10 w-full px-3 font-mono text-sm"
                />
              </div>
              <button
                type="button"
                onClick={() => void handlePostBondAndPublish()}
                disabled={busy}
                className="hw-btn-orange min-h-10 w-full rounded-lg px-4 font-mono text-xs font-bold uppercase"
              >
                {busy ? stepProgress || dict.common.loading : dict.publish.postBond}
              </button>
            </div>

            <div className="flex flex-col justify-between space-y-3 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-4">
              <div>
                <h3 className="flex items-center gap-2 font-mono text-xs font-bold uppercase text-[#181a1d]">
                  <Award className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                  Option B: {dict.publish.vouchLink}
                </h3>
                <p className="mt-1 text-xs text-[#45494f]">
                  {user?.isModerator
                    ? `As a moderator, you can vouch and publish ${createdSlug} immediately.`
                    : `Creators cannot vouch for their own game. Share this vouch link with another verified creator, curator, or moderator to publish ${createdSlug} without a bond.`}
                </p>
              </div>
              <div className="space-y-2">
                {user?.isModerator ? (
                  <button
                    type="button"
                    onClick={() => void handleModeratorVouchAndPublish()}
                    disabled={busy}
                    className="hw-btn-dark min-h-10 w-full rounded-lg px-4 font-mono text-xs font-bold uppercase"
                  >
                    {dict.publish.vouchPublish}
                  </button>
                ) : (
                  <div className="space-y-2">
                    <div className="rounded-lg border border-[#c4c4bb] bg-[#ecece5] px-2.5 py-2 font-mono text-[11px] break-all text-[#2d3138]">
                      {vouchRelativePath}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleCopyVouchLink()}
                      className="hw-btn-dark inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-lg px-4 font-mono text-xs font-bold uppercase"
                    >
                      {copiedVouch ? (
                        <Check className="h-3.5 w-3.5 text-[#78a68a]" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3.5 w-3.5 text-[#ffd400]" aria-hidden="true" />
                      )}
                      {copiedVouch ? dict.common.copied : dict.publish.copyVouchLink}
                    </button>
                  </div>
                )}
                {createdSlug ? (
                  <Link
                    href={`/projects/${encodeURIComponent(createdSlug)}`}
                    className="block text-center font-mono text-xs font-semibold text-[#45494f] hover:text-[#a33000]"
                  >
                    {dict.checkout.returnProject} →
                  </Link>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
