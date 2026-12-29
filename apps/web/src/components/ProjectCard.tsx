import Link from "next/link";
import { Clock, GitFork, Play, Sparkles, TrendingUp, Users } from "lucide-react";
import { getDictionary } from "@forkplay/shared/i18n";
import type { ProjectListItem } from "@/lib/api";
import { cn, formatBps, formatPlaytime, formatUsdc, getLineageBadgeMeta } from "@/lib/utils";
import { GameCartridge } from "@/components/HardwarePrimitives";

export function ProjectCard({
  project,
  hasSandbox,
  locale,
}: {
  project: ProjectListItem;
  hasSandbox?: boolean;
  locale?: string | null;
}) {
  const dict = getDictionary(locale);
  const edge = project.forkEdge ?? project.parentEdge ?? null;
  const lineageMeta = edge ? getLineageBadgeMeta(edge.badge, locale) : null;
  const sandboxReady = hasSandbox ?? project.hasSandbox ?? false;

  return (
    <article className="hw-plate group flex min-w-0 flex-col justify-between p-4 transition-transform duration-150 hover:-translate-y-0.5">
      <div className="min-w-0">
        <Link
          href={`/projects/${encodeURIComponent(project.slug)}`}
          className="block rounded-[14px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#c93b00]"
        >
          <GameCartridge
            slug={project.slug}
            title={project.title}
            engine={project.engine}
            language={project.language}
            coverMediaUrl={project.coverMediaUrl}
            badgeText={`RANK ${Math.round(project.discoveryScore)}`}
          />
        </Link>

        {/* Minimal, purposeful badges */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {sandboxReady ? (
            <Link
              href={`/projects/${encodeURIComponent(project.slug)}?play=1`}
              className="inline-flex items-center gap-1 rounded border border-[#df9470] bg-[#fff3ec] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#a33000] hover:bg-[#ffe5d6]"
            >
              <Play className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
              {dict.deck.playNow}
            </Link>
          ) : null}
          {project.buildFromScratch ? (
            <span className="inline-flex items-center gap-1 rounded border border-[#7cb0c4] bg-[#d7edf5] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#094359]">
              <Sparkles className="h-3 w-3" aria-hidden="true" />
              {dict.project.fromScratch}
            </span>
          ) : null}
          {lineageMeta && edge ? (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                lineageMeta.className,
              )}
            >
              <GitFork className="h-3 w-3" aria-hidden="true" />
              {formatBps(edge.upstreamBps)}
            </span>
          ) : null}
          {project.genre ? (
            <span className="rounded border border-[#b8b8ae] bg-[#ecece6] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#3a3e44]">
              {project.genre}
            </span>
          ) : null}
        </div>

        <h3 className="mt-2 truncate text-lg font-bold tracking-tight text-[#181a1d] group-hover:text-[#a33000]">
          <Link href={`/projects/${encodeURIComponent(project.slug)}`}>{project.title}</Link>
        </h3>
        <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[#45494f]">
          {project.description}
        </p>
      </div>

      {/* Recessed LCD telemetry strip + Hardware action keys */}
      <div className="mt-4 space-y-3 border-t border-[#c9c9c0] pt-3">
        <dl className="hw-lcd grid grid-cols-3 gap-2 px-3 py-2 text-[11px]">
          <div>
            <dt className="flex items-center gap-1 font-mono text-[9px] font-bold uppercase text-[#1f422c]">
              <Clock className="h-3 w-3" aria-hidden="true" />
              {dict.creator.playtime}
            </dt>
            <dd className="mt-0.5 font-mono font-bold text-[#112418]">
              {formatPlaytime(project.verifiedPlaytimeSeconds, locale)}
            </dd>
          </div>
          <div>
            <dt className="flex items-center gap-1 font-mono text-[9px] font-bold uppercase text-[#1f422c]">
              <TrendingUp className="h-3 w-3" aria-hidden="true" />
              D1 / D7
            </dt>
            <dd className="mt-0.5 font-mono font-bold text-[#112418]">
              {Math.round(project.retentionD1 * 100)}% / {Math.round(project.retentionD7 * 100)}%
            </dd>
          </div>
          <div>
            <dt className="flex items-center gap-1 font-mono text-[9px] font-bold uppercase text-[#1f422c]">
              <Users className="h-3 w-3" aria-hidden="true" />
              {dict.creator.patrons}
            </dt>
            <dd className="mt-0.5 font-mono font-bold text-[#112418]">
              {project.activePatronsCount} ({formatUsdc(project.totalRaisedUsdc, 0, locale)})
            </dd>
          </div>
        </dl>

        <div className="flex items-center justify-between gap-2 text-xs">
          {project.creator ? (
            <Link
              href={`/creators/${encodeURIComponent(project.creator.githubLogin || project.creator.id)}`}
              className="min-w-0 truncate py-1 text-[#45494f] hover:text-[#a33000]"
            >
              <span className="font-semibold text-[#181a1d]">{project.creator.displayName}</span>
            </Link>
          ) : (
            <span className="min-w-0 truncate font-mono text-[11px] text-[#45494f]">
              {project.githubOwner}/{project.githubRepo}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-1.5">
            <Link
              href={`/projects/${encodeURIComponent(project.slug)}/forks`}
              className="hw-btn-pill rounded-md px-2.5 py-1.5 font-mono text-[11px] font-bold uppercase"
            >
              {dict.project.forksAndAgents}
            </Link>
            <Link
              href={`/projects/${encodeURIComponent(project.slug)}`}
              className="hw-btn-dark rounded-md px-2.5 py-1.5 font-mono text-[11px] font-bold uppercase"
            >
              {dict.deck.open}
            </Link>
          </div>
        </div>
      </div>
    </article>
  );
}
