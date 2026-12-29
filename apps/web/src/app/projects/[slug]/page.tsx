"use client";

import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Award,
  Bookmark,
  Check,
  ChevronDown,
  Clock,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Flag,
  GitBranch,
  GitFork,
  Heart,
  Lock,
  LockOpen,
  Pencil,
  Play,
  Plus,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  ThumbsUp,
  Trophy,
  Unlock,
  Upload,
  Users,
  X,
} from "lucide-react";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import {
  ZERO_ADDRESS,
  computeOnChainProjectId,
  listingAndCurationStakeAbi,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
  patronageVaultAbi,
  previewPaymentBreakdownUsdc,
  revenueSplitDagAbi,
  type AssetKind,
  type CreateOrJoinRoomResponse,
  type MalwareReportCategory,
  type PaymentRail,
  type ProjectMediaItem,
  type SandboxBuildInfo,
  type SandboxRuntimeType,
  type SemanticSearchResult,
  type UnlockConditionType,
  type UploadedAssetSummary,
  type UploadPurpose,
  type VotingMode,
} from "@forkplay/shared";
import {
  api,
  type BountyListItem,
  type FeatureProposalItem,
  type PatronAccessRequestItem,
  type ProjectDetailResponse,
  type ProjectTier,
  type ReleaseAssetItem,
  type SplitPreviewResponse,
} from "@/lib/api";
import {
  cn,
  formatBps,
  formatCountdown,
  formatPlaytime,
  formatRelativeDate,
  formatReleaseKind,
  formatUnlockStatus,
  formatUsdc,
  formatVotingMode,
  getDiscoveryStatusMeta,
  getProjectCoverUrl,
  getTrustTierMeta,
  shortenAddress,
  toSafeHref,
} from "@/lib/utils";
import { playKeyClick } from "@/lib/sfx";
import { AssetUploader } from "@/components/AssetUploader";
import { CloudSavesPanel } from "@/components/CloudSavesPanel";
import { CreatorAnalyticsSection } from "@/components/CreatorAnalyticsSection";
import { DevlogsPanel } from "@/components/DevlogsPanel";
import { DialogModal } from "@/components/DialogModal";
import { GameCartridge, LcdReadout } from "@/components/HardwarePrimitives";
import { useT } from "@/components/I18nProvider";
import { LeaderboardPanel } from "@/components/LeaderboardPanel";
import { MediaGallery } from "@/components/MediaGallery";
import { MultiplayerLobbyPanel } from "@/components/MultiplayerLobbyPanel";
import { NativeDeckPanel } from "@/components/NativeDeckPanel";
import { PlaySandboxModal } from "@/components/PlaySandboxModal";
import { useAuth } from "@/components/Providers";
import { ReviewsPanel } from "@/components/ReviewsPanel";

function CountdownText({ targetIso, locale }: { targetIso: string; locale?: string | null }) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <strong>{formatCountdown(targetIso, nowMs, locale)}</strong>;
}

function ProjectHubInner() {
  const params = useParams<{ slug: string }>();
  const slug = decodeURIComponent(params.slug);
  const searchParams = useSearchParams();
  const refParam = searchParams.get("ref") || "";
  const playParam = searchParams.get("play") === "1";
  const actionParam = searchParams.get("action") || "";

  const { user, contracts, features, openAuthModal, refreshChainBalances } = useAuth();
  const { locale, dict } = useT();
  const { address: walletAddress, chainId } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [sandboxInfo, setSandboxInfo] = useState<SandboxBuildInfo | null>(null);
  const [playModalOpen, setPlayModalOpen] = useState(false);
  const [mediaItems, setMediaItems] = useState<ProjectMediaItem[]>([]);
  const [proposals, setProposals] = useState<FeatureProposalItem[]>([]);
  const [votedProposalIds, setVotedProposalIds] = useState<Set<string>>(new Set());
  const [openBounties, setOpenBounties] = useState<BountyListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [sectionFeedback, setSectionFeedback] = useState<{
    section: "tiers" | "releases" | "patron";
    message: string;
  } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [bondStepProgress, setBondStepProgress] = useState<string | null>(null);
  const [showAllReleases, setShowAllReleases] = useState(false);

  // Checkout modal state
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [checkoutMode, setCheckoutMode] = useState<"subscribe" | "donate">("subscribe");
  const [selectedTier, setSelectedTier] = useState<ProjectTier | null>(null);
  const [donateAmount, setDonateAmount] = useState("15");
  const [paymentRail, setPaymentRail] = useState<PaymentRail>("USDC_ONCHAIN");
  const [selectedCuratorId, setSelectedCuratorId] = useState<string>("");
  const [splitPreview, setSplitPreview] = useState<SplitPreviewResponse | null>(null);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [checkoutStep, setCheckoutStep] = useState<string | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  // Release access & Malware report
  const [unlockedAsset, setUnlockedAsset] = useState<{
    assetId: string;
    url: string;
    sha256: string | null;
    accessToken?: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [malwareOpen, setMalwareOpen] = useState(false);
  const [malwareAssetId, setMalwareAssetId] = useState<string>("");
  const [reportCategoryChoice, setReportCategoryChoice] = useState("Unsafe or suspicious build");
  const [malwareReason, setMalwareReason] = useState("");
  const [malwareEvidenceUrl, setMalwareEvidenceUrl] = useState("");
  const [malwareBusy, setMalwareBusy] = useState(false);
  const [malwareError, setMalwareError] = useState<string | null>(null);

  // Creator management modals / forms
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [editEngine, setEditEngine] = useState("");
  const [editLang, setEditLang] = useState("");
  const [editGenre, setEditGenre] = useState("");
  const [editBranch, setEditBranch] = useState("main");
  const [editTimeDelayed, setEditTimeDelayed] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [sandboxModalOpen, setSandboxModalOpen] = useState(false);
  const [sbRuntime, setSbRuntime] = useState<SandboxRuntimeType>("HTML5");
  const [sbEntryFile, setSbEntryFile] = useState("index.html");
  const [sbInlineHtml, setSbInlineHtml] = useState("");
  const [sbBundleKey, setSbBundleKey] = useState<string | null>(null);
  const [sbAllowPointerLock, setSbAllowPointerLock] = useState(true);
  const [sbAllowAudio, setSbAllowAudio] = useState(true);
  const [sbBusy, setSbBusy] = useState(false);
  const [sbError, setSbError] = useState<string | null>(null);

  const [tierModalOpen, setTierModalOpen] = useState(false);
  const [tierName, setTierName] = useState("");
  const [tierDesc, setTierDesc] = useState("");
  const [tierPrice, setTierPrice] = useState("10");
  const [tierVoteWeight, setTierVoteWeight] = useState("2");
  const [tierError, setTierError] = useState<string | null>(null);

  const [releaseModalOpen, setReleaseModalOpen] = useState(false);
  const [relVersion, setRelVersion] = useState("");
  const [relTitle, setRelTitle] = useState("");
  const [relKind, setRelKind] = useState<AssetKind>("BUILD_BINARY");
  const [relUrl, setRelUrl] = useState("");
  const [relUploadedAssetId, setRelUploadedAssetId] = useState<string | null>(null);
  const [relSha256, setRelSha256] = useState("");
  const [relSizeBytes, setRelSizeBytes] = useState<number | null>(null);
  const [relGated, setRelGated] = useState(true);
  const [relUnlockType, setRelUnlockType] = useState<UnlockConditionType>("TIME");
  const [relUnlockAt, setRelUnlockAt] = useState("");
  const [relFundingGoal, setRelFundingGoal] = useState("100");
  const [relBranch, setRelBranch] = useState("");
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const [socialKey, setSocialKey] = useState(0);
  const [sdkSavesKey, setSdkSavesKey] = useState(0);
  const [sdkLobbyKey, setSdkLobbyKey] = useState(0);
  const [initialRoomSession, setInitialRoomSession] = useState<CreateOrJoinRoomResponse | null>(
    null,
  );

  // Patron Access Request
  const [patronGithub, setPatronGithub] = useState("");
  const [patronAccessBusy, setPatronAccessBusy] = useState(false);
  const [localAccessRequests, setLocalAccessRequests] = useState<PatronAccessRequestItem[]>([]);

  // Proposals
  const [proposalTitle, setProposalTitle] = useState("");
  const [proposalDesc, setProposalDesc] = useState("");
  const [proposalMode, setProposalMode] = useState<VotingMode>("ONE_PATRON_ONE_VOTE");
  const [proposalBusy, setProposalBusy] = useState(false);

  // Playtime Telemetry live demo (inside collapsible Developer / SDK panel)
  const [playSessionToken, setPlaySessionToken] = useState<string | null>(null);
  const [telemetryStatus, setTelemetryStatus] = useState<{
    durationSeconds: number;
    verified: boolean;
    sybilScore: number;
    projectVerifiedPlaytimeSeconds: number;
    discoveryScore: number;
  } | null>(null);
  const [telemetryBusy, setTelemetryBusy] = useState(false);
  const [similarProjects, setSimilarProjects] = useState<SemanticSearchResult[]>([]);
  const [liked, setLiked] = useState(false);
  const [bookmarked, setBookmarked] = useState(false);
  const [interactionBusy, setInteractionBusy] = useState(false);
  const viewRecordedSlugRef = useRef<string | null>(null);
  const playAutoOpenedSlugRef = useRef<string | null>(null);
  const curatorInitRef = useRef(false);
  const patronGithubInitRef = useRef(false);

  useEffect(() => {
    curatorInitRef.current = false;
    patronGithubInitRef.current = false;
    playAutoOpenedSlugRef.current = null;
    setLiked(false);
    setBookmarked(false);
    setUnlockedAsset(null);
    setTelemetryStatus(null);
    setPlaySessionToken(null);
    setPlayModalOpen(false);
    setInitialRoomSession(null);
    setFeedback(null);
    setSectionFeedback(null);
    setError(null);
    setShowAllReleases(false);
  }, [slug]);

  useEffect(() => {
    document.title = detail ? `${detail.project.title} — ForkPlay` : "Project Hub — ForkPlay";
  }, [detail]);

  const loadProject = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [data, propsRes, bountiesRes, similarRes, sandboxRes, mediaRes] = await Promise.all([
        api.getProject(slug),
        api.listProposals(slug).catch(() => ({ proposals: [], votedProposalIds: [] })),
        api.listBounties({ projectSlug: slug, status: "OPEN" }).catch(() => [] as BountyListItem[]),
        api.getSimilarProjects(slug, 4).catch(() => ({ anchorSlug: slug, results: [] })),
        api.getSandbox(slug).catch(() => ({ sandbox: null })),
        api.listMedia(slug).catch(() => [] as ProjectMediaItem[]),
      ]);
      setDetail(data);
      setLiked(Boolean(data.viewerContext?.liked));
      setBookmarked(Boolean(data.viewerContext?.bookmarked));
      setProposals(propsRes.proposals);
      setVotedProposalIds(new Set(propsRes.votedProposalIds));
      setOpenBounties(bountiesRes);
      setSimilarProjects(similarRes.results ?? []);
      setSandboxInfo(sandboxRes.sandbox);
      setMediaItems(mediaRes);
      if (playParam && sandboxRes.sandbox && playAutoOpenedSlugRef.current !== slug) {
        playAutoOpenedSlugRef.current = slug;
        setPlayModalOpen(true);
      }

      if (data.project.discoveryStatus === "PUBLIC" && viewRecordedSlugRef.current !== slug) {
        viewRecordedSlugRef.current = slug;
        void api.recordInteraction({ projectSlug: slug, eventType: "VIEW" }).catch(() => undefined);
      }
      if (!curatorInitRef.current) {
        curatorInitRef.current = true;
        // Never auto-select a curator unless explicitly passed via ?ref= query parameter
        if (refParam) {
          const matching = data.curatorEntries?.find(
            (c) => c.status === "ACTIVE" && (c.curatorId === refParam || c.list?.slug === refParam),
          );
          setSelectedCuratorId(matching?.curatorId ?? "");
        } else {
          setSelectedCuratorId("");
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load project");
    } finally {
      setLoading(false);
    }
  }, [slug, refParam, playParam]);

  useEffect(() => {
    void loadProject();
  }, [loadProject]);

  useEffect(() => {
    if (user?.githubLogin && !patronGithubInitRef.current) {
      patronGithubInitRef.current = true;
      setPatronGithub((prev) => prev || user.githubLogin || "");
    }
  }, [user?.githubLogin]);

  const fiatAvailable = features.fiatCheckoutEnabled || features.devAuthEnabled;
  const tributeAvailable = Boolean(
    features.tributeConfigured ||
    features.devAuthEnabled ||
    detail?.creatorProfile?.tributeUrl ||
    detail?.creatorProfile?.tributeDonateUrl,
  );
  useEffect(() => {
    if (!fiatAvailable && paymentRail === "FIAT_ADAPTER") {
      setPaymentRail("USDC_ONCHAIN");
    }
    if (!tributeAvailable && paymentRail === "TELEGRAM_TRIBUTE") {
      setPaymentRail("USDC_ONCHAIN");
    }
  }, [fiatAvailable, tributeAvailable, paymentRail]);

  const activeAmountUsdc = useMemo(() => {
    if (checkoutMode === "subscribe" && selectedTier) {
      return selectedTier.priceUsdc;
    }
    return donateAmount;
  }, [checkoutMode, selectedTier, donateAmount]);

  const selectedCuratorEntry = useMemo(() => {
    if (!detail?.curatorEntries || !selectedCuratorId) return null;
    return (
      detail.curatorEntries.find(
        (c) => c.curatorId === selectedCuratorId && c.status === "ACTIVE",
      ) ?? null
    );
  }, [detail?.curatorEntries, selectedCuratorId]);

  useEffect(() => {
    if (!checkoutOpen || !detail) return;
    const numeric = Number.parseFloat(activeAmountUsdc);
    if (!Number.isFinite(numeric) || numeric <= 0) return;

    let cancelled = false;
    const loadPreview = async () => {
      try {
        const preview = await api.splitPreview(
          slug,
          activeAmountUsdc,
          selectedCuratorEntry?.curatorId || undefined,
        );
        if (!cancelled) setSplitPreview(preview);
      } catch {
        const recipients = detail.splitConfig?.recipients ?? detail.splitRecipients ?? [];
        if (recipients.length > 0 && !cancelled) {
          const validSplits = recipients
            .map((r) => {
              const addr = r.recipient ?? r.recipientAddress;
              const pid = r.projectId ?? r.recipientProjectId;
              if (!addr) return null;
              return {
                recipient: addr as `0x${string}`,
                bps: r.bps,
                role: r.role,
                depthFromChild: r.depthFromChild,
                ...(pid ? { projectId: pid } : {}),
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null);
          if (validSplits.length > 0) {
            const calc = previewPaymentBreakdownUsdc({
              flattenedSplits: validSplits,
              amountUsdc: activeAmountUsdc,
              curator: selectedCuratorEntry?.curator?.walletAddress ?? undefined,
              curatorBps: selectedCuratorEntry?.curatorSplitBps ?? 0,
            });
            setSplitPreview({
              amountUsdc: calc.totalAmountUsdc,
              netAmountUsdc: calc.netAmountUsdc,
              curatorEntry: calc.curatorEntry
                ? {
                    recipient: calc.curatorEntry.recipient,
                    role: calc.curatorEntry.role,
                    bps: calc.curatorEntry.bps,
                    amountUsdc: calc.curatorEntry.amountUsdc,
                  }
                : null,
              entries: calc.entries.map((e) => ({
                recipient: e.recipient,
                role: e.role,
                bps: e.bps,
                amountUsdc: e.amountUsdc,
                projectId: e.projectId,
              })),
            });
          }
        }
      }
    };
    void loadPreview();
    return () => {
      cancelled = true;
    };
  }, [checkoutOpen, detail, slug, activeAmountUsdc, selectedCuratorEntry]);

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setFeedback("Clipboard copy failed; select and copy manually.");
    }
  }

  function openSubscribeModal(tier: ProjectTier) {
    setCheckoutMode("subscribe");
    setSelectedTier(tier);
    setCheckoutError(null);
    setCheckoutOpen(true);
  }

  function openDonateModal() {
    setCheckoutMode("donate");
    setSelectedTier(null);
    setCheckoutError(null);
    setCheckoutOpen(true);
  }

  async function handleCheckoutSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    if (checkoutMode === "subscribe" && !user) {
      setCheckoutError("Sign in before subscribing to a patronage tier.");
      return;
    }
    setCheckoutBusy(true);
    setCheckoutStep(null);
    setCheckoutError(null);
    setFeedback(null);
    setSectionFeedback(null);

    try {
      if (paymentRail === "USDC_ONCHAIN") {
        if (!walletAddress || !publicClient) {
          throw new Error(
            "Connect your Web3 wallet in Account settings to pay on-chain with USDC.",
          );
        }
        const amountUnits = parseUsdcToBaseUnits(activeAmountUsdc);
        const onChainId =
          (detail.project.onChainProjectId as `0x${string}` | null) ||
          computeOnChainProjectId(detail.project.slug);

        const curatorAddr = (selectedCuratorEntry?.curator?.walletAddress ||
          ZERO_ADDRESS) as `0x${string}`;
        const curatorBps = selectedCuratorEntry?.curator?.walletAddress
          ? selectedCuratorEntry.curatorSplitBps
          : 0;

        let txHash: `0x${string}`;
        if (checkoutMode === "subscribe" && selectedTier) {
          const { quote } = await api.createSubscriptionQuote(slug, {
            tierId: selectedTier.id,
          });
          const minAmountUnits = BigInt(quote.minAmount);
          const payUnits = amountUnits > minAmountUnits ? amountUnits : minAmountUnits;

          const currentAllowance = (await publicClient.readContract({
            address: contracts.mockUsdc,
            abi: mockUsdcAbi,
            functionName: "allowance",
            args: [walletAddress, contracts.patronageVault],
          })) as bigint;

          if (currentAllowance < payUnits) {
            setCheckoutStep(dict.modals.stepApprove);
            const approveHash = await writeContractAsync({
              address: contracts.mockUsdc,
              abi: mockUsdcAbi,
              functionName: "approve",
              args: [contracts.patronageVault, payUnits],
            });
            await publicClient.waitForTransactionReceipt({ hash: approveHash });
          }

          setCheckoutStep(dict.modals.stepConfirm);
          txHash = await writeContractAsync({
            address: contracts.patronageVault,
            abi: patronageVaultAbi,
            functionName: "subscribeWithSig",
            args: [
              quote.projectId,
              BigInt(quote.tierId),
              payUnits,
              minAmountUnits,
              BigInt(quote.durationSeconds),
              curatorAddr,
              curatorBps,
              BigInt(quote.sigExpiry),
              BigInt(quote.nonce),
              quote.signature,
            ],
          });
          await publicClient.waitForTransactionReceipt({ hash: txHash });
          await api.subscribe(slug, {
            tierId: selectedTier.id,
            paymentRail: "USDC_ONCHAIN",
            txHash,
            ...(selectedCuratorEntry ? { curatorRefId: selectedCuratorEntry.curatorId } : {}),
          });
          const msg = `Subscribed to ${selectedTier.name} on-chain!`;
          setFeedback(msg);
          setSectionFeedback({ section: "tiers", message: msg });
        } else {
          const currentAllowance = (await publicClient.readContract({
            address: contracts.mockUsdc,
            abi: mockUsdcAbi,
            functionName: "allowance",
            args: [walletAddress, contracts.patronageVault],
          })) as bigint;

          if (currentAllowance < amountUnits) {
            setCheckoutStep(dict.modals.stepApprove);
            const approveHash = await writeContractAsync({
              address: contracts.mockUsdc,
              abi: mockUsdcAbi,
              functionName: "approve",
              args: [contracts.patronageVault, amountUnits],
            });
            await publicClient.waitForTransactionReceipt({ hash: approveHash });
          }

          setCheckoutStep(dict.modals.stepConfirm);
          txHash = await writeContractAsync({
            address: contracts.patronageVault,
            abi: patronageVaultAbi,
            functionName: "donate",
            args: [onChainId, amountUnits, curatorAddr, curatorBps],
          });
          await publicClient.waitForTransactionReceipt({ hash: txHash });
          await api.donate(slug, {
            paymentRail: "USDC_ONCHAIN",
            amountUsdc: activeAmountUsdc,
            txHash,
            ...(selectedCuratorEntry ? { curatorRefId: selectedCuratorEntry.curatorId } : {}),
          });
          setFeedback(`Donated ${formatUsdc(activeAmountUsdc)} on-chain!`);
        }
        refreshChainBalances();
      } else {
        // Real server-issued Checkout Session flow (Card or Telegram Tribute)
        const provider = paymentRail === "TELEGRAM_TRIBUTE" ? "TELEGRAM_TRIBUTE" : "FIAT_ADAPTER";
        const session = await api.createCheckoutSession(slug, {
          kind: checkoutMode === "subscribe" ? "SUBSCRIPTION" : "DONATION",
          provider,
          ...(checkoutMode === "subscribe" && selectedTier
            ? { tierId: selectedTier.id }
            : { amountUsdc: activeAmountUsdc }),
          ...(selectedCuratorEntry ? { curatorRefId: selectedCuratorEntry.curatorId } : {}),
        });

        if (paymentRail === "TELEGRAM_TRIBUTE" && !features.devAuthEnabled) {
          const safeUrl = toSafeHref(session.checkoutUrl);
          if (!safeUrl) {
            throw new Error("Invalid Telegram Tribute checkout URL");
          }
          window.open(safeUrl, "_blank", "noopener,noreferrer");
          setFeedback("Opened Telegram @tribute. Subscription activates after confirmation.");
          setCheckoutOpen(false);
          return;
        }

        if (paymentRail === "FIAT_ADAPTER" && !features.devAuthEnabled) {
          const safeUrl = toSafeHref(session.checkoutUrl);
          if (!safeUrl) {
            throw new Error("Invalid Stripe checkout URL");
          }
          try {
            window.sessionStorage.setItem(
              `forkplay_checkout_${session.externalPaymentId}`,
              JSON.stringify({
                slug,
                kind: checkoutMode === "subscribe" ? "SUBSCRIPTION" : "DONATION",
                ...(checkoutMode === "subscribe" && selectedTier
                  ? { tierId: selectedTier.id }
                  : { amountUsdc: activeAmountUsdc }),
                ...(selectedCuratorEntry ? { curatorRefId: selectedCuratorEntry.curatorId } : {}),
              }),
            );
          } catch {
            // Ignore storage errors
          }
          window.location.assign(safeUrl);
          return;
        }

        if (features.devAuthEnabled) {
          await api.completeMockCheckout(session.externalPaymentId);
        }

        const railLabel = paymentRail === "TELEGRAM_TRIBUTE" ? " via Tribute" : "";
        if (checkoutMode === "subscribe" && selectedTier) {
          await api.subscribe(slug, {
            tierId: selectedTier.id,
            paymentRail,
            externalPaymentId: session.externalPaymentId,
            ...(selectedCuratorEntry ? { curatorRefId: selectedCuratorEntry.curatorId } : {}),
          });
          const msg = `Subscribed to ${selectedTier.name}${railLabel}!`;
          setFeedback(msg);
          setSectionFeedback({ section: "tiers", message: msg });
        } else {
          await api.donate(slug, {
            paymentRail,
            amountUsdc: activeAmountUsdc,
            externalPaymentId: session.externalPaymentId,
            ...(selectedCuratorEntry ? { curatorRefId: selectedCuratorEntry.curatorId } : {}),
          });
          setFeedback(`Donated ${formatUsdc(activeAmountUsdc)}${railLabel}!`);
        }
      }
      setCheckoutOpen(false);
      await loadProject();
    } catch (err) {
      setCheckoutError(err instanceof Error ? err.message : "Payment failed");
    } finally {
      setCheckoutBusy(false);
      setCheckoutStep(null);
    }
  }

  async function handlePostBondFromHub() {
    if (!detail) return;
    setActionBusy(true);
    setBondStepProgress(null);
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

      const amountUnits = parseUsdcToBaseUnits("10");
      const onChainId =
        (detail.project.onChainProjectId as `0x${string}` | null) ||
        computeOnChainProjectId(detail.project.slug);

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
        setBondStepProgress("1/3 Register");
        const sig = await api.createSlugRegistrationSig(slug, {
          ...(!detail.creatorProfile?.payoutAddress && walletAddress
            ? { payoutAddress: walletAddress }
            : {}),
          ...(detail.parentFork?.project?.slug
            ? { parentSlug: detail.parentFork.project.slug }
            : {}),
          upstreamBps: detail.parentFork?.edge.upstreamBps ?? 0,
          minUpstreamBps: detail.project.defaultMinUpstreamBps,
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
        setBondStepProgress("2/3 Approve");
        const approveHash = await writeContractAsync({
          address: contracts.mockUsdc,
          abi: mockUsdcAbi,
          functionName: "approve",
          args: [contracts.listingAndCurationStake, amountUnits],
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
      }

      setBondStepProgress("3/3 Bond");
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

      await api.confirmBond(slug, bondTx);
      await api.publishProject(slug);
      refreshChainBalances();
      setFeedback("Listing bond verified and project published!");
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to post listing bond");
    } finally {
      setActionBusy(false);
      setBondStepProgress(null);
    }
  }

  async function handlePublishFromHub() {
    setActionBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await api.publishProject(slug);
      setFeedback("Project published to Public discovery!");
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Publish failed");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleVouchFromHub() {
    setActionBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await api.vouchProject(slug, "Vouched via Project Hub");
      setFeedback("Project vouched and published to Public discovery!");
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Vouch failed");
    } finally {
      setActionBusy(false);
    }
  }

  function openEditProjectModal() {
    if (!detail) return;
    setEditTitle(detail.project.title);
    setEditDesc(detail.project.description);
    setEditEngine(detail.project.engine);
    setEditLang(detail.project.language);
    setEditGenre(detail.project.genre ?? "");
    setEditBranch(detail.project.defaultBranch || "main");
    setEditTimeDelayed(detail.project.timeDelayedEnabled);
    setEditError(null);
    setEditModalOpen(true);
  }

  async function handleEditProjectSubmit(e: React.FormEvent) {
    e.preventDefault();
    setEditBusy(true);
    setEditError(null);
    setFeedback(null);
    try {
      await api.updateProject(slug, {
        title: editTitle.trim(),
        description: editDesc.trim(),
        engine: editEngine.trim(),
        language: editLang.trim(),
        genre: editGenre.trim() || null,
        defaultBranch: editBranch.trim() || "main",
        timeDelayedEnabled: editTimeDelayed,
      });
      setEditModalOpen(false);
      setEditError(null);
      setFeedback("Project updated.");
      await loadProject();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : "Failed to update project");
    } finally {
      setEditBusy(false);
    }
  }

  function openUploadSandboxModal() {
    setSbRuntime(sandboxInfo?.runtimeType ?? "HTML5");
    setSbEntryFile(sandboxInfo?.entryFile ?? "index.html");
    setSbInlineHtml("");
    setSbBundleKey(null);
    setSbAllowPointerLock(sandboxInfo?.allowPointerLock ?? true);
    setSbAllowAudio(sandboxInfo?.allowAudio ?? true);
    setSbError(null);
    setSandboxModalOpen(true);
  }

  async function handleUploadSandboxSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSbBusy(true);
    setSbError(null);
    setFeedback(null);
    try {
      const res = await api.upsertSandbox(slug, {
        runtimeType: sbRuntime,
        entryFile: sbEntryFile.trim() || "index.html",
        ...(sbBundleKey ? { bundleStorageKey: sbBundleKey } : {}),
        ...(sbInlineHtml.trim() ? { inlineHtml: sbInlineHtml } : {}),
        filesJson: {},
        allowPointerLock: sbAllowPointerLock,
        allowAudio: sbAllowAudio,
        sdkVersion: "2.0",
      });
      setSandboxInfo(res.sandbox);
      setSandboxModalOpen(false);
      setSbError(null);
      setFeedback("Playable sandbox updated!");
      await loadProject();
    } catch (err) {
      setSbError(err instanceof Error ? err.message : "Failed to save sandbox");
    } finally {
      setSbBusy(false);
    }
  }

  async function handleReleaseListingBond() {
    if (!detail) return;
    setActionBusy(true);
    setError(null);
    setFeedback(null);
    try {
      let txHash: `0x${string}` | undefined;
      if (walletAddress && publicClient) {
        const onChainId =
          (detail.project.onChainProjectId as `0x${string}` | null) ||
          computeOnChainProjectId(detail.project.slug);
        txHash = await writeContractAsync({
          address: contracts.listingAndCurationStake,
          abi: listingAndCurationStakeAbi,
          functionName: "releaseListingBond",
          args: [onChainId],
        });
        await publicClient.waitForTransactionReceipt({ hash: txHash });
        refreshChainBalances();
      }
      await api.releaseListingBond(slug, txHash);
      setFeedback("Listing bond released back to depositor.");
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to release listing bond");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleUnfreezeProject() {
    setActionBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await api.unfreezeProject(slug, {
        resolution: "Safety review cleared by moderator",
        targetStatus: "PUBLIC",
        dismissReports: true,
      });
      setFeedback("Project unfrozen and restored to Public discovery.");
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to unfreeze project");
    } finally {
      setActionBusy(false);
    }
  }

  async function handleAccessRelease(asset: ReleaseAssetItem) {
    setFeedback(null);
    setSectionFeedback(null);
    setError(null);
    try {
      const res = await api.accessRelease(asset.id);
      if (!res.url) {
        throw new Error("Release URL is unavailable (gated or frozen).");
      }
      setUnlockedAsset({
        assetId: asset.id,
        url: res.url,
        sha256: res.sha256,
        accessToken: res.accessToken,
      });
      setSectionFeedback({
        section: "releases",
        message: `Authorized download ready for ${asset.versionTag}.`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Access denied for this release");
    }
  }

  async function handleUnlockCheck() {
    setFeedback(null);
    setSectionFeedback(null);
    try {
      const res = await api.triggerUnlockCheck(slug);
      const msg = `Unlock evaluation complete (${res.unlockedCount} newly unlocked).`;
      setFeedback(msg);
      setSectionFeedback({ section: "releases", message: msg });
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unlock check failed");
    }
  }

  async function handleRequestPatronAccess(e: React.FormEvent) {
    e.preventDefault();
    if (!patronGithub.trim()) return;
    setPatronAccessBusy(true);
    setError(null);
    setSectionFeedback(null);
    try {
      const res = await api.requestPatronAccess(slug, patronGithub.trim());
      const reqItem = res.accessRequest ?? res.request;
      if (reqItem) {
        setLocalAccessRequests((prev) => [reqItem, ...prev.filter((r) => r.id !== reqItem.id)]);
      }
      const msg = `Submitted GitHub collaborator access request for @${patronGithub.trim()}.`;
      setFeedback(msg);
      setSectionFeedback({ section: "patron", message: msg });
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit access request");
    } finally {
      setPatronAccessBusy(false);
    }
  }

  async function handleApproveOrRevokeAccess(requestId: string, action: "approve" | "revoke") {
    setError(null);
    setSectionFeedback(null);
    try {
      const res =
        action === "approve"
          ? await api.approvePatronAccess(slug, requestId)
          : await api.revokePatronAccess(slug, requestId);
      const reqItem = res.accessRequest ?? res.request;
      if (reqItem) {
        setLocalAccessRequests((prev) => [reqItem, ...prev.filter((r) => r.id !== reqItem.id)]);
      }
      const msg =
        action === "approve" ? "Approved patron GitHub access." : "Revoked patron GitHub access.";
      setFeedback(msg);
      setSectionFeedback({ section: "patron", message: msg });
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update patron access");
    }
  }

  async function handleMalwareSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMalwareBusy(true);
    setMalwareError(null);
    try {
      const category: MalwareReportCategory =
        reportCategoryChoice === "Broken download or checksum mismatch"
          ? "BROKEN_DOWNLOAD"
          : "MALWARE";

      const res = await api.reportMalware(slug, {
        ...(malwareAssetId ? { assetId: malwareAssetId } : {}),
        category,
        reason: `[${reportCategoryChoice}] ${malwareReason.trim()}`,
        ...(malwareEvidenceUrl.trim() ? { evidenceUrl: malwareEvidenceUrl.trim() } : {}),
      });
      setMalwareOpen(false);
      setMalwareError(null);
      setMalwareReason("");
      setMalwareEvidenceUrl("");
      setFeedback(
        res.frozen
          ? "Report submitted — downloads have been paused pending safety review."
          : category === "BROKEN_DOWNLOAD"
            ? "Broken download reported to the creator."
            : "Report submitted for safety review.",
      );
      await loadProject();
    } catch (err) {
      setMalwareError(err instanceof Error ? err.message : "Failed to submit report");
    } finally {
      setMalwareBusy(false);
    }
  }

  async function handleCreateTier(e: React.FormEvent) {
    e.preventDefault();
    setTierError(null);
    try {
      await api.upsertTier(slug, {
        name: tierName,
        description: tierDesc,
        priceUsdc: tierPrice,
        billingPeriodDays: 30,
        voteWeight: Number.parseInt(tierVoteWeight, 10) || 1,
        grantsPrivateBranch: true,
        grantsGatedBuilds: true,
        sortOrder: detail?.tiers.length ?? 0,
        isActive: true,
      });
      setTierModalOpen(false);
      setTierError(null);
      setTierName("");
      setTierDesc("");
      setFeedback("Patronage tier created.");
      await loadProject();
    } catch (err) {
      setTierError(err instanceof Error ? err.message : "Failed to create tier");
    }
  }

  async function handleCreateRelease(e: React.FormEvent) {
    e.preventDefault();
    setReleaseError(null);
    try {
      await api.createRelease(slug, {
        versionTag: relVersion,
        title: relTitle,
        kind: relKind,
        ...(relUploadedAssetId ? { uploadedAssetId: relUploadedAssetId } : {}),
        ...(relUrl.trim() ? { url: relUrl.trim() } : {}),
        ...(relSha256.trim() ? { sha256: relSha256.trim() } : {}),
        ...(relSizeBytes !== null ? { sizeBytes: relSizeBytes } : {}),
        isGated: relGated,
        unlockConditionType: relUnlockType,
        ...(relUnlockType === "TIME" && relUnlockAt
          ? { unlockAt: new Date(relUnlockAt).toISOString() }
          : {}),
        ...(relUnlockType === "FUNDING_GOAL" && relFundingGoal
          ? { fundingGoalUsdc: relFundingGoal }
          : {}),
        ...(relBranch.trim() ? { githubBranch: relBranch.trim() } : {}),
      });
      setReleaseModalOpen(false);
      setReleaseError(null);
      setRelVersion("");
      setRelTitle("");
      setRelUrl("");
      setRelUploadedAssetId(null);
      setRelSha256("");
      setRelSizeBytes(null);
      setRelBranch("");
      setFeedback("Release asset published with link-safety & checksum verification.");
      await loadProject();
    } catch (err) {
      setReleaseError(err instanceof Error ? err.message : "Failed to create release");
    }
  }

  async function handleDeleteMedia(mediaId: string) {
    setError(null);
    try {
      await api.deleteMedia(slug, mediaId);
      setMediaItems((prev) => prev.filter((m) => m.id !== mediaId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete media");
    }
  }

  async function handleUploadGalleryMedia(asset: UploadedAssetSummary) {
    setError(null);
    try {
      const kind = asset.mimeType.startsWith("video/")
        ? "VIDEO"
        : asset.mimeType === "image/gif"
          ? "GIF"
          : "SCREENSHOT";
      const res = await api.addMedia(slug, {
        kind,
        url: asset.publicUrl,
        storageKey: asset.storageKey,
        mimeType: asset.mimeType,
        caption: asset.originalFilename,
        sortOrder: mediaItems.length,
      });
      setMediaItems((prev) => [...prev, res.media]);
      setFeedback("Media added to gallery.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to attach media");
    }
  }

  async function handleCreateProposal(e: React.FormEvent) {
    e.preventDefault();
    setProposalBusy(true);
    setError(null);
    try {
      await api.createProposal(slug, {
        title: proposalTitle,
        description: proposalDesc,
        votingMode: proposalMode,
      });
      setProposalTitle("");
      setProposalDesc("");
      setFeedback("Roadmap proposal created.");
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create proposal");
    } finally {
      setProposalBusy(false);
    }
  }

  async function handleVote(proposalId: string) {
    setError(null);
    try {
      await api.voteProposal(proposalId, true);
      setFeedback("Vote recorded!");
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Vote failed (active patronage required)");
    }
  }

  async function handleToggleInteraction(eventType: "LIKE" | "BOOKMARK") {
    if (!detail || detail.project.discoveryStatus !== "PUBLIC") return;
    setInteractionBusy(true);
    try {
      const nextActive = eventType === "LIKE" ? !liked : !bookmarked;
      const res = await api.recordInteraction({
        projectSlug: slug,
        eventType,
        active: nextActive,
      });
      const finalActive = res.active ?? nextActive;
      if (eventType === "LIKE") {
        setLiked(finalActive);
        setFeedback(
          finalActive
            ? `Liked ${detail.project.title} — recommendations updated.`
            : `Removed like from ${detail.project.title}.`,
        );
      } else {
        setBookmarked(finalActive);
        setFeedback(
          finalActive
            ? `Bookmarked ${detail.project.title}.`
            : `Removed bookmark from ${detail.project.title}.`,
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to record reaction");
    } finally {
      setInteractionBusy(false);
    }
  }

  async function handleStartPlaySession() {
    setTelemetryBusy(true);
    setError(null);
    try {
      const res = await api.startPlaytimeSession(slug);
      setPlaySessionToken(res.sessionToken);
      setFeedback("Playtime telemetry session started.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start telemetry session");
    } finally {
      setTelemetryBusy(false);
    }
  }

  async function handleSendHeartbeat() {
    if (!playSessionToken) return;
    setTelemetryBusy(true);
    setError(null);
    try {
      const res = await api.heartbeatPlaytime(playSessionToken);
      setTelemetryStatus(res);
      await loadProject();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Heartbeat failed");
    } finally {
      setTelemetryBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="hw-plate h-44 animate-pulse" />
        <div className="hw-plate h-96 animate-pulse" />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-6 text-[#841426]">
        <h1 className="text-xl font-bold">Project Unavailable</h1>
        <p className="mt-2 text-sm">{error || "Project could not be loaded."}</p>
        <Link
          href="/"
          className="mt-4 inline-block font-mono text-xs font-bold uppercase text-[#a33000]"
        >
          ← Back to Discovery
        </Link>
      </div>
    );
  }

  const { project, creator, tiers, releases } = detail;
  const splitRecipients = detail.splitConfig?.recipients ?? detail.splitRecipients ?? [];
  const statusMeta = getDiscoveryStatusMeta(project.discoveryStatus, locale);
  const isFrozenOrBanned =
    project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED";
  const isPendingOrDraft =
    project.discoveryStatus === "PENDING_BOND" || project.discoveryStatus === "DRAFT";
  const isCreator = Boolean(user && user.id === project.creatorId);
  const isPatron = Boolean(
    detail.viewerContext?.isActivePatron ?? detail.viewerContext?.hasActiveSubscription,
  );
  const canVouchProject = Boolean(
    user &&
    isPendingOrDraft &&
    (user.isModerator || ((user.isVerifiedCreator || user.isVerifiedCurator) && !isCreator)),
  );
  const bondEligibleAt = detail.viewerContext?.bondReleaseEligibleAt ?? null;
  const bondLockedUntilFuture = Boolean(
    bondEligibleAt && !user?.isModerator && Date.now() < new Date(bondEligibleAt).getTime(),
  );
  const visibleReleases = showAllReleases ? releases : releases.slice(0, 3);
  const vouchLinkPath = `/curations?vouch=${encodeURIComponent(slug)}`;

  // Separate Step 1 (protocol fee / curator referral) and Step 2 (net split entries summing to 100%)
  const netSplitEntries = splitPreview
    ? splitPreview.entries.filter((e) => e.role !== "CURATOR_POOL")
    : [];

  const sdkSnippet = `// Embeddable ForkPlay Playtime Telemetry SDK
const start = await fetch('/api/telemetry/sessions/start', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ projectSlug: '${project.slug}', clientVersion: '1.0.0' })
}).then(r => r.json());

setInterval(() => {
  fetch('/api/telemetry/sessions/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionToken: start.sessionToken })
  });
}, start.heartbeatIntervalSeconds * 1000);`;

  return (
    <div className="space-y-6">
      {isFrozenOrBanned ? (
        <div
          role="alert"
          className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[#b81d35] bg-[#fde2e6] p-4 text-[#841426]"
        >
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-[#b81d35]" aria-hidden="true" />
            <div>
              <h2 className="font-bold text-[#841426]">
                Security Hold: Project Status is {project.discoveryStatus}
              </h2>
              <p className="mt-1 text-sm text-[#781424]">
                Release downloads and asset access have been temporarily paused pending safety
                review or moderation action. Inspect{" "}
                <Link href="/governance/provenance" className="font-semibold underline">
                  Provenance &amp; Moderation Queue
                </Link>{" "}
                for details.
              </p>
            </div>
          </div>
          {project.discoveryStatus === "FROZEN" && user?.isModerator ? (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => void handleUnfreezeProject()}
              className="hw-btn-yellow inline-flex min-h-9 items-center rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
            >
              {actionBusy ? "Unfreezing…" : "Unfreeze"}
            </button>
          ) : null}
        </div>
      ) : null}

      {isPendingOrDraft && isCreator ? (
        <div
          role="region"
          aria-label={dict.publish.draftBannerTitle}
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border-2 border-[#c9a32a] bg-[#fff7d6] p-4 text-[#5c3d00]"
        >
          <div className="min-w-0 space-y-1">
            <h2 className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-[#5c3d00]">
              <ShieldCheck className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
              {dict.publish.draftBannerTitle}
            </h2>
            <p className="text-xs text-[#5c3d00]">{dict.publish.draftBannerHint}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {project.listingBondStatus !== "BONDED" && project.listingBondStatus !== "VOUCHED" ? (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handlePostBondFromHub()}
                className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
              >
                {actionBusy ? bondStepProgress || dict.common.loading : dict.publish.postBond}
              </button>
            ) : null}
            <button
              type="button"
              disabled={
                actionBusy ||
                (project.listingBondStatus !== "BONDED" && project.listingBondStatus !== "VOUCHED")
              }
              onClick={() => void handlePublishFromHub()}
              className="hw-btn-dark inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
            >
              {dict.publish.publishNow}
            </button>
            <button
              type="button"
              onClick={() => {
                const fullUrl =
                  typeof window !== "undefined"
                    ? `${window.location.origin}${vouchLinkPath}`
                    : vouchLinkPath;
                void copyText("vouch-link", fullUrl);
              }}
              className="hw-btn-pill inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
            >
              {copiedKey === "vouch-link" ? (
                <Check className="h-3.5 w-3.5 text-[#0b6b49]" aria-hidden="true" />
              ) : (
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {copiedKey === "vouch-link" ? dict.common.copied : dict.publish.copyVouchLink}
            </button>
          </div>
        </div>
      ) : null}

      {actionParam === "vouch" && canVouchProject ? (
        <div
          role="region"
          aria-label={dict.publish.vouchPublish}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#78a68a] bg-[#eef7f1] p-4 text-[#114429]"
        >
          <div className="flex items-center gap-2 text-xs font-semibold">
            <Award className="h-4 w-4 text-[#0b6b49]" aria-hidden="true" />
            <span>
              Vouch for <strong>{project.title}</strong> to approve its public listing.
            </span>
          </div>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void handleVouchFromHub()}
            className="hw-btn-orange inline-flex min-h-9 items-center rounded-lg px-4 py-1.5 font-mono text-xs font-bold uppercase"
          >
            {actionBusy ? dict.common.loading : dict.publish.vouchPublish}
          </button>
        </div>
      ) : null}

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

      {feedback || error ? (
        <div
          role={error ? "alert" : "status"}
          aria-live="polite"
          className={cn(
            "fixed bottom-4 right-4 z-40 flex max-w-sm items-start justify-between gap-3 rounded-xl border px-4 py-3 text-xs font-semibold shadow-lg",
            error
              ? "border-[#d67a8a] bg-[#fde2e6] text-[#841426]"
              : "border-[#78a68a] bg-[#eef7f1] text-[#112418]",
          )}
        >
          <span>{error ?? feedback}</span>
          <button
            type="button"
            aria-label={dict.common.close}
            onClick={() => {
              setFeedback(null);
              setError(null);
            }}
            className="shrink-0 rounded p-0.5 hover:bg-black/10"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* Header Hardware Module */}
      <section className="hw-plate p-5 sm:p-6">
        <span className="hw-rivet pointer-events-none left-2.5 top-2.5" aria-hidden="true" />
        <span className="hw-rivet pointer-events-none right-2.5 top-2.5" aria-hidden="true" />
        <span className="hw-rivet pointer-events-none bottom-2.5 left-2.5" aria-hidden="true" />
        <span className="hw-rivet pointer-events-none bottom-2.5 right-2.5" aria-hidden="true" />

        <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
          {/* Molded Cartridge Showcase */}
          <div className="hw-cartridge-bay w-full shrink-0 p-3 sm:w-56">
            <GameCartridge
              slug={project.slug}
              title={project.title}
              engine={project.engine}
              language={project.language}
              coverMediaUrl={
                project.coverMediaUrl ?? mediaItems.find((m) => m.kind === "COVER")?.url
              }
              active
            />
          </div>

          <div className="flex min-w-0 flex-1 flex-col justify-between gap-5">
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={cn(
                    "rounded border px-2.5 py-0.5 font-mono text-[11px] font-bold uppercase",
                    statusMeta.className,
                  )}
                >
                  {statusMeta.label}
                </span>
                {detail.parentFork?.edge ? (
                  <span className="inline-flex items-center gap-1 rounded border border-[#df9470] bg-[#ffe5d6] px-2.5 py-0.5 font-mono text-[11px] font-bold uppercase text-[#8c2b00]">
                    <GitFork className="h-3.5 w-3.5" aria-hidden="true" />
                    Fork of{" "}
                    {detail.parentFork.project?.title ||
                      detail.parentFork.project?.slug ||
                      "Upstream"}{" "}
                    ({formatBps(detail.parentFork.edge.upstreamBps)} upstream)
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded border border-[#78a68a] bg-[#d4e8da] px-2.5 py-0.5 font-mono text-[11px] font-bold uppercase text-[#114429]">
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    {dict.project.original}
                  </span>
                )}
                {project.timeDelayedEnabled ? (
                  <span className="inline-flex items-center gap-1 rounded border border-[#c9a32a] bg-[#fff1b8] px-2.5 py-0.5 font-mono text-[11px] font-bold uppercase text-[#5c3d00]">
                    <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                    {dict.project.timedSource}
                  </span>
                ) : null}
              </div>

              <h1 className="text-3xl font-bold tracking-tight text-[#181a1d]">{project.title}</h1>
              <p className="max-w-3xl text-sm leading-relaxed text-[#45494f]">
                {project.description}
              </p>

              {creator ? (
                <div className="flex flex-wrap items-center gap-4 font-mono text-xs text-[#45494f]">
                  <Link
                    href={`/creators/${encodeURIComponent(creator.githubLogin || creator.id)}`}
                    className="font-bold text-[#a33000] hover:underline"
                  >
                    {creator.displayName} ({shortenAddress(creator.walletAddress)})
                  </Link>
                  <span>
                    {project.githubOwner}/{project.githubRepo}
                  </span>
                  <span>Min Split: {formatBps(project.defaultMinUpstreamBps)}</span>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {sandboxInfo && !isFrozenOrBanned ? (
                <button
                  type="button"
                  onClick={() => {
                    playKeyClick();
                    setPlayModalOpen(true);
                  }}
                  className="hw-btn-orange inline-flex min-h-10 items-center gap-1.5 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase tracking-wider"
                >
                  <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                  {dict.project.playNow}
                </button>
              ) : null}
              <Link
                href={`/projects/${encodeURIComponent(slug)}/forks`}
                onClick={playKeyClick}
                className={cn(
                  "inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase tracking-wider",
                  sandboxInfo && !isFrozenOrBanned ? "hw-btn-pill" : "hw-btn-orange",
                )}
              >
                <GitFork className="h-4 w-4" aria-hidden="true" />
                {dict.deck.fork}
              </Link>
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  openDonateModal();
                }}
                className="hw-btn-dark inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase tracking-wider"
              >
                <Heart className="h-4 w-4 text-[#ff681a]" aria-hidden="true" />
                {dict.project.donate}
              </button>
              <div className="inline-flex items-center gap-1.5 rounded-lg border border-[#c9a32a] bg-[#fff7d6] pr-2.5">
                <Link
                  href={`/wallet?to=${encodeURIComponent(creator?.telegramUsername || creator?.githubLogin || creator?.id || "")}&project=${encodeURIComponent(slug)}`}
                  onClick={playKeyClick}
                  className="hw-btn-yellow inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase tracking-wider"
                >
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  @wallet
                </Link>
                <span className="font-mono text-[10px] font-semibold text-[#5c3d00]">
                  {dict.common.directNoSplit}
                </span>
              </div>
              {project.discoveryStatus === "PUBLIC" ? (
                <>
                  <button
                    type="button"
                    disabled={interactionBusy}
                    aria-pressed={liked}
                    onClick={() => {
                      playKeyClick();
                      void handleToggleInteraction("LIKE");
                    }}
                    className={cn(
                      "inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase",
                      liked ? "border border-[#78a68a] bg-[#d4e8da] text-[#114429]" : "hw-btn-pill",
                    )}
                  >
                    <ThumbsUp className="h-3.5 w-3.5" aria-hidden="true" />
                    {liked ? dict.project.liked : dict.project.like}
                  </button>
                  <button
                    type="button"
                    disabled={interactionBusy}
                    aria-pressed={bookmarked}
                    onClick={() => {
                      playKeyClick();
                      void handleToggleInteraction("BOOKMARK");
                    }}
                    className={cn(
                      "inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase",
                      bookmarked
                        ? "border border-[#7cb0c4] bg-[#d7edf5] text-[#094359]"
                        : "hw-btn-pill",
                    )}
                  >
                    <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
                    {bookmarked ? dict.project.saved : dict.project.save}
                  </button>
                </>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  playKeyClick();
                  setMalwareAssetId("");
                  setMalwareError(null);
                  setMalwareOpen(true);
                }}
                className="hw-btn-pill inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase text-[#45494f] hover:text-[#181a1d]"
              >
                <Flag className="h-3.5 w-3.5" aria-hidden="true" />
                {dict.project.report}
              </button>
              {(isCreator || user?.isModerator) && !isFrozenOrBanned ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      playKeyClick();
                      openEditProjectModal();
                    }}
                    className="hw-btn-pill inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase text-[#181a1d]"
                  >
                    <Pencil className="h-3.5 w-3.5 text-[#a33000]" aria-hidden="true" />
                    {dict.modals.editProject}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      playKeyClick();
                      openUploadSandboxModal();
                    }}
                    className="hw-btn-pill inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase text-[#181a1d]"
                  >
                    <Upload className="h-3.5 w-3.5 text-[#0b6b49]" aria-hidden="true" />
                    {dict.modals.uploadSandbox}
                  </button>
                </>
              ) : null}
              {project.listingBondStatus === "BONDED" && (isCreator || user?.isModerator) ? (
                <button
                  type="button"
                  disabled={actionBusy || bondLockedUntilFuture}
                  onClick={() => void handleReleaseListingBond()}
                  className="hw-btn-pill inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase text-[#0b6b49] disabled:opacity-60"
                >
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  {actionBusy ? (
                    dict.common.loading
                  ) : bondLockedUntilFuture && bondEligibleAt ? (
                    <span>
                      {dict.project.releaseBond} (
                      <CountdownText targetIso={bondEligibleAt} locale={locale} />)
                    </span>
                  ) : (
                    dict.project.releaseBond
                  )}
                </button>
              ) : null}
            </div>

            {/* Key LCD Stats */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <LcdReadout
                label={dict.project.raised}
                value={formatUsdc(project.totalRaisedUsdc, 2, locale)}
              />
              <LcdReadout label={dict.project.patrons} value={String(project.activePatronsCount)} />
              <LcdReadout
                label={dict.project.playtime}
                value={formatPlaytime(project.verifiedPlaytimeSeconds, locale)}
              />
              <LcdReadout
                label={dict.project.retention}
                value={`${Math.round(project.retentionD1 * 100)}% / ${Math.round(project.retentionD7 * 100)}%`}
              />
            </div>
          </div>
        </div>
      </section>

      {/* Main 2-column content */}
      <div className="grid gap-6 lg:grid-cols-3">
        {/* Left 2 columns */}
        <div className="min-w-0 space-y-6 lg:col-span-2">
          {/* Multimedia Gallery */}
          <MediaGallery
            projectTitle={project.title}
            items={mediaItems}
            fallbackCoverUrl={getProjectCoverUrl(
              project.slug,
              project.coverMediaUrl ?? mediaItems.find((m) => m.kind === "COVER")?.url,
            )}
            canManage={isCreator || Boolean(user?.isModerator)}
            onDeleteMedia={handleDeleteMedia}
            locale={locale}
          />
          {isCreator || user?.isModerator ? (
            <AssetUploader
              purpose="MEDIA_SCREENSHOT"
              projectSlug={slug}
              accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm"
              buttonLabel="Add Media"
              onUploaded={(asset) => void handleUploadGalleryMedia(asset)}
            />
          ) : null}

          {/* Patronage Tiers */}
          <section id="tiers" className="hw-plate p-5">
            <div className="flex items-center justify-between gap-3">
              <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                <Users className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                {dict.project.tiers}
              </h2>
              <div className="flex items-center gap-2">
                {isCreator ? (
                  <button
                    type="button"
                    onClick={() => {
                      setTierError(null);
                      setTierModalOpen(true);
                    }}
                    className="hw-btn-pill inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
                  >
                    <Plus className="h-3.5 w-3.5 text-[#a33000]" aria-hidden="true" />
                    {dict.modals.addTier}
                  </button>
                ) : null}
              </div>
            </div>

            {sectionFeedback?.section === "tiers" ? (
              <div role="status" className="hw-lcd mt-3 px-3 py-2 text-xs font-semibold">
                {sectionFeedback.message}
              </div>
            ) : null}

            {tiers.length === 0 ? (
              <p className="mt-3 text-sm text-[#45494f]">
                No monthly patronage tiers configured yet. Use Donate above to support this game.
              </p>
            ) : (
              <div
                className={cn(
                  "mt-4 grid gap-3",
                  tiers.length === 1 ? "grid-cols-1" : "sm:grid-cols-2",
                )}
              >
                {tiers.map((tier) => (
                  <div
                    key={tier.id}
                    className="flex flex-col justify-between rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)]"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="font-bold text-[#181a1d]">{tier.name}</h3>
                        <span className="font-mono text-base font-bold text-[#0b6b49]">
                          {formatUsdc(tier.priceUsdc)}
                          <span className="text-xs font-normal text-[#45494f]">
                            /{tier.billingPeriodDays}d
                          </span>
                        </span>
                      </div>
                      <p className="mt-1.5 text-xs text-[#45494f]">{tier.description}</p>
                      <div className="mt-3 flex flex-wrap gap-1.5 font-mono text-[10px] font-bold uppercase">
                        <span className="rounded border border-[#7cb0c4] bg-[#d7edf5] px-2 py-0.5 text-[#094359]">
                          {tier.voteWeight}x Vote
                        </span>
                        {tier.grantsGatedBuilds ? (
                          <span className="rounded border border-[#78a68a] bg-[#d4e8da] px-2 py-0.5 text-[#114429]">
                            Early Builds
                          </span>
                        ) : null}
                        {tier.grantsPrivateBranch ? (
                          <span className="rounded border border-[#c9a32a] bg-[#fff1b8] px-2 py-0.5 text-[#5c3d00]">
                            Dev Branch
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        openSubscribeModal(tier);
                      }}
                      className="hw-btn-orange mt-4 inline-flex min-h-10 w-full items-center justify-center rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase tracking-wider"
                    >
                      {isPatron ? dict.project.extend : dict.project.subscribe}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Safe Release Downloads & Time-Delayed Open Source */}
          <section className="hw-plate p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                <ShieldCheck className="h-4 w-4 text-[#0b6b49]" aria-hidden="true" />
                {dict.project.releases}
              </h2>
              <div className="flex flex-wrap gap-2">
                {isCreator || user?.isModerator ? (
                  <button
                    type="button"
                    onClick={() => {
                      playKeyClick();
                      void handleUnlockCheck();
                    }}
                    className="hw-btn-yellow inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
                  >
                    <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
                    {dict.project.checkUnlocks}
                  </button>
                ) : null}
                {isCreator ? (
                  <button
                    type="button"
                    onClick={() => {
                      setReleaseError(null);
                      setReleaseModalOpen(true);
                    }}
                    className="hw-btn-pill inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
                  >
                    <Plus className="h-3.5 w-3.5 text-[#a33000]" aria-hidden="true" />
                    {dict.modals.addRelease}
                  </button>
                ) : null}
              </div>
            </div>

            {sectionFeedback?.section === "releases" ? (
              <div role="status" className="hw-lcd mt-3 px-3 py-2 text-xs font-semibold">
                {sectionFeedback.message}
              </div>
            ) : null}

            {releases.length === 0 ? (
              <p className="mt-3 text-sm text-[#45494f]">No release builds uploaded yet.</p>
            ) : (
              <div className="mt-4 space-y-3">
                {visibleReleases.map((asset) => {
                  const trustMeta = getTrustTierMeta(asset.trustTier, locale);
                  const goalNum = asset.fundingGoalUsdc
                    ? Number.parseFloat(asset.fundingGoalUsdc)
                    : 0;
                  const raisedNum = Number.parseFloat(project.totalRaisedUsdc || "0");
                  const pct =
                    goalNum > 0 ? Math.min(100, Math.round((raisedNum / goalNum) * 100)) : 0;

                  return (
                    <div
                      key={asset.id}
                      className="rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="rounded bg-[#25282c] px-2 py-0.5 font-mono text-xs font-bold text-[#ffd400]">
                              {asset.versionTag}
                            </span>
                            <h3 className="font-bold text-[#181a1d]">{asset.title}</h3>
                            <span
                              className={cn(
                                "rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                                trustMeta.className,
                              )}
                            >
                              {trustMeta.label}
                            </span>
                            <span
                              className={cn(
                                "inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                                asset.unlockStatus === "PUBLIC_FORKABLE"
                                  ? "border-[#78a68a] bg-[#d4e8da] text-[#114429]"
                                  : "border-[#c9a32a] bg-[#fff1b8] text-[#5c3d00]",
                              )}
                            >
                              {asset.unlockStatus === "PUBLIC_FORKABLE" ? (
                                <LockOpen className="h-3 w-3" aria-hidden="true" />
                              ) : (
                                <Lock className="h-3 w-3" aria-hidden="true" />
                              )}
                              {formatUnlockStatus(asset.unlockStatus, locale)}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-[#45494f]">
                            <span>{formatReleaseKind(asset.kind, locale)}</span>
                            {asset.githubBranch ? (
                              <span>
                                {dict.project.branch}: {asset.githubBranch}
                              </span>
                            ) : null}
                            {asset.sha256 ? (
                              <button
                                type="button"
                                onClick={() => void copyText(`sha:${asset.id}`, asset.sha256!)}
                                className="inline-flex min-h-7 items-center gap-1 font-semibold text-[#181a1d] hover:text-[#a33000]"
                              >
                                {copiedKey === `sha:${asset.id}` ? (
                                  <Check
                                    className="h-3.5 w-3.5 text-[#0b6b49]"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                )}
                                SHA-256: {asset.sha256.slice(0, 12)}…
                              </button>
                            ) : null}
                          </div>

                          {asset.unlockConditionType === "TIME" && asset.unlockAt ? (
                            <div className="hw-lcd mt-2 inline-flex items-center gap-2 px-3 py-1 font-mono text-xs">
                              <Clock className="h-3.5 w-3.5 text-[#0b6b49]" aria-hidden="true" />
                              <span>
                                Public Source Unlock in:{" "}
                                <CountdownText targetIso={asset.unlockAt} locale={locale} />
                              </span>
                            </div>
                          ) : null}

                          {asset.unlockConditionType === "FUNDING_GOAL" && goalNum > 0 ? (
                            <div className="mt-2 max-w-md space-y-1">
                              <div className="flex justify-between font-mono text-xs text-[#2d3138]">
                                <span>Funding Goal Unlock</span>
                                <span className="font-bold">
                                  {formatUsdc(raisedNum, 2, locale)} /{" "}
                                  {formatUsdc(goalNum, 2, locale)} ({pct}%)
                                </span>
                              </div>
                              <div className="h-2.5 overflow-hidden rounded-full border border-[#b0b0a6] bg-[#dadad2]">
                                <div
                                  className="h-full bg-[#c93b00] transition-all"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 flex-wrap gap-2">
                          {!isFrozenOrBanned ? (
                            <button
                              type="button"
                              onClick={() => {
                                playKeyClick();
                                void handleAccessRelease(asset);
                              }}
                              className="hw-btn-dark inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                            >
                              <Download className="h-3.5 w-3.5 text-[#ffd400]" aria-hidden="true" />
                              {dict.desktop.download}
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {unlockedAsset && unlockedAsset.assetId === asset.id ? (
                        <div className="hw-lcd mt-3 p-3 text-xs">
                          <div className="font-mono font-bold uppercase text-[#114429]">
                            Authorized Download Ready
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[#181a1d]">
                            <a
                              href={
                                toSafeHref(
                                  unlockedAsset.url.startsWith("/api/uploads/files/") &&
                                    unlockedAsset.accessToken
                                    ? `${unlockedAsset.url}${unlockedAsset.url.includes("?") ? "&" : "?"}token=${encodeURIComponent(unlockedAsset.accessToken)}`
                                    : unlockedAsset.url,
                                ) ?? "#"
                              }
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 break-all font-bold text-[#0b5e7a] underline"
                            >
                              {unlockedAsset.url}
                              <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            </a>
                          </div>
                          {unlockedAsset.sha256 ? (
                            <div className="mt-1 break-all font-mono text-[#1f422c]">
                              SHA-256: {unlockedAsset.sha256}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                {releases.length > 3 ? (
                  <button
                    type="button"
                    onClick={() => setShowAllReleases((s) => !s)}
                    className="hw-btn-pill inline-flex min-h-9 w-full items-center justify-center rounded-lg px-4 py-1.5 font-mono text-xs font-bold uppercase"
                  >
                    {showAllReleases
                      ? "Show Latest 3"
                      : `${dict.common.all} ${dict.project.releases} (${releases.length})`}
                  </button>
                ) : null}
              </div>
            )}

            {/* Manual Patron Private-Branch Access Request */}
            <div className="hw-well mt-5 p-4">
              <h3 className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
                <GitBranch className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                {dict.status.devBranch}
              </h3>
              {sectionFeedback?.section === "patron" ? (
                <div role="status" className="hw-lcd mt-2 px-3 py-2 text-xs font-semibold">
                  {sectionFeedback.message}
                </div>
              ) : null}
              {!user ? (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[#45494f]">
                  <span>Sign in as a patron to request private branch access.</span>
                  <button
                    type="button"
                    onClick={openAuthModal}
                    className="hw-btn-orange inline-flex min-h-8 items-center rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
                  >
                    Sign In
                  </button>
                </div>
              ) : (
                <>
                  <p className="mt-1 text-xs text-[#45494f]">
                    Enter your GitHub handle for collaborator access.
                  </p>
                  <form onSubmit={handleRequestPatronAccess} className="mt-3 flex flex-wrap gap-2">
                    <label htmlFor="patron-github-input" className="visually-hidden">
                      GitHub Username
                    </label>
                    <input
                      id="patron-github-input"
                      type="text"
                      value={patronGithub}
                      onChange={(e) => setPatronGithub(e.target.value)}
                      placeholder="your-github-username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      className="hw-input min-h-9 min-w-0 flex-1 px-3 text-sm"
                    />
                    <button
                      type="submit"
                      disabled={patronAccessBusy || !patronGithub.trim()}
                      className="hw-btn-pill min-h-9 rounded-lg px-3.5 font-mono text-xs font-bold uppercase"
                    >
                      {patronAccessBusy ? "Sending…" : "Request"}
                    </button>
                  </form>
                </>
              )}

              {(detail.patronAccessRequests ?? localAccessRequests).length > 0 ? (
                <ul className="mt-3 space-y-2">
                  {(detail.patronAccessRequests ?? localAccessRequests).map((req) => (
                    <li
                      key={req.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2 text-xs"
                    >
                      <div>
                        <span className="font-mono font-bold text-[#181a1d]">
                          @{req.githubUsername}
                        </span>
                        <span className="ml-2 font-mono text-[#45494f]">({req.status})</span>
                      </div>
                      {isCreator ? (
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => void handleApproveOrRevokeAccess(req.id, "approve")}
                            className="rounded border border-[#78a68a] bg-[#d4e8da] px-2.5 py-1 font-mono font-bold text-[#114429]"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleApproveOrRevokeAccess(req.id, "revoke")}
                            className="rounded border border-[#d67a8a] bg-[#fde2e6] px-2.5 py-1 font-mono font-bold text-[#841426]"
                          >
                            Revoke
                          </button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </section>

          {/* Roadmap Feature Voting */}
          <section className="hw-plate p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                <ThumbsUp className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                {dict.project.roadmap}
              </h2>
              <span className="font-mono text-[10px] font-bold uppercase text-[#4e5258]">
                PATRON VOTING
              </span>
            </div>

            <div className="mt-4 space-y-3">
              {proposals.length === 0 ? (
                <p className="text-sm text-[#45494f]">No roadmap proposals yet.</p>
              ) : (
                proposals.map((prop) => (
                  <div
                    key={prop.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-4"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-bold text-[#181a1d]">{prop.title}</h3>
                        <span className="rounded border border-[#7cb0c4] bg-[#d7edf5] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#094359]">
                          {prop.status}
                        </span>
                        <span className="font-mono text-[11px] text-[#45494f]">
                          {formatVotingMode(prop.votingMode, locale)}
                        </span>
                      </div>
                      <p className="text-xs text-[#45494f]">{prop.description}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <div className="hw-lcd px-3 py-1 text-right font-mono">
                        <div className="text-base font-bold text-[#112418]">
                          {prop.totalVotesWeight}
                        </div>
                        <div className="text-[9px] uppercase text-[#1f422c]">votes</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleVote(prop.id)}
                        disabled={prop.hasVoted || votedProposalIds.has(prop.id)}
                        className={cn(
                          "inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase",
                          prop.hasVoted || votedProposalIds.has(prop.id)
                            ? "border border-[#78a68a] bg-[#d4e8da] text-[#114429]"
                            : "hw-btn-orange",
                        )}
                      >
                        <ThumbsUp className="h-3.5 w-3.5" aria-hidden="true" />
                        {prop.hasVoted || votedProposalIds.has(prop.id)
                          ? dict.project.voted
                          : dict.project.vote}
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {user ? (
              <form
                onSubmit={handleCreateProposal}
                className="mt-5 space-y-3 border-t border-[#c4c4bb] pt-4"
              >
                <h3 className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#45494f]">
                  New Proposal
                </h3>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="sm:col-span-2">
                    <label
                      htmlFor="prop-title"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      Title
                    </label>
                    <input
                      id="prop-title"
                      type="text"
                      required
                      minLength={3}
                      value={proposalTitle}
                      onChange={(e) => setProposalTitle(e.target.value)}
                      placeholder="Add co-op rollback netcode diagnostics HUD"
                      className="hw-input min-h-10 w-full px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="prop-mode"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      Voting
                    </label>
                    <select
                      id="prop-mode"
                      value={proposalMode}
                      onChange={(e) => setProposalMode(e.target.value as VotingMode)}
                      className="hw-input min-h-10 w-full px-3 text-sm"
                    >
                      <option value="ONE_PATRON_ONE_VOTE">1 Patron = 1 Vote</option>
                      <option value="TIER_WEIGHTED">Tier Weighted</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label
                    htmlFor="prop-desc"
                    className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                  >
                    Details
                  </label>
                  <textarea
                    id="prop-desc"
                    required
                    minLength={10}
                    rows={2}
                    value={proposalDesc}
                    onChange={(e) => setProposalDesc(e.target.value)}
                    placeholder="Scope or mod hooks needed…"
                    className="hw-input w-full px-3 py-2 text-sm"
                  />
                </div>
                <button
                  type="submit"
                  disabled={proposalBusy}
                  className="hw-btn-dark min-h-9 rounded-lg px-4 font-mono text-xs font-bold uppercase"
                >
                  {proposalBusy ? "Sending…" : "Submit"}
                </button>
              </form>
            ) : null}
          </section>

          {/* Creator Devlogs (PUBLIC + PATRON_ONLY) */}
          <DevlogsPanel
            slug={slug}
            isCreatorOrMod={isCreator || Boolean(user?.isModerator)}
            isActivePatron={isPatron}
            locale={locale}
          />

          {/* Playtime-Gated Player Reviews */}
          <ReviewsPanel
            key={`rev-${socialKey}`}
            slug={slug}
            isCreator={isCreator}
            locale={locale}
          />

          {/* Inheritable & Extensible Leaderboards & Achievements */}
          <LeaderboardPanel
            key={`lb-${socialKey}`}
            slug={slug}
            isCreatorOrMod={isCreator || Boolean(user?.isModerator)}
            locale={locale}
          />

          {/* Game SDK v2.0: Cloud Saves & Ghost Replays */}
          {!isFrozenOrBanned ? <CloudSavesPanel key={`saves-${sdkSavesKey}`} slug={slug} /> : null}

          {/* Creator Analytics (Sankey Revenue + D1/D7/D30 Cohorts) */}
          {project.discoveryStatus === "PUBLIC" || isCreator || user?.isModerator ? (
            <CreatorAnalyticsSection projectSlug={slug} layout="hub" />
          ) : null}
        </div>

        {/* Right sidebar (min-w-0 prevents mobile horizontal overflow) */}
        <aside className="min-w-0 space-y-6">
          {/* Native Desktop Cartridge Deck */}
          {!isFrozenOrBanned ? (
            <NativeDeckPanel
              slug={slug}
              refreshKey={`${detail.viewerContext?.activeTierId ?? ""}:${isPatron}:${releases.length}`}
            />
          ) : null}

          {/* Multiplayer Lobby (WebRTC / WebSocket Relay) */}
          {!isFrozenOrBanned ? (
            <MultiplayerLobbyPanel
              key={`mp-${sdkLobbyKey}`}
              slug={slug}
              canPlaySandbox={Boolean(sandboxInfo)}
              onSessionReady={(session) => {
                setInitialRoomSession(session);
                setPlayModalOpen(true);
              }}
            />
          ) : null}

          {/* Revenue Split Tree */}
          <section className="hw-plate p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                <GitFork className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                {dict.project.revenueSplit}
              </h2>
              <span className="hw-dots h-3 w-10 shrink-0" aria-hidden="true" />
            </div>
            <p className="mt-1.5 text-xs text-[#45494f]">
              Automatic payout split across creator and upstream forks:
            </p>
            <ul className="mt-3 space-y-2.5">
              {splitRecipients.map((r, idx) => {
                const addr = r.recipient ?? r.recipientAddress ?? "";
                const pct = Math.min(100, Math.round(r.bps / 100));
                const barColor = idx === 0 ? "#c93b00" : idx === 1 ? "#eab800" : "#e05b1b";
                const humanName =
                  r.recipientTitle ||
                  r.recipientName ||
                  r.recipientSlug ||
                  (r.role === "CREATOR" ? project.title : `Upstream #${idx}`);
                return (
                  <li
                    key={`${addr || r.role}-${idx}`}
                    className="rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-3 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-bold text-[#181a1d]">{humanName}</div>
                        <div className="truncate font-mono text-[11px] text-[#45494f]">
                          {shortenAddress(addr)} · {r.role}
                        </div>
                      </div>
                      <span className="shrink-0 font-mono text-base font-bold text-[#181a1d]">
                        {formatBps(r.bps)}
                      </span>
                    </div>
                    <div className="mt-2 h-2 overflow-hidden rounded-full bg-[#dadad2]">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${pct}%`, backgroundColor: barColor }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
            <Link
              href={`/projects/${encodeURIComponent(slug)}/forks`}
              className="hw-btn-pill mt-3 inline-flex w-full items-center justify-center rounded-lg py-2 font-mono text-xs font-bold uppercase"
            >
              {dict.forks.forkGraph} →
            </Link>
          </section>

          {/* SIMILAR PROJECTS (Semantic + Fork-Lineage) */}
          <section className="hw-plate p-5" aria-labelledby="similar-projects-heading">
            <div className="flex items-center justify-between gap-2">
              <h2
                id="similar-projects-heading"
                className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]"
              >
                <Sparkles className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                {dict.project.similar}
              </h2>
              <span className="font-mono text-[10px] font-bold uppercase text-[#4e5258]">
                {dict.search.semantic}
              </span>
            </div>
            {similarProjects.length === 0 ? (
              <p className="mt-2 text-xs text-[#45494f]">No similar public projects indexed yet.</p>
            ) : (
              <ul className="mt-3 space-y-2.5">
                {similarProjects.map((item) => (
                  <li
                    key={item.project.id}
                    className="rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-3 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <Link
                        href={`/projects/${encodeURIComponent(item.project.slug)}`}
                        onClick={playKeyClick}
                        className="truncate font-bold text-[#181a1d] hover:text-[#a33000]"
                      >
                        {item.project.title}
                      </Link>
                      <span className="shrink-0 rounded bg-[#25282c] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#ffd400]">
                        {Math.round(item.similarityScore * 100)}%
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                      {item.lineageRelation ? (
                        <span className="rounded border border-[#df9470] bg-[#fff3ec] px-1.5 py-0.5 font-bold uppercase text-[#8c2b00]">
                          {item.lineageRelation}
                        </span>
                      ) : null}
                      <span className="text-[#4e5258]">
                        {item.project.engine} · {item.project.language}
                      </span>
                    </div>
                    {item.matchedConcepts.length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {item.matchedConcepts.slice(0, 3).map((c) => (
                          <span
                            key={c}
                            className="rounded border border-[#c4c4bb] bg-[#ecece6] px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase text-[#3a3e44]"
                          >
                            {c}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* Open Bounties */}
          <section className="hw-plate p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                <Trophy className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                {dict.project.bounties}
              </h2>
              <Link
                href="/bounties"
                className="font-mono text-[11px] font-bold uppercase text-[#a33000] hover:underline"
              >
                {dict.common.all} →
              </Link>
            </div>
            {openBounties.length > 0 ? (
              <ul className="mt-3 space-y-2">
                {openBounties.map((b) => (
                  <li
                    key={b.id}
                    className="rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-3 text-xs"
                  >
                    <Link
                      href={`/bounties/${encodeURIComponent(b.id)}`}
                      className="font-bold text-[#181a1d] hover:text-[#a33000]"
                    >
                      #{b.githubIssueNumber}: {b.title}
                    </Link>
                    <div className="mt-1 flex justify-between font-mono">
                      <span className="font-bold text-[#0b6b49]">
                        {formatUsdc(b.totalEscrowedUsdc, 2, locale)}
                      </span>
                      <span className="text-[#45494f]">
                        {formatRelativeDate(b.deadline, locale)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-xs text-[#45494f]">No open bounties on this project.</p>
            )}
          </section>

          {/* Collapsible Playtime SDK */}
          <details className="hw-plate group p-5">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
              <span className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-[#0b6b49]" aria-hidden="true" />
                {dict.project.playtimeSdk}
              </span>
              <ChevronDown
                className="h-4 w-4 text-[#45494f] transition-transform group-open:rotate-180"
                aria-hidden="true"
              />
            </summary>

            <div className="mt-3 space-y-3 border-t border-[#c9c9c0] pt-3">
              <p className="text-xs text-[#45494f]">
                Integrate verified playtime telemetry in your build.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    playKeyClick();
                    void handleStartPlaySession();
                  }}
                  disabled={telemetryBusy}
                  className="hw-btn-pill min-h-9 rounded-lg px-3 font-mono text-xs font-bold uppercase"
                >
                  Start
                </button>
                <button
                  type="button"
                  onClick={() => {
                    playKeyClick();
                    void handleSendHeartbeat();
                  }}
                  disabled={telemetryBusy || !playSessionToken}
                  className="hw-btn-orange min-h-9 rounded-lg px-3 font-mono text-xs font-bold uppercase"
                >
                  Ping
                </button>
              </div>
              {playSessionToken ? (
                <div className="truncate font-mono text-[11px] text-[#45494f]">
                  Session: {playSessionToken.slice(0, 14)}…
                </div>
              ) : null}
              {telemetryStatus ? (
                <div className="hw-lcd p-3 font-mono text-xs">
                  <div>Duration: {telemetryStatus.durationSeconds}s</div>
                  <div>Verified: {telemetryStatus.verified ? "true" : "false"}</div>
                  <div>Sybil Score: {telemetryStatus.sybilScore.toFixed(2)}</div>
                  <div className="font-bold">
                    Discovery Score: {telemetryStatus.discoveryScore.toFixed(2)}
                  </div>
                </div>
              ) : null}

              <div>
                <div className="flex items-center justify-between text-xs text-[#2d3138]">
                  <span className="flex items-center gap-1 font-mono font-bold uppercase">
                    <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
                    SDK Snippet
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText("sdk", sdkSnippet)}
                    className="font-mono font-bold uppercase text-[#a33000] hover:underline"
                  >
                    {copiedKey === "sdk" ? "Copied!" : "Copy"}
                  </button>
                </div>
                <pre className="mt-1.5 max-h-40 max-w-full overflow-x-auto rounded-lg border border-[#2c3036] bg-[#1c1f24] p-3 font-mono text-[11px] text-[#cde6d4]">
                  {sdkSnippet}
                </pre>
              </div>
            </div>
          </details>
        </aside>
      </div>

      {/* Checkout / Revenue Split Modal */}
      <DialogModal
        open={checkoutOpen}
        onClose={() => {
          setCheckoutOpen(false);
          setCheckoutError(null);
        }}
        title={
          checkoutMode === "subscribe" && selectedTier
            ? `${dict.modals.subscribePrefix} — ${selectedTier.name}`
            : `${dict.modals.supportPrefix} ${project.title}`
        }
        subtitle={dict.modals.splitPreview}
        error={checkoutError}
      >
        <form onSubmit={handleCheckoutSubmit} className="space-y-4">
          {checkoutMode === "donate" ? (
            <div>
              <label
                htmlFor="donate-amount"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.amountUsdc}
              </label>
              <input
                id="donate-amount"
                type="text"
                inputMode="decimal"
                required
                value={donateAmount}
                onChange={(e) => setDonateAmount(e.target.value)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
          ) : null}

          {detail.curatorEntries && detail.curatorEntries.length > 0 ? (
            <div>
              <label
                htmlFor="checkout-curator"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.curator}
              </label>
              <select
                id="checkout-curator"
                value={selectedCuratorId}
                onChange={(e) => setSelectedCuratorId(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              >
                <option value="">{dict.modals.noneZeroPct}</option>
                {detail.curatorEntries
                  .filter((c) => c.status === "ACTIVE")
                  .map((c) => (
                    <option key={c.id} value={c.curatorId}>
                      {c.curator?.displayName || dict.modals.curatorFallback} —{" "}
                      {c.list?.title || dict.modals.listFallback} ({formatBps(c.curatorSplitBps)})
                    </option>
                  ))}
              </select>
            </div>
          ) : null}

          {/* Two-step Pre-Payment Revenue Split Breakdown (never sums to 102%) */}
          <div className="hw-well space-y-3 p-4">
            <div className="flex items-center justify-between font-mono text-xs font-bold text-[#181a1d]">
              <span>{dict.modals.splitHeading}</span>
              <span className="text-[#0b6b49]">{formatUsdc(activeAmountUsdc, 2, locale)}</span>
            </div>
            {splitPreview ? (
              <div className="space-y-3 text-xs">
                {splitPreview.protocolFeeEntry || splitPreview.curatorEntry ? (
                  <div className="space-y-1.5">
                    <div className="font-mono text-[10px] font-bold uppercase text-[#4e5258]">
                      {dict.modals.fees}
                    </div>
                    {splitPreview.protocolFeeEntry ? (
                      <div className="flex items-center justify-between rounded-lg border border-[#c4c4bb] bg-[#f7f7f4] px-3 py-2">
                        <div>
                          <span className="font-bold text-[#181a1d]">{dict.modals.protocol}</span>
                          <span className="ml-2 font-mono text-[11px] text-[#45494f]">
                            ({formatBps(splitPreview.protocolFeeEntry.bps)})
                          </span>
                        </div>
                        <span className="font-mono font-bold text-[#0b6b49]">
                          {formatUsdc(splitPreview.protocolFeeEntry.amountUsdc, 2, locale)}
                        </span>
                      </div>
                    ) : null}
                    {splitPreview.curatorEntry ? (
                      <div className="flex items-center justify-between rounded-lg border border-[#c4c4bb] bg-[#f7f7f4] px-3 py-2">
                        <div>
                          <span className="font-bold text-[#181a1d]">
                            {selectedCuratorEntry?.curator?.displayName ||
                              dict.modals.curatorFallback}
                          </span>
                          <span className="ml-2 font-mono text-[11px] text-[#45494f]">
                            {shortenAddress(splitPreview.curatorEntry.recipient)} (
                            {formatBps(splitPreview.curatorEntry.bps)})
                          </span>
                        </div>
                        <span className="font-mono font-bold text-[#0b6b49]">
                          {formatUsdc(splitPreview.curatorEntry.amountUsdc, 2, locale)}
                        </span>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between font-mono text-[10px] font-bold uppercase text-[#4e5258]">
                    <span>{dict.modals.netSplit}</span>
                    <span>{formatUsdc(splitPreview.netAmountUsdc, 2, locale)}</span>
                  </div>
                  <ul className="space-y-1.5">
                    {netSplitEntries.map((entry, idx) => {
                      const entryLabel =
                        entry.projectTitle ||
                        entry.projectSlug ||
                        (entry.role === "CREATOR"
                          ? project.title
                          : `${dict.modals.upstreamPrefix} #${idx}`);
                      return (
                        <li
                          key={`${entry.recipient}-${entry.role}-${idx}`}
                          className="flex items-center justify-between rounded-lg border border-[#c4c4bb] bg-[#f7f7f4] px-3 py-2"
                        >
                          <div className="min-w-0">
                            <span className="font-bold text-[#181a1d]">{entryLabel}</span>
                            <span className="ml-2 font-mono text-[11px] text-[#45494f]">
                              {shortenAddress(entry.recipient)} ({formatBps(entry.bps)})
                            </span>
                          </div>
                          <span className="shrink-0 font-mono font-bold text-[#0b6b49]">
                            {formatUsdc(entry.amountUsdc, 2, locale)}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
            ) : (
              <p className="text-xs text-[#45494f]">{dict.modals.calculatingSplit}</p>
            )}
          </div>

          <fieldset className="space-y-2">
            <legend className="font-mono text-[11px] font-bold uppercase tracking-wider text-[#45494f]">
              {dict.modals.method}
            </legend>
            <div
              className={cn(
                "grid gap-2",
                tributeAvailable && fiatAvailable
                  ? "grid-cols-3"
                  : tributeAvailable || fiatAvailable
                    ? "grid-cols-2"
                    : "grid-cols-1",
              )}
            >
              <label
                className={cn(
                  "flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2.5 font-mono text-xs font-bold",
                  paymentRail === "USDC_ONCHAIN"
                    ? "border-[#a33000] bg-[#fff3ec] text-[#8c2b00]"
                    : "border-[#bdbdb4] bg-[#f7f7f4] text-[#2d3138]",
                )}
              >
                <input
                  type="radio"
                  name="paymentRail"
                  value="USDC_ONCHAIN"
                  checked={paymentRail === "USDC_ONCHAIN"}
                  onChange={() => setPaymentRail("USDC_ONCHAIN")}
                />
                <span>{dict.modals.usdc}</span>
              </label>

              {tributeAvailable ? (
                <label
                  className={cn(
                    "flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2.5 font-mono text-xs font-bold",
                    paymentRail === "TELEGRAM_TRIBUTE"
                      ? "border-[#c9a32a] bg-[#fff7d6] text-[#5c3d00]"
                      : "border-[#bdbdb4] bg-[#f7f7f4] text-[#2d3138]",
                  )}
                >
                  <input
                    type="radio"
                    name="paymentRail"
                    value="TELEGRAM_TRIBUTE"
                    checked={paymentRail === "TELEGRAM_TRIBUTE"}
                    onChange={() => setPaymentRail("TELEGRAM_TRIBUTE")}
                  />
                  <span>{dict.modals.tribute}</span>
                </label>
              ) : null}

              {fiatAvailable ? (
                <label
                  className={cn(
                    "flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2.5 font-mono text-xs font-bold",
                    paymentRail === "FIAT_ADAPTER"
                      ? "border-[#094359] bg-[#d7edf5] text-[#094359]"
                      : "border-[#bdbdb4] bg-[#f7f7f4] text-[#2d3138]",
                  )}
                >
                  <input
                    type="radio"
                    name="paymentRail"
                    value="FIAT_ADAPTER"
                    checked={paymentRail === "FIAT_ADAPTER"}
                    onChange={() => setPaymentRail("FIAT_ADAPTER")}
                  />
                  <span>{dict.modals.card}</span>
                </label>
              ) : null}
            </div>

            {paymentRail === "TELEGRAM_TRIBUTE" ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#c9a32a] bg-[#fff7d6] px-3 py-2 text-xs text-[#5c3d00]">
                <span>
                  {checkoutMode === "subscribe" ? dict.modals.tributeSub : dict.modals.tributeDon}
                </span>
                <a
                  href={
                    toSafeHref(
                      checkoutMode === "subscribe"
                        ? detail.creatorProfile?.tributeUrl || "https://t.me/tribute/app"
                        : detail.creatorProfile?.tributeDonateUrl ||
                            detail.creatorProfile?.tributeUrl ||
                            "https://t.me/tribute/app",
                    ) ?? "https://t.me/tribute/app"
                  }
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-[11px] font-bold uppercase underline"
                >
                  @tribute <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              </div>
            ) : null}
          </fieldset>

          {checkoutMode === "subscribe" && !user ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#c9a32a] bg-[#fff1b8] p-3.5 text-xs font-medium text-[#5c3d00]">
              <span>{dict.modals.signInToSubscribe}</span>
              <button
                type="button"
                onClick={() => {
                  setCheckoutOpen(false);
                  openAuthModal();
                }}
                className="hw-btn-orange inline-flex min-h-8 items-center rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
              >
                {dict.nav.signIn}
              </button>
            </div>
          ) : null}

          <button
            type="submit"
            disabled={checkoutBusy || (checkoutMode === "subscribe" && !user)}
            className="hw-btn-orange min-h-11 w-full rounded-lg px-4 py-2.5 font-mono text-xs font-bold uppercase tracking-wider disabled:opacity-60"
          >
            {checkoutBusy
              ? checkoutStep || dict.common.loading
              : paymentRail === "TELEGRAM_TRIBUTE"
                ? `${dict.modals.tribute} ${formatUsdc(activeAmountUsdc, 2, locale)}`
                : `${dict.modals.pay} ${formatUsdc(activeAmountUsdc, 2, locale)}`}
          </button>
        </form>
      </DialogModal>

      {/* Project Report Modal */}
      <DialogModal
        open={malwareOpen}
        onClose={() => {
          setMalwareOpen(false);
          setMalwareError(null);
        }}
        title={dict.modals.report}
        subtitle={dict.modals.reportSubtitle}
        error={malwareError}
      >
        <form onSubmit={handleMalwareSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="report-cat"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.reportReasonLabel}
            </label>
            <select
              id="report-cat"
              value={reportCategoryChoice}
              onChange={(e) => setReportCategoryChoice(e.target.value)}
              className="hw-input min-h-10 w-full px-3 text-sm"
            >
              <option value="Unsafe or suspicious build">{dict.modals.reportOptMalware}</option>
              <option value="Unattributed fork / copyright">
                {dict.modals.reportOptCopyright}
              </option>
              <option value="Misleading listing or spam">{dict.modals.reportOptSpam}</option>
              <option value="Broken download or checksum mismatch">
                {dict.modals.reportOptBroken}
              </option>
            </select>
          </div>
          <div>
            <label
              htmlFor="mal-asset"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.affectedRelease}
            </label>
            <select
              id="mal-asset"
              value={malwareAssetId}
              onChange={(e) => setMalwareAssetId(e.target.value)}
              className="hw-input min-h-10 w-full px-3 text-sm"
            >
              <option value="">{dict.modals.entireProject}</option>
              {releases.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.versionTag} — {r.title}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor="mal-reason"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.reportDetails}
            </label>
            <textarea
              id="mal-reason"
              required
              minLength={10}
              rows={3}
              value={malwareReason}
              onChange={(e) => setMalwareReason(e.target.value)}
              placeholder={dict.modals.reportDetailsPlaceholder}
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="mal-evidence"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.referenceLink}
            </label>
            <input
              id="mal-evidence"
              type="url"
              value={malwareEvidenceUrl}
              onChange={(e) => setMalwareEvidenceUrl(e.target.value)}
              placeholder="https://..."
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={malwareBusy}
            className="hw-btn-danger inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg px-4 font-mono text-xs font-bold uppercase"
          >
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {malwareBusy ? dict.modals.submitting : dict.modals.submitReport}
          </button>
        </form>
      </DialogModal>

      {/* Creator Add Tier Modal */}
      <DialogModal
        open={tierModalOpen}
        onClose={() => {
          setTierModalOpen(false);
          setTierError(null);
        }}
        title={dict.modals.addTier}
        error={tierError}
      >
        <form onSubmit={handleCreateTier} className="space-y-3">
          <div>
            <label
              htmlFor="tier-name"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.tierName}
            </label>
            <input
              id="tier-name"
              required
              value={tierName}
              onChange={(e) => setTierName(e.target.value)}
              placeholder={dict.modals.tierNamePlaceholder}
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="tier-price"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.pricePer30d}
              </label>
              <input
                id="tier-price"
                required
                value={tierPrice}
                onChange={(e) => setTierPrice(e.target.value)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="tier-weight"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.voteWeight}
              </label>
              <input
                id="tier-weight"
                type="number"
                min={1}
                max={100}
                value={tierVoteWeight}
                onChange={(e) => setTierVoteWeight(e.target.value)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
          </div>
          <div>
            <label
              htmlFor="tier-desc"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.tierDescription}
            </label>
            <textarea
              id="tier-desc"
              required
              rows={2}
              value={tierDesc}
              onChange={(e) => setTierDesc(e.target.value)}
              placeholder={dict.modals.tierDescPlaceholder}
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 font-mono text-xs font-bold uppercase"
          >
            {dict.modals.saveTier}
          </button>
        </form>
      </DialogModal>

      {/* Creator Add Release Modal */}
      <DialogModal
        open={releaseModalOpen}
        onClose={() => {
          setReleaseModalOpen(false);
          setReleaseError(null);
        }}
        title={dict.modals.addRelease}
        error={releaseError}
      >
        <form onSubmit={handleCreateRelease} className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="rel-ver"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.versionTag}
              </label>
              <input
                id="rel-ver"
                required
                value={relVersion}
                onChange={(e) => setRelVersion(e.target.value)}
                placeholder="v0.2.0"
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="rel-kind"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.assetKind}
              </label>
              <select
                id="rel-kind"
                value={relKind}
                onChange={(e) => setRelKind(e.target.value as AssetKind)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              >
                <option value="BUILD_BINARY">{dict.status.build}</option>
                <option value="DEV_BRANCH">{dict.status.devBranch}</option>
                <option value="SOURCE_ARCHIVE">{dict.status.source}</option>
                <option value="ASSET_PACK">{dict.status.assets}</option>
              </select>
            </div>
          </div>
          <div>
            <label
              htmlFor="rel-title"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.releaseTitle}
            </label>
            <input
              id="rel-title"
              required
              value={relTitle}
              onChange={(e) => setRelTitle(e.target.value)}
              placeholder={dict.modals.releaseTitlePlaceholder}
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div>
            <div className="mb-1 font-mono text-[11px] font-bold uppercase text-[#45494f]">
              {dict.upload.uploadFile}
            </div>
            <AssetUploader
              purpose={
                (relKind === "SOURCE_ARCHIVE" ? "SOURCE_ARCHIVE" : "BUILD_BINARY") as UploadPurpose
              }
              projectSlug={slug}
              onUploaded={(asset) => {
                setRelUploadedAssetId(asset.id);
                setRelUrl(asset.publicUrl);
                setRelSha256(asset.sha256);
                setRelSizeBytes(asset.sizeBytes);
              }}
            />
          </div>
          <div>
            <label
              htmlFor="rel-url"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.downloadUrl}
            </label>
            <input
              id="rel-url"
              type="text"
              required={!relUploadedAssetId}
              value={relUrl}
              onChange={(e) => {
                setRelUrl(e.target.value);
                if (!e.target.value.startsWith("/api/uploads/files/")) {
                  setRelUploadedAssetId(null);
                  setRelSizeBytes(null);
                }
              }}
              placeholder="https://github.com/org/repo/releases/download/v0.2.0/build.zip"
              className="hw-input min-h-10 w-full px-3 font-mono text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="rel-sha"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.sha256Digest}
            </label>
            <input
              id="rel-sha"
              value={relSha256}
              onChange={(e) => setRelSha256(e.target.value)}
              placeholder="e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
              className="hw-input min-h-10 w-full px-3 font-mono text-xs"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="rel-unlock-type"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.unlockCondition}
              </label>
              <select
                id="rel-unlock-type"
                value={relUnlockType}
                onChange={(e) => setRelUnlockType(e.target.value as UnlockConditionType)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              >
                <option value="NONE">{dict.modals.immediatePublic}</option>
                <option value="TIME">{dict.modals.scheduledTimeUnlock}</option>
                <option value="FUNDING_GOAL">{dict.modals.fundingGoalUsdc}</option>
              </select>
            </div>
            <div>
              <label
                htmlFor="rel-branch"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.githubBranch}
              </label>
              <input
                id="rel-branch"
                value={relBranch}
                onChange={(e) => setRelBranch(e.target.value)}
                placeholder="dev-early-access"
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
          </div>
          {relUnlockType === "TIME" ? (
            <div>
              <label
                htmlFor="rel-unlock-at"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.unlockDateTime}
              </label>
              <input
                id="rel-unlock-at"
                type="datetime-local"
                required
                value={relUnlockAt}
                onChange={(e) => setRelUnlockAt(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>
          ) : null}
          {relUnlockType === "FUNDING_GOAL" ? (
            <div>
              <label
                htmlFor="rel-goal"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.fundingGoalUsdc}
              </label>
              <input
                id="rel-goal"
                required
                value={relFundingGoal}
                onChange={(e) => setRelFundingGoal(e.target.value)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
          ) : null}
          <label className="flex items-center gap-2 text-xs text-[#2d3138]">
            <input
              type="checkbox"
              checked={relGated}
              onChange={(e) => setRelGated(e.target.checked)}
            />
            <span>{dict.modals.gateEarlyAccess}</span>
          </label>
          <button
            type="submit"
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 font-mono text-xs font-bold uppercase"
          >
            {dict.modals.addRelease}
          </button>
        </form>
      </DialogModal>

      {/* Creator Edit Project Modal */}
      <DialogModal
        open={editModalOpen}
        onClose={() => {
          setEditModalOpen(false);
          setEditError(null);
        }}
        title={dict.modals.editProject}
        error={editError}
      >
        <form onSubmit={handleEditProjectSubmit} className="space-y-3">
          <div>
            <label
              htmlFor="edit-proj-title"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.fieldTitle}
            </label>
            <input
              id="edit-proj-title"
              required
              minLength={2}
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="edit-proj-engine"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.fieldEngine}
              </label>
              <input
                id="edit-proj-engine"
                required
                value={editEngine}
                onChange={(e) => setEditEngine(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="edit-proj-lang"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.fieldLanguage}
              </label>
              <input
                id="edit-proj-lang"
                required
                value={editLang}
                onChange={(e) => setEditLang(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="edit-proj-genre"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.fieldGenre}
              </label>
              <input
                id="edit-proj-genre"
                value={editGenre}
                onChange={(e) => setEditGenre(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="edit-proj-branch"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.fieldDefaultBranch}
              </label>
              <input
                id="edit-proj-branch"
                value={editBranch}
                onChange={(e) => setEditBranch(e.target.value)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
          </div>
          <div>
            <label
              htmlFor="edit-proj-desc"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.fieldDescription}
            </label>
            <textarea
              id="edit-proj-desc"
              required
              minLength={10}
              rows={3}
              value={editDesc}
              onChange={(e) => setEditDesc(e.target.value)}
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>
          <label className="flex items-center gap-2 text-xs text-[#2d3138]">
            <input
              type="checkbox"
              checked={editTimeDelayed}
              onChange={(e) => setEditTimeDelayed(e.target.checked)}
            />
            <span>{dict.modals.scheduledOpenSource}</span>
          </label>
          <button
            type="submit"
            disabled={editBusy}
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 font-mono text-xs font-bold uppercase"
          >
            {editBusy ? dict.common.loading : dict.common.save}
          </button>
        </form>
      </DialogModal>

      {/* Creator Upload Playable Sandbox Modal */}
      <DialogModal
        open={sandboxModalOpen}
        onClose={() => {
          setSandboxModalOpen(false);
          setSbError(null);
        }}
        title={dict.modals.uploadSandbox}
        error={sbError}
      >
        <form onSubmit={handleUploadSandboxSubmit} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="sb-runtime"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.runtime}
              </label>
              <select
                id="sb-runtime"
                value={sbRuntime}
                onChange={(e) => setSbRuntime(e.target.value as SandboxRuntimeType)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              >
                <option value="HTML5">HTML5</option>
                <option value="WEBGL">WEBGL</option>
                <option value="CANVAS">CANVAS</option>
                <option value="PYTHON_PYODIDE">PYTHON_PYODIDE</option>
              </select>
            </div>
            <div>
              <label
                htmlFor="sb-entry"
                className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
              >
                {dict.modals.entryFile}
              </label>
              <input
                id="sb-entry"
                required
                value={sbEntryFile}
                onChange={(e) => setSbEntryFile(e.target.value)}
                placeholder="index.html"
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
          </div>

          <div>
            <div className="mb-1 font-mono text-[11px] font-bold uppercase text-[#45494f]">
              {dict.modals.zipBundleOptional}
            </div>
            <AssetUploader
              purpose="SANDBOX_BUNDLE"
              projectSlug={slug}
              accept=".zip"
              buttonLabel={dict.modals.uploadZip}
              onUploaded={(asset) => setSbBundleKey(asset.storageKey)}
            />
          </div>

          <div>
            <label
              htmlFor="sb-html"
              className="mb-1 block font-mono text-[11px] font-bold uppercase text-[#45494f]"
            >
              {dict.modals.inlineHtmlOptional}
            </label>
            <textarea
              id="sb-html"
              rows={5}
              value={sbInlineHtml}
              onChange={(e) => setSbInlineHtml(e.target.value)}
              placeholder="<!doctype html><html><body>...</body></html>"
              className="hw-input w-full px-3 py-2 font-mono text-xs"
            />
          </div>

          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-2 text-xs text-[#2d3138]">
              <input
                type="checkbox"
                checked={sbAllowPointerLock}
                onChange={(e) => setSbAllowPointerLock(e.target.checked)}
              />
              <span>{dict.modals.allowPointerLock}</span>
            </label>
            <label className="flex items-center gap-2 text-xs text-[#2d3138]">
              <input
                type="checkbox"
                checked={sbAllowAudio}
                onChange={(e) => setSbAllowAudio(e.target.checked)}
              />
              <span>{dict.modals.allowAudio}</span>
            </label>
          </div>

          <button
            type="submit"
            disabled={sbBusy || (!sbBundleKey && !sbInlineHtml.trim())}
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 font-mono text-xs font-bold uppercase disabled:opacity-60"
          >
            {sbBusy ? dict.common.loading : dict.common.save}
          </button>
        </form>
      </DialogModal>

      {sandboxInfo ? (
        <PlaySandboxModal
          open={playModalOpen}
          onClose={() => {
            setPlayModalOpen(false);
            setInitialRoomSession(null);
          }}
          projectSlug={project.slug}
          projectTitle={project.title}
          launchUrl={sandboxInfo.launchUrl}
          runtimeType={sandboxInfo.runtimeType}
          allowPointerLock={sandboxInfo.allowPointerLock}
          user={user}
          locale={locale}
          initialRoomSession={initialRoomSession}
          onPlaytimeRecorded={() => setSocialKey((k) => k + 1)}
          onScoreSubmitted={() => setSocialKey((k) => k + 1)}
          onAchievementUnlocked={() => setSocialKey((k) => k + 1)}
          onCloudSaveUpdated={() => setSdkSavesKey((k) => k + 1)}
          onMultiplayerUpdated={() => setSdkLobbyKey((k) => k + 1)}
        />
      ) : null}
    </div>
  );
}

export default function ProjectHubPage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-4">
          <div className="hw-plate h-44 animate-pulse" />
          <div className="hw-plate h-96 animate-pulse" />
        </div>
      }
    >
      <ProjectHubInner />
    </Suspense>
  );
}
