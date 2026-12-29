"use client";

import type { CSSProperties, ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { cn, formatUsdc, getProjectCoverUrl } from "@/lib/utils";
import { playCartridgeSnap, playFaderTick, playKeyClick } from "@/lib/sfx";
import { useT } from "@/components/I18nProvider";

/**
 * Machined anodized aluminum module housing with optional 4-corner screw rivets
 * and speaker-grille dot perforations.
 */
export function HardwarePanel({
  children,
  className,
  rivets = false,
  header,
  headingAs = "span",
  rightSlot,
  dots = true,
}: {
  children: ReactNode;
  className?: string;
  rivets?: boolean;
  header?: string;
  headingAs?: "h2" | "h3" | "span";
  rightSlot?: ReactNode;
  dots?: boolean;
}) {
  const HeadingTag = headingAs;
  return (
    <div className={cn("hw-plate hw-plate-enter min-w-0 p-4 sm:p-5", className)}>
      {rivets ? (
        <>
          <span className="hw-rivet pointer-events-none left-2.5 top-2.5" aria-hidden="true" />
          <span className="hw-rivet pointer-events-none right-2.5 top-2.5" aria-hidden="true" />
          <span className="hw-rivet pointer-events-none bottom-2.5 left-2.5" aria-hidden="true" />
          <span className="hw-rivet pointer-events-none bottom-2.5 right-2.5" aria-hidden="true" />
        </>
      ) : null}

      {header ? (
        <div className={cn("mb-3.5 flex items-center justify-between gap-3", rivets && "px-3")}>
          <HeadingTag className="font-mono text-[11px] font-bold uppercase tracking-[0.14em] text-[#3a3e44]">
            {header}
          </HeadingTag>
          <div className="flex items-center gap-3">
            {rightSlot}
            {dots ? (
              <span className="hw-dots hidden h-3 w-12 sm:inline-block" aria-hidden="true" />
            ) : null}
          </div>
        </div>
      ) : null}

      {children}
    </div>
  );
}

/**
 * Recessed pale-mint Casio / Teenage Engineering backlit LCD telemetry display
 * with phosphor scanline refresh on value updates.
 */
export function LcdReadout({
  label,
  value,
  sublabel,
  ledColor,
  className,
}: {
  label: string;
  value: string;
  sublabel?: string;
  ledColor?: "orange" | "yellow" | "green";
  className?: string;
}) {
  const ledClass =
    ledColor === "orange"
      ? "bg-[#c93b00] shadow-[0_0_6px_#ff5500]"
      : ledColor === "yellow"
        ? "bg-[#eab800] shadow-[0_0_6px_#ffd400]"
        : ledColor === "green"
          ? "bg-[#0b6b49] shadow-[0_0_6px_#0f8a5f]"
          : "";

  return (
    <div className={cn("hw-lcd px-3.5 py-2.5", className)}>
      <span
        key={`scan-${value}`}
        aria-hidden="true"
        className="hw-lcd-sweep pointer-events-none absolute inset-x-0 top-0 h-5 bg-gradient-to-b from-white/55 to-transparent"
      />
      <div className="relative flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] font-bold uppercase tracking-[0.12em] text-[#1f422c]">
          {label}
        </span>
        {sublabel ? (
          <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-[#1f422c]">
            {ledColor ? (
              <span
                className={cn("inline-block h-2 w-2 rounded-full", ledClass)}
                aria-hidden="true"
              />
            ) : null}
            {sublabel}
          </span>
        ) : null}
      </div>
      <div
        key={`val-${value}`}
        className="hw-lcd-digits relative mt-1 whitespace-nowrap font-mono text-xl font-bold tracking-tight text-[#112418] sm:text-2xl"
      >
        {value}
      </div>
    </div>
  );
}

/**
 * Molded dark-ABS physical game cartridge with side grip grooves,
 * square printed label artwork, mechanical spring seating, and active-slot LED.
 */
export function GameCartridge({
  slug,
  title,
  engine,
  language,
  coverMediaUrl,
  active = false,
  badgeText,
  onClick,
}: {
  slug: string;
  title: string;
  engine: string;
  language: string;
  coverMediaUrl?: string | null;
  active?: boolean;
  badgeText?: string;
  onClick?: () => void;
}) {
  const coverUrl = getProjectCoverUrl(slug, coverMediaUrl);

  const hash = [...slug].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) % 360, 17);
  const fallbackBg = `linear-gradient(135deg, hsl(${hash} 78% 22%) 0%, hsl(${(hash + 55) % 360} 82% 16%) 100%)`;

  const inner = (
    <div
      className={cn(
        "hw-cartridge group relative flex flex-col rounded-[12px] border p-2",
        "bg-gradient-to-b from-[#494e56] via-[#373b42] to-[#272a30]",
        active
          ? "hw-cartridge-seated border-[#ff5500] shadow-[0_0_0_2px_rgba(255,85,0,0.45),0_10px_22px_rgba(0,0,0,0.55)]"
          : "border-[#545a63] shadow-[0_6px_14px_rgba(0,0,0,0.45)] hover:border-[#79818d]",
      )}
    >
      {/* Top molded grip ribs */}
      <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
        <div className="hidden gap-1 xl:flex">
          <span className="h-1 w-5 rounded-full bg-[#1e2126] shadow-[0_1px_0_rgba(255,255,255,0.12)]" />
          <span className="h-1 w-5 rounded-full bg-[#1e2126] shadow-[0_1px_0_rgba(255,255,255,0.12)]" />
        </div>
        {badgeText ? (
          <span className="truncate font-mono text-[9px] font-bold uppercase tracking-wider text-[#e2e5ea]">
            {badgeText}
          </span>
        ) : null}
        <div className="hidden gap-1 xl:flex">
          <span className="h-1 w-5 rounded-full bg-[#1e2126] shadow-[0_1px_0_rgba(255,255,255,0.12)]" />
        </div>
      </div>

      {/* Side grip notches + recessed 1:1 square printed label */}
      <div className="relative flex items-stretch gap-1">
        <div className="hidden w-1.5 flex-col justify-center gap-1 sm:flex" aria-hidden="true">
          <span className="h-2.5 w-full rounded-r bg-[#23262b]" />
          <span className="h-2.5 w-full rounded-r bg-[#23262b]" />
          <span className="h-2.5 w-full rounded-r bg-[#23262b]" />
        </div>

        <div
          className="relative aspect-square flex-1 overflow-hidden rounded-[7px] border border-[#1a1c20] bg-[#141619] shadow-[inset_0_2px_6px_rgba(0,0,0,0.65)]"
          style={coverUrl ? undefined : { background: fallbackBg }}
        >
          {coverUrl ? (
            <img
              src={coverUrl}
              alt={`${title} cover`}
              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
            />
          ) : (
            <div className="flex h-full w-full flex-col justify-between p-3 text-left">
              <div className="flex items-center justify-between gap-2">
                <span className="rounded bg-black/55 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-[#ffd400]">
                  {language}
                </span>
                <span className="truncate font-mono text-[10px] text-white/85">{engine}</span>
              </div>
              <div>
                <div className="mt-0.5 line-clamp-2 text-base font-bold leading-tight text-white">
                  {title}
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="hidden w-1.5 flex-col justify-center gap-1 sm:flex" aria-hidden="true">
          <span className="h-2.5 w-full rounded-l bg-[#23262b]" />
          <span className="h-2.5 w-full rounded-l bg-[#23262b]" />
          <span className="h-2.5 w-full rounded-l bg-[#23262b]" />
        </div>
      </div>

      {/* Bottom molded cartridge lip with active orange LED */}
      <div className="mt-2 flex items-center justify-between gap-2 px-2 pt-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "inline-block h-2.5 w-2.5 shrink-0 rounded-full transition-all",
              active
                ? "hw-led-active bg-[#ff5500]"
                : "bg-[#1a1c20] shadow-[inset_0_1px_2px_rgba(0,0,0,0.8)]",
            )}
            aria-hidden="true"
          />
          <span className="truncate font-mono text-[10px] font-semibold uppercase tracking-wider text-[#e2e5ea]">
            {active ? "ACTIVE" : engine}
          </span>
        </div>
        <span className="shrink-0 font-mono text-[10px] text-[#cfd4dc]">{language}</span>
      </div>
    </div>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={() => {
          playCartridgeSnap();
          onClick();
        }}
        aria-pressed={active}
        aria-label={`${title} — ${engine} (${language})${active ? ", selected" : ""}`}
        className="w-full cursor-pointer rounded-[12px] text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#c93b00]"
      >
        {inner}
      </button>
    );
  }

  return inner;
}

export interface MixerChannel {
  id: string;
  label: string;
  role: string;
  pct: number;
  color: "orange" | "yellow" | "coral";
}

/**
 * Interactive Teenage Engineering Royalty Mixer / Fork Split Simulator
 * with etched calibration ticks and accessible native <input type="range"> faders.
 */
export function RoyaltyMixer({
  title,
  subtitle,
  statusLabel,
  channels,
  onChangeChannel,
  onReset,
  isModified,
  sampleAmount = 100,
  footerNote,
  actionSlot,
}: {
  title?: string;
  subtitle?: string;
  statusLabel?: string;
  channels: MixerChannel[];
  onChangeChannel?: (index: number, nextPct: number) => void;
  onReset?: () => void;
  isModified?: boolean;
  sampleAmount?: number;
  footerNote?: string;
  actionSlot?: ReactNode;
}) {
  const { locale, dict } = useT();
  const palette = {
    orange: { fill: "#c93b00", thumb: "#c93b00", edge: "#7a2200" },
    yellow: { fill: "#eab800", thumb: "#ffd400", edge: "#9e7b00" },
    coral: { fill: "#e05b1b", thumb: "#e05b1b", edge: "#8f3206" },
  };

  return (
    <HardwarePanel
      header={title ?? dict.mixer.title}
      rivets
      rightSlot={
        isModified && onReset ? (
          <button
            type="button"
            onClick={() => {
              playKeyClick();
              onReset();
            }}
            className="hw-btn-pill inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#181a1d]"
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            {dict.mixer.reset}
          </button>
        ) : (
          <span className="font-mono text-[10px] font-semibold text-[#4e5258]">
            {statusLabel ?? dict.mixer.onChain}
          </span>
        )
      }
      className="flex h-full flex-col justify-between"
    >
      <div>
        {subtitle ? <p className="mb-3 px-1 text-xs text-[#45494f]">{subtitle}</p> : null}

        <div className="space-y-4 px-1">
          {channels.map((ch, idx) => {
            const colors = palette[ch.color];
            const payout = (sampleAmount * ch.pct) / 100;
            const sliderStyle = {
              "--slider-fill-color": colors.fill,
              "--slider-thumb-color": colors.thumb,
              "--slider-thumb-edge": colors.edge,
              "--attr-min": 0,
              "--attr-max": 100,
              "--control-value": ch.pct,
            } as CSSProperties;

            return (
              <div key={ch.id} className="space-y-1">
                <div className="flex items-baseline justify-between gap-2">
                  <label
                    htmlFor={`mixer-ch-${ch.id}`}
                    className="truncate font-mono text-xs font-bold uppercase tracking-wide text-[#181a1d]"
                  >
                    {ch.label}
                  </label>
                  <div className="flex shrink-0 items-baseline gap-2 font-mono">
                    <span className="text-[11px] text-[#4e5258]">
                      {formatUsdc(payout, 0, locale)} / ${sampleAmount}
                    </span>
                    <span className="text-base font-bold tabular-nums text-[#181a1d]">
                      {Math.round(ch.pct)}%
                    </span>
                  </div>
                </div>

                <div className="relative flex items-center">
                  <div
                    aria-hidden="true"
                    className="hw-fader-ticks pointer-events-none absolute inset-x-2 top-1/2 h-5 -translate-y-1/2 opacity-60"
                  />
                  <input
                    id={`mixer-ch-${ch.id}`}
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round(ch.pct)}
                    aria-valuetext={`${Math.round(ch.pct)} ${dict.mixer.percentWord} (${formatUsdc(payout, 2, locale)} ${dict.mixer.perWord} $${sampleAmount})`}
                    disabled={!onChangeChannel}
                    onChange={(e) => {
                      playFaderTick();
                      onChangeChannel?.(idx, Number(e.target.value));
                    }}
                    style={sliderStyle}
                    className="hw-fader relative z-10"
                  />
                </div>

                <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-wider text-[#4e5258]">
                  <span>{ch.role}</span>
                  <span className="tabular-nums">
                    {Math.round(ch.pct)}% {dict.mixer.splitSuffix}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="mt-4 space-y-2.5 border-t border-[#c9c9c0] pt-3">
        {footerNote ? (
          <div className="rounded-lg border border-[#c4c4bb] bg-[#f4f4f0] px-2.5 py-1.5 font-mono text-[11px] text-[#45494f]">
            {footerNote}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 font-mono text-[10px] uppercase tracking-wider text-[#4e5258]">
          <span>
            {dict.mixer.total} {Math.round(channels.reduce((s, c) => s + c.pct, 0))}%
          </span>
          <span className="font-bold text-[#0b6b49]">
            {isModified ? dict.mixer.simulatorPreview : dict.mixer.verifiedSplit}
          </span>
        </div>

        {actionSlot}
      </div>
    </HardwarePanel>
  );
}
