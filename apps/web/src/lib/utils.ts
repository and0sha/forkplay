import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { getDictionary } from "@forkplay/shared/i18n";
import type {
  BountyStatus,
  CiStatus,
  CurationStatus,
  DiscoveryStatus,
  ForkType,
  LineageBadge,
  TrustTier,
} from "@forkplay/shared";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function toSafeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveIntlLocale(locale?: string | null): string {
  switch (locale) {
    case "ru":
      return "ru-RU";
    case "ja":
      return "ja-JP";
    default:
      return "en-US";
  }
}

export function getProjectCoverUrl(_slug?: string, coverMediaUrl?: string | null): string | null {
  if (coverMediaUrl && coverMediaUrl.trim()) {
    return toSafeHref(coverMediaUrl);
  }
  return null;
}

export function shortenAddress(address?: string | null, chars = 4): string {
  if (!address) return "—";
  if (address.length <= chars * 2 + 2) return address;
  return `${address.slice(0, chars + 2)}…${address.slice(-chars)}`;
}

export function shortenTonAddress(address?: string | null, chars = 4): string {
  if (!address) return "—";
  if (address.length <= chars * 2 + 3) return address;
  return `${address.slice(0, chars + 2)}…${address.slice(-chars)}`;
}

export function formatUsdc(
  value: string | number | bigint | null | undefined,
  digits = 2,
  locale?: string | null,
): string {
  if (value === null || value === undefined) return "$0.00";
  let num: number;
  if (typeof value === "bigint") {
    num = Number(value) / 1_000_000;
  } else {
    num = typeof value === "string" ? Number.parseFloat(value) : value;
  }
  if (!Number.isFinite(num)) return "$0.00";
  return `$${num.toLocaleString(resolveIntlLocale(locale), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
}

export function formatPlaytime(seconds: number, locale?: string | null): string {
  const unitH = locale === "ru" ? "ч" : locale === "ja" ? "時間" : "h";
  const unitM = locale === "ru" ? "м" : locale === "ja" ? "分" : "m";
  if (!Number.isFinite(seconds) || seconds <= 0) return `0${unitM}`;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (hours === 0) return `${Math.max(1, mins)}${unitM}`;
  const formattedHours = hours.toLocaleString(resolveIntlLocale(locale));
  return mins > 0 ? `${formattedHours}${unitH} ${mins}${unitM}` : `${formattedHours}${unitH}`;
}

export function formatCountdown(
  targetIso: string | null | undefined,
  nowMs: number,
  locale?: string | null,
): string {
  if (!targetIso) return "—";
  const diff = new Date(targetIso).getTime() - nowMs;
  const dict = getDictionary(locale);
  if (diff <= 0) return dict.status.unlocked;
  const totalSeconds = Math.floor(diff / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const unitD = locale === "ru" ? "д" : locale === "ja" ? "日" : "d";
  const unitH = locale === "ru" ? "ч" : locale === "ja" ? "時間" : "h";
  const unitM = locale === "ru" ? "м" : locale === "ja" ? "分" : "m";
  const unitS = locale === "ru" ? "с" : locale === "ja" ? "秒" : "s";
  if (days > 0) return `${days}${unitD} ${hours}${unitH} ${mins}${unitM}`;
  return `${hours.toString().padStart(2, "0")}${unitH} ${mins.toString().padStart(2, "0")}${unitM} ${secs.toString().padStart(2, "0")}${unitS}`;
}

export function formatRelativeDate(iso: string | null | undefined, locale?: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(resolveIntlLocale(locale), {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatReleaseKind(kind: string, locale?: string | null): string {
  const dict = getDictionary(locale);
  switch (kind) {
    case "BUILD_BINARY":
      return dict.status.build;
    case "DEV_BRANCH":
      return dict.status.devBranch;
    case "SOURCE_ARCHIVE":
      return dict.status.source;
    case "ASSET_PACK":
      return dict.status.assets;
    default:
      return kind;
  }
}

export function formatUnlockStatus(status: string, locale?: string | null): string {
  const dict = getDictionary(locale);
  switch (status) {
    case "PUBLIC_FORKABLE":
      return dict.status.publicSource;
    case "GATED":
      return dict.status.patronsOnly;
    default:
      return status;
  }
}

export function formatVotingMode(mode: string, locale?: string | null): string {
  const dict = getDictionary(locale);
  switch (mode) {
    case "ONE_PATRON_ONE_VOTE":
      return dict.status.oneVotePerPatron;
    case "TIER_WEIGHTED":
      return dict.status.weightedByTier;
    default:
      return mode;
  }
}

export function formatNotificationType(type: string, locale?: string | null): string {
  const dict = getDictionary(locale);
  switch (type) {
    case "GITHUB_FORK_CREATED":
      return dict.notifications.types.githubForkCreated;
    case "FORK_REGISTERED":
      return dict.notifications.types.forkRegistered;
    case "PARASITE_ALERT":
      return dict.notifications.types.parasiteAlert;
    case "MALWARE_FREEZE":
      return dict.notifications.types.malwareFreeze;
    case "BOUNTY_PR_OPENED":
      return dict.notifications.types.bountyPrOpened;
    case "BOUNTY_PR_MERGED":
      return dict.notifications.types.bountyPrMerged;
    case "SUBSCRIPTION_CREATED":
      return dict.notifications.types.subscriptionCreated;
    case "RELEASE_UNLOCKED":
      return dict.notifications.types.releaseUnlocked;
    case "DISPUTE_RESOLVED":
      return dict.notifications.types.disputeResolved;
    case "CRYPTO_TRANSFER_SENT":
      return dict.notifications.types.cryptoTransferSent;
    case "CRYPTO_TRANSFER_RECEIVED":
      return dict.notifications.types.cryptoTransferReceived;
    default:
      return type.replaceAll("_", " ");
  }
}

export function getDiscoveryStatusMeta(status: DiscoveryStatus | string, locale?: string | null) {
  const dict = getDictionary(locale);
  switch (status) {
    case "PUBLIC":
      return {
        label: dict.status.public,
        className: "bg-[#d4e8da] text-[#114429] border-[#78a68a]",
      };
    case "PENDING_BOND":
      return {
        label: dict.status.pending,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
    case "SUSPECTED_PARASITE":
      return {
        label: dict.status.review,
        className: "bg-[#fde2e6] text-[#841426] border-[#d67a8a]",
      };
    case "FROZEN":
      return {
        label: dict.status.frozen,
        className: "bg-[#b81d35] text-white border-[#841426]",
      };
    case "BANNED":
      return {
        label: dict.status.banned,
        className: "bg-[#25282c] text-[#ffb3be] border-[#181a1d]",
      };
    default:
      return {
        label: status,
        className: "bg-[#e5e5de] text-[#2d3138] border-[#a8a89f]",
      };
  }
}

export function getTrustTierMeta(tier: TrustTier | string, locale?: string | null) {
  const dict = getDictionary(locale);
  switch (tier) {
    case "TRUSTED_OFFICIAL":
      return {
        label: dict.status.official,
        className: "bg-[#d4e8da] text-[#114429] border-[#78a68a]",
      };
    case "COMMUNITY_VERIFIED":
      return {
        label: dict.status.verified,
        className: "bg-[#d7edf5] text-[#094359] border-[#7cb0c4]",
      };
    case "UNVERIFIED_WARNING":
      return {
        label: dict.status.external,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
    case "BLOCKED":
      return {
        label: dict.status.blocked,
        className: "bg-[#fde2e6] text-[#841426] border-[#d67a8a]",
      };
    default:
      return {
        label: tier,
        className: "bg-[#e5e5de] text-[#2d3138] border-[#a8a89f]",
      };
  }
}

export function getLineageBadgeMeta(badge: LineageBadge | string, locale?: string | null) {
  const dict = getDictionary(locale);
  switch (badge) {
    case "OFFICIAL_FORK":
      return {
        label: dict.forks.officialFork,
        className: "bg-[#ffe5d6] text-[#8c2b00] border-[#df9470]",
      };
    case "VERIFIED_LINEAGE":
      return {
        label: dict.forks.verifiedLineage,
        className: "bg-[#d7edf5] text-[#094359] border-[#7cb0c4]",
      };
    case "SPLIT_COMPLIANT":
      return {
        label: dict.forks.royaltyFork,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
    default:
      return {
        label: dict.forks.unverified,
        className: "bg-[#e5e5de] text-[#3a3e44] border-[#a8a89f]",
      };
  }
}

export function getForkTypeLabel(forkType: ForkType | string, locale?: string | null) {
  const dict = getDictionary(locale);
  switch (forkType) {
    case "MOD":
      return dict.forks.mod;
    case "PLUGIN":
      return dict.forks.plugin;
    case "TOTAL_CONVERSION":
      return dict.forks.totalConversion;
    case "FORK":
      return dict.forks.fork;
    default:
      return forkType;
  }
}

export function getBountyStatusMeta(status: BountyStatus | string, locale?: string | null) {
  const dict = getDictionary(locale);
  switch (status) {
    case "OPEN":
      return {
        label: dict.status.open,
        className: "bg-[#d4e8da] text-[#114429] border-[#78a68a]",
      };
    case "PENDING_SETTLEMENT":
      return {
        label: dict.status.pendingSettlement,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
    case "CLAIMED":
      return {
        label: dict.status.claimed,
        className: "bg-[#d7edf5] text-[#094359] border-[#7cb0c4]",
      };
    case "REFUNDABLE":
      return {
        label: dict.status.refundable,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
    case "CANCELLED":
      return {
        label: dict.status.cancelled,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
    case "EXPIRED":
      return {
        label: dict.status.expired,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
    default:
      return {
        label: status,
        className: "bg-[#e5e5de] text-[#2d3138] border-[#a8a89f]",
      };
  }
}

export function getCurationStatusMeta(status: CurationStatus | string, locale?: string | null) {
  const dict = getDictionary(locale);
  switch (status) {
    case "ACTIVE":
      return {
        label: dict.status.active,
        className: "bg-[#d4e8da] text-[#114429] border-[#78a68a]",
      };
    case "UNBONDING":
      return {
        label: dict.status.unbonding,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
    case "UNSTAKED":
      return {
        label: dict.status.unstaked,
        className: "bg-[#e5e5de] text-[#3a3e44] border-[#a8a89f]",
      };
    case "SLASHED":
      return {
        label: dict.status.slashed,
        className: "bg-[#fde2e6] text-[#841426] border-[#d67a8a]",
      };
    default:
      return {
        label: status,
        className: "bg-[#e5e5de] text-[#2d3138] border-[#a8a89f]",
      };
  }
}

export function getCiStatusMeta(status: CiStatus | string, locale?: string | null) {
  const dict = getDictionary(locale);
  switch (status) {
    case "PASSING":
      return {
        label: dict.status.passing,
        className: "bg-[#d4e8da] text-[#114429] border-[#78a68a]",
      };
    case "FAILING":
      return {
        label: dict.status.failing,
        className: "bg-[#fde2e6] text-[#841426] border-[#d67a8a]",
      };
    default:
      return {
        label: dict.status.checksPending,
        className: "bg-[#fff1b8] text-[#5c3d00] border-[#c9a32a]",
      };
  }
}

export const LICENSE_OPTIONS = [
  { value: "ForkPlay-RS-1.0", label: "ForkPlay-RS-1.0 (Source-Available Revenue-Share)" },
  { value: "MIT", label: "MIT (Permissive Open Source)" },
  { value: "Apache-2.0", label: "Apache-2.0 (Permissive + Patent Grant)" },
  { value: "BSD-3-Clause", label: "BSD-3-Clause (Permissive)" },
  { value: "GPL-3.0", label: "GPL-3.0 (Strong Copyleft)" },
] as const;

export function inferAgentContextDefaults(engine: string, language: string) {
  const langLower = language.trim().toLowerCase();
  const engLower = engine.trim().toLowerCase();

  if (langLower.includes("rust") || engLower.includes("bevy") || engLower.includes("wgpu")) {
    return {
      entrypoint: "src/main.rs",
      buildCommand: "cargo build --release",
      testCommand: "cargo test",
    };
  }
  if (engLower.includes("godot") || langLower.includes("gdscript")) {
    return {
      entrypoint: "project.godot",
      buildCommand: "godot --headless --export-release",
      testCommand: "godot --headless --script res://tests/run.gd",
    };
  }
  if (
    langLower.includes("typescript") ||
    langLower.includes("javascript") ||
    engLower.includes("phaser") ||
    engLower.includes("three")
  ) {
    return {
      entrypoint: "src/index.ts",
      buildCommand: "pnpm build",
      testCommand: "pnpm test",
    };
  }
  if (
    langLower.includes("c++") ||
    langLower.includes("cpp") ||
    engLower.includes("sdl") ||
    engLower.includes("unreal")
  ) {
    return {
      entrypoint: "src/main.cpp",
      buildCommand: "cmake -B build && cmake --build build",
      testCommand: "ctest --test-dir build --output-on-failure",
    };
  }
  if (langLower.includes("c#") || langLower.includes("csharp") || engLower.includes("unity")) {
    return {
      entrypoint: "src/Program.cs",
      buildCommand: "dotnet build -c Release",
      testCommand: "dotnet test",
    };
  }
  if (langLower.includes("python") || engLower.includes("pygame")) {
    return {
      entrypoint: "src/main.py",
      buildCommand: "python -m build",
      testCommand: "pytest",
    };
  }
  return {
    entrypoint: "src/main",
    buildCommand: "make build",
    testCommand: "make test",
  };
}
