"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Bot,
  Compass,
  GitFork,
  Image as ImageIcon,
  Play,
  PlusCircle,
  RefreshCw,
  Search,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Wand2,
} from "lucide-react";
import type {
  RecommendationResponse,
  SandboxBuildInfo,
  SemanticSearchResponse,
} from "@forkplay/shared";
import {
  api,
  type BountyListItem,
  type CurationListItem,
  type ForkGraphResponse,
  type ProjectDetailResponse,
  type ProjectListItem,
} from "@/lib/api";
import { cn, formatBps, formatPlaytime, formatUsdc, resolveIntlLocale } from "@/lib/utils";
import { playKeyClick } from "@/lib/sfx";
import {
  GameCartridge,
  HardwarePanel,
  LcdReadout,
  RoyaltyMixer,
  type MixerChannel,
} from "@/components/HardwarePrimitives";
import { useT } from "@/components/I18nProvider";
import { PlaySandboxModal } from "@/components/PlaySandboxModal";
import { ProjectCard } from "@/components/ProjectCard";
import { useAuth } from "@/components/Providers";
import { VisualSearchDropzone, type VisualPresetCover } from "@/components/VisualSearchDropzone";

const CATALOG_PAGE_SIZE = 12;

function buildMixerChannelsFromDetail(
  project: ProjectListItem | null,
  detail: ProjectDetailResponse | null,
): MixerChannel[] {
  if (!project) {
    return [{ id: "c1", label: "Creator", role: "Creator", pct: 100, color: "orange" }];
  }

  const recipients = detail?.splitConfig?.recipients ?? detail?.splitRecipients ?? [];
  if (recipients.length > 0) {
    const paletteOrder: Array<"orange" | "yellow" | "coral"> = ["orange", "yellow", "coral"];
    return recipients.slice(0, 4).map((r, idx) => {
      const pct = Math.round(r.bps / 100);
      const label =
        r.recipientTitle ||
        r.recipientName ||
        r.recipientSlug ||
        (r.role === "CREATOR" ? project.title : `Upstream #${idx}`);
      const role =
        r.role === "CREATOR" ? "Creator" : r.depthFromChild === 1 ? "Parent" : "Original";
      return {
        id: `c-${idx}-${r.role}`,
        label,
        role,
        pct,
        color: paletteOrder[idx % paletteOrder.length]!,
      };
    });
  }

  const edge = project.forkEdge ?? project.parentEdge;
  if (edge && edge.upstreamBps > 0) {
    const upPct = Math.round(edge.upstreamBps / 100);
    const selfPct = Math.max(0, 100 - upPct);
    const parentLabel = project.parentEdge?.parentTitle || "Upstream";
    return [
      { id: "c1", label: project.title, role: "Creator", pct: selfPct, color: "orange" },
      {
        id: "c2",
        label: parentLabel,
        role: "Parent",
        pct: upPct,
        color: "yellow",
      },
    ];
  }

  return [
    { id: "c1", label: project.title, role: "Creator (Original)", pct: 100, color: "orange" },
  ];
}

export default function DiscoveryCatalogPage() {
  const { user } = useAuth();
  const { locale, dict } = useT();
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [deckProjects, setDeckProjects] = useState<ProjectListItem[]>([]);
  const [curations, setCurations] = useState<CurationListItem[]>([]);
  const [bounties, setBounties] = useState<BountyListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedSlug, setSelectedSlug] = useState<string>("juniwick-planets");
  const [activeDetail, setActiveDetail] = useState<ProjectDetailResponse | null>(null);
  const [activeForkGraph, setActiveForkGraph] = useState<ForkGraphResponse | null>(null);
  const [activeSandbox, setActiveSandbox] = useState<SandboxBuildInfo | null>(null);
  const [playModalOpen, setPlayModalOpen] = useState(false);
  const [customMixer, setCustomMixer] = useState<MixerChannel[] | null>(null);

  // Recommendations state
  const [recommendations, setRecommendations] = useState<RecommendationResponse | null>(null);
  const [recsLoading, setRecsLoading] = useState(true);
  const [recsMood, setRecsMood] = useState("");
  const [recsFeedbackBusy, setRecsFeedbackBusy] = useState<string | null>(null);

  // Search mode: keyword (default), semantic similarity, or visual screenshot search
  const [searchMode, setSearchMode] = useState<"keyword" | "semantic" | "visual">("keyword");
  const [semanticResult, setSemanticResult] = useState<SemanticSearchResponse | null>(null);
  const [semanticLoading, setSemanticLoading] = useState(false);

  const [query, setQuery] = useState("");
  const [engine, setEngine] = useState("");
  const [language, setLanguage] = useState("");
  const [genre, setGenre] = useState("");
  const [sort, setSort] = useState<"discovery" | "playtime" | "patrons" | "newest">("discovery");
  const [catalogPage, setCatalogPage] = useState(1);

  useEffect(() => {
    document.title = `${dict.deck.catalog} — ForkPlay`;
  }, [dict.deck.catalog]);

  const loadRecommendations = useCallback(
    async (moodOverride?: string) => {
      setRecsLoading(true);
      try {
        const moodVal = moodOverride !== undefined ? moodOverride : recsMood;
        const res = await api.getRecommendations({
          limit: 4,
          ...(moodVal.trim() ? { mood: moodVal.trim() } : {}),
          diversity: 0.5,
          context: "home",
        });
        setRecommendations(res);
      } catch {
        // Non-fatal fallback
      } finally {
        setRecsLoading(false);
      }
    },
    [recsMood],
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadRecommendations();
    }, 120);
    return () => clearTimeout(timer);
  }, [loadRecommendations, user?.id]);

  async function handleRecFeedback(projectSlug: string, eventType: "LIKE" | "DISMISS") {
    setRecsFeedbackBusy(`${projectSlug}:${eventType}`);
    try {
      await api.recordInteraction({
        projectSlug,
        eventType,
        ...(eventType === "DISMISS" ? { active: true } : {}),
      });
      await loadRecommendations();
    } catch {
      // Non-fatal
    } finally {
      setRecsFeedbackBusy(null);
    }
  }

  useEffect(() => {
    let cancelled = false;
    async function loadShowcase() {
      try {
        const [allProjs, curationLists, openBounties] = await Promise.all([
          api.listProjects({ sort: "discovery" }).catch(() => [] as ProjectListItem[]),
          api.listCurations().catch(() => [] as CurationListItem[]),
          api.listBounties({ status: "OPEN" }).catch(() => [] as BountyListItem[]),
        ]);
        if (cancelled) return;
        setDeckProjects(allProjs);
        setCurations(curationLists);
        setBounties(openBounties);
      } catch {
        // Handled by main catalog loader
      }
    }
    void loadShowcase();
    return () => {
      cancelled = true;
    };
  }, []);

  const loadData = useCallback(
    async (signal?: { cancelled: boolean }) => {
      if (searchMode === "visual") {
        setLoading(false);
        setSemanticLoading(false);
        return;
      }

      if (searchMode === "semantic" && query.trim().length === 0) {
        setSemanticResult(null);
        setLoading(false);
        setSemanticLoading(false);
        return;
      }

      if (searchMode === "semantic" && query.trim().length > 0) {
        setSemanticLoading(true);
        setError(null);
        try {
          const sem = await api.semanticSearch({
            q: query.trim(),
            limit: 12,
            ...(engine.trim() ? { engine: engine.trim() } : {}),
            ...(language.trim() ? { language: language.trim() } : {}),
            ...(genre.trim() ? { genre: genre.trim() } : {}),
          });
          if (signal?.cancelled) return;
          setSemanticResult(sem);
        } catch (err) {
          if (signal?.cancelled) return;
          setError(err instanceof Error ? err.message : "Semantic search failed");
        } finally {
          if (!signal?.cancelled) {
            setSemanticLoading(false);
            setLoading(false);
          }
        }
        return;
      }

      setSemanticResult(null);
      setLoading(true);
      setError(null);
      try {
        const projList = await api.listProjects({
          ...(query.trim() ? { q: query.trim() } : {}),
          ...(engine.trim() ? { engine: engine.trim() } : {}),
          ...(language.trim() ? { language: language.trim() } : {}),
          ...(genre.trim() ? { genre: genre.trim() } : {}),
          sort,
        });
        if (signal?.cancelled) return;
        setProjects(projList);
        setCatalogPage(1);
      } catch (err) {
        if (signal?.cancelled) return;
        setError(err instanceof Error ? err.message : "Failed to load catalog");
      } finally {
        if (!signal?.cancelled) {
          setLoading(false);
        }
      }
    },
    [query, engine, language, genre, sort, searchMode],
  );

  useEffect(() => {
    const signal = { cancelled: false };
    const timer = setTimeout(() => {
      void loadData(signal);
    }, 150);
    return () => {
      signal.cancelled = true;
      clearTimeout(timer);
    };
  }, [loadData]);

  const bayCartridges = useMemo(() => {
    const source = deckProjects.length > 0 ? deckProjects : projects;
    const preferredOrder = ["juniwick-planets", "eyes-of-a-squirrel", "whale-slam", "coral-drift"];
    const ordered: ProjectListItem[] = [];
    for (const slug of preferredOrder) {
      const match = source.find((p) => p.slug === slug);
      if (match) ordered.push(match);
    }
    for (const p of source) {
      if (ordered.length >= 4) break;
      if (!ordered.some((o) => o.id === p.id)) ordered.push(p);
    }
    return ordered.slice(0, 4);
  }, [deckProjects, projects]);

  const activeCartridge = useMemo(() => {
    const pool = deckProjects.length > 0 ? deckProjects : projects;
    return pool.find((p) => p.slug === selectedSlug) ?? bayCartridges[0] ?? pool[0] ?? null;
  }, [deckProjects, projects, selectedSlug, bayCartridges]);

  // Fetch real split, fork-graph, and sandbox metadata whenever active cartridge changes
  useEffect(() => {
    const slugToLoad = activeCartridge?.slug;
    if (!slugToLoad) {
      setActiveDetail(null);
      setActiveForkGraph(null);
      setActiveSandbox(null);
      return;
    }

    let cancelled = false;
    async function loadActiveMeta() {
      const [detailRes, graphRes, sandboxRes] = await Promise.all([
        api.getProject(slugToLoad!).catch(() => null),
        api.getForkGraph(slugToLoad!).catch(() => null),
        api.getSandbox(slugToLoad!).catch(() => null),
      ]);
      if (cancelled) return;
      setActiveDetail(detailRes);
      setActiveForkGraph(graphRes);
      setActiveSandbox(sandboxRes?.sandbox ?? null);
    }
    void loadActiveMeta();
    return () => {
      cancelled = true;
    };
  }, [activeCartridge?.slug]);

  const baseChannels = useMemo(
    () => buildMixerChannelsFromDetail(activeCartridge, activeDetail),
    [activeCartridge, activeDetail],
  );
  const mixerChannels = customMixer ?? baseChannels;

  function handleSelectCartridge(slug: string) {
    setSelectedSlug(slug);
    setCustomMixer(null);
  }

  function handleChangeFader(changedIdx: number, nextValue: number) {
    if (mixerChannels.length <= 1) return;
    const clamped = Math.max(0, Math.min(100, Math.round(nextValue)));
    const current = [...mixerChannels];
    const remainingTarget = 100 - clamped;
    const otherIndices = current.map((_, i) => i).filter((i) => i !== changedIdx);
    const otherSum = otherIndices.reduce((acc, i) => acc + current[i]!.pct, 0);

    const updated = current.map((ch) => ({ ...ch }));
    updated[changedIdx]!.pct = clamped;

    if (otherSum <= 0) {
      const share = Math.floor(remainingTarget / otherIndices.length);
      let rem = remainingTarget - share * otherIndices.length;
      for (const i of otherIndices) {
        updated[i]!.pct = share + (rem > 0 ? 1 : 0);
        if (rem > 0) rem -= 1;
      }
    } else {
      let distributed = 0;
      otherIndices.forEach((i, pos) => {
        if (pos === otherIndices.length - 1) {
          updated[i]!.pct = Math.max(0, remainingTarget - distributed);
        } else {
          const val = Math.round((current[i]!.pct / otherSum) * remainingTarget);
          updated[i]!.pct = val;
          distributed += val;
        }
      });
    }

    setCustomMixer(updated);
  }

  const totalOpenBountyUsdc = useMemo(
    () =>
      bounties.reduce((sum, b) => sum + (Number.parseFloat(b.totalEscrowedUsdc || "0") || 0), 0),
    [bounties],
  );

  const hiddenGems = useMemo(() => {
    const featured = curations.flatMap((c) =>
      c.entries.map((e) => ({
        listTitle: c.title,
        listSlug: c.slug,
        curatorName: c.curator?.displayName ?? "Curator",
        entry: e,
      })),
    );
    return featured.slice(0, 3);
  }, [curations]);

  const sortedForkNodes = useMemo(() => {
    if (!activeForkGraph?.nodes) return [];
    return [...activeForkGraph.nodes].sort((a, b) => a.depth - b.depth);
  }, [activeForkGraph]);

  const edgeByTarget = useMemo(() => {
    const map = new Map<string, { upstreamBps: number }>();
    for (const e of activeForkGraph?.edges ?? []) {
      map.set(e.target, { upstreamBps: e.upstreamBps });
    }
    return map;
  }, [activeForkGraph]);

  const simulatedForkBps = useMemo(() => {
    if (!activeCartridge) return 1500;
    if (mixerChannels.length <= 1) return activeCartridge.defaultMinUpstreamBps;
    const creatorShare = mixerChannels[0]?.pct ?? 85;
    const upstreamShareBps = Math.max(
      activeCartridge.defaultMinUpstreamBps,
      Math.min(5000, (100 - Math.round(creatorShare)) * 100),
    );
    return upstreamShareBps;
  }, [activeCartridge, mixerChannels]);

  const visualPresets = useMemo<VisualPresetCover[]>(() => {
    const pool = deckProjects.length > 0 ? deckProjects : projects;
    const withCover = pool.filter((p) => Boolean(p.coverMediaUrl?.trim()));
    return withCover.slice(0, 4).map((p) => ({
      slug: p.slug,
      label: p.title.split(/\s+/)[0] || p.slug,
      url: p.coverMediaUrl!,
    }));
  }, [deckProjects, projects]);

  const totalCatalogPages = Math.max(1, Math.ceil(projects.length / CATALOG_PAGE_SIZE));
  const safeCatalogPage = Math.min(catalogPage, totalCatalogPages);
  const paginatedProjects = useMemo(() => {
    const start = (safeCatalogPage - 1) * CATALOG_PAGE_SIZE;
    return projects.slice(start, start + CATALOG_PAGE_SIZE);
  }, [projects, safeCatalogPage]);

  function handleSearchSubmit(e: React.FormEvent) {
    e.preventDefault();
    void loadData();
  }

  return (
    <div className="space-y-6">
      {/* =====================================================================
          HERO: 5-SECOND CLARITY & VALUE PROPOSITION (Single H1)
         ===================================================================== */}
      <section aria-label={dict.hero.badge} className="hw-plate px-5 py-5 sm:px-6">
        <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
          <div className="min-w-0 max-w-3xl space-y-1.5">
            <div className="font-mono text-[11px] font-bold uppercase tracking-[0.14em] text-[#a33000]">
              {dict.hero.badge}
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-[#181a1d] sm:text-3xl">
              {dict.hero.headline}
            </h1>
            <p className="text-sm text-[#45494f]">{dict.hero.subheadline}</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2.5">
            <a
              href="#catalog"
              onClick={playKeyClick}
              className="hw-btn-orange inline-flex min-h-11 items-center gap-2 rounded-lg px-4 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
            >
              <Compass className="h-4 w-4" aria-hidden="true" />
              {dict.hero.ctaPlay}
            </a>
            <Link
              href="/publish"
              onClick={playKeyClick}
              className="hw-btn-dark inline-flex min-h-11 items-center gap-2 rounded-lg px-4 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
            >
              <PlusCircle className="h-4 w-4 text-[#ffd400]" aria-hidden="true" />
              {dict.hero.ctaPublish}
            </Link>
          </div>
        </div>
      </section>

      {/* =====================================================================
          ROW 1: CARTRIDGE DECK (8 cols) + FORK SPLIT SIMULATOR (4 cols)
         ===================================================================== */}
      <section
        aria-label={`${dict.deck.cartridgeDeck} & ${dict.deck.forkSplitSimulator}`}
        className="grid gap-5 lg:grid-cols-12"
      >
        <div className="min-w-0 lg:col-span-8">
          <HardwarePanel
            rivets
            header={dict.deck.cartridgeDeck}
            headingAs="h2"
            rightSlot={
              activeCartridge ? (
                <span className="truncate font-mono text-[10px] font-bold uppercase text-[#a33000]">
                  {activeCartridge.title}
                </span>
              ) : null
            }
            className="flex h-full flex-col justify-between gap-4"
          >
            {/* Molded ABS Cartridge Bay */}
            <div className="hw-cartridge-bay p-3 sm:p-4">
              {loading && bayCartridges.length === 0 ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {[1, 2, 3].map((n) => (
                    <div key={n} className="aspect-square animate-pulse rounded-xl bg-[#2c3036]" />
                  ))}
                </div>
              ) : bayCartridges.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[#545a63] bg-[#181a1d] p-8 text-center">
                  <p className="font-mono text-xs text-[#cfd4dc]">{dict.notFound.lcdLabel}</p>
                  <Link
                    href="/publish"
                    className="hw-btn-orange inline-flex items-center gap-1.5 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
                  >
                    <PlusCircle className="h-4 w-4" aria-hidden="true" />
                    {dict.hero.ctaPublish}
                  </Link>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
                  {bayCartridges.map((cart) => (
                    <GameCartridge
                      key={cart.id}
                      slug={cart.slug}
                      title={cart.title}
                      engine={cart.engine}
                      language={cart.language}
                      coverMediaUrl={cart.coverMediaUrl}
                      active={activeCartridge?.slug === cart.slug}
                      badgeText={
                        cart.forkEdge?.upstreamBps
                          ? `${Math.round(cart.forkEdge.upstreamBps / 100)}% UP`
                          : dict.forks.original
                      }
                      onClick={() => handleSelectCartridge(cart.slug)}
                    />
                  ))}
                </div>
              )}
            </div>

            {/* Recessed Pale-Mint LCD Telemetry */}
            <div className="grid gap-3 sm:grid-cols-12">
              <LcdReadout
                label={dict.creator.playtime}
                value={formatPlaytime(
                  activeCartridge?.verifiedPlaytimeSeconds ??
                    projects.reduce((acc, p) => acc + p.verifiedPlaytimeSeconds, 0),
                  locale,
                )}
                sublabel={
                  activeCartridge
                    ? `D1 ${Math.round(activeCartridge.retentionD1 * 100)}%`
                    : undefined
                }
                className="sm:col-span-5"
              />
              <LcdReadout
                label={dict.bounties.title}
                value={`${totalOpenBountyUsdc.toLocaleString(resolveIntlLocale(locale), { maximumFractionDigits: 0 })} USDC`}
                sublabel={bounties.length > 0 ? dict.status.active : dict.status.open}
                ledColor={bounties.length > 0 ? "green" : "yellow"}
                className="sm:col-span-7"
              />
            </div>

            {/* Tactile Action Keys + Engraved Spec Plate */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-2.5">
                {activeCartridge ? (
                  <>
                    {activeSandbox ? (
                      <button
                        type="button"
                        onClick={() => {
                          playKeyClick();
                          setPlayModalOpen(true);
                        }}
                        className="hw-btn-orange inline-flex min-h-11 items-center gap-2 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
                      >
                        <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                        {dict.deck.playNow}
                      </button>
                    ) : null}
                    <Link
                      href={`/projects/${encodeURIComponent(activeCartridge.slug)}/forks`}
                      onClick={playKeyClick}
                      className={cn(
                        "inline-flex min-h-11 items-center gap-2 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider",
                        activeSandbox ? "hw-btn-yellow" : "hw-btn-orange",
                      )}
                    >
                      <Bot className="h-4 w-4" aria-hidden="true" />
                      {dict.deck.fork}
                    </Link>
                    <Link
                      href={`/projects/${encodeURIComponent(activeCartridge.slug)}`}
                      onClick={playKeyClick}
                      className="hw-btn-dark inline-flex min-h-11 items-center gap-2 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
                    >
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                      {dict.deck.open}
                    </Link>
                  </>
                ) : (
                  <Link
                    href="/publish"
                    onClick={playKeyClick}
                    className="hw-btn-orange inline-flex min-h-11 items-center gap-2 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
                  >
                    <PlusCircle className="h-4 w-4" aria-hidden="true" />
                    {dict.hero.ctaPublish}
                  </Link>
                )}
              </div>

              <dl className="grid grid-cols-3 gap-x-5 gap-y-0.5 font-mono text-[11px] text-[#3a3e44]">
                <div>
                  <dt className="text-[9px] uppercase text-[#4e5258]">{dict.project.branch}</dt>
                  <dd className="font-bold text-[#181a1d]">
                    {activeCartridge?.defaultBranch || "main"}
                  </dd>
                </div>
                <div>
                  <dt className="text-[9px] uppercase text-[#4e5258]">{dict.creator.patrons}</dt>
                  <dd className="font-bold tabular-nums text-[#181a1d]">
                    {activeCartridge?.activePatronsCount ?? 0}
                  </dd>
                </div>
                <div>
                  <dt className="text-[9px] uppercase text-[#4e5258]">{dict.creator.raised}</dt>
                  <dd className="font-bold tabular-nums text-[#0b6b49]">
                    {formatUsdc(activeCartridge?.totalRaisedUsdc ?? "0", 0, locale)}
                  </dd>
                </div>
              </dl>
            </div>
          </HardwarePanel>
        </div>

        <div className="min-w-0 lg:col-span-4">
          <RoyaltyMixer
            title={dict.deck.forkSplitSimulator}
            subtitle={
              activeCartridge && mixerChannels.length > 1
                ? `${activeCartridge.title}`
                : activeCartridge
                  ? `${activeCartridge.title} · 100%`
                  : undefined
            }
            statusLabel={mixerChannels.length > 1 ? dict.project.revenueSplit : "100%"}
            channels={mixerChannels}
            onChangeChannel={mixerChannels.length > 1 ? handleChangeFader : undefined}
            onReset={() => setCustomMixer(null)}
            isModified={customMixer !== null}
            sampleAmount={100}
            footerNote={
              activeCartridge
                ? `${dict.deck.fork}: min ${formatBps(activeCartridge.defaultMinUpstreamBps)}`
                : undefined
            }
            actionSlot={
              activeCartridge ? (
                <Link
                  href={`/projects/${encodeURIComponent(activeCartridge.slug)}/forks?tab=register&upstreamBps=${simulatedForkBps}`}
                  onClick={playKeyClick}
                  className="hw-btn-pill inline-flex min-h-9 w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 font-mono text-[11px] font-bold uppercase"
                >
                  <span>{dict.forks.registerFork}</span>
                  <ArrowRight className="h-3.5 w-3.5 text-[#a33000]" aria-hidden="true" />
                </Link>
              ) : null
            }
          />
        </div>
      </section>

      {/* =====================================================================
          ROW 2: BOUNTY BOARD (5 cols) + FORK TREE & CURATED PICKS (7 cols)
         ===================================================================== */}
      <section className="grid gap-5 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-5">
          <HardwarePanel
            rivets
            header={dict.deck.bountyBoard}
            headingAs="h2"
            rightSlot={
              <Link
                href="/bounties"
                onClick={playKeyClick}
                className="inline-flex min-h-6 items-center font-mono text-[10px] font-bold uppercase text-[#a33000] hover:underline"
              >
                {dict.common.all} →
              </Link>
            }
            className="flex h-full flex-col justify-between"
          >
            {bounties.length === 0 ? (
              <div className="hw-well p-4 font-mono text-xs text-[#45494f]">—</div>
            ) : (
              <ul className="divide-y divide-[#c9c9c0] px-1">
                {bounties.slice(0, 4).map((bounty) => (
                  <li key={bounty.id} className="py-2.5 first:pt-0 last:pb-0">
                    <Link
                      href={`/bounties/${encodeURIComponent(bounty.id)}`}
                      onClick={playKeyClick}
                      className="group flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm font-bold text-[#181a1d] group-hover:text-[#a33000]">
                          {bounty.title}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[#4e5258]">
                          {bounty.githubIssueOwner}/{bounty.githubIssueRepo}#
                          {bounty.githubIssueNumber}
                        </div>
                      </div>
                      <span className="shrink-0 font-mono text-xs font-bold tabular-nums text-[#0b6b49]">
                        {formatUsdc(bounty.totalEscrowedUsdc, 0, locale)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#c9c9c0] pt-3">
              <span className="font-mono text-[10px] uppercase text-[#4e5258]">
                {bounties.length} {dict.bounties.open}
              </span>
              <Link
                href="/bounties"
                onClick={playKeyClick}
                className="hw-btn-pill inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
              >
                {dict.bounties.allBounties} →
              </Link>
            </div>
          </HardwarePanel>
        </div>

        <div className="grid min-w-0 gap-5 sm:grid-cols-2 lg:col-span-7">
          <HardwarePanel
            rivets
            header={dict.deck.forkTree}
            headingAs="h2"
            rightSlot={
              activeCartridge ? (
                <Link
                  href={`/projects/${encodeURIComponent(activeCartridge.slug)}/forks`}
                  onClick={playKeyClick}
                  className="inline-flex min-h-6 items-center font-mono text-[10px] font-bold uppercase text-[#a33000] hover:underline"
                >
                  {dict.deck.explore} →
                </Link>
              ) : null
            }
          >
            <div className="hw-well max-h-72 overflow-y-auto p-3.5">
              {!activeCartridge ? (
                <p className="font-mono text-xs text-[#45494f]">—</p>
              ) : sortedForkNodes.length === 0 ? (
                <p className="font-mono text-xs text-[#45494f]">{dict.common.loading}</p>
              ) : (
                <div className="flex flex-col gap-2 font-mono text-[11px]">
                  {sortedForkNodes.slice(0, 8).map((node) => {
                    const isFocus = node.slug === activeCartridge.slug;
                    const edge = edgeByTarget.get(node.id);
                    return (
                      <div
                        key={node.id}
                        style={{ marginLeft: `${Math.min(node.depth, 3) * 14}px` }}
                        className={
                          node.depth > 0 ? "border-l-2 border-[#a8a89f] pl-2.5" : undefined
                        }
                      >
                        <Link
                          href={`/projects/${encodeURIComponent(node.slug)}`}
                          onClick={playKeyClick}
                          className={
                            isFocus
                              ? "flex items-center justify-between gap-2 rounded-lg border border-[#c93b00] bg-[#fff5ef] px-3 py-2 transition hover:-translate-y-0.5 hover:bg-[#ffebe0]"
                              : "flex items-center justify-between gap-2 rounded-lg border border-[#b0b0a6] bg-[#f4f4f0] px-3 py-2 transition hover:-translate-y-0.5 hover:border-[#c93b00]"
                          }
                        >
                          <span className="flex min-w-0 items-center gap-2 font-bold text-[#181a1d]">
                            <span
                              className={
                                isFocus
                                  ? "hw-led-active h-2.5 w-2.5 shrink-0 rounded-full bg-[#ff5500]"
                                  : node.depth === 0
                                    ? "h-2.5 w-2.5 shrink-0 rounded-full bg-[#e05b1b]"
                                    : "h-2.5 w-2.5 shrink-0 rounded-full bg-[#ffd400]"
                              }
                            />
                            <span className="truncate uppercase">{node.title}</span>
                          </span>
                          <span className="shrink-0 font-bold text-[#45494f]">
                            {node.depth === 0
                              ? dict.forks.original
                              : edge
                                ? `${formatBps(edge.upstreamBps)}`
                                : `D${node.depth}`}
                          </span>
                        </Link>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </HardwarePanel>

          <HardwarePanel
            rivets
            header={dict.deck.curatedPicks}
            headingAs="h2"
            rightSlot={
              <Link
                href="/curations"
                onClick={playKeyClick}
                className="inline-flex min-h-6 items-center font-mono text-[10px] font-bold uppercase text-[#a33000] hover:underline"
              >
                {dict.common.all} →
              </Link>
            }
          >
            {hiddenGems.length === 0 ? (
              <div className="hw-well p-4 font-mono text-xs text-[#45494f]">—</div>
            ) : (
              <div className="space-y-2.5">
                {hiddenGems.map(({ listTitle, curatorName, entry }) => (
                  <div
                    key={entry.id}
                    className="rounded-xl border border-[#c2c2b8] bg-[#f5f5f1] p-3"
                  >
                    <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                      <span className="inline-flex min-w-0 items-center gap-1 truncate font-bold uppercase text-[#8c2b00]">
                        <Sparkles className="h-3 w-3 shrink-0 text-[#a33000]" aria-hidden="true" />
                        <span className="truncate">{listTitle}</span>
                      </span>
                      <span className="shrink-0 rounded bg-[#d4e8da] px-1.5 py-0.5 font-bold text-[#114429]">
                        {formatUsdc(entry.stakeAmountUsdc, 0, locale)}
                      </span>
                    </div>
                    <h3 className="mt-1.5 truncate text-sm font-bold text-[#181a1d]">
                      {entry.project ? (
                        <Link
                          href={`/projects/${encodeURIComponent(entry.project.slug)}`}
                          onClick={playKeyClick}
                          className="hover:text-[#a33000]"
                        >
                          {entry.project.title}
                        </Link>
                      ) : (
                        dict.curations.title
                      )}
                    </h3>
                    {entry.note ? (
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-[#45494f]">{entry.note}</p>
                    ) : null}
                    <div className="mt-2 flex items-center justify-between border-t border-[#d8d8cf] pt-1.5 font-mono text-[10px] text-[#45494f]">
                      <span className="truncate">{curatorName}</span>
                      <span className="shrink-0 font-bold text-[#0b6b49]">
                        {(entry.curatorSplitBps / 100).toFixed(1)}% {dict.curations.referral}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </HardwarePanel>
        </div>
      </section>

      {/* =====================================================================
          ROW 2.5: FOR YOU (Hybrid 4-Channel + MMR Recommendations)
         ===================================================================== */}
      <section aria-labelledby="recommended-heading">
        <HardwarePanel
          rivets
          header={dict.deck.forYou}
          rightSlot={
            <button
              type="button"
              onClick={() => {
                playKeyClick();
                void loadRecommendations();
              }}
              className="hw-btn-pill inline-flex min-h-7 items-center gap-1 rounded-md px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              {dict.common.refresh}
            </button>
          }
        >
          <div className="mb-4 flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
            <div className="min-w-0">
              <h2
                id="recommended-heading"
                className="flex items-center gap-2 text-lg font-bold tracking-tight text-[#181a1d]"
              >
                <Sparkles className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                <span>{dict.deck.forYou}</span>
              </h2>
              {recommendations?.profileSummary?.topConcepts?.length ? (
                <p className="text-xs text-[#45494f]">
                  {recommendations.profileSummary.topConcepts.slice(0, 3).join(" · ")}
                </p>
              ) : null}
            </div>

            <div className="flex w-full shrink-0 items-center gap-2 sm:w-64">
              <label htmlFor="recs-mood-input" className="visually-hidden">
                {dict.search.semanticPlaceholder}
              </label>
              <input
                id="recs-mood-input"
                name="mood"
                type="text"
                value={recsMood}
                onChange={(e) => setRecsMood(e.target.value)}
                placeholder={dict.search.semanticPlaceholder}
                className="hw-input min-h-9 w-full px-3 text-xs"
              />
            </div>
          </div>

          {recsLoading && !recommendations ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="hw-well h-48 animate-pulse" />
              ))}
            </div>
          ) : !recommendations || recommendations.items.length === 0 ? (
            <div className="hw-well p-4 font-mono text-xs text-[#45494f]">—</div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {recommendations.items.map((item) => {
                const liked = Boolean(item.userSignals?.liked);
                const busyLike = recsFeedbackBusy === `${item.project.slug}:LIKE`;
                const busyDismiss = recsFeedbackBusy === `${item.project.slug}:DISMISS`;
                return (
                  <article
                    key={item.project.id}
                    className="flex min-w-0 flex-col justify-between rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.9)]"
                  >
                    <div className="min-w-0 space-y-2">
                      <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                        <span className="truncate font-bold uppercase text-[#4e5258]">
                          {item.project.engine} · {item.project.language}
                        </span>
                        <span className="shrink-0 rounded bg-[#25282c] px-1.5 py-0.5 font-bold text-[#ffd400]">
                          {(item.score * 100).toFixed(0)}%
                        </span>
                      </div>

                      <h3 className="truncate text-base font-bold text-[#181a1d]">
                        <Link
                          href={`/projects/${encodeURIComponent(item.project.slug)}`}
                          onClick={playKeyClick}
                          className="hover:text-[#a33000]"
                        >
                          {item.project.title}
                        </Link>
                      </h3>

                      <p className="line-clamp-2 text-xs text-[#45494f]">
                        {item.project.description}
                      </p>

                      {item.reasons.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {item.reasons.slice(0, 2).map((reason) => (
                            <span
                              key={`${reason.code}-${reason.label}`}
                              className="rounded border border-[#df9470] bg-[#fff3ec] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#8c2b00]"
                            >
                              {reason.label}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {item.matchedConcepts.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {item.matchedConcepts.slice(0, 3).map((concept) => (
                            <span
                              key={concept}
                              className="rounded border border-[#c4c4bb] bg-[#ecece6] px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase text-[#3a3e44]"
                            >
                              {concept}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-2 border-t border-[#d8d8cf] pt-2.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busyLike || busyDismiss}
                          onClick={() => {
                            playKeyClick();
                            void handleRecFeedback(item.project.slug, "LIKE");
                          }}
                          aria-pressed={liked}
                          aria-label={liked ? "Liked" : "Like"}
                          className={cn(
                            "inline-flex min-h-8 items-center gap-1 rounded-md px-2.5 py-1 font-mono text-[10px] font-bold uppercase",
                            liked
                              ? "border border-[#78a68a] bg-[#d4e8da] text-[#114429]"
                              : "hw-btn-pill",
                          )}
                        >
                          <ThumbsUp className="h-3 w-3" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          disabled={busyLike || busyDismiss}
                          onClick={() => {
                            playKeyClick();
                            void handleRecFeedback(item.project.slug, "DISMISS");
                          }}
                          aria-label="Dismiss"
                          className="hw-btn-pill inline-flex min-h-8 items-center gap-1 rounded-md px-2.5 py-1 font-mono text-[10px] font-bold uppercase text-[#45494f]"
                        >
                          <ThumbsDown className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>

                      <Link
                        href={`/projects/${encodeURIComponent(item.project.slug)}`}
                        onClick={playKeyClick}
                        className="hw-btn-dark inline-flex min-h-8 items-center rounded-md px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
                      >
                        {dict.deck.open}
                      </Link>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </HardwarePanel>
      </section>

      {/* =====================================================================
          ROW 3: CATALOG & FILTER BAR (H2 so page has strictly 1 H1)
         ===================================================================== */}
      <section id="catalog" aria-labelledby="catalog-heading" className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2
              id="catalog-heading"
              className="flex items-center gap-2.5 text-2xl font-bold tracking-tight text-[#181a1d]"
            >
              <GitFork className="h-5 w-5 text-[#a33000]" aria-hidden="true" />
              <span>{dict.deck.catalog}</span>
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 rounded-full border border-[#bdbdb4] bg-[#e5e5de] p-1">
              <button
                type="button"
                aria-pressed={searchMode === "keyword"}
                data-active={searchMode === "keyword" ? "true" : undefined}
                onClick={() => {
                  playKeyClick();
                  setSearchMode("keyword");
                }}
                className="hw-btn-pill min-h-7 rounded-full px-3 py-1 font-mono text-[10px] font-bold uppercase"
              >
                {dict.search.keyword}
              </button>
              <button
                type="button"
                aria-pressed={searchMode === "semantic"}
                data-active={searchMode === "semantic" ? "true" : undefined}
                onClick={() => {
                  playKeyClick();
                  setSearchMode("semantic");
                }}
                className="hw-btn-pill inline-flex min-h-7 items-center gap-1 rounded-full px-3 py-1 font-mono text-[10px] font-bold uppercase"
              >
                <Wand2 className="h-3 w-3" aria-hidden="true" />
                {dict.search.semantic}
              </button>
              <button
                type="button"
                aria-pressed={searchMode === "visual"}
                data-active={searchMode === "visual" ? "true" : undefined}
                onClick={() => {
                  playKeyClick();
                  setSearchMode("visual");
                }}
                className="hw-btn-pill inline-flex min-h-7 items-center gap-1 rounded-full px-3 py-1 font-mono text-[10px] font-bold uppercase"
              >
                <ImageIcon className="h-3 w-3" aria-hidden="true" />
                {dict.search.visual}
              </button>
            </div>
            <span className="font-mono text-xs font-bold uppercase text-[#4e5258]">
              {searchMode === "visual"
                ? dict.search.visual
                : searchMode === "semantic"
                  ? `${semanticResult?.results.length ?? 0}`
                  : `${projects.length} ${dict.hero.statsProjects}`}
            </span>
          </div>
        </div>

        {searchMode === "visual" ? (
          <VisualSearchDropzone limit={6} presetCovers={visualPresets} />
        ) : (
          <>
            <search>
              <form onSubmit={handleSearchSubmit} className="hw-plate space-y-3 p-4">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
                  <div className="sm:col-span-2">
                    <label
                      htmlFor="catalog-q"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#4e5258]"
                    >
                      {searchMode === "semantic" ? dict.search.semantic : dict.search.keyword}
                    </label>
                    <div className="relative">
                      <Search
                        className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#4e5258]"
                        aria-hidden="true"
                      />
                      <input
                        id="catalog-q"
                        name="q"
                        type="search"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={
                          searchMode === "semantic"
                            ? dict.search.semanticPlaceholder
                            : dict.search.placeholder
                        }
                        autoCorrect="off"
                        spellCheck={false}
                        className="hw-input min-h-10 w-full pl-9 pr-3 text-sm"
                      />
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="catalog-engine"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#4e5258]"
                    >
                      {dict.search.engine}
                    </label>
                    <input
                      id="catalog-engine"
                      name="engine"
                      type="text"
                      value={engine}
                      onChange={(e) => setEngine(e.target.value)}
                      placeholder={dict.common.all}
                      className="hw-input min-h-10 w-full px-3 text-sm"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="catalog-language"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#4e5258]"
                    >
                      {dict.search.language}
                    </label>
                    <input
                      id="catalog-language"
                      name="language"
                      type="text"
                      value={language}
                      onChange={(e) => setLanguage(e.target.value)}
                      placeholder={dict.common.all}
                      className="hw-input min-h-10 w-full px-3 text-sm"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="catalog-genre"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#4e5258]"
                    >
                      {dict.search.genre}
                    </label>
                    <input
                      id="catalog-genre"
                      name="genre"
                      type="text"
                      value={genre}
                      onChange={(e) => setGenre(e.target.value)}
                      placeholder={dict.common.all}
                      className="hw-input min-h-10 w-full px-3 text-sm"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="catalog-sort"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#4e5258]"
                    >
                      {dict.search.sort}
                    </label>
                    <select
                      id="catalog-sort"
                      name="sort"
                      value={sort}
                      disabled={searchMode === "semantic"}
                      onChange={(e) =>
                        setSort(e.target.value as "discovery" | "playtime" | "patrons" | "newest")
                      }
                      className="hw-input min-h-10 w-full px-3 text-sm disabled:opacity-60"
                    >
                      <option value="discovery">Top</option>
                      <option value="playtime">{dict.creator.playtime}</option>
                      <option value="patrons">{dict.creator.patrons}</option>
                      <option value="newest">Newest</option>
                    </select>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 border-t border-[#d8d8cf] pt-2.5">
                  {dict.search.presets.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        setSearchMode("semantic");
                        setQuery(preset);
                      }}
                      className="hw-btn-pill min-h-7 rounded-full px-2.5 py-1 font-mono text-[10px] font-semibold"
                    >
                      “{preset}”
                    </button>
                  ))}
                </div>
              </form>
            </search>

            {error ? (
              <div
                role="alert"
                className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-4 text-sm font-medium text-[#841426]"
              >
                {error}
              </div>
            ) : null}

            {searchMode === "semantic" && query.trim().length === 0 ? (
              <div className="hw-plate space-y-2 p-8 text-center">
                <p className="text-sm font-medium text-[#45494f]">
                  {dict.search.enterSemanticPrompt}
                </p>
              </div>
            ) : searchMode === "semantic" && query.trim().length > 0 ? (
              semanticLoading ? (
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {[1, 2, 3].map((i) => (
                    <div key={i} className="hw-plate h-64 animate-pulse" />
                  ))}
                </div>
              ) : !semanticResult || semanticResult.results.length === 0 ? (
                <div className="hw-plate space-y-3 p-8 text-center">
                  <p className="text-sm font-medium text-[#45494f]">
                    {dict.search.noVisualResults}
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {semanticResult.expandedConcepts.length > 0 ? (
                    <div className="hw-lcd flex flex-wrap items-center gap-1.5 px-4 py-2.5 font-mono text-xs">
                      {semanticResult.expandedConcepts.slice(0, 6).map((c) => (
                        <span
                          key={c}
                          className="rounded border border-[#78a68a] bg-[#e7f3eb] px-2 py-0.5 text-[10px] font-bold uppercase text-[#112418]"
                        >
                          {c}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {semanticResult.results.map((hit) => (
                      <article
                        key={hit.project.id}
                        className="hw-plate flex min-w-0 flex-col justify-between p-4"
                      >
                        <div className="min-w-0 space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="rounded bg-[#25282c] px-2 py-0.5 font-mono text-[11px] font-bold text-[#ffd400]">
                              {Math.round(hit.similarityScore * 100)}% {dict.search.visualMatch}
                            </span>
                            <span className="truncate font-mono text-[10px] font-bold uppercase text-[#4e5258]">
                              {hit.project.engine} · {hit.project.language}
                            </span>
                          </div>

                          <h3 className="truncate text-lg font-bold text-[#181a1d]">
                            <Link
                              href={`/projects/${encodeURIComponent(hit.project.slug)}`}
                              onClick={() => {
                                playKeyClick();
                                void api
                                  .recordInteraction({
                                    projectSlug: hit.project.slug,
                                    eventType: "SEARCH_CLICK",
                                    context: { query: query.trim() },
                                  })
                                  .catch(() => undefined);
                              }}
                              className="hover:text-[#a33000]"
                            >
                              {hit.project.title}
                            </Link>
                          </h3>

                          <p className="line-clamp-2 text-xs text-[#45494f]">
                            {hit.project.description}
                          </p>

                          <div className="hw-well p-2.5 text-xs text-[#2d3138]">
                            {hit.explanation}
                          </div>

                          {hit.matchedConcepts.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {hit.matchedConcepts.slice(0, 4).map((concept) => (
                                <span
                                  key={concept}
                                  className="rounded border border-[#df9470] bg-[#fff3ec] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#8c2b00]"
                                >
                                  {concept}
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </div>

                        <div className="mt-4 flex items-center justify-end border-t border-[#c9c9c0] pt-3">
                          <Link
                            href={`/projects/${encodeURIComponent(hit.project.slug)}`}
                            onClick={() => {
                              playKeyClick();
                              void api
                                .recordInteraction({
                                  projectSlug: hit.project.slug,
                                  eventType: "SEARCH_CLICK",
                                  context: { query: query.trim() },
                                })
                                .catch(() => undefined);
                            }}
                            className="hw-btn-orange inline-flex min-h-8 items-center rounded-md px-3 py-1 font-mono text-[11px] font-bold uppercase"
                          >
                            {dict.deck.open}
                          </Link>
                        </div>
                      </article>
                    ))}
                  </div>
                </div>
              )
            ) : loading ? (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="hw-plate h-80 animate-pulse" />
                ))}
              </div>
            ) : projects.length === 0 ? (
              <div className="hw-plate space-y-3 p-8 text-center">
                <p className="text-sm font-medium text-[#45494f]">{dict.search.noVisualResults}</p>
                <div className="flex flex-wrap justify-center gap-2">
                  {query || engine || language || genre ? (
                    <button
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        setQuery("");
                        setEngine("");
                        setLanguage("");
                        setGenre("");
                        setSort("discovery");
                      }}
                      className="hw-btn-pill min-h-9 rounded-lg px-4 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      {dict.common.all}
                    </button>
                  ) : (
                    <Link
                      href="/publish"
                      className="hw-btn-orange min-h-9 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
                    >
                      {dict.hero.ctaPublish}
                    </Link>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  {paginatedProjects.map((project) => (
                    <ProjectCard key={project.id} project={project} locale={locale} />
                  ))}
                </div>

                {totalCatalogPages > 1 ? (
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                    <button
                      type="button"
                      disabled={safeCatalogPage <= 1}
                      onClick={() => {
                        playKeyClick();
                        setCatalogPage((p) => Math.max(1, p - 1));
                      }}
                      className="hw-btn-pill min-h-9 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      ←
                    </button>
                    <span className="hw-lcd px-3 py-1 font-mono text-xs font-bold text-[#112418]">
                      {safeCatalogPage} / {totalCatalogPages}
                    </span>
                    <button
                      type="button"
                      disabled={safeCatalogPage >= totalCatalogPages}
                      onClick={() => {
                        playKeyClick();
                        setCatalogPage((p) => Math.min(totalCatalogPages, p + 1));
                      }}
                      className="hw-btn-pill min-h-9 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      →
                    </button>
                  </div>
                ) : null}
              </div>
            )}
          </>
        )}
      </section>

      {activeCartridge && activeSandbox ? (
        <PlaySandboxModal
          open={playModalOpen}
          onClose={() => setPlayModalOpen(false)}
          projectSlug={activeCartridge.slug}
          projectTitle={activeCartridge.title}
          launchUrl={activeSandbox.launchUrl}
          runtimeType={activeSandbox.runtimeType}
          allowPointerLock={activeSandbox.allowPointerLock}
          user={user}
          locale={locale}
        />
      ) : null}
    </div>
  );
}
