import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  Agent,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse,
} from "undici";
import type { AssetKind, TrustTier } from "@forkplay/shared";

export const TRUSTED_ASSET_HOSTS = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
] as const;

export const DANGEROUS_EXECUTABLE_EXTENSIONS = [
  ".exe",
  ".msi",
  ".bat",
  ".cmd",
  ".ps1",
  ".scr",
  ".vbs",
  ".dmg",
  ".sh",
  ".appimage",
  ".apk",
  ".jar",
  ".dll",
  ".hta",
  ".iso",
  ".lnk",
  ".com",
  ".pif",
  ".wsf",
  ".vbe",
  ".cpl",
  ".reg",
  ".jse",
] as const;

const SHA256_HEX_REGEX = /^[a-fA-F0-9]{64}$/;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "broadcasthost",
  "metadata.google.internal",
  "metadata",
]);

export interface SsrfSafetyOptions {
  requireHttps?: boolean;
}

export interface VerifiedRepoRef {
  owner: string;
  repo: string;
}

export interface ValidateAssetUrlOptions extends SsrfSafetyOptions {
  kind?: AssetKind;
  sha256?: string | null;
  isCommunityVerified?: boolean;
  verifiedRepo?: VerifiedRepoRef | null;
}

export interface ValidateAssetUrlInput extends ValidateAssetUrlOptions {
  url: string;
}

export interface AssetUrlValidationResult {
  safe: boolean;
  valid: boolean;
  urlSafe: boolean;
  sha256Valid: boolean;
  normalizedUrl: string | null;
  hostname: string | null;
  trustTier: TrustTier;
  isTrustedHost: boolean;
  dangerousExtension: string | null;
  warnings: string[];
  reasons: string[];
}

export interface WebhookUrlValidationResult {
  valid: boolean;
  normalizedUrl: string | null;
  hostname: string | null;
  reason?: string;
}

export type DnsLookupAllFn = (hostname: string, options: { all: true }) => Promise<LookupAddress[]>;

export interface SsrfSafeDispatcherOptions {
  lookup?: DnsLookupAllFn;
  connectTimeoutMs?: number;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
}

function stripTrailingDotAndBrackets(hostname: string): string {
  let clean = hostname.trim().toLowerCase();
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  while (clean.endsWith(".")) {
    clean = clean.slice(0, -1);
  }
  // Strip IPv6 zone index (e.g. fe80::1%eth0)
  const zoneIndex = clean.indexOf("%");
  if (zoneIndex !== -1) {
    clean = clean.slice(0, zoneIndex);
  }
  return clean;
}

function isBlockedHostnameLabel(hostname: string): boolean {
  if (!hostname) return true;
  if (
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localdomain")
  ) {
    return true;
  }
  if (isIP(hostname) === 0 && !hostname.includes(".")) {
    return true;
  }
  return false;
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  // 0.0.0.0/8 (this network)
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (CGNAT / RFC6598, covers 100.100.100.200)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  // 192.88.99.0/24 (deprecated 6to4 relay)
  if (a === 192 && b === 88 && c === 99) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved & broadcast
  if (a >= 224) return true;
  return false;
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6Hextets(ip: string): number[] | null {
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (seg: string): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(":");
    const hextets: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        // Embedded IPv4 allowed only as last token
        if (i !== tokens.length - 1) return null;
        const ipv4 = parseIpv4(token);
        if (!ipv4) return null;
        hextets.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        hextets.push(Number.parseInt(token, 16));
      }
    }
    return hextets;
  };

  const head = parseSegment(doubleColonParts[0] ?? "");
  if (!head) return null;

  if (doubleColonParts.length === 1) {
    return head.length === 8 ? head : null;
  }

  const tail = parseSegment(doubleColonParts[1] ?? "");
  if (!tail) return null;

  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;

  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

/**
 * Checks whether an IPv4 or IPv6 literal belongs to loopback, private, link-local,
 * CGNAT, tunnel/translation (6to4, Teredo, NAT64, IPv4-mapped), documentation, or reserved ranges.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = stripTrailingDotAndBrackets(rawIp);
  const version = isIP(ip);
  if (version === 4) {
    const octets = parseIpv4(ip);
    if (!octets) return true;
    return isPrivateOrReservedIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
  }

  if (version === 6) {
    const g = parseIpv6Hextets(ip);
    if (!g) return true;

    // :: (unspecified) and ::1 (loopback) and ::0:0/96 (IPv4-compatible)
    if (g.slice(0, 6).every((v) => v === 0)) return true;

    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (g.slice(0, 5).every((v) => v === 0) && g[5] === 0xffff) return true;

    // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated IPv6)
    if (g.slice(0, 4).every((v) => v === 0) && g[4] === 0xffff && g[5] === 0) return true;

    // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
    if (g[0] === 0x0064 && g[1] === 0xff9b) return true;

    // 100::/64 (discard-only)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

    // 2001::/32 (Teredo)
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;

    // 2001:db8::/32 (documentation)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

    // 2002::/16 (6to4)
    if (g[0] === 0x2002) return true;

    // fc00::/7 (unique local IPv6)
    if ((g[0]! & 0xfe00) === 0xfc00) return true;

    // fe80::/10 (link-local IPv6) & fec0::/10 (deprecated site-local)
    if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true;

    // ff00::/8 (multicast)
    if ((g[0]! & 0xff00) === 0xff00) return true;

    return false;
  }

  return false;
}

/**
 * Checks whether a hostname matches the ForkPlay trusted release host allowlist.
 */
export function isTrustedHost(hostname: string): boolean {
  const clean = stripTrailingDotAndBrackets(hostname);
  if (!clean) return false;
  return TRUSTED_ASSET_HOSTS.some((allowed) => clean === allowed || clean.endsWith(`.${allowed}`));
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hasNullByte(value: string): boolean {
  if (value.includes("\0")) return true;
  return decodeSafe(value).includes("\0");
}

function matchDangerousSuffix(candidate: string, stripMatrixParams = false): string | null {
  let decoded = decodeSafe(candidate);
  // Inspect pre-null prefix to defeat null-byte truncation smuggling (e.g. payload.exe%00.txt)
  const nullIdx = decoded.indexOf("\0");
  if (nullIdx !== -1) {
    decoded = decoded.slice(0, nullIdx);
  }
  if (stripMatrixParams) {
    const semiIdx = decoded.indexOf(";");
    if (semiIdx !== -1) {
      decoded = decoded.slice(0, semiIdx);
    }
  }
  const clean = decoded
    .trim()
    .toLowerCase()
    .replace(/["';/. ]+$/g, "");
  for (const ext of DANGEROUS_EXECUTABLE_EXTENSIONS) {
    if (clean.endsWith(ext)) {
      return ext;
    }
  }
  return null;
}

function extractDispositionFilename(value: string): string | null {
  const decoded = decodeSafe(value);
  const quotedMatch = decoded.match(/filename\*?=\s*(?:UTF-8'')?(["'])([^"']+)\1/i);
  if (quotedMatch?.[2]) {
    return quotedMatch[2];
  }
  const unquotedMatch = decoded.match(/filename\*?=\s*(?:UTF-8'')?([^;\r\n]+)/i);
  if (unquotedMatch?.[1]) {
    return unquotedMatch[1].trim();
  }
  return null;
}

function getDangerousExecutableExtension(parsedUrl: URL): string | null {
  const pathHit = matchDangerousSuffix(parsedUrl.pathname, true);
  if (pathHit) return pathHit;

  for (const segment of parsedUrl.pathname.split("/")) {
    if (!segment) continue;
    const segHit = matchDangerousSuffix(segment, true);
    if (segHit) return segHit;
  }

  for (const [, rawVal] of parsedUrl.searchParams.entries()) {
    const valHit = matchDangerousSuffix(rawVal, true);
    if (valHit) return valHit;

    // Handle Content-Disposition style query values (e.g. attachment; filename="my payload.exe"; size=100)
    const dispFilename = extractDispositionFilename(rawVal);
    if (dispFilename) {
      const dispHit = matchDangerousSuffix(dispFilename, true);
      if (dispHit) return dispHit;
    }
  }

  return null;
}

export function checkSsrfSafety(
  rawUrl: string,
  options: SsrfSafetyOptions = {},
): {
  ok: boolean;
  parsed?: URL;
  hostname?: string;
  reason?: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "Invalid URL format" };
  }

  if (options.requireHttps) {
    if (parsed.protocol !== "https:") {
      return {
        ok: false,
        reason: `HTTPS scheme is required; received ${parsed.protocol}`,
      };
    }
  } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `Unsupported or unsafe URL scheme: ${parsed.protocol}`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: "Embedded URL credentials are not permitted",
    };
  }

  const hostname = stripTrailingDotAndBrackets(parsed.hostname);
  if (!hostname) {
    return { ok: false, reason: "Missing hostname in URL" };
  }

  if (isBlockedHostnameLabel(hostname)) {
    return {
      ok: false,
      hostname,
      reason: `Local, single-label, or internal hostname is blocked for SSRF protection: ${hostname}`,
    };
  }

  if (isIP(hostname) !== 0 && isPrivateOrReservedIp(hostname)) {
    return {
      ok: false,
      hostname,
      reason: `Private, loopback, CGNAT, or reserved IP address is blocked: ${hostname}`,
    };
  }

  return { ok: true, parsed, hostname };
}

/**
 * Resolves DNS A/AAAA records for `hostname` and ensures every resolved address
 * is a public, non-reserved IP. Returns the primary validated public IP address.
 */
export async function resolveAndVerifyPublicIp(
  hostname: string,
  lookupFn: DnsLookupAllFn = (host, opts) => dnsLookup(host, opts),
): Promise<string> {
  const clean = stripTrailingDotAndBrackets(hostname);
  if (isBlockedHostnameLabel(clean)) {
    throw new Error(`Blocked SSRF hostname: ${clean || "(empty)"}`);
  }

  if (isIP(clean) !== 0) {
    if (isPrivateOrReservedIp(clean)) {
      throw new Error(`Blocked private or reserved IP literal: ${clean}`);
    }
    return clean;
  }

  const records = await lookupFn(clean, { all: true });
  if (!records || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${clean}`);
  }

  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error(
        `DNS resolution for ${clean} returned private/reserved IP: ${record.address}`,
      );
    }
  }

  return records[0]!.address;
}

/**
 * Creates an `undici.Agent` whose socket connector validates all DNS-resolved IPs
 * against private/reserved ranges and pins the verified public IP on connect to
 * mitigate DNS rebinding attacks.
 */
export function createSsrfSafeDispatcher(options: SsrfSafeDispatcherOptions = {}): Agent {
  const lookupFn: DnsLookupAllFn = options.lookup ?? ((host, opts) => dnsLookup(host, opts));

  const safeLookup = (
    hostname: string,
    lookupOptions: LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ): void => {
    const clean = stripTrailingDotAndBrackets(hostname);
    if (isBlockedHostnameLabel(clean)) {
      callback(
        new Error(`SSRF protection blocked hostname: ${clean}`) as NodeJS.ErrnoException,
        "",
      );
      return;
    }

    if (isIP(clean) !== 0) {
      if (isPrivateOrReservedIp(clean)) {
        callback(
          new Error(
            `SSRF protection blocked private/reserved IP: ${clean}`,
          ) as NodeJS.ErrnoException,
          "",
        );
        return;
      }
      const family = isIP(clean) === 6 ? 6 : 4;
      if (lookupOptions.all) {
        callback(null, [{ address: clean, family }]);
      } else {
        callback(null, clean, family);
      }
      return;
    }

    void lookupFn(clean, { all: true })
      .then((records) => {
        if (!records || records.length === 0) {
          callback(
            new Error(`DNS lookup returned no addresses for ${clean}`) as NodeJS.ErrnoException,
            "",
          );
          return;
        }
        for (const rec of records) {
          if (isPrivateOrReservedIp(rec.address)) {
            callback(
              new Error(
                `SSRF protection blocked resolved private/reserved IP ${rec.address} for ${clean}`,
              ) as NodeJS.ErrnoException,
              "",
            );
            return;
          }
        }
        if (lookupOptions.all) {
          callback(null, records);
        } else {
          const primary = records[0]!;
          callback(null, primary.address, primary.family);
        }
      })
      .catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        callback(error as NodeJS.ErrnoException, "");
      });
  };

  return new Agent({
    connectTimeout: options.connectTimeoutMs ?? 5_000,
    headersTimeout: options.headersTimeoutMs ?? 10_000,
    bodyTimeout: options.bodyTimeoutMs ?? 10_000,
    connect: {
      lookup: safeLookup as never,
    },
  });
}

let defaultSsrfDispatcher: Agent | null = null;

function getDefaultSsrfDispatcher(): Agent {
  if (!defaultSsrfDispatcher || defaultSsrfDispatcher.closed || defaultSsrfDispatcher.destroyed) {
    defaultSsrfDispatcher = createSsrfSafeDispatcher();
  }
  return defaultSsrfDispatcher;
}

export interface SsrfSafeFetchInit extends Omit<UndiciRequestInit, "dispatcher"> {
  dispatcher?: Agent;
  requireHttps?: boolean;
}

/**
 * Performs an HTTP(S) request using `undici.fetch` paired with an `undici.Agent`
 * SSRF-safe dispatcher (`createSsrfSafeDispatcher`) so Node's global fetch vs undici@8
 * dispatcher incompatibility never occurs and DNS-rebinding is blocked on connect.
 */
export async function ssrfSafeFetch(
  url: string | URL,
  init: SsrfSafeFetchInit = {},
): Promise<UndiciResponse> {
  const { dispatcher, requireHttps, redirect, ...rest } = init;
  const rawUrl = typeof url === "string" ? url : url.toString();
  const safety = checkSsrfSafety(rawUrl, { requireHttps });
  if (!safety.ok || !safety.parsed) {
    throw new Error(safety.reason ?? "Blocked SSRF URL");
  }

  return undiciFetch(safety.parsed.toString(), {
    ...rest,
    dispatcher: dispatcher ?? getDefaultSsrfDispatcher(),
    redirect: redirect ?? "error",
  });
}

const REPO_SCOPED_GITHUB_HOSTS = new Set(["github.com", "www.github.com", "codeload.github.com"]);

export function matchesVerifiedGithubRepo(
  parsedUrl: URL,
  hostname: string,
  verifiedRepo?: VerifiedRepoRef | null,
): boolean {
  if (!verifiedRepo) return false;
  const expectedOwner = verifiedRepo.owner?.trim().toLowerCase();
  const expectedRepo = verifiedRepo.repo?.trim().toLowerCase();
  if (!expectedOwner || !expectedRepo) return false;
  if (!REPO_SCOPED_GITHUB_HOSTS.has(hostname)) return false;

  const segments = parsedUrl.pathname.split("/").filter(Boolean);
  if (segments.length < 2) return false;

  const [urlOwner, urlRepo] = segments;
  if (!urlOwner || !urlRepo) return false;

  return urlOwner.toLowerCase() === expectedOwner && urlRepo.toLowerCase() === expectedRepo;
}

export interface DownloadTrustInput {
  parsedUrl: URL;
  hostname: string;
  dangerousExtension: string | null;
  containsNullByte: boolean;
  isCommunityVerified?: boolean;
  verifiedRepo?: VerifiedRepoRef | null;
}

export interface DownloadTrustClassification {
  urlSafe: boolean;
  trustTier: TrustTier;
  isTrustedHost: boolean;
  warnings: string[];
  reasons: string[];
}

export function classifyDownloadTrust(input: DownloadTrustInput): DownloadTrustClassification {
  const hostAllowlisted = isTrustedHost(input.hostname);
  const repoVerified = matchesVerifiedGithubRepo(
    input.parsedUrl,
    input.hostname,
    input.verifiedRepo,
  );
  const isOfficialVerified = hostAllowlisted && repoVerified;

  const warnings: string[] = [];
  const reasons: string[] = [];

  let urlSafe = true;
  let trustTier: TrustTier;

  if (input.containsNullByte) {
    urlSafe = false;
    trustTier = "BLOCKED";
    reasons.push("Null byte detected in URL path or query parameters");
  } else if (input.dangerousExtension) {
    if (isOfficialVerified) {
      warnings.push(
        `Executable suffix (${input.dangerousExtension}) detected on verified repository; verify SHA-256 before running`,
      );
      trustTier = "UNVERIFIED_WARNING";
    } else {
      urlSafe = false;
      trustTier = "BLOCKED";
      reasons.push(
        `Dangerous executable suffix (${input.dangerousExtension}) is blocked on unverified host ${input.hostname}`,
      );
    }
  } else if (isOfficialVerified) {
    trustTier = "TRUSTED_OFFICIAL";
  } else if (input.isCommunityVerified) {
    trustTier = "COMMUNITY_VERIFIED";
  } else {
    warnings.push(
      hostAllowlisted
        ? `Host ${input.hostname} URL is not verified against the project's GitHub repository`
        : `Host ${input.hostname} is outside the trusted release allowlist`,
    );
    trustTier = "UNVERIFIED_WARNING";
  }

  return {
    urlSafe,
    trustTier,
    isTrustedHost: isOfficialVerified,
    warnings,
    reasons,
  };
}

/**
 * Validates a release/build/asset URL for SSRF safety, allowlist trust tier,
 * dangerous executable suffixes, and SHA-256 checksum requirements.
 */
export function validateAssetUrl(
  urlOrInput: string | ValidateAssetUrlInput,
  maybeOptions?: ValidateAssetUrlOptions,
): AssetUrlValidationResult {
  const input: ValidateAssetUrlInput =
    typeof urlOrInput === "string" ? { url: urlOrInput, ...maybeOptions } : urlOrInput;

  const ssrf = checkSsrfSafety(input.url, { requireHttps: input.requireHttps });
  if (!ssrf.ok || !ssrf.parsed || !ssrf.hostname) {
    return {
      safe: false,
      valid: false,
      urlSafe: false,
      sha256Valid: false,
      normalizedUrl: null,
      hostname: ssrf.hostname ?? null,
      trustTier: "BLOCKED",
      isTrustedHost: false,
      dangerousExtension: null,
      warnings: [],
      reasons: [ssrf.reason ?? "Blocked URL"],
    };
  }

  const normalizedUrl = ssrf.parsed.toString();
  const hostname = ssrf.hostname;
  const dangerousExtension = getDangerousExecutableExtension(ssrf.parsed);
  const containsNullByte = hasNullByte(ssrf.parsed.pathname) || hasNullByte(ssrf.parsed.search);

  const trust = classifyDownloadTrust({
    parsedUrl: ssrf.parsed,
    hostname,
    dangerousExtension,
    containsNullByte,
    isCommunityVerified: input.isCommunityVerified,
    verifiedRepo: input.verifiedRepo,
  });

  const warnings = [...trust.warnings];
  const reasons = [...trust.reasons];

  let sha256Valid = true;
  if (input.kind === "BUILD_BINARY") {
    if (!input.sha256 || !SHA256_HEX_REGEX.test(input.sha256)) {
      sha256Valid = false;
      reasons.push("BUILD_BINARY assets require a valid 64-character SHA-256 hex checksum");
    }
  }

  const safe = trust.urlSafe && sha256Valid;

  return {
    safe,
    valid: safe,
    urlSafe: trust.urlSafe,
    sha256Valid,
    normalizedUrl,
    hostname,
    trustTier: trust.trustTier,
    isTrustedHost: trust.isTrustedHost,
    dangerousExtension,
    warnings,
    reasons,
  };
}

/**
 * Validates a user-registered notification webhook URL for SSRF safety (requires HTTPS by default).
 */
export function validateWebhookUrl(
  url: string,
  options: SsrfSafetyOptions = {},
): WebhookUrlValidationResult {
  const ssrf = checkSsrfSafety(url, { requireHttps: options.requireHttps ?? true });
  if (!ssrf.ok || !ssrf.parsed || !ssrf.hostname) {
    return {
      valid: false,
      normalizedUrl: null,
      hostname: ssrf.hostname ?? null,
      reason: ssrf.reason ?? "Blocked webhook URL",
    };
  }

  return {
    valid: true,
    normalizedUrl: ssrf.parsed.toString(),
    hostname: ssrf.hostname,
  };
}
