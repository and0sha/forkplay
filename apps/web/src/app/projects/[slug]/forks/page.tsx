"use client";

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Bot, Check, Copy, FileText, GitFork, PlusCircle, Terminal, Trophy } from "lucide-react";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import {
  ForkPlayManifestSchema,
  computeOnChainProjectId,
  revenueSplitDagAbi,
  type ForkDiffResponse,
  type ForkType,
} from "@forkplay/shared";
import {
  api,
  type AgentContextResponse,
  type ForkGraphResponse,
  type ProjectDetailResponse,
} from "@/lib/api";
import { cn, formatBps, formatUsdc } from "@/lib/utils";
import { ForkDagGraph } from "@/components/ForkDagGraph";
import { ForkDiffPanel } from "@/components/ForkDiffPanel";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

type HubTab = "dag" | "agent" | "register";

function ProjectForksInner() {
  const params = useParams<{ slug: string }>();
  const slug = decodeURIComponent(params.slug);
  const router = useRouter();
  const searchParams = useSearchParams();

  const { user, contracts, openAuthModal } = useAuth();
  const { locale, dict } = useT();
  const tabBaseId = useId();
  const { address: walletAddress, chainId } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  const initialTab = searchParams.get("tab");
  const initialUpstreamBps = searchParams.get("upstreamBps");

  const [tab, setTab] = useState<HubTab>(
    initialTab === "agent" || initialTab === "register" ? initialTab : "dag",
  );
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [graph, setGraph] = useState<ForkGraphResponse | null>(null);
  const [forkDiff, setForkDiff] = useState<ForkDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffRefreshing, setDiffRefreshing] = useState(false);
  const [agentContext, setAgentContext] = useState<AgentContextResponse | null>(null);
  const [licenseMd, setLicenseMd] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Register Fork Wizard state
  const [forkSlug, setForkSlug] = useState("");
  const [forkTitle, setForkTitle] = useState("");
  const [forkDesc, setForkDesc] = useState("");
  const [forkEngine, setForkEngine] = useState("");
  const [forkLang, setForkLang] = useState("");
  const [forkOwner, setForkOwner] = useState("");
  const [forkRepo, setForkRepo] = useState("");
  const [forkType, setForkType] = useState<ForkType>("MOD");
  const [upstreamBps, setUpstreamBps] = useState(2000);
  const [minChildUpstreamBps, setMinChildUpstreamBps] = useState(1000);
  const [registerOnChain, setRegisterOnChain] = useState(true);
  const [registerBusy, setRegisterBusy] = useState(false);
  const [registerProgress, setRegisterProgress] = useState<string | null>(null);
  const [registerError, setRegisterError] = useState<string | null>(null);
  const [registerSuccess, setRegisterSuccess] = useState<string | null>(null);
  const [savedPayoutAddress, setSavedPayoutAddress] = useState<string | null>(null);
  const formInitRef = useRef(false);
  const ownerInitRef = useRef(false);
  const tabRefs = useRef<Record<HubTab, HTMLButtonElement | null>>({
    dag: null,
    agent: null,
    register: null,
  });

  useEffect(() => {
    formInitRef.current = false;
  }, [slug]);

  useEffect(() => {
    document.title = detail
      ? `${detail.project.title} Forks & Agents — ForkPlay`
      : "Forks & Agents — ForkPlay";
  }, [detail]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [projDetail, forkGraph, agentCtx, licenseText] = await Promise.all([
        api.getProject(slug),
        api.getForkGraph(slug),
        api.getAgentContext(slug),
        api.getLicenseText(slug).catch(() => ""),
      ]);
      setDetail(projDetail);
      setGraph(forkGraph);
      setAgentContext(agentCtx);
      setLicenseMd(licenseText);

      if (projDetail.parentFork) {
        setDiffLoading(true);
        setDiffError(null);
        api
          .getForkDiff(slug)
          .then((d) => setForkDiff(d))
          .catch((err) =>
            setDiffError(err instanceof Error ? err.message : "Failed to load fork diff"),
          )
          .finally(() => setDiffLoading(false));
      } else {
        setForkDiff(null);
        setDiffLoading(false);
        setDiffError(null);
      }

      if (!formInitRef.current) {
        formInitRef.current = true;
        const parentMin = projDetail.project.defaultMinUpstreamBps;
        const requestedBps = initialUpstreamBps ? Number.parseInt(initialUpstreamBps, 10) : NaN;
        setForkEngine(projDetail.project.engine);
        setForkLang(projDetail.project.language);
        setUpstreamBps(
          Number.isFinite(requestedBps)
            ? Math.min(5000, Math.max(parentMin, requestedBps))
            : Math.min(5000, Math.max(parentMin, 2000)),
        );
        // Monotonic floor: initialize & clamp child min >= parent.defaultMinUpstreamBps
        setMinChildUpstreamBps(Math.min(5000, parentMin));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load forks hub");
    } finally {
      setLoading(false);
    }
  }, [slug, initialUpstreamBps]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (user?.githubLogin && !ownerInitRef.current) {
      ownerInitRef.current = true;
      setForkOwner((prev) => prev || user.githubLogin!);
    }
  }, [user?.githubLogin]);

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

  const titleById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const n of graph?.nodes ?? []) {
      map[n.id] = n.title;
    }
    return map;
  }, [graph]);

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setError("Clipboard copy failed; select and copy manually.");
    }
  }

  async function handleRefreshDiff() {
    setDiffRefreshing(true);
    setDiffError(null);
    try {
      const updated = await api.refreshForkDiff(slug);
      setForkDiff(updated);
    } catch (err) {
      setDiffError(err instanceof Error ? err.message : "Failed to refresh fork diff");
    } finally {
      setDiffRefreshing(false);
    }
  }

  async function handleRegisterFork(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    setRegisterBusy(true);
    setRegisterProgress(null);
    setRegisterError(null);
    setRegisterSuccess(null);

    try {
      const cleanSlug = forkSlug.trim().toLowerCase();
      const minRequired = detail.project.defaultMinUpstreamBps;
      const clampedUpstream = Math.min(5000, upstreamBps);
      const clampedMinChild = Math.min(5000, Math.max(minRequired, minChildUpstreamBps));

      if (clampedUpstream < minRequired) {
        throw new Error(
          `Upstream share must be at least ${formatBps(minRequired)} (${minRequired} bps).`,
        );
      }

      const manifestCandidate = {
        schemaVersion: "1.0" as const,
        slug: cleanSlug,
        title: forkTitle.trim(),
        engine: forkEngine.trim(),
        language: forkLang.trim(),
        buildFromScratch: false,
        license: detail.project.forkplayJson?.license || "ForkPlay-RS-1.0",
        minUpstreamBps: clampedMinChild,
        upstream: {
          parentSlug: detail.project.slug,
          parentGithub: `${detail.project.githubOwner}/${detail.project.githubRepo}`,
          forkType,
          splitBps: clampedUpstream,
        },
        agentContext: agentContext?.forkplayJson.agentContext ?? {
          entrypoint: "src/main",
          buildCommand: "make build",
          testCommand: "make test",
          architectureNotes: `Fork of ${detail.project.slug}`,
          moddingHooks: [],
        },
      };

      const parsedManifest = ForkPlayManifestSchema.safeParse(manifestCandidate);
      if (!parsedManifest.success) {
        throw new Error(
          `Invalid forkplay.json: ${parsedManifest.error.issues[0]?.message || "schema error"}`,
        );
      }

      let txHash: `0x${string}` | undefined;
      if (registerOnChain && walletAddress && publicClient) {
        if (chainId && chainId !== contracts.chainId) {
          throw new Error(
            `Wallet is on chain ${chainId}; switch to chain ${contracts.chainId} first.`,
          );
        }
        // Validate slug availability, parent visibility, and royalty bounds via API before any on-chain tx
        const sig = await api.createProjectRegistrationSig({
          slug: cleanSlug,
          ...(!savedPayoutAddress ? { payoutAddress: walletAddress } : {}),
          parentSlug: detail.project.slug,
          upstreamBps: clampedUpstream,
          minUpstreamBps: clampedMinChild,
        });
        const onChainId = computeOnChainProjectId(cleanSlug);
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
        if (!node[6]) {
          setRegisterProgress("1/2 Register");
          txHash = await writeContractAsync({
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
          await publicClient.waitForTransactionReceipt({ hash: txHash });
        }
      }

      setRegisterProgress(txHash ? "2/2 Confirm" : dict.common.loading);
      const res = await api.registerFork(slug, {
        slug: cleanSlug,
        title: forkTitle.trim(),
        description: forkDesc.trim(),
        engine: forkEngine.trim(),
        language: forkLang.trim(),
        githubOwner: forkOwner.trim(),
        githubRepo: forkRepo.trim(),
        defaultBranch: "main",
        forkType,
        upstreamBps: clampedUpstream,
        defaultMinUpstreamBps: clampedMinChild,
        forkplayJson: parsedManifest.data,
        ...(txHash ? { txHash } : {}),
      });

      setRegisterSuccess(`Registered fork "${res.project.title}"! Redirecting…`);
      await loadAll();
      router.push(`/projects/${encodeURIComponent(res.project.slug)}`);
    } catch (err) {
      setRegisterError(err instanceof Error ? err.message : "Fork registration failed");
    } finally {
      setRegisterBusy(false);
      setRegisterProgress(null);
    }
  }

  if (loading) {
    return <div className="hw-plate h-96 animate-pulse" />;
  }

  if (!detail) {
    return (
      <div className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-6 text-[#841426]">
        {error || "Project not found"}
      </div>
    );
  }

  const manifestJson =
    agentContext?.forkManifestTemplate ??
    agentContext?.manifestTemplate ??
    agentContext?.forkplayJson;

  return (
    <div className="space-y-6">
      <div className="hw-plate flex flex-wrap items-center justify-between gap-4 p-5">
        <div className="min-w-0">
          <Link
            href={`/projects/${encodeURIComponent(slug)}`}
            className="font-mono text-xs font-bold uppercase text-[#a33000] hover:underline"
          >
            {dict.forks.backToProject.replace("{title}", detail.project.title)}
          </Link>
          <h1 className="mt-1 flex items-center gap-2.5 text-2xl font-bold text-[#181a1d] sm:text-3xl">
            <GitFork className="h-6 w-6 text-[#a33000]" aria-hidden="true" />
            <span>{dict.project.forksAndAgents}</span>
          </h1>
          <p className="mt-1 text-sm text-[#45494f]">
            {dict.forks.hubSubtitle.replace(
              "{min}",
              formatBps(detail.project.defaultMinUpstreamBps),
            )}
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Fork hub views"
          className="flex flex-wrap gap-2"
          onKeyDown={(e) => {
            const order: HubTab[] = ["dag", "agent", "register"];
            const idx = order.indexOf(tab);
            let next: HubTab | null = null;
            if (e.key === "ArrowRight") next = order[(idx + 1) % order.length]!;
            else if (e.key === "ArrowLeft") next = order[(idx - 1 + order.length) % order.length]!;
            else if (e.key === "Home") next = order[0]!;
            else if (e.key === "End") next = order[order.length - 1]!;
            if (next) {
              e.preventDefault();
              setTab(next);
              tabRefs.current[next]?.focus();
            }
          }}
        >
          <button
            ref={(el) => {
              tabRefs.current.dag = el;
            }}
            id={`${tabBaseId}-tab-dag`}
            type="button"
            role="tab"
            aria-selected={tab === "dag"}
            aria-controls={`${tabBaseId}-panel-dag`}
            tabIndex={tab === "dag" ? 0 : -1}
            data-active={tab === "dag" ? "true" : undefined}
            onClick={() => setTab("dag")}
            className={cn(
              "hw-btn-pill inline-flex min-h-10 items-center gap-2 rounded-full px-4 py-2 font-mono text-xs font-bold uppercase",
              tab === "dag" && "border-[#a33000] text-[#a33000]",
            )}
          >
            <GitFork className="h-4 w-4" aria-hidden="true" />
            {dict.forks.forkGraph}
          </button>
          <button
            ref={(el) => {
              tabRefs.current.agent = el;
            }}
            id={`${tabBaseId}-tab-agent`}
            type="button"
            role="tab"
            aria-selected={tab === "agent"}
            aria-controls={`${tabBaseId}-panel-agent`}
            tabIndex={tab === "agent" ? 0 : -1}
            data-active={tab === "agent" ? "true" : undefined}
            onClick={() => setTab("agent")}
            className={cn(
              "hw-btn-pill inline-flex min-h-10 items-center gap-2 rounded-full px-4 py-2 font-mono text-xs font-bold uppercase",
              tab === "agent" && "border-[#a33000] text-[#a33000]",
            )}
          >
            <Bot className="h-4 w-4" aria-hidden="true" />
            {dict.forks.agentPack}
          </button>
          <button
            ref={(el) => {
              tabRefs.current.register = el;
            }}
            id={`${tabBaseId}-tab-register`}
            type="button"
            role="tab"
            aria-selected={tab === "register"}
            aria-controls={`${tabBaseId}-panel-register`}
            tabIndex={tab === "register" ? 0 : -1}
            data-active={tab === "register" ? "true" : undefined}
            onClick={() => setTab("register")}
            className={cn(
              "hw-btn-pill inline-flex min-h-10 items-center gap-2 rounded-full px-4 py-2 font-mono text-xs font-bold uppercase",
              tab === "register" && "border-[#a33000] text-[#a33000]",
            )}
          >
            <PlusCircle className="h-4 w-4" aria-hidden="true" />
            {dict.forks.registerFork}
          </button>
        </div>
      </div>

      {tab === "dag" && graph ? (
        <section
          id={`${tabBaseId}-panel-dag`}
          role="tabpanel"
          aria-labelledby={`${tabBaseId}-tab-dag`}
          className="space-y-4"
        >
          <ForkDagGraph graph={graph} />
          <div className="grid gap-3 sm:grid-cols-3">
            {graph.nodes.map((n) => (
              <div key={n.id} className="hw-plate min-w-0 p-4 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <Link
                    href={`/projects/${encodeURIComponent(n.slug)}`}
                    className="truncate font-bold text-[#181a1d] hover:text-[#a33000]"
                  >
                    {n.title}
                  </Link>
                  <span className="shrink-0 font-mono font-bold text-[#a33000]">
                    {n.depth === 0
                      ? dict.forks.rootBadge
                      : dict.forks.depthBadge.replace("{depth}", String(n.depth))}
                  </span>
                </div>
                <div className="mt-1 truncate font-mono text-[#45494f]">{n.slug}</div>
                {(n.splits ?? n.splitSummary) && (n.splits ?? n.splitSummary)!.length > 0 ? (
                  <div className="mt-2 space-y-1 border-t border-[#c4c4bb] pt-2 font-mono">
                    {(n.splits ?? n.splitSummary)!.map((s, idx) => {
                      const pid = s.recipientProjectId ?? s.projectId;
                      const label =
                        s.recipientTitle ||
                        s.recipientSlug ||
                        (pid ? titleById[pid] : undefined) ||
                        (s.role === "CREATOR" ? n.title : dict.forks.upstreamFallback);
                      return (
                        <div key={idx} className="flex justify-between gap-2">
                          <span className="truncate text-[#2d3138]">{label}</span>
                          <span className="shrink-0 font-bold text-[#0b6b49]">
                            {formatBps(s.bps)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            ))}
          </div>

          {detail.parentFork ? (
            <ForkDiffPanel
              diff={forkDiff}
              loading={diffLoading}
              error={diffError}
              canRefresh={Boolean(
                user && (user.id === detail.project.creatorId || user.isModerator),
              )}
              refreshing={diffRefreshing}
              onRefresh={() => void handleRefreshDiff()}
              locale={locale}
            />
          ) : null}
        </section>
      ) : null}

      {tab === "agent" && agentContext ? (
        <section
          id={`${tabBaseId}-panel-agent`}
          role="tabpanel"
          aria-labelledby={`${tabBaseId}-tab-agent`}
          className="grid gap-6 lg:grid-cols-2"
        >
          <div className="min-w-0 space-y-5">
            <div className="hw-plate p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
                  <Bot className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                  {dict.forks.agentPrompt}
                </h2>
                <button
                  type="button"
                  onClick={() => void copyText("prompt", agentContext.systemPrompt)}
                  className="hw-btn-orange inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
                >
                  {copiedKey === "prompt" ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {copiedKey === "prompt" ? dict.common.copied : dict.forks.copyPrompt}
                </button>
              </div>
              <pre className="mt-3 max-h-64 max-w-full overflow-x-auto whitespace-pre-wrap rounded-xl border border-[#2c3036] bg-[#1c1f24] p-3.5 font-mono text-xs text-[#e8ece9]">
                {agentContext.systemPrompt}
              </pre>
            </div>

            <div className="hw-plate p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
                  <Terminal className="h-4 w-4 text-[#0b6b49]" aria-hidden="true" />
                  {dict.forks.mcpCli}
                </h2>
                <button
                  type="button"
                  onClick={() =>
                    void copyText(
                      "cli",
                      [
                        `npx forkplay context ${slug} --write-manifest`,
                        `npx forkplay bounties --project ${slug} --status OPEN`,
                        `npx forkplay check . --parent ${slug}`,
                        `npx forkplay fork --parent ${slug} --manifest forkplay.json`,
                        `npx @forkplay/mcp`,
                      ].join("\n"),
                    )
                  }
                  className="hw-btn-pill inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
                >
                  {copiedKey === "cli" ? dict.common.copied : dict.forks.copyCli}
                </button>
              </div>
              <pre className="mt-3 max-w-full overflow-x-auto rounded-xl border border-[#2c3036] bg-[#1c1f24] p-3.5 font-mono text-xs text-[#cde6d4]">
                {[
                  `npx forkplay context ${slug} --write-manifest`,
                  `npx forkplay bounties --project ${slug} --status OPEN`,
                  `npx forkplay check . --parent ${slug}`,
                  `npx forkplay fork --parent ${slug} --manifest forkplay.json`,
                  `npx @forkplay/mcp`,
                ].join("\n")}
              </pre>
            </div>

            <div className="hw-plate p-5">
              <h2 className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
                <Trophy className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                {dict.forks.openBountiesSummary}
              </h2>
              {agentContext.openBounties.length === 0 ? (
                <p className="mt-2 text-xs text-[#45494f]">{dict.forks.noOpenBounties}</p>
              ) : (
                <ul className="mt-3 space-y-2">
                  {agentContext.openBounties.map((b) => (
                    <li
                      key={b.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2 text-xs"
                    >
                      <Link
                        href={`/bounties/${encodeURIComponent(b.id)}`}
                        className="min-w-0 truncate font-bold text-[#181a1d] hover:text-[#a33000]"
                      >
                        {b.githubIssueOwner}/{b.githubIssueRepo}#{b.githubIssueNumber} — {b.title}
                      </Link>
                      <span className="shrink-0 font-mono font-bold text-[#0b6b49]">
                        {formatUsdc(b.totalEscrowedUsdc, 2, locale)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="min-w-0 space-y-5">
            <div className="hw-plate p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
                  {dict.forks.manifestTemplate}
                </h2>
                <button
                  type="button"
                  onClick={() => void copyText("manifest", JSON.stringify(manifestJson, null, 2))}
                  className="hw-btn-pill inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
                >
                  {copiedKey === "manifest" ? dict.forks.copiedJson : dict.forks.copyJson}
                </button>
              </div>
              <pre className="mt-3 max-h-72 max-w-full overflow-x-auto rounded-xl border border-[#2c3036] bg-[#1c1f24] p-3.5 font-mono text-xs text-[#ffd400]">
                {JSON.stringify(manifestJson, null, 2)}
              </pre>
            </div>

            <div className="hw-plate p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
                  <FileText className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                  {dict.forks.licenseTerms}
                </h2>
                <button
                  type="button"
                  onClick={() => void copyText("license", licenseMd)}
                  className="hw-btn-pill inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
                >
                  {copiedKey === "license" ? dict.common.copied : dict.forks.copyLicense}
                </button>
              </div>
              <pre className="mt-3 max-h-64 max-w-full overflow-x-auto whitespace-pre-wrap rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-3.5 font-mono text-xs text-[#2d3138]">
                {licenseMd || dict.forks.licenseUnavailable}
              </pre>
            </div>
          </div>
        </section>
      ) : null}

      {tab === "register" ? (
        <section
          id={`${tabBaseId}-panel-register`}
          role="tabpanel"
          aria-labelledby={`${tabBaseId}-tab-register`}
          className="hw-plate p-6"
        >
          <h2 className="text-lg font-bold text-[#181a1d]">
            {dict.forks.registerHeading.replace("{title}", detail.project.title)}
          </h2>
          <p className="mt-1 text-xs text-[#45494f]">
            {dict.forks.registerSubtitle.replace(
              "{min}",
              formatBps(detail.project.defaultMinUpstreamBps),
            )}
          </p>

          {!user ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#c9a32a] bg-[#fff1b8] p-4 text-xs font-medium text-[#5c3d00]">
              <span>{dict.forks.signInToRegister}</span>
              <button
                type="button"
                onClick={openAuthModal}
                className="hw-btn-orange inline-flex min-h-9 items-center rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
              >
                {dict.nav.signIn}
              </button>
            </div>
          ) : null}

          <form onSubmit={handleRegisterFork} className="mt-5 grid gap-4 sm:grid-cols-2">
            {registerError ? (
              <div
                role="alert"
                className="rounded-lg border border-[#d67a8a] bg-[#fde2e6] p-3 text-xs font-medium text-[#841426] sm:col-span-2"
              >
                {registerError}
              </div>
            ) : null}
            {registerSuccess ? (
              <div
                role="status"
                aria-live="polite"
                className="hw-lcd p-3 text-xs font-bold sm:col-span-2"
              >
                {registerSuccess}
              </div>
            ) : null}

            <div>
              <label
                htmlFor="fork-slug"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.forks.forkSlugLabel}
              </label>
              <input
                id="fork-slug"
                required
                pattern={"[a-z0-9\\-]+"}
                value={forkSlug}
                onChange={(e) => setForkSlug(e.target.value)}
                placeholder={`${slug}-mod`}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="fork-title"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.forks.forkTitleLabel}
              </label>
              <input
                id="fork-title"
                required
                value={forkTitle}
                onChange={(e) => setForkTitle(e.target.value)}
                placeholder={`${detail.project.title} Remix`}
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="fork-type"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.forks.forkTypeLabel}
              </label>
              <select
                id="fork-type"
                value={forkType}
                onChange={(e) => setForkType(e.target.value as ForkType)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              >
                <option value="MOD">{dict.forks.mod}</option>
                <option value="PLUGIN">{dict.forks.plugin}</option>
                <option value="TOTAL_CONVERSION">{dict.forks.totalConversion}</option>
                <option value="FORK">{dict.forks.fork}</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="fork-pct"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.forks.upstreamShareLabel.replace(
                  "{min}",
                  formatBps(detail.project.defaultMinUpstreamBps),
                )}
              </label>
              <input
                id="fork-pct"
                type="number"
                required
                min={detail.project.defaultMinUpstreamBps / 100}
                max={50}
                step={0.5}
                value={upstreamBps / 100}
                onChange={(e) => {
                  const pct = Number.parseFloat(e.target.value);
                  setUpstreamBps(
                    Number.isFinite(pct)
                      ? Math.min(5000, Math.max(0, Math.round(pct * 100)))
                      : detail.project.defaultMinUpstreamBps,
                  );
                }}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="fork-gh-owner"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.publish.githubOwner}
              </label>
              <input
                id="fork-gh-owner"
                required
                value={forkOwner}
                onChange={(e) => setForkOwner(e.target.value)}
                placeholder={dict.publish.githubOwnerPlaceholder}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="fork-gh-repo"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.publish.githubRepo}
              </label>
              <input
                id="fork-gh-repo"
                required
                value={forkRepo}
                onChange={(e) => setForkRepo(e.target.value)}
                placeholder={`${slug}-mod`}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="fork-engine"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.publish.engine}
              </label>
              <input
                id="fork-engine"
                required
                value={forkEngine}
                onChange={(e) => setForkEngine(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="fork-lang"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.publish.language}
              </label>
              <input
                id="fork-lang"
                required
                value={forkLang}
                onChange={(e) => setForkLang(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>

            <div>
              <label
                htmlFor="fork-min-child"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.forks.minChildLabel.replace(
                  "{min}",
                  formatBps(detail.project.defaultMinUpstreamBps),
                )}
              </label>
              <input
                id="fork-min-child"
                type="number"
                min={detail.project.defaultMinUpstreamBps / 100}
                max={50}
                step={0.5}
                value={minChildUpstreamBps / 100}
                onChange={(e) => {
                  const pct = Number.parseFloat(e.target.value);
                  const bps = Number.isFinite(pct) ? Math.round(pct * 100) : 0;
                  setMinChildUpstreamBps(
                    Math.min(5000, Math.max(detail.project.defaultMinUpstreamBps, bps)),
                  );
                }}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>

            <div className="flex items-end">
              <label className="flex items-center gap-2 text-xs text-[#2d3138]">
                <input
                  type="checkbox"
                  checked={registerOnChain}
                  onChange={(e) => setRegisterOnChain(e.target.checked)}
                />
                <span>{dict.forks.registerOnChainLabel}</span>
              </label>
            </div>

            <div className="sm:col-span-2">
              <label
                htmlFor="fork-desc"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.publish.description}
              </label>
              <textarea
                id="fork-desc"
                required
                minLength={10}
                rows={3}
                value={forkDesc}
                onChange={(e) => setForkDesc(e.target.value)}
                placeholder={dict.forks.forkDescPlaceholder.replace(
                  "{title}",
                  detail.project.title,
                )}
                className="hw-input w-full px-3 py-2 text-sm"
              />
            </div>

            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={registerBusy || !user}
                className="hw-btn-orange inline-flex min-h-11 items-center gap-2 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
              >
                <GitFork className="h-4 w-4" aria-hidden="true" />
                {registerBusy ? registerProgress || dict.common.loading : dict.forks.registerFork}
              </button>
            </div>
          </form>
        </section>
      ) : null}
    </div>
  );
}

export default function ProjectForksAndAgentsPage() {
  return (
    <Suspense fallback={<div className="hw-plate h-96 animate-pulse" />}>
      <ProjectForksInner />
    </Suspense>
  );
}
