import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import {
  and,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNotNull,
  lt,
  ne,
  or,
  sql as drizzleSql,
} from "drizzle-orm";
import { Address, beginCell, Cell, contractAddress, loadStateInit, toNano } from "@ton/core";
import { OctokitClient } from "@forkplay/provenance";
import {
  ApiErrorCode,
  isRailAssetCompatible,
  isValidTonAddress,
  MAX_CURATOR_BPS,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
  ZERO_ADDRESS,
  type ConfirmCryptoTransferRequest,
  type CreateCryptoTransferRequest,
  type CryptoTransferItem,
  type RecipientSearchItem,
  type TelegramWalletConnectRequest,
  type TonConnectTransactionPayload,
  type TransferRail,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import {
  checkoutSessions,
  creatorProfiles,
  cryptoTransfers,
  curationEntries,
  curationLists,
  custodialObligations,
  db,
  donations,
  patronAccessRequests,
  processedWebhookDeliveries,
  projects,
  projectTiers,
  splitConfigs,
  subscriptionPayments,
  subscriptions,
  tonProofNonces,
  userInteractions,
  users,
  type DbExecutor,
} from "../db/index.js";
import {
  acquireSubscriptionLock,
  assertProjectVisibleToCaller,
  computeSubscriptionExpiryMs,
  getFlattenedSplitsForProject,
  getProjectPayoutAddress,
} from "../routes/helpers.js";
import { getAllowedSiweDomains, toUserSummary } from "./auth/session.js";
import { contractAddresses, recordIndexedEventTx, verifyTxEvent } from "./blockchain/client.js";
import { recalculateProjectDiscoveryScore } from "./discovery.js";
import { dispatchNotification } from "./notifications/dispatcher.js";
import { recordSplitLedgerEntries } from "./payments/adapter.js";
import { recordServerInteractionBestEffort } from "./recommendations.js";
import { evaluateProjectUnlocks, revokePatronPrivateRepoAccessIfIneligible } from "./unlocks.js";
import { AppError } from "../utils/errors.js";

const TON_PROOF_NONCE_TTL_MS = 10 * 60 * 1000;
const TON_PROOF_MAX_SKEW_SECONDS = 900;
const TELEGRAM_INIT_DATA_MAX_AGE_SECONDS = 900;
const WALLET_PAY_WEBHOOK_MAX_SKEW_SECONDS = 300;
const TON_CHAIN_SENTINEL_ID = -1;
const MAX_INIT_DATA_REPLAY_CACHE = 50_000;

// Standard TON Wallet v1-v5 code hashes (hex, lowercase)
const STANDARD_TON_WALLET_CODE_HASHES = new Set<string>([
  "a0cfc2c48aee16a271f2cfc0b7382d81756cecb1017d077faaab3bb602f6868c", // v1R1
  "d4902fcc9fad74698fa8e353220a68da0dcf72e32bcb2eb9ee04217c17d3062c", // v1R2
  "587cc789eff1c84f46ec3797e45fc809a14ff5ae24f1e0c7a6a99cc9dc9061ff", // v1R3
  "5c9a5e68c108e18721a07c42f9956bfb39ad77ec6d624b60c576ec88eee65329", // v2R1
  "fe9530d3243853083ef2ef0b4c2908c0abf6fa1c31ea243aacaa5bf8c7d753f1", // v2R2
  "b61041a58a7980b946e8fb9e198e3c904d24799ffa36574ea4251c41a566f581", // v3R1
  "84dafa449f98a6987789ba232358072bc0f76dc4524002a5d0918b9a75d2d599", // v3R2
  "64dd54805522c5be8a9db59cea0105ccf0d08786ca79beb8cb79e880a8d7322d", // v4R1
  "feb5ff6820e2ff0d9483e7e0d62c817d846789fb4ae580c878866d959dabd5c0", // v4R2
  "f3d7ca53493deedac28b381986a849403cbac3d2c584779af081065af0ac4b93", // v5Beta
  "20834b7b72b112147e1b2fb457b84e74d1a30f04f737d4f62a668e9552d2b72f", // v5R1
]);

const usedTelegramInitDataHashes = new Map<string, number>();

function safeAsciiDigestEqual(
  providedRaw: string,
  expectedAscii: string,
  format: "hex" | "base64",
): boolean {
  const provided = providedRaw.trim();
  if (!provided) return false;
  if (format === "hex") {
    if (!/^[a-fA-F0-9]+$/.test(provided)) return false;
  } else {
    if (!/^[A-Za-z0-9+/=_-]+$/.test(provided)) return false;
  }
  const normalized = format === "hex" ? provided.toLowerCase() : provided;
  const bufA = Buffer.from(normalized, "utf8");
  const bufB = Buffer.from(expectedAscii, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// Canonical TON mainnet USDT Jetton Master (Tether USDt on TON)
const TON_USDT_JETTON_MASTER = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
// ASN.1 SPKI prefix for 32-byte raw Ed25519 public key
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function normalizeTelegramUsername(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, "").toLowerCase();
  return cleaned.length > 0 ? cleaned : null;
}

export function canonicalizeTonAddress(addr: string): string {
  const trimmed = addr.trim();
  const parsed = Address.parse(trimmed);
  if (trimmed.startsWith("UQ")) {
    return parsed.toString({ urlSafe: true, bounceable: false });
  }
  return parsed.toString({ urlSafe: true, bounceable: true });
}

function tonAddressVariants(addr: string): string[] {
  try {
    const parsed = Address.parse(addr.trim());
    return Array.from(
      new Set([
        addr.trim(),
        parsed.toString({ urlSafe: true, bounceable: true }),
        parsed.toString({ urlSafe: true, bounceable: false }),
        parsed.toRawString(),
      ]),
    );
  } catch {
    return [addr.trim()];
  }
}

function tonAddressesEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    return Address.parse(a.trim()).equals(Address.parse(b.trim()));
  } catch {
    return a.trim().toLowerCase() === b.trim().toLowerCase();
  }
}

function parseDecimalToBaseUnits(amountStr: string, decimals: number): bigint {
  const trimmed = amountStr.trim();
  const match = trimmed.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, `Invalid decimal amount: ${amountStr}`);
  }
  const whole = match[1]!;
  const frac = (match[2] ?? "").slice(0, decimals).padEnd(decimals, "0");
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac || "0");
}

export async function issueTonProofChallenge(): Promise<{
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TON_PROOF_NONCE_TTL_MS);

  // Prune expired nonces opportunistically so ton_proof_nonces stays bounded
  await db.delete(tonProofNonces).where(lt(tonProofNonces.expiresAt, now));

  const nonce = randomBytes(32).toString("hex");
  await db.insert(tonProofNonces).values({
    nonce,
    expiresAt,
  });

  return {
    nonce,
    issuedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

export async function consumeTonProofNonce(nonce: string): Promise<boolean> {
  const now = new Date();
  const deleted = await db
    .delete(tonProofNonces)
    .where(and(eq(tonProofNonces.nonce, nonce), gt(tonProofNonces.expiresAt, now)))
    .returning({ nonce: tonProofNonces.nonce });

  return deleted.length > 0;
}

function extractEd25519PubkeyFromStateInitData(
  dataCell: Cell | null | undefined,
  expectedHexPubkey?: string,
): Buffer | null {
  if (!dataCell) return null;
  const slice = dataCell.beginParse();
  const totalBits = slice.remainingBits;
  if (totalBits < 256) return null;

  // Candidate bit offsets across standard TON wallet versions:
  // v3R1/v3R2/v4R1/v4R2: seqno(32) + subwallet_id(32) + pubkey(256) => offset 64
  // v5R1: is_signature_allowed(1) + seqno(32) + subwallet_id(32) + pubkey(256) => offset 65
  // v1/v2: seqno(32) + pubkey(256) => offset 32
  // minimal/raw: pubkey(256) => offset 0
  const candidateOffsets: number[] = [];
  if (totalBits === 320 || totalBits === 321) candidateOffsets.push(64);
  if (totalBits === 322) candidateOffsets.push(65);
  if (totalBits === 288) candidateOffsets.push(32);
  if (totalBits === 256) candidateOffsets.push(0);
  for (const fallbackOffset of [64, 65, 32, 0]) {
    if (totalBits >= fallbackOffset + 256 && !candidateOffsets.includes(fallbackOffset)) {
      candidateOffsets.push(fallbackOffset);
    }
  }

  for (const offset of candidateOffsets) {
    const s = dataCell.beginParse();
    if (offset > 0) s.skip(offset);
    const keyBuf = s.loadBuffer(32);
    if (expectedHexPubkey) {
      if (keyBuf.toString("hex").toLowerCase() === expectedHexPubkey.toLowerCase()) {
        return keyBuf;
      }
    } else {
      return keyBuf;
    }
  }

  return null;
}

async function fetchPublicKeyFromTonApi(tonAddress: string): Promise<Buffer | null> {
  const apiUrl = env.TON_API_URL.trim().replace(/\/+$/, "");
  if (!apiUrl) return null;

  try {
    const headers: Record<string, string> = { accept: "application/json" };
    if (env.TON_API_KEY.trim()) {
      headers.authorization = `Bearer ${env.TON_API_KEY.trim()}`;
      headers["X-API-Key"] = env.TON_API_KEY.trim();
    }
    const res = await fetch(`${apiUrl}/v2/accounts/${encodeURIComponent(tonAddress)}/publickey`, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = (await res.json()) as { public_key?: string };
      if (data.public_key && /^[a-fA-F0-9]{64}$/.test(data.public_key)) {
        return Buffer.from(data.public_key, "hex");
      }
    }
    const methodRes = await fetch(
      `${apiUrl}/v2/blockchain/accounts/${encodeURIComponent(tonAddress)}/methods/get_public_key`,
      { headers, signal: AbortSignal.timeout(5000) },
    );
    if (methodRes.ok) {
      const methodData = (await methodRes.json()) as {
        decoded?: { public_key?: string | number | bigint };
        stack?: Array<{ type?: string; num?: string }>;
      };
      const rawKey =
        methodData.decoded?.public_key ??
        methodData.stack?.find((s) => s.type === "num" && s.num)?.num;
      if (rawKey !== undefined && rawKey !== null) {
        const hex =
          typeof rawKey === "string" && rawKey.startsWith("0x")
            ? rawKey.slice(2).padStart(64, "0")
            : /^[a-fA-F0-9]{64}$/.test(String(rawKey))
              ? String(rawKey)
              : BigInt(rawKey).toString(16).padStart(64, "0");
        if (/^[a-fA-F0-9]{64}$/.test(hex)) {
          return Buffer.from(hex, "hex");
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function buildTonProofSigningDigest(params: {
  address: Address;
  domainLengthBytes: number;
  domainValue: string;
  timestamp: number;
  payload: string;
}): Buffer {
  const wcBuf = Buffer.alloc(4);
  wcBuf.writeInt32BE(params.address.workChain, 0);

  const domainLenBuf = Buffer.alloc(4);
  domainLenBuf.writeUInt32LE(params.domainLengthBytes, 0);

  const domainValBuf = Buffer.from(params.domainValue, "utf8");

  const tsBuf = Buffer.alloc(8);
  tsBuf.writeBigUInt64LE(BigInt(params.timestamp), 0);

  const payloadBuf = Buffer.from(params.payload, "utf8");

  const message = Buffer.concat([
    Buffer.from("ton-proof-item-v2/", "utf8"),
    wcBuf,
    params.address.hash,
    domainLenBuf,
    domainValBuf,
    tsBuf,
    payloadBuf,
  ]);

  const msgHash = createHash("sha256").update(message).digest();
  const fullMsg = Buffer.concat([
    Buffer.from([0xff, 0xff]),
    Buffer.from("ton-connect", "utf8"),
    msgHash,
  ]);
  return createHash("sha256").update(fullMsg).digest();
}

export async function verifyTonConnectProof(input: {
  tonAddress: string;
  walletStateInit: string;
  publicKey?: string;
  tonProof: {
    timestamp: number;
    domain: { lengthBytes: number; value: string };
    signature: string;
    payload: string;
  };
}): Promise<{ canonicalAddress: string }> {
  const { tonAddress, walletStateInit, publicKey, tonProof } = input;

  // (a) Verify domain against allowlist & byte length
  const allowedDomains = getAllowedSiweDomains();
  if (!allowedDomains.has(tonProof.domain.value.toLowerCase())) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      `TON Proof domain "${tonProof.domain.value}" is not allowlisted`,
    );
  }
  const actualDomainBytes = Buffer.byteLength(tonProof.domain.value, "utf8");
  if (tonProof.domain.lengthBytes !== actualDomainBytes) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "TON Proof domain.lengthBytes does not match UTF-8 byte length",
    );
  }

  // (b) Verify timestamp within +/-15 min
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - tonProof.timestamp) > TON_PROOF_MAX_SKEW_SECONDS) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "TON Proof timestamp is expired or outside permitted skew",
    );
  }

  // (c) Parse address & verify StateInit hash === Address.parse(tonAddress).hash
  let parsedAddress: Address;
  try {
    parsedAddress = Address.parse(tonAddress);
  } catch {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid TON address");
  }

  let stateInitCell: Cell;
  let stateInit: ReturnType<typeof loadStateInit>;
  try {
    stateInitCell = Cell.fromBase64(walletStateInit);
    stateInit = loadStateInit(stateInitCell.beginParse());
  } catch {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed walletStateInit BOC");
  }

  const derivedAddress = contractAddress(parsedAddress.workChain, stateInit);
  if (!derivedAddress.hash.equals(parsedAddress.hash)) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "walletStateInit contract address hash does not match tonAddress",
    );
  }

  // (d) Atomically consume nonce from ton_proof_nonces
  const nonceConsumed = await consumeTonProofNonce(tonProof.payload);
  if (!nonceConsumed) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "Invalid or expired TON Proof challenge nonce",
    );
  }

  // (e) Extract Ed25519 public key ONLY for allowlisted standard wallet v1-v5 code hashes;
  // otherwise require verified live TonAPI get_public_key / publickey resolution.
  const codeHashHex = stateInit.code ? stateInit.code.hash().toString("hex").toLowerCase() : null;
  const isStandardWalletCode = Boolean(
    codeHashHex && STANDARD_TON_WALLET_CODE_HASHES.has(codeHashHex),
  );

  let pubkeyBuf: Buffer | null = isStandardWalletCode
    ? extractEd25519PubkeyFromStateInitData(stateInit.data, publicKey)
    : null;
  if (!pubkeyBuf) {
    const apiPubkey = await fetchPublicKeyFromTonApi(parsedAddress.toRawString());
    if (apiPubkey) {
      if (publicKey && apiPubkey.toString("hex").toLowerCase() !== publicKey.toLowerCase()) {
        throw new AppError(
          401,
          ApiErrorCode.INVALID_SIGNATURE,
          "Provided publicKey does not match on-chain wallet public key",
        );
      }
      pubkeyBuf = apiPubkey;
    }
  }

  if (!pubkeyBuf || pubkeyBuf.length !== 32) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      isStandardWalletCode
        ? "Unable to extract Ed25519 public key from walletStateInit"
        : "Unsupported TON wallet contract code hash and live TonAPI public key unavailable",
    );
  }

  // (f) Verify ton-proof-item-v2 Ed25519 signature
  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(tonProof.signature, "base64");
  } catch {
    throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "Invalid TON Proof signature encoding");
  }
  if (sigBuf.length !== 64) {
    throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "TON Proof signature must be 64 bytes");
  }

  const digest = buildTonProofSigningDigest({
    address: parsedAddress,
    domainLengthBytes: tonProof.domain.lengthBytes,
    domainValue: tonProof.domain.value,
    timestamp: tonProof.timestamp,
    payload: tonProof.payload,
  });

  const spkiKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, pubkeyBuf]),
    format: "der",
    type: "spki",
  });

  const valid = cryptoVerify(null, digest, spkiKey, sigBuf);
  if (!valid) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "TON Proof Ed25519 signature verification failed",
    );
  }

  return { canonicalAddress: canonicalizeTonAddress(tonAddress) };
}

export function verifyTelegramWebAppInitData(initData: string): {
  telegramUserId: string;
  telegramUsername: string | null;
  displayName: string;
  initDataHash: string;
} {
  const botToken = env.TELEGRAM_BOT_TOKEN.trim();
  if (!botToken) {
    throw new AppError(
      501,
      ApiErrorCode.NOT_CONFIGURED,
      "TELEGRAM_BOT_TOKEN is not configured; Telegram Mini App verification is disabled",
    );
  }

  const params = new URLSearchParams(initData);
  const hashHex = params.get("hash");
  const authDateRaw = params.get("auth_date");
  const userRaw = params.get("user");

  if (!hashHex || !/^[a-fA-F0-9]{64}$/.test(hashHex) || !authDateRaw || !userRaw) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Malformed Telegram WebApp initData (hash, auth_date, and user are required)",
    );
  }

  const authDate = Number.parseInt(authDateRaw, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !Number.isFinite(authDate) ||
    nowSec - authDate > TELEGRAM_INIT_DATA_MAX_AGE_SECONDS ||
    authDate - nowSec > 300
  ) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "Telegram initData auth_date is expired",
    );
  }

  const checkEntries: string[] = [];
  for (const [k, v] of params.entries()) {
    if (k === "hash") continue;
    checkEntries.push(`${k}=${v}`);
  }
  checkEntries.sort();
  const dataCheckString = checkEntries.join("\n");

  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHex = createHmac("sha256", secretKey).update(dataCheckString).digest("hex");

  const providedBuf = Buffer.from(hashHex.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "hex");
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "Telegram WebApp initData HMAC verification failed",
    );
  }

  // Enforce 15-min replay guard so initData cannot be replayed after logout
  const nowMs = Date.now();
  for (const [cachedHash, expiresAtMs] of usedTelegramInitDataHashes.entries()) {
    if (expiresAtMs <= nowMs) {
      usedTelegramInitDataHashes.delete(cachedHash);
    }
  }
  const normalizedHash = hashHex.toLowerCase();
  if (usedTelegramInitDataHashes.has(normalizedHash)) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "Telegram WebApp initData has already been used",
    );
  }

  let parsedUser: {
    id?: number | string;
    username?: string;
    first_name?: string;
    last_name?: string;
  };
  try {
    parsedUser = JSON.parse(userRaw) as typeof parsedUser;
  } catch {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed user JSON in initData");
  }

  if (!parsedUser.id) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Telegram initData user.id is missing");
  }

  if (usedTelegramInitDataHashes.size >= MAX_INIT_DATA_REPLAY_CACHE) {
    const oldestKey = usedTelegramInitDataHashes.keys().next().value;
    if (oldestKey) usedTelegramInitDataHashes.delete(oldestKey);
  }
  usedTelegramInitDataHashes.set(
    normalizedHash,
    Math.min(
      nowMs + TELEGRAM_INIT_DATA_MAX_AGE_SECONDS * 1000,
      (authDate + TELEGRAM_INIT_DATA_MAX_AGE_SECONDS) * 1000,
    ),
  );

  const telegramUserId = String(parsedUser.id);
  const telegramUsername = normalizeTelegramUsername(parsedUser.username);
  const fullName = [parsedUser.first_name, parsedUser.last_name].filter(Boolean).join(" ").trim();
  const displayName =
    fullName || (telegramUsername ? `@${telegramUsername}` : `TG-${telegramUserId}`);

  return { telegramUserId, telegramUsername, displayName, initDataHash: normalizedHash };
}

export function deriveDemoTonAddress(seedKey: string): string {
  const hash = createHash("sha256").update(`forkplay-demo-ton:${seedKey.toLowerCase()}`).digest();
  return new Address(0, hash).toString({ urlSafe: true, bounceable: false });
}

export async function connectTelegramWallet(params: {
  caller: typeof users.$inferSelect | null;
  body: TelegramWalletConnectRequest;
}): Promise<{
  user: typeof users.$inferSelect;
  linked: boolean;
  mode: TelegramWalletConnectRequest["mode"];
}> {
  const { caller, body } = params;

  let verifiedTelegramUserId: string | null = null;
  let verifiedTelegramUsername: string | null = null;
  let verifiedTonAddress: string | null = null;
  let suggestedDisplayName: string | null = null;
  let webAppInitDataHash: string | null = null;

  if (body.mode === "ton_connect") {
    const { canonicalAddress } = await verifyTonConnectProof({
      tonAddress: body.tonAddress,
      walletStateInit: body.walletStateInit,
      publicKey: body.publicKey,
      tonProof: body.tonProof,
    });
    verifiedTonAddress = canonicalAddress;
    // Never accept self-asserted telegramUsername in ton_connect mode (prevents @handle squatting)
    verifiedTelegramUsername = null;
    suggestedDisplayName = `${canonicalAddress.slice(0, 6)}...${canonicalAddress.slice(-4)}`;
  } else if (body.mode === "telegram_webapp") {
    const tg = verifyTelegramWebAppInitData(body.initData);
    verifiedTelegramUserId = tg.telegramUserId;
    verifiedTelegramUsername = tg.telegramUsername;
    webAppInitDataHash = tg.initDataHash;
    // Never accept unverified tonAddress without ton_proof (prevents account takeover)
    verifiedTonAddress = null;
    suggestedDisplayName = tg.displayName;
  } else {
    // mode === "demo"
    if (!env.ENABLE_DEV_AUTH || env.NODE_ENV === "production") {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Demo Telegram @wallet connection is disabled in this environment",
      );
    }
    const cleanUsername = normalizeTelegramUsername(body.telegramUsername);
    if (!cleanUsername) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "telegramUsername is required");
    }
    verifiedTelegramUsername = cleanUsername;
    verifiedTelegramUserId =
      body.telegramUserId?.trim() ||
      `demo_tg_${createHash("sha256").update(cleanUsername).digest("hex").slice(0, 12)}`;
    verifiedTonAddress = body.tonAddress
      ? canonicalizeTonAddress(body.tonAddress)
      : deriveDemoTonAddress(cleanUsername);
    suggestedDisplayName = `@${cleanUsername}`;
  }

  return db.transaction(async (tx) => {
    if (webAppInitDataHash) {
      await tx
        .delete(processedWebhookDeliveries)
        .where(
          and(
            eq(processedWebhookDeliveries.eventName, "TELEGRAM_WEBAPP_INIT_DATA"),
            lt(
              processedWebhookDeliveries.createdAt,
              new Date(Date.now() - (TELEGRAM_INIT_DATA_MAX_AGE_SECONDS + 60) * 1000),
            ),
          ),
        );
      const replayInserted = await tx
        .insert(processedWebhookDeliveries)
        .values({
          deliveryId: `tg_webapp:${webAppInitDataHash}`,
          eventName: "TELEGRAM_WEBAPP_INIT_DATA",
        })
        .onConflictDoNothing({ target: processedWebhookDeliveries.deliveryId })
        .returning({ deliveryId: processedWebhookDeliveries.deliveryId });

      if (replayInserted.length === 0) {
        throw new AppError(
          401,
          ApiErrorCode.INVALID_SIGNATURE,
          "Telegram WebApp initData has already been used",
        );
      }
    }

    const findUserByTon = async (tonAddr: string, excludeUserId?: string) => {
      const variants = tonAddressVariants(tonAddr);
      const cond = excludeUserId
        ? and(inArray(users.tonWalletAddress, variants), ne(users.id, excludeUserId))
        : inArray(users.tonWalletAddress, variants);
      const [found] = await tx.select().from(users).where(cond).limit(1);
      return found ?? null;
    };

    if (caller) {
      // Link to currently authenticated user
      if (verifiedTelegramUserId) {
        const [conflictTgId] = await tx
          .select()
          .from(users)
          .where(and(eq(users.telegramUserId, verifiedTelegramUserId), ne(users.id, caller.id)))
          .limit(1);
        if (conflictTgId) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            "Telegram account is already linked to another ForkPlay user",
          );
        }
      }

      if (verifiedTonAddress) {
        const conflictTon = await findUserByTon(verifiedTonAddress, caller.id);
        if (conflictTon) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            "TON wallet address is already linked to another ForkPlay user",
          );
        }
      }

      if (verifiedTelegramUsername) {
        const [conflictHandle] = await tx
          .select()
          .from(users)
          .where(
            and(ilike(users.telegramUsername, verifiedTelegramUsername), ne(users.id, caller.id)),
          )
          .limit(1);
        if (conflictHandle) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Telegram username @${verifiedTelegramUsername} is already linked to another user`,
          );
        }
      }

      const [updated] = await tx
        .update(users)
        .set({
          ...(verifiedTelegramUserId ? { telegramUserId: verifiedTelegramUserId } : {}),
          ...(verifiedTelegramUsername ? { telegramUsername: verifiedTelegramUsername } : {}),
          ...(verifiedTonAddress ? { tonWalletAddress: verifiedTonAddress } : {}),
          tonWalletConnectedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(users.id, caller.id))
        .returning();

      return { user: updated!, linked: true, mode: body.mode };
    }

    // Unauthenticated login-or-create
    let matchedByTgId: typeof users.$inferSelect | null = null;
    if (verifiedTelegramUserId) {
      const [found] = await tx
        .select()
        .from(users)
        .where(eq(users.telegramUserId, verifiedTelegramUserId))
        .limit(1);
      matchedByTgId = found ?? null;
    }

    // Only match existing accounts by TON address when cryptographically proven (ton_connect) or dev demo
    let matchedByTon: typeof users.$inferSelect | null = null;
    if (verifiedTonAddress && (body.mode === "ton_connect" || body.mode === "demo")) {
      matchedByTon = await findUserByTon(verifiedTonAddress);
    }

    if (matchedByTgId && matchedByTon && matchedByTgId.id !== matchedByTon.id) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        "Telegram account and TON wallet belong to different ForkPlay users",
      );
    }

    let targetUser = matchedByTgId ?? matchedByTon;

    // In demo mode only, allow matching seeded users by telegramUsername
    if (!targetUser && body.mode === "demo" && verifiedTelegramUsername) {
      const [foundByHandle] = await tx
        .select()
        .from(users)
        .where(ilike(users.telegramUsername, verifiedTelegramUsername))
        .limit(1);
      targetUser = foundByHandle ?? null;
    }

    if (targetUser) {
      if (verifiedTelegramUsername) {
        const [conflictHandle] = await tx
          .select()
          .from(users)
          .where(
            and(
              ilike(users.telegramUsername, verifiedTelegramUsername),
              ne(users.id, targetUser.id),
            ),
          )
          .limit(1);
        if (conflictHandle) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Telegram username @${verifiedTelegramUsername} is already linked to another user`,
          );
        }
      }

      const [updated] = await tx
        .update(users)
        .set({
          ...(verifiedTelegramUserId && !targetUser.telegramUserId
            ? { telegramUserId: verifiedTelegramUserId }
            : {}),
          ...(verifiedTelegramUsername ? { telegramUsername: verifiedTelegramUsername } : {}),
          ...(verifiedTonAddress && !targetUser.tonWalletAddress
            ? { tonWalletAddress: verifiedTonAddress }
            : {}),
          tonWalletConnectedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(users.id, targetUser.id))
        .returning();

      return { user: updated!, linked: false, mode: body.mode };
    }

    if (verifiedTelegramUsername) {
      const [conflictHandle] = await tx
        .select()
        .from(users)
        .where(ilike(users.telegramUsername, verifiedTelegramUsername))
        .limit(1);
      if (conflictHandle) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Telegram username @${verifiedTelegramUsername} is already linked to another user`,
        );
      }
    }

    const [created] = await tx
      .insert(users)
      .values({
        telegramUserId: verifiedTelegramUserId,
        telegramUsername: verifiedTelegramUsername,
        tonWalletAddress: verifiedTonAddress,
        tonWalletConnectedAt: new Date(),
        displayName: suggestedDisplayName ?? "Telegram Wallet User",
      })
      .returning();

    return { user: created!, linked: false, mode: body.mode };
  });
}

export async function disconnectTelegramWallet(userId: string): Promise<typeof users.$inferSelect> {
  const [existing] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!existing) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, "User not found");
  }
  if (!existing.walletAddress && !existing.githubId) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Cannot disconnect Telegram wallet when it is your only authentication method; link an EVM wallet or GitHub account first",
    );
  }

  const [updated] = await db
    .update(users)
    .set({
      telegramUserId: null,
      telegramUsername: null,
      tonWalletAddress: null,
      tonWalletConnectedAt: null,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId))
    .returning();

  if (!updated) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, "User not found");
  }
  return updated;
}

export async function searchTransferRecipients(
  rawQuery: string,
  limit: number,
  excludeUserId?: string,
): Promise<RecipientSearchItem[]> {
  const q = rawQuery.trim();
  const cleanQ = q.replace(/^@+/, "");
  const safeLimit = Math.max(1, Math.min(20, limit));

  const whereClause = cleanQ
    ? or(
        ilike(users.telegramUsername, `%${cleanQ}%`),
        ilike(users.githubLogin, `%${cleanQ}%`),
        ilike(users.displayName, `%${q}%`),
        ilike(users.tonWalletAddress, `%${q}%`),
        ilike(users.walletAddress, `%${q}%`),
      )
    : or(
        ne(users.tonWalletAddress, ""),
        ne(users.telegramUsername, ""),
        ne(users.walletAddress, ""),
      );

  const rows = await db
    .select()
    .from(users)
    .where(excludeUserId ? and(whereClause, ne(users.id, excludeUserId)) : whereClause)
    .orderBy(desc(users.reputationScore), users.displayName)
    .limit(safeLimit);

  const userIds = rows.map((u) => u.id);
  const profileRows =
    userIds.length > 0
      ? await db
          .select({
            userId: creatorProfiles.userId,
            tributeUrl: creatorProfiles.tributeUrl,
            tributeDonateUrl: creatorProfiles.tributeDonateUrl,
          })
          .from(creatorProfiles)
          .where(inArray(creatorProfiles.userId, userIds))
      : [];
  const profileMap = new Map(profileRows.map((p) => [p.userId, p]));

  return rows.map((u) => {
    const profile = profileMap.get(u.id);
    const tributeUrl = profile?.tributeUrl ?? null;
    const tributeDonateUrl = profile?.tributeDonateUrl ?? null;
    const supportedRails: TransferRail[] = [];
    if (u.tonWalletAddress) {
      supportedRails.push("TELEGRAM_WALLET_TON", "TELEGRAM_WALLET_USDT", "TELEGRAM_WALLET_PAY");
    } else if (u.telegramUsername) {
      supportedRails.push("TELEGRAM_WALLET_PAY");
    }
    if (tributeUrl || tributeDonateUrl || u.telegramUsername) {
      supportedRails.push("TELEGRAM_TRIBUTE");
    }
    if (u.walletAddress) {
      supportedRails.push("EVM_USDC_P2P");
    }
    return {
      userId: u.id,
      displayName: u.displayName,
      githubLogin: u.githubLogin,
      telegramUsername: u.telegramUsername ?? null,
      tonWalletAddress: u.tonWalletAddress ?? null,
      walletAddress: u.walletAddress,
      avatarUrl: u.avatarUrl,
      tributeUrl,
      tributeDonateUrl,
      supportedRails,
    };
  });
}

async function resolveSenderUsdtJettonWallet(senderTonAddress: string): Promise<string> {
  const apiUrl = env.TON_API_URL.trim().replace(/\/+$/, "");
  if (apiUrl) {
    const headers: Record<string, string> = { accept: "application/json" };
    if (env.TON_API_KEY.trim()) {
      headers.authorization = `Bearer ${env.TON_API_KEY.trim()}`;
      headers["X-API-Key"] = env.TON_API_KEY.trim();
    }
    const res = await fetch(
      `${apiUrl}/v2/accounts/${encodeURIComponent(senderTonAddress)}/jettons/${encodeURIComponent(TON_USDT_JETTON_MASTER)}`,
      { headers, signal: AbortSignal.timeout(5000) },
    );
    if (res.ok) {
      const data = (await res.json()) as { wallet_address?: { address?: string } };
      if (data.wallet_address?.address) {
        return canonicalizeTonAddress(data.wallet_address.address);
      }
    }
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Unable to resolve sender USDT Jetton wallet via TON_API_URL",
    );
  }

  if (env.NODE_ENV !== "production" && env.ENABLE_DEV_AUTH) {
    const hash = createHash("sha256")
      .update(`jetton:${TON_USDT_JETTON_MASTER}:${Address.parse(senderTonAddress).toRawString()}`)
      .digest();
    return new Address(0, hash).toString({ urlSafe: true, bounceable: true });
  }

  throw new AppError(
    501,
    ApiErrorCode.NOT_CONFIGURED,
    "TON_API_URL is required in production to resolve USDT Jetton wallets",
  );
}

async function createTelegramWalletPayOrder(params: {
  amount: string;
  currency: "TON" | "USDT";
  description: string;
  externalId: string;
  telegramUserId?: string | null;
}): Promise<{ externalOrderId: string; payLink: string }> {
  const apiKey = env.TELEGRAM_WALLET_PAY_API_KEY.trim();
  if (apiKey) {
    const parsedCustomerTgId =
      params.telegramUserId && /^\d+$/.test(params.telegramUserId.trim())
        ? Number(params.telegramUserId.trim())
        : null;
    const orderPayload: Record<string, unknown> = {
      amount: {
        currencyCode: params.currency,
        amount: params.amount,
      },
      description: params.description.slice(0, 100),
      returnUrl: `${env.WEB_PUBLIC_URL}/wallet`,
      failReturnUrl: `${env.WEB_PUBLIC_URL}/wallet?status=failed`,
      externalId: params.externalId,
      timeoutSeconds: 1800,
    };
    if (
      parsedCustomerTgId !== null &&
      Number.isSafeInteger(parsedCustomerTgId) &&
      parsedCustomerTgId > 0
    ) {
      orderPayload.customerTelegramUserId = parsedCustomerTgId;
    }

    const res = await fetch("https://pay.wallet.tg/wpay/store-api/v1/order", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Wpay-Store-Api-Key": apiKey,
      },
      body: JSON.stringify(orderPayload),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        `Telegram Wallet Pay order creation failed (HTTP ${res.status})`,
      );
    }
    const json = (await res.json()) as {
      data?: { id?: string | number; payLink?: string; directPayLink?: string };
    };
    const orderId = json.data?.id ? String(json.data.id) : params.externalId;
    const payLink = json.data?.directPayLink ?? json.data?.payLink;
    if (!payLink) {
      throw new AppError(502, ApiErrorCode.INTERNAL_ERROR, "Wallet Pay response missing payLink");
    }
    return { externalOrderId: orderId, payLink };
  }

  if (env.NODE_ENV !== "production" && env.ENABLE_DEV_AUTH) {
    const externalOrderId = `wpay_dev_${randomUUID().slice(0, 12)}`;
    return {
      externalOrderId,
      payLink: `https://t.me/wallet?startattach=${externalOrderId}`,
    };
  }

  throw new AppError(
    501,
    ApiErrorCode.NOT_CONFIGURED,
    "TELEGRAM_WALLET_PAY_API_KEY is not configured in production",
  );
}

async function hydrateTransferItems(
  rows: Array<typeof cryptoTransfers.$inferSelect>,
): Promise<CryptoTransferItem[]> {
  if (rows.length === 0) return [];

  const userIds = new Set<string>();
  const projectIds = new Set<string>();
  for (const r of rows) {
    if (r.senderId) userIds.add(r.senderId);
    if (r.recipientUserId) userIds.add(r.recipientUserId);
    if (r.projectId) projectIds.add(r.projectId);
  }

  const [userRows, projectRows] = await Promise.all([
    userIds.size > 0
      ? db
          .select()
          .from(users)
          .where(inArray(users.id, [...userIds]))
      : [],
    projectIds.size > 0
      ? db
          .select({ id: projects.id, slug: projects.slug, title: projects.title })
          .from(projects)
          .where(inArray(projects.id, [...projectIds]))
      : [],
  ]);

  const userMap = new Map(userRows.map((u) => [u.id, toUserSummary(u)]));
  const projMap = new Map(projectRows.map((p) => [p.id, p]));

  return rows.map((r) => {
    const proj = r.projectId ? projMap.get(r.projectId) : undefined;
    return {
      id: r.id,
      senderId: r.senderId,
      recipientUserId: r.recipientUserId,
      projectId: r.projectId,
      projectSlug: proj?.slug ?? null,
      projectTitle: proj?.title ?? null,
      rail: r.rail,
      asset: r.asset,
      amount: r.amount,
      senderAddress: r.senderAddress,
      recipientAddress: r.recipientAddress,
      recipientTelegramUsername: r.recipientTelegramUsername,
      memo: r.memo,
      txHash: r.txHash,
      externalOrderId: r.externalOrderId,
      paymentLink: r.paymentLink,
      status: r.status,
      sender: r.senderId ? (userMap.get(r.senderId) ?? null) : null,
      recipient: r.recipientUserId ? (userMap.get(r.recipientUserId) ?? null) : null,
      createdAt: r.createdAt.toISOString(),
      confirmedAt: r.confirmedAt ? r.confirmedAt.toISOString() : null,
    };
  });
}

export async function createCryptoTransfer(
  sender: typeof users.$inferSelect,
  input: CreateCryptoTransferRequest,
): Promise<{
  transfer: CryptoTransferItem;
  tonConnectTx: TonConnectTransactionPayload | null;
  telegramDeepLink: string | null;
  payLink: string | null;
}> {
  if (!isRailAssetCompatible(input.rail, input.asset)) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `Asset ${input.asset} is not compatible with rail ${input.rail}`,
    );
  }

  let recipientUser: typeof users.$inferSelect | null = null;
  if (input.recipientUserId) {
    const [found] = await db
      .select()
      .from(users)
      .where(eq(users.id, input.recipientUserId))
      .limit(1);
    if (!found) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Recipient user not found");
    }
    recipientUser = found;
  } else if (input.recipientTelegramUsername) {
    const clean = normalizeTelegramUsername(input.recipientTelegramUsername);
    if (clean) {
      const [found] = await db
        .select()
        .from(users)
        .where(ilike(users.telegramUsername, clean))
        .limit(1);
      recipientUser = found ?? null;
    }
  } else if (input.recipientAddress) {
    const rawAddr = input.recipientAddress.trim();
    if (/^0x[a-fA-F0-9]{40}$/.test(rawAddr)) {
      const [found] = await db
        .select()
        .from(users)
        .where(eq(users.walletAddress, rawAddr.toLowerCase()))
        .limit(1);
      recipientUser = found ?? null;
    } else if (isValidTonAddress(rawAddr)) {
      const [found] = await db
        .select()
        .from(users)
        .where(inArray(users.tonWalletAddress, tonAddressVariants(rawAddr)))
        .limit(1);
      recipientUser = found ?? null;
    }
  }

  if (recipientUser && recipientUser.id === sender.id) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Self-transfers are not allowed");
  }

  let projectRow: typeof projects.$inferSelect | null = null;
  let projectPayoutAddress: string | null = null;
  if (input.projectSlug) {
    const [foundProj] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, input.projectSlug))
      .limit(1);
    if (!foundProj) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${input.projectSlug}" not found`);
    }
    assertProjectVisibleToCaller(foundProj, sender);
    projectPayoutAddress = await getProjectPayoutAddress(foundProj.id, foundProj.creatorId);
    projectRow = foundProj;
  }

  if (recipientUser && input.recipientTelegramUsername) {
    const providedTg = normalizeTelegramUsername(input.recipientTelegramUsername);
    const userTg = normalizeTelegramUsername(recipientUser.telegramUsername);
    if (providedTg && (!userTg || providedTg.toLowerCase() !== userTg.toLowerCase())) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Provided recipientTelegramUsername does not match resolved recipient user",
      );
    }
  }

  if (recipientUser && input.recipientAddress?.trim()) {
    const providedAddr = input.recipientAddress.trim();
    if (input.rail === "EVM_USDC_P2P") {
      const matchesUserWallet = Boolean(
        recipientUser.walletAddress &&
        providedAddr.toLowerCase() === recipientUser.walletAddress.toLowerCase(),
      );
      const matchesProjectPayout = Boolean(
        projectRow &&
        projectPayoutAddress &&
        recipientUser.id === projectRow.creatorId &&
        providedAddr.toLowerCase() === projectPayoutAddress.toLowerCase(),
      );
      if (!matchesUserWallet && !matchesProjectPayout) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Provided recipientAddress does not match resolved recipient user's EVM wallet",
        );
      }
    } else {
      if (
        !recipientUser.tonWalletAddress ||
        !isValidTonAddress(providedAddr) ||
        !tonAddressesEqual(providedAddr, recipientUser.tonWalletAddress)
      ) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Provided recipientAddress does not match resolved recipient user's TON wallet",
        );
      }
    }
  }

  if (projectRow) {
    if (input.rail === "EVM_USDC_P2P") {
      const rawDestEvm = (
        input.recipientAddress?.trim() ||
        recipientUser?.walletAddress ||
        ""
      ).toLowerCase();
      if (
        !rawDestEvm ||
        !projectPayoutAddress ||
        rawDestEvm !== projectPayoutAddress.toLowerCase()
      ) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "EVM_USDC_P2P transfer with projectSlug must target the project payout address",
        );
      }
      if (!recipientUser && !input.recipientUserId && !input.recipientTelegramUsername) {
        const [creatorUser] = await db
          .select()
          .from(users)
          .where(eq(users.id, projectRow.creatorId))
          .limit(1);
        recipientUser = creatorUser ?? null;
        if (recipientUser && recipientUser.id === sender.id) {
          throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Self-transfers are not allowed");
        }
      }
      if (!recipientUser || recipientUser.id !== projectRow.creatorId) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Project-tagged transfers must target the project creator",
        );
      }
    } else {
      if (!recipientUser || recipientUser.id !== projectRow.creatorId) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Project-tagged transfers must target the project creator",
        );
      }
    }
  }

  const resolvedTelegramUsername =
    normalizeTelegramUsername(input.recipientTelegramUsername) ??
    recipientUser?.telegramUsername ??
    null;

  const transferId = randomUUID();
  let senderAddress: string | null = null;
  let recipientAddress: string | null = null;
  let tonConnectTx: TonConnectTransactionPayload | null = null;
  let telegramDeepLink: string | null = null;
  let payLink: string | null = null;
  let externalOrderId: string | null = null;

  if (input.rail === "TELEGRAM_WALLET_TON" || input.rail === "TELEGRAM_WALLET_USDT") {
    const rawDestTon = input.recipientAddress?.trim() || recipientUser?.tonWalletAddress;
    if (!rawDestTon || !isValidTonAddress(rawDestTon)) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Rail ${input.rail} requires a linked or explicit TON address (recipient only has @username — use TELEGRAM_WALLET_PAY or provide a TON address)`,
      );
    }

    recipientAddress = canonicalizeTonAddress(rawDestTon);
    senderAddress = sender.tonWalletAddress
      ? canonicalizeTonAddress(sender.tonWalletAddress)
      : null;

    if (!senderAddress) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Connect your Telegram TON wallet before sending ${input.rail === "TELEGRAM_WALLET_TON" ? "TON" : "USDT"} transfers`,
      );
    }

    if (tonAddressesEqual(senderAddress, recipientAddress)) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Self-transfers are not allowed");
    }

    const validUntil = Math.floor(Date.now() / 1000) + 600;
    telegramDeepLink = "https://t.me/wallet?attach=wallet";

    if (input.rail === "TELEGRAM_WALLET_TON") {
      const nanotons = parseDecimalToBaseUnits(input.amount, 9);
      let payloadBoc: string | undefined;
      if (input.memo && input.memo.trim().length > 0) {
        payloadBoc = beginCell()
          .storeUint(0, 32)
          .storeStringTail(input.memo.trim())
          .endCell()
          .toBoc()
          .toString("base64");
      }
      tonConnectTx = {
        validUntil,
        messages: [
          {
            address: recipientAddress,
            amount: nanotons.toString(),
            ...(payloadBoc ? { payload: payloadBoc } : {}),
          },
        ],
      };
    } else {
      // TELEGRAM_WALLET_USDT (TEP-74 Jetton transfer op::transfer = 0xf8a7ea5)
      if (!senderAddress) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Connect your Telegram TON wallet before sending USDT Jetton transfers",
        );
      }
      const senderJettonWallet = await resolveSenderUsdtJettonWallet(senderAddress);
      const usdtBaseUnits = parseDecimalToBaseUnits(input.amount, 6);
      const forwardPayload =
        input.memo && input.memo.trim().length > 0
          ? beginCell().storeUint(0, 32).storeStringTail(input.memo.trim()).endCell()
          : null;

      const jettonTransferCell = beginCell()
        .storeUint(0xf8a7ea5, 32)
        .storeUint(0, 64)
        .storeCoins(usdtBaseUnits)
        .storeAddress(Address.parse(recipientAddress))
        .storeAddress(Address.parse(senderAddress))
        .storeBit(false)
        .storeCoins(toNano("0.01"))
        .storeMaybeRef(forwardPayload)
        .endCell();

      tonConnectTx = {
        validUntil,
        messages: [
          {
            address: senderJettonWallet,
            amount: toNano("0.05").toString(),
            payload: jettonTransferCell.toBoc().toString("base64"),
          },
        ],
      };
    }
  } else if (input.rail === "EVM_USDC_P2P") {
    const rawDestEvm = input.recipientAddress?.trim() || recipientUser?.walletAddress;
    if (!rawDestEvm || !/^0x[a-fA-F0-9]{40}$/.test(rawDestEvm)) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "EVM_USDC_P2P requires a valid 0x recipient wallet address",
      );
    }
    recipientAddress = rawDestEvm.toLowerCase();
    senderAddress = sender.walletAddress ? sender.walletAddress.toLowerCase() : null;
    if (senderAddress && senderAddress === recipientAddress) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Self-transfers are not allowed");
    }
  } else if (input.rail === "TELEGRAM_TRIBUTE") {
    let recipientProfile: typeof creatorProfiles.$inferSelect | null = null;
    if (recipientUser) {
      const [foundProfile] = await db
        .select()
        .from(creatorProfiles)
        .where(eq(creatorProfiles.userId, recipientUser.id))
        .limit(1);
      recipientProfile = foundProfile ?? null;
    }

    const customTributeLink =
      recipientProfile?.tributeDonateUrl ?? recipientProfile?.tributeUrl ?? null;

    if (!customTributeLink && !resolvedTelegramUsername && !recipientUser) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "TELEGRAM_TRIBUTE requires a creator with Tribute enabled or a Telegram @username",
      );
    }

    if (env.NODE_ENV === "production" && !env.TRIBUTE_API_KEY.trim() && !customTributeLink) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "TRIBUTE_API_KEY is not configured in production",
      );
    }

    recipientAddress =
      input.recipientAddress && isValidTonAddress(input.recipientAddress)
        ? canonicalizeTonAddress(input.recipientAddress)
        : (recipientUser?.tonWalletAddress ?? null);
    senderAddress = sender.tonWalletAddress ?? null;

    const codeBase = (
      resolvedTelegramUsername ??
      recipientUser?.githubLogin ??
      projectRow?.slug ??
      "creator"
    )
      .replace(/[^a-zA-Z0-9_]/g, "_")
      .toLowerCase();
    externalOrderId = `tribute_p2p_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const parsedPayUrl = new URL(
      customTributeLink ?? `${env.TRIBUTE_APP_URL}?startapp=d_${codeBase}`,
    );
    parsedPayUrl.searchParams.set("external_id", externalOrderId);
    payLink = parsedPayUrl.toString();
    telegramDeepLink = payLink;
  } else {
    // TELEGRAM_WALLET_PAY
    if (!resolvedTelegramUsername && !recipientUser?.tonWalletAddress && !input.recipientAddress) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "TELEGRAM_WALLET_PAY requires a recipient @username or TON address",
      );
    }
    recipientAddress =
      input.recipientAddress && isValidTonAddress(input.recipientAddress)
        ? canonicalizeTonAddress(input.recipientAddress)
        : (recipientUser?.tonWalletAddress ?? null);
    senderAddress = sender.tonWalletAddress ?? null;

    const order = await createTelegramWalletPayOrder({
      amount: input.amount,
      currency: input.asset as "TON" | "USDT",
      description: input.memo?.trim() || `ForkPlay P2P transfer (${input.asset})`,
      externalId: transferId,
      telegramUserId: sender.telegramUserId,
    });
    externalOrderId = order.externalOrderId;
    payLink = order.payLink;
    telegramDeepLink = order.payLink;
  }

  const [inserted] = await db
    .insert(cryptoTransfers)
    .values({
      id: transferId,
      senderId: sender.id,
      recipientUserId: recipientUser?.id ?? null,
      projectId: projectRow?.id ?? null,
      rail: input.rail,
      asset: input.asset,
      amount: parseDecimalToBaseUnits(input.amount, 6)
        ? Number(input.amount).toFixed(6)
        : input.amount,
      senderAddress,
      recipientAddress,
      recipientTelegramUsername: resolvedTelegramUsername,
      memo: input.memo?.trim() || null,
      externalOrderId,
      paymentLink: payLink,
      status: "PENDING",
      metadataJson: {
        ...(tonConnectTx ? { tonConnectTx } : {}),
        ...(telegramDeepLink ? { telegramDeepLink } : {}),
      },
    })
    .returning();

  const [hydrated] = await hydrateTransferItems([inserted!]);
  return {
    transfer: hydrated!,
    tonConnectTx,
    telegramDeepLink,
    payLink,
  };
}

function canonicalizeTonTxHash(raw: string): string {
  const trimmed = raw.trim();
  if (/^(?:0x)?[a-fA-F0-9]{64}$/.test(trimmed)) {
    return trimmed.replace(/^0x/i, "").toLowerCase();
  }
  if (/^[A-Za-z0-9+/_-]{43,44}={0,2}$/.test(trimmed)) {
    try {
      const std = trimmed.replace(/-/g, "+").replace(/_/g, "/");
      const pad = std.length % 4 === 0 ? std : std + "=".repeat(4 - (std.length % 4));
      const buf = Buffer.from(pad, "base64");
      if (buf.length === 32) {
        return buf.toString("hex").toLowerCase();
      }
    } catch {
      // fall through
    }
  }
  return trimmed.toLowerCase();
}

export async function verifyTonTransferOnChain(params: {
  txHash: string;
  transfer: typeof cryptoTransfers.$inferSelect;
  callerTonAddress?: string | null;
}): Promise<{ canonicalTxHash: string }> {
  const apiUrl = env.TON_API_URL.trim().replace(/\/+$/, "");
  if (!apiUrl) {
    throw new AppError(501, ApiErrorCode.NOT_CONFIGURED, "TON_API_URL is not configured");
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (env.TON_API_KEY.trim()) {
    headers.authorization = `Bearer ${env.TON_API_KEY.trim()}`;
    headers["X-API-Key"] = env.TON_API_KEY.trim();
  }

  const eventRes = await fetch(`${apiUrl}/v2/events/${encodeURIComponent(params.txHash)}`, {
    headers,
    signal: AbortSignal.timeout(6000),
  });
  if (!eventRes.ok) {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      `TON event ${params.txHash} not found or unconfirmed`,
    );
  }

  const eventJson = (await eventRes.json()) as {
    event_id?: string;
    tx_hash?: string;
    timestamp?: number;
    in_progress?: boolean;
    actions?: Array<{
      type?: string;
      status?: string;
      TonTransfer?: {
        amount?: string | number;
        sender?: { address?: string };
        recipient?: { address?: string };
      };
      JettonTransfer?: {
        amount?: string | number;
        sender?: { address?: string };
        recipient?: { address?: string };
        jetton?: { address?: string };
      };
    }>;
  };

  if (eventJson.in_progress !== false) {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      `TON event ${params.txHash} is still in progress or unconfirmed`,
    );
  }

  if (
    eventJson.timestamp === undefined ||
    typeof eventJson.timestamp !== "number" ||
    !Number.isFinite(eventJson.timestamp)
  ) {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      "Missing or invalid TON event timestamp",
    );
  }
  const txTimestampMs =
    eventJson.timestamp > 1e12 ? eventJson.timestamp : eventJson.timestamp * 1000;
  if (txTimestampMs < params.transfer.createdAt.getTime() - 60_000) {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      "TON transaction predates transfer creation (historical replay rejected)",
    );
  }

  const canonicalTxHash = canonicalizeTonTxHash(
    eventJson.tx_hash || eventJson.event_id || params.txHash,
  );
  const expectedSender = params.transfer.senderAddress || params.callerTonAddress || null;
  if (!expectedSender) {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      "Missing verified sender TON address for on-chain verification",
    );
  }

  if (params.transfer.rail === "TELEGRAM_WALLET_TON") {
    if (!params.transfer.recipientAddress) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "Missing recipientAddress on TON transfer",
      );
    }
    const expectedNano = parseDecimalToBaseUnits(params.transfer.amount, 9);
    const verifiedTonTransfer = (eventJson.actions ?? []).some((action) => {
      if (action.type !== "TonTransfer" || action.status !== "ok") return false;
      const tt = action.TonTransfer;
      if (!tt) return false;
      if (!tonAddressesEqual(tt.recipient?.address, params.transfer.recipientAddress)) {
        return false;
      }
      if (
        expectedSender &&
        (!tt.sender?.address || !tonAddressesEqual(tt.sender.address, expectedSender))
      ) {
        return false;
      }
      try {
        return BigInt(tt.amount ?? 0) >= expectedNano;
      } catch {
        return false;
      }
    });
    if (!verifiedTonTransfer) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "TON event does not contain a verified status='ok' TonTransfer to recipient with sufficient amount",
      );
    }
  } else if (params.transfer.rail === "TELEGRAM_WALLET_USDT") {
    if (!params.transfer.recipientAddress) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "Missing recipientAddress on USDT transfer",
      );
    }
    const expectedUsdt = parseDecimalToBaseUnits(params.transfer.amount, 6);
    const verifiedJettonTransfer = (eventJson.actions ?? []).some((action) => {
      if (action.type !== "JettonTransfer" || action.status !== "ok") return false;
      const jt = action.JettonTransfer;
      if (!jt) return false;
      if (!tonAddressesEqual(jt.jetton?.address, TON_USDT_JETTON_MASTER)) return false;
      if (!tonAddressesEqual(jt.recipient?.address, params.transfer.recipientAddress)) {
        return false;
      }
      if (
        expectedSender &&
        (!jt.sender?.address || !tonAddressesEqual(jt.sender.address, expectedSender))
      ) {
        return false;
      }
      try {
        return BigInt(jt.amount ?? 0) >= expectedUsdt;
      } catch {
        return false;
      }
    });
    if (!verifiedJettonTransfer) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "TON event does not contain a verified status='ok' USDT JettonTransfer to recipient with sufficient amount",
      );
    }
  }

  return { canonicalTxHash };
}

async function emitTransferConfirmedSideEffects(transfer: typeof cryptoTransfers.$inferSelect) {
  if (transfer.senderId) {
    await dispatchNotification({
      userId: transfer.senderId,
      projectId: transfer.projectId,
      type: "CRYPTO_TRANSFER_SENT",
      title: `Sent ${transfer.amount} ${transfer.asset} via ${transfer.rail}`,
      body: `Confirmed ${transfer.amount} ${transfer.asset} transfer${
        transfer.recipientTelegramUsername ? ` to @${transfer.recipientTelegramUsername}` : ""
      }.`,
      payloadJson: {
        transferId: transfer.id,
        rail: transfer.rail,
        asset: transfer.asset,
        amount: transfer.amount,
        txHash: transfer.txHash,
      },
    }).catch(() => undefined);
  }

  if (transfer.recipientUserId) {
    await dispatchNotification({
      userId: transfer.recipientUserId,
      projectId: transfer.projectId,
      type: "CRYPTO_TRANSFER_RECEIVED",
      title: `Received ${transfer.amount} ${transfer.asset} via Telegram @wallet`,
      body: `You received ${transfer.amount} ${transfer.asset}${transfer.memo ? ` — "${transfer.memo}"` : ""}.`,
      payloadJson: {
        transferId: transfer.id,
        rail: transfer.rail,
        asset: transfer.asset,
        amount: transfer.amount,
        txHash: transfer.txHash,
      },
    }).catch(() => undefined);
  }

  if (transfer.projectId && transfer.senderId) {
    try {
      await db.insert(userInteractions).values({
        userId: transfer.senderId,
        projectId: transfer.projectId,
        eventType: "DONATE",
        weight: 4.5,
        durationSeconds: 0,
        contextJson: {
          source: "crypto_transfer",
          rail: transfer.rail,
          asset: transfer.asset,
          amount: transfer.amount,
        },
      });
    } catch {
      // Non-fatal: interaction logging must never break transfer confirmation
    }
  }
}

async function recordConfirmedTransferLedgerTx(
  tx: DbExecutor,
  updated: typeof cryptoTransfers.$inferSelect,
  _resolvedTxHash: string | null,
): Promise<void> {
  // Direct EVM_USDC_P2P transfers bypass RevenueSplitDAG and must NEVER fabricate UPSTREAM or CREATOR split ledger entries.
  if (updated.rail === "EVM_USDC_P2P") {
    return;
  }

  // Custodial TELEGRAM_WALLET_PAY (TON & USDT) records a single authoritative custodial_obligations row.
  if (updated.rail === "TELEGRAM_WALLET_PAY") {
    await tx
      .insert(custodialObligations)
      .values({
        transferId: updated.id,
        projectId: updated.projectId,
        beneficiaryUserId: updated.recipientUserId,
        rail: updated.rail,
        asset: updated.asset,
        amount: updated.amount,
        status: "ACCRUED",
      })
      .onConflictDoNothing({ target: custodialObligations.transferId });
  }
}

export async function confirmCryptoTransfer(
  user: typeof users.$inferSelect,
  transferId: string,
  body: ConfirmCryptoTransferRequest,
): Promise<{ transfer: CryptoTransferItem; duplicate: boolean }> {
  const [transfer] = await db
    .select()
    .from(cryptoTransfers)
    .where(eq(cryptoTransfers.id, transferId))
    .limit(1);

  if (!transfer) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, "Transfer not found");
  }

  if (transfer.senderId !== user.id && !user.isModerator) {
    throw new AppError(
      403,
      ApiErrorCode.FORBIDDEN,
      "Only the transfer sender or a moderator can confirm this transfer",
    );
  }

  if (transfer.status === "CONFIRMED") {
    const [hydrated] = await hydrateTransferItems([transfer]);
    return { transfer: hydrated!, duplicate: true };
  }

  if (transfer.status === "FAILED") {
    throw new AppError(409, ApiErrorCode.CONFLICT, "Failed transfer cannot be confirmed");
  }

  const isDevSandbox = env.ENABLE_DEV_AUTH && env.NODE_ENV !== "production";
  if (body.demoConfirm && !isDevSandbox) {
    throw new AppError(403, ApiErrorCode.FORBIDDEN, "demoConfirm is disabled in production");
  }

  let resolvedTxHash: string | null = body.txHash?.trim() ?? null;
  let indexedEventInfo: {
    chainId: number;
    contractAddress: string;
    eventName: string;
    txHash: string;
    logIndex: number;
    blockNumber: number;
    payloadJson: Record<string, unknown>;
  } | null = null;

  if (transfer.rail === "EVM_USDC_P2P") {
    if (!resolvedTxHash || !/^0x[a-fA-F0-9]{64}$/.test(resolvedTxHash)) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "A valid 0x txHash is required to confirm EVM_USDC_P2P transfers",
      );
    }

    const expectedFrom = (transfer.senderAddress ?? user.walletAddress ?? "").toLowerCase();
    const expectedTo = transfer.recipientAddress?.toLowerCase() ?? null;
    const expectedBaseUnits = parseUsdcToBaseUnits(transfer.amount);

    const verifiedEvt = await verifyTxEvent({
      txHash: resolvedTxHash as `0x${string}`,
      contractAddress: contractAddresses.mockUsdc,
      abi: mockUsdcAbi,
      expectedEventName: "Transfer",
      predicate: (args) => {
        const from = typeof args.from === "string" ? args.from.toLowerCase() : "";
        const to = typeof args.to === "string" ? args.to.toLowerCase() : "";
        const value = args.value !== undefined ? BigInt(String(args.value)) : 0n;
        if (expectedFrom && from !== expectedFrom) return false;
        if (expectedTo && to !== expectedTo) return false;
        return value >= expectedBaseUnits;
      },
    });

    const fromAddr =
      typeof verifiedEvt.args.from === "string" ? verifiedEvt.args.from.toLowerCase() : null;
    const toAddr =
      typeof verifiedEvt.args.to === "string" ? verifiedEvt.args.to.toLowerCase() : null;
    const valueRaw =
      verifiedEvt.args.value !== undefined ? BigInt(String(verifiedEvt.args.value)) : 0n;

    if (!user.walletAddress) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Authenticated account must have a linked walletAddress to confirm EVM_USDC_P2P transfers",
      );
    }

    if (!fromAddr || fromAddr !== user.walletAddress.toLowerCase()) {
      throw new AppError(
        403,
        ApiErrorCode.CHAIN_TX_INVALID,
        "EVM Transfer event sender does not match authenticated wallet address",
      );
    }
    if (transfer.senderAddress && fromAddr !== transfer.senderAddress.toLowerCase()) {
      throw new AppError(
        403,
        ApiErrorCode.CHAIN_TX_INVALID,
        "EVM Transfer event sender does not match transfer senderAddress",
      );
    }
    if (transfer.recipientAddress && toAddr !== transfer.recipientAddress.toLowerCase()) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "EVM Transfer event recipient does not match transfer recipientAddress",
      );
    }
    if (valueRaw < expectedBaseUnits) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "EVM Transfer event amount is below transfer amount",
      );
    }

    resolvedTxHash = resolvedTxHash.toLowerCase();
    indexedEventInfo = {
      chainId: env.CHAIN_ID,
      contractAddress: verifiedEvt.contractAddress,
      eventName: verifiedEvt.eventName,
      txHash: resolvedTxHash,
      logIndex: verifiedEvt.logIndex,
      blockNumber: verifiedEvt.blockNumber,
      payloadJson: verifiedEvt.args,
    };
  } else if (transfer.rail === "TELEGRAM_WALLET_TON" || transfer.rail === "TELEGRAM_WALLET_USDT") {
    const hasTonApi = Boolean(env.TON_API_URL.trim());
    if (hasTonApi) {
      if (body.demoConfirm && isDevSandbox) {
        if (!resolvedTxHash) {
          resolvedTxHash = `ton_dev_${randomBytes(16).toString("hex")}`;
        }
      } else {
        if (!resolvedTxHash) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "txHash is required to verify TON transfer",
          );
        }
        const verifiedTon = await verifyTonTransferOnChain({
          txHash: resolvedTxHash,
          transfer,
          callerTonAddress: user.tonWalletAddress,
        });
        resolvedTxHash = verifiedTon.canonicalTxHash;
      }
    } else {
      if (!isDevSandbox) {
        throw new AppError(
          501,
          ApiErrorCode.NOT_CONFIGURED,
          "TON_API_URL is required in production to verify TON transfers",
        );
      }
      if (!body.demoConfirm && !resolvedTxHash && !body.boc) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Provide txHash, boc, or demoConfirm=true in local sandbox mode",
        );
      }
      if (!resolvedTxHash) {
        resolvedTxHash = `ton_dev_${randomBytes(16).toString("hex")}`;
      } else {
        resolvedTxHash = canonicalizeTonTxHash(resolvedTxHash);
      }
    }

    if (resolvedTxHash) {
      indexedEventInfo = {
        chainId: TON_CHAIN_SENTINEL_ID,
        contractAddress: transfer.rail,
        eventName: "TonTransferConfirmed",
        txHash: resolvedTxHash,
        logIndex: 0,
        blockNumber: 0,
        payloadJson: {
          transferId: transfer.id,
          rail: transfer.rail,
          asset: transfer.asset,
          amount: transfer.amount,
        },
      };
    }
  } else if (transfer.rail === "TELEGRAM_TRIBUTE") {
    if (isDevSandbox) {
      if (!body.demoConfirm && !body.externalOrderId && !resolvedTxHash) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Provide demoConfirm=true or externalOrderId in local sandbox mode",
        );
      }
      resolvedTxHash =
        resolvedTxHash ??
        `tribute_dev_${transfer.externalOrderId ?? randomBytes(8).toString("hex")}`;
    } else if (!env.TRIBUTE_API_KEY.trim()) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "TRIBUTE_API_KEY is not configured in production",
      );
    } else {
      throw new AppError(
        402,
        ApiErrorCode.PAYMENT_REQUIRED,
        "Tribute transfers in production are confirmed automatically via signed Tribute webhooks",
      );
    }
  } else {
    // TELEGRAM_WALLET_PAY
    // Ignore body.externalOrderId and body.txHash; use strictly transfer.externalOrderId
    if (!transfer.externalOrderId) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Missing Wallet Pay externalOrderId on transfer",
      );
    }
    const orderId = transfer.externalOrderId;
    if (env.TELEGRAM_WALLET_PAY_API_KEY.trim()) {
      const res = await fetch(
        `https://pay.wallet.tg/wpay/store-api/v1/order/preview?id=${encodeURIComponent(orderId)}`,
        {
          headers: { "Wpay-Store-Api-Key": env.TELEGRAM_WALLET_PAY_API_KEY.trim() },
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!res.ok) {
        throw new AppError(400, ApiErrorCode.CHAIN_TX_INVALID, "Unable to verify Wallet Pay order");
      }
      const json = (await res.json()) as {
        data?: {
          id?: string | number;
          status?: string;
          externalId?: string;
          amount?: { currencyCode?: string; amount?: string | number };
        };
      };
      const data = json.data;
      if (data?.status !== "PAID") {
        throw new AppError(
          402,
          ApiErrorCode.PAYMENT_REQUIRED,
          `Wallet Pay order is ${data?.status ?? "UNPAID"}, not PAID`,
        );
      }
      if (String(data?.id ?? "") !== String(transfer.externalOrderId)) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "Wallet Pay order id does not match transfer externalOrderId",
        );
      }
      if (data?.externalId !== transfer.id) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "Wallet Pay externalId does not match transfer id",
        );
      }
      const currencyCode = data?.amount?.currencyCode?.trim().toUpperCase();
      if (currencyCode !== transfer.asset) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          `Wallet Pay currency (${currencyCode ?? "unknown"}) does not match transfer asset (${transfer.asset})`,
        );
      }
      const paidAmountRaw = data?.amount?.amount !== undefined ? String(data.amount.amount) : "0";
      const paidBaseUnits = parseDecimalToBaseUnits(paidAmountRaw, 9);
      const expectedBaseUnits = parseDecimalToBaseUnits(transfer.amount, 9);
      if (paidBaseUnits < expectedBaseUnits) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          `Wallet Pay paid amount (${paidAmountRaw}) is below transfer amount (${transfer.amount})`,
        );
      }
      resolvedTxHash = `wpay_${transfer.externalOrderId}`;
      indexedEventInfo = {
        chainId: TON_CHAIN_SENTINEL_ID,
        contractAddress: "TELEGRAM_WALLET_PAY",
        eventName: "WalletPayOrderPaid",
        txHash: resolvedTxHash,
        logIndex: 0,
        blockNumber: 0,
        payloadJson: {
          transferId: transfer.id,
          externalOrderId: transfer.externalOrderId,
          asset: transfer.asset,
          amount: transfer.amount,
        },
      };
    } else if (isDevSandbox) {
      if (!body.demoConfirm) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Provide demoConfirm=true in local sandbox mode",
        );
      }
      resolvedTxHash = `wpay_${transfer.externalOrderId}`;
      indexedEventInfo = {
        chainId: TON_CHAIN_SENTINEL_ID,
        contractAddress: "TELEGRAM_WALLET_PAY",
        eventName: "WalletPayOrderPaid",
        txHash: resolvedTxHash,
        logIndex: 0,
        blockNumber: 0,
        payloadJson: {
          transferId: transfer.id,
          externalOrderId: transfer.externalOrderId,
          asset: transfer.asset,
          amount: transfer.amount,
          demo: true,
        },
      };
    } else {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "TELEGRAM_WALLET_PAY_API_KEY is not configured in production",
      );
    }
  }

  let updatedRow: typeof cryptoTransfers.$inferSelect | null = null;
  try {
    updatedRow = await db.transaction(async (tx) => {
      const [lockedTransfer] = await tx
        .select()
        .from(cryptoTransfers)
        .where(eq(cryptoTransfers.id, transfer.id))
        .for("update");

      if (!lockedTransfer) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Transfer not found");
      }
      if (lockedTransfer.status === "CONFIRMED") {
        return lockedTransfer;
      }
      if (lockedTransfer.status !== "PENDING") {
        throw new AppError(409, ApiErrorCode.CONFLICT, "Transfer is no longer PENDING");
      }

      if (indexedEventInfo) {
        const dedup = await recordIndexedEventTx(tx, indexedEventInfo);
        if (!dedup.inserted) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Transaction ${indexedEventInfo.txHash} has already been used to confirm another transfer`,
          );
        }
      }

      const existingMeta =
        lockedTransfer.metadataJson && typeof lockedTransfer.metadataJson === "object"
          ? lockedTransfer.metadataJson
          : {};
      const nextMetadata =
        lockedTransfer.rail === "TELEGRAM_WALLET_PAY"
          ? {
              ...existingMeta,
              custodialEscrow: true,
              settledToPlatformTreasury: true,
            }
          : existingMeta;

      const [updated] = await tx
        .update(cryptoTransfers)
        .set({
          status: "CONFIRMED",
          txHash: resolvedTxHash,
          metadataJson: nextMetadata,
          confirmedAt: new Date(),
        })
        .where(
          and(eq(cryptoTransfers.id, lockedTransfer.id), eq(cryptoTransfers.status, "PENDING")),
        )
        .returning();

      if (!updated) {
        throw new AppError(409, ApiErrorCode.CONFLICT, "Transfer is no longer PENDING");
      }

      await recordConfirmedTransferLedgerTx(tx, updated, resolvedTxHash);

      return updated;
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === "23505") {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        "Transaction hash has already been used for another transfer on this rail",
      );
    }
    throw err;
  }

  if (!updatedRow) {
    throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to confirm transfer");
  }

  await emitTransferConfirmedSideEffects(updatedRow);
  const [hydrated] = await hydrateTransferItems([updatedRow]);
  return { transfer: hydrated!, duplicate: false };
}

export async function listUserTransfers(
  userId: string,
  direction: "all" | "sent" | "received",
  limit: number,
): Promise<CryptoTransferItem[]> {
  const safeLimit = Math.max(1, Math.min(50, limit));
  const condition =
    direction === "sent"
      ? eq(cryptoTransfers.senderId, userId)
      : direction === "received"
        ? eq(cryptoTransfers.recipientUserId, userId)
        : or(eq(cryptoTransfers.senderId, userId), eq(cryptoTransfers.recipientUserId, userId));

  const rows = await db
    .select()
    .from(cryptoTransfers)
    .where(condition)
    .orderBy(desc(cryptoTransfers.createdAt))
    .limit(safeLimit);

  return hydrateTransferItems(rows);
}

export async function handleWalletPayWebhook(params: {
  method: string;
  uriPath: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  rawBody: Buffer;
  body: unknown;
}): Promise<{ ok: boolean; duplicate?: boolean; transferId?: string; ignored?: boolean }> {
  const apiKey = env.TELEGRAM_WALLET_PAY_API_KEY.trim();
  if (!apiKey) {
    throw new AppError(
      501,
      ApiErrorCode.NOT_CONFIGURED,
      "TELEGRAM_WALLET_PAY_API_KEY is not configured",
    );
  }

  if (!params.timestampHeader || !params.signatureHeader) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "Missing Walletpay-Timestamp or Walletpay-Signature header",
    );
  }

  const tsMs = Number(params.timestampHeader);
  const tsSec = tsMs > 1e12 ? Math.floor(tsMs / 1000) : Math.floor(tsMs);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > WALLET_PAY_WEBHOOK_MAX_SKEW_SECONDS) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "Walletpay-Timestamp is outside allowed freshness window",
    );
  }

  const signingPayload = `${params.method.toUpperCase()}.${params.uriPath}.${params.timestampHeader}.${params.rawBody.toString("base64")}`;
  const expectedBase64 = createHmac("sha256", apiKey).update(signingPayload).digest("base64");
  const expectedHex = createHmac("sha256", apiKey).update(signingPayload).digest("hex");

  const sig = params.signatureHeader.trim();
  const matchesBase64 = safeAsciiDigestEqual(sig, expectedBase64, "base64");
  const matchesHex = safeAsciiDigestEqual(sig, expectedHex, "hex");

  if (!matchesBase64 && !matchesHex) {
    throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "Invalid Walletpay-Signature");
  }

  const events = Array.isArray(params.body) ? params.body : [params.body];
  let lastConfirmedId: string | undefined;
  let hadDuplicate = false;
  const confirmedTransfersToNotify: Array<typeof cryptoTransfers.$inferSelect> = [];

  for (const evt of events) {
    if (!evt || typeof evt !== "object") continue;
    const record = evt as {
      eventId?: string | number;
      type?: string;
      payload?: {
        id?: string | number;
        externalId?: string;
        status?: string;
        amount?: { currencyCode?: string; amount?: string | number };
        orderAmount?: { currencyCode?: string; amount?: string | number };
        selectedPaymentOption?: {
          amount?: { currencyCode?: string; amount?: string | number };
        };
      };
    };

    const rawEventId =
      record.eventId !== undefined && record.eventId !== null ? String(record.eventId).trim() : "";
    const deliveryId = rawEventId
      ? `wpay:${rawEventId}`.slice(0, 128)
      : `wpay:sha256:${createHash("sha256").update(JSON.stringify(record)).digest("hex")}`;

    const txOutcome = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(processedWebhookDeliveries)
        .values({
          deliveryId,
          eventName: record.type ?? "WALLET_PAY",
        })
        .onConflictDoNothing({ target: processedWebhookDeliveries.deliveryId })
        .returning({ deliveryId: processedWebhookDeliveries.deliveryId });

      if (inserted.length === 0) {
        return { duplicate: true as const, confirmed: null };
      }

      if (record.type === "ORDER_PAID" && record.payload) {
        const orderId = record.payload.id ? String(record.payload.id) : null;
        if (!orderId) {
          return { duplicate: false as const, confirmed: null };
        }

        const [transfer] = await tx
          .select()
          .from(cryptoTransfers)
          .where(eq(cryptoTransfers.externalOrderId, orderId))
          .for("update");

        if (!transfer || transfer.status !== "PENDING") {
          return { duplicate: false as const, confirmed: null };
        }

        if (
          record.payload.externalId !== undefined &&
          record.payload.externalId !== null &&
          String(record.payload.externalId) !== transfer.id
        ) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "Wallet Pay webhook externalId does not match transfer id",
          );
        }

        const paidObj =
          record.payload.orderAmount ??
          record.payload.selectedPaymentOption?.amount ??
          record.payload.amount;
        const paidCurrency = paidObj?.currencyCode?.trim().toUpperCase();
        if (!paidCurrency || paidCurrency !== transfer.asset) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            `Wallet Pay webhook currency (${paidCurrency ?? "missing"}) does not match transfer asset (${transfer.asset})`,
          );
        }
        const paidAmountRaw = paidObj?.amount !== undefined ? String(paidObj.amount) : "0";
        if (
          parseDecimalToBaseUnits(paidAmountRaw, 9) < parseDecimalToBaseUnits(transfer.amount, 9)
        ) {
          throw new AppError(
            402,
            ApiErrorCode.PAYMENT_REQUIRED,
            `Wallet Pay webhook amount (${paidAmountRaw}) is below transfer amount (${transfer.amount})`,
          );
        }

        const canonicalTxHash = `wpay_${orderId}`;
        const dedup = await recordIndexedEventTx(tx, {
          chainId: TON_CHAIN_SENTINEL_ID,
          contractAddress: "TELEGRAM_WALLET_PAY",
          eventName: "WalletPayOrderPaid",
          txHash: canonicalTxHash,
          logIndex: 0,
          blockNumber: 0,
          payloadJson: {
            transferId: transfer.id,
            externalOrderId: orderId,
            asset: transfer.asset,
            amount: transfer.amount,
          },
        });
        if (!dedup.inserted) {
          return { duplicate: false as const, confirmed: null };
        }

        const existingMeta =
          transfer.metadataJson && typeof transfer.metadataJson === "object"
            ? transfer.metadataJson
            : {};

        const [updated] = await tx
          .update(cryptoTransfers)
          .set({
            status: "CONFIRMED",
            txHash: canonicalTxHash,
            metadataJson: {
              ...existingMeta,
              custodialEscrow: true,
              settledToPlatformTreasury: true,
            },
            confirmedAt: new Date(),
          })
          .where(and(eq(cryptoTransfers.id, transfer.id), eq(cryptoTransfers.status, "PENDING")))
          .returning();

        if (updated) {
          await recordConfirmedTransferLedgerTx(tx, updated, canonicalTxHash);
        }

        return { duplicate: false as const, confirmed: updated ?? null };
      }

      return { duplicate: false as const, confirmed: null };
    });

    if (txOutcome.duplicate) {
      hadDuplicate = true;
      continue;
    }
    if (txOutcome.confirmed) {
      lastConfirmedId = txOutcome.confirmed.id;
      confirmedTransfersToNotify.push(txOutcome.confirmed);
    }
  }

  for (const confirmed of confirmedTransfersToNotify) {
    await emitTransferConfirmedSideEffects(confirmed);
  }

  if (lastConfirmedId) {
    return { ok: true, transferId: lastConfirmedId };
  }
  if (hadDuplicate) {
    return { ok: true, duplicate: true };
  }
  return { ok: true, ignored: true };
}

export async function handleTributeWebhook(params: {
  signatureHeader: string | undefined;
  rawBody: Buffer;
  body: unknown;
}): Promise<{
  ok: boolean;
  duplicate?: boolean;
  eventName?: string;
  transferId?: string;
  subscriptionId?: string;
  completedSessionId?: string;
  ignored?: boolean;
}> {
  const apiKey = env.TRIBUTE_API_KEY.trim();
  if (!apiKey) {
    throw new AppError(501, ApiErrorCode.NOT_CONFIGURED, "TRIBUTE_API_KEY is not configured");
  }

  if (!params.signatureHeader) {
    throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "Missing trbt-signature header");
  }

  const expectedHex = createHmac("sha256", apiKey).update(params.rawBody).digest("hex");
  const expectedBase64 = createHmac("sha256", apiKey).update(params.rawBody).digest("base64");
  const sig = params.signatureHeader.trim();

  const matchesHex = safeAsciiDigestEqual(sig, expectedHex, "hex");
  const matchesBase64 = safeAsciiDigestEqual(sig, expectedBase64, "base64");

  if (!matchesHex && !matchesBase64) {
    throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "Invalid trbt-signature");
  }

  const event = (params.body ?? {}) as {
    name?: string;
    created_at?: string;
    sent_at?: string;
    payload?: {
      subscription_id?: string | number;
      donation_request_id?: string | number;
      external_id?: string;
      payment_id?: string;
      period_id?: string | number;
      telegram_user_id?: string | number;
      telegram_username?: string;
      amount?: string | number;
      currency?: string;
      expires_at?: string;
    };
  };

  const eventName = typeof event.name === "string" ? event.name.trim() : "";
  if (!eventName) {
    return { ok: true, ignored: true };
  }

  // Enforce webhook freshness (<= 300s) using sent_at or created_at
  const rawTimestamp = event.sent_at ?? event.created_at;
  let tsMs = NaN;
  if (typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp)) {
    tsMs = rawTimestamp > 1e12 ? rawTimestamp : rawTimestamp * 1000;
  } else if (typeof rawTimestamp === "string" && rawTimestamp.trim().length > 0) {
    const trimmedTs = rawTimestamp.trim();
    if (/^\d+$/.test(trimmedTs)) {
      const num = Number(trimmedTs);
      tsMs = num > 1e12 ? num : num * 1000;
    } else {
      tsMs = Date.parse(trimmedTs);
    }
  }
  if (
    !Number.isFinite(tsMs) ||
    Math.abs(Date.now() - tsMs) > WALLET_PAY_WEBHOOK_MAX_SKEW_SECONDS * 1000
  ) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "Tribute webhook timestamp is missing or outside allowed freshness window",
    );
  }

  const payload = event.payload ?? {};
  const deliveryId = createHash("sha256")
    .update(
      [
        "tribute",
        eventName,
        String(payload.subscription_id ?? payload.donation_request_id ?? ""),
        String(payload.external_id ?? ""),
        String(payload.payment_id ?? ""),
        String(payload.period_id ?? ""),
        String(event.created_at ?? ""),
      ].join(":"),
    )
    .digest("hex");

  const externalRef =
    typeof payload.external_id === "string"
      ? payload.external_id.trim()
      : typeof payload.payment_id === "string"
        ? payload.payment_id.trim()
        : null;

  let transferToNotify: typeof cryptoTransfers.$inferSelect | null = null;
  let activatedSubEffect: {
    project: typeof projects.$inferSelect;
    tier: typeof projectTiers.$inferSelect;
    buyer: typeof users.$inferSelect;
    amountUsdc: string;
    downgradedFromPrivateBranch: boolean;
  } | null = null;
  let activatedDonationEffect: {
    project: typeof projects.$inferSelect;
    donorUserId: string | null;
    amountUsdc: string;
  } | null = null;
  let cancelledSubEffect: {
    project: typeof projects.$inferSelect;
    subscriberId: string;
  } | null = null;

  const resolveCuratorForTribute = async (
    tx: DbExecutor,
    projectId: string,
    curatorRefId: string | null | undefined,
    buyerId: string,
  ): Promise<{
    curatorUserId: string;
    curatorWallet: string;
    curatorBps: number;
  } | null> => {
    if (!curatorRefId || curatorRefId === buyerId) return null;
    const [curUser] = await tx
      .select({ id: users.id, walletAddress: users.walletAddress })
      .from(users)
      .where(eq(users.id, curatorRefId))
      .limit(1);
    if (!curUser?.walletAddress) return null;
    const [curEntry] = await tx
      .select({ curatorSplitBps: curationEntries.curatorSplitBps })
      .from(curationEntries)
      .innerJoin(curationLists, eq(curationEntries.listId, curationLists.id))
      .where(
        and(
          eq(curationEntries.projectId, projectId),
          eq(curationEntries.curatorId, curatorRefId),
          eq(curationEntries.status, "ACTIVE"),
          eq(curationLists.isPublic, true),
          isNotNull(curationEntries.onChainStakeId),
          gt(curationEntries.curatorSplitBps, 0),
          drizzleSql`${curationEntries.stakeAmountUsdc}::numeric >= 5`,
        ),
      )
      .orderBy(desc(curationEntries.stakeAmountUsdc))
      .limit(1);
    if (!curEntry) return null;
    return {
      curatorUserId: curUser.id,
      curatorWallet: curUser.walletAddress,
      curatorBps: Math.min(MAX_CURATOR_BPS, curEntry.curatorSplitBps),
    };
  };

  const txResult = await db.transaction(async (tx) => {
    const inserted = await tx
      .insert(processedWebhookDeliveries)
      .values({
        deliveryId,
        eventName,
      })
      .onConflictDoNothing({ target: processedWebhookDeliveries.deliveryId })
      .returning({ deliveryId: processedWebhookDeliveries.deliveryId });

    if (inserted.length === 0) {
      return { ok: true, duplicate: true, eventName };
    }

    let completedSessionId: string | undefined;
    let confirmedTransferId: string | undefined;
    let updatedSubscriptionId: string | undefined;
    let linkedSessionRow: typeof checkoutSessions.$inferSelect | null = null;
    let activatedFromSession = false;

    if (
      eventName === "new_donation" ||
      eventName === "recurrent_donation" ||
      eventName === "new_subscription" ||
      eventName === "renewed_subscription"
    ) {
      const paidCurrency =
        typeof payload.currency === "string" ? payload.currency.trim().toUpperCase() : "";
      const paidAmount =
        payload.amount !== undefined && payload.amount !== null ? Number(payload.amount) : NaN;

      if (externalRef && externalRef.startsWith("tribute_")) {
        const [sessionRow] = await tx
          .select()
          .from(checkoutSessions)
          .where(eq(checkoutSessions.externalPaymentId, externalRef))
          .for("update");

        if (sessionRow) {
          const isSubEvent =
            eventName === "new_subscription" || eventName === "renewed_subscription";
          const isDonEvent = eventName === "new_donation" || eventName === "recurrent_donation";

          if (
            (sessionRow.kind === "SUBSCRIPTION" && !isSubEvent) ||
            (sessionRow.kind === "DONATION" && !isDonEvent)
          ) {
            throw new AppError(
              400,
              ApiErrorCode.VALIDATION_ERROR,
              `Tribute event "${eventName}" does not match checkout session kind "${sessionRow.kind}"`,
            );
          }
          if (!paidCurrency || paidCurrency !== sessionRow.fiatCurrency.toUpperCase()) {
            throw new AppError(
              400,
              ApiErrorCode.VALIDATION_ERROR,
              `Tribute currency (${paidCurrency || "missing"}) does not match expected ${sessionRow.fiatCurrency}`,
            );
          }
          if (!Number.isFinite(paidAmount) || paidAmount < sessionRow.fiatAmountMinor) {
            throw new AppError(
              402,
              ApiErrorCode.PAYMENT_REQUIRED,
              `Tribute payment amount (${String(payload.amount)}) is below expected ${sessionRow.fiatAmountMinor}`,
            );
          }
          if (sessionRow.refunded) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Checkout session "${externalRef}" has been refunded`,
            );
          }

          const existingSessMeta =
            sessionRow.metadataJson && typeof sessionRow.metadataJson === "object"
              ? sessionRow.metadataJson
              : {};
          const nextSessMeta =
            payload.subscription_id !== undefined && payload.subscription_id !== null
              ? {
                  ...existingSessMeta,
                  tributeSubscriptionId: String(payload.subscription_id),
                }
              : existingSessMeta;

          const now = new Date();
          completedSessionId = externalRef;
          linkedSessionRow = sessionRow;

          if (sessionRow.consumedAt === null) {
            const [project] = await tx
              .select()
              .from(projects)
              .where(eq(projects.id, sessionRow.projectId))
              .limit(1);

            if (project) {
              if (
                project.discoveryStatus === "FROZEN" ||
                project.discoveryStatus === "BANNED" ||
                project.discoveryStatus === "SUSPECTED_PARASITE"
              ) {
                throw new AppError(
                  403,
                  ApiErrorCode.PROJECT_FROZEN,
                  `Project "${project.slug}" is ${project.discoveryStatus} and cannot accept payments`,
                );
              }

              const payoutAddr = await getProjectPayoutAddress(project.id, project.creatorId, tx);
              const { splitConfig } = await getFlattenedSplitsForProject(
                project.id,
                payoutAddr,
                tx,
              );
              const curator = await resolveCuratorForTribute(
                tx,
                project.id,
                sessionRow.curatorRefId,
                sessionRow.buyerId,
              );
              const amountUsdc = sessionRow.amountUsdc;

              if (sessionRow.kind === "SUBSCRIPTION" && sessionRow.tierId) {
                if (project.discoveryStatus !== "PUBLIC") {
                  throw new AppError(
                    403,
                    ApiErrorCode.FORBIDDEN,
                    `Project "${project.slug}" is ${project.discoveryStatus} and cannot accept subscriptions`,
                  );
                }

                const [tier] = await tx
                  .select()
                  .from(projectTiers)
                  .where(
                    and(
                      eq(projectTiers.id, sessionRow.tierId),
                      eq(projectTiers.projectId, project.id),
                      eq(projectTiers.isActive, true),
                    ),
                  )
                  .limit(1);
                if (!tier) {
                  throw new AppError(
                    404,
                    ApiErrorCode.NOT_FOUND,
                    "Active subscription tier not found",
                  );
                }

                const [buyer] = await tx
                  .select()
                  .from(users)
                  .where(eq(users.id, sessionRow.buyerId))
                  .limit(1);

                if (buyer) {
                  await tx
                    .update(checkoutSessions)
                    .set({
                      status: "CONFIRMED",
                      consumedAt: now,
                      metadataJson: nextSessMeta,
                      updatedAt: now,
                    })
                    .where(eq(checkoutSessions.id, sessionRow.id));

                  await acquireSubscriptionLock(tx, project.id, buyer.id);

                  const [existingPayment] = await tx
                    .select({ id: subscriptionPayments.id })
                    .from(subscriptionPayments)
                    .where(eq(subscriptionPayments.externalPaymentId, sessionRow.externalPaymentId))
                    .limit(1);

                  if (!existingPayment) {
                    const [existingActive] = await tx
                      .select()
                      .from(subscriptions)
                      .where(
                        and(
                          eq(subscriptions.projectId, project.id),
                          eq(subscriptions.subscriberId, buyer.id),
                          eq(subscriptions.status, "ACTIVE"),
                        ),
                      )
                      .for("update");

                    let oldTier: {
                      priceUsdc: string;
                      billingPeriodDays: number;
                      grantsPrivateBranch: boolean;
                    } | null = null;
                    if (existingActive && existingActive.tierId !== tier.id) {
                      const [foundOldTier] = await tx
                        .select({
                          priceUsdc: projectTiers.priceUsdc,
                          billingPeriodDays: projectTiers.billingPeriodDays,
                          grantsPrivateBranch: projectTiers.grantsPrivateBranch,
                        })
                        .from(projectTiers)
                        .where(eq(projectTiers.id, existingActive.tierId))
                        .limit(1);
                      oldTier = foundOldTier ?? null;
                    }

                    const downgradedFromPrivateBranch = Boolean(
                      oldTier?.grantsPrivateBranch && !tier.grantsPrivateBranch,
                    );

                    const expiresAt = new Date(
                      computeSubscriptionExpiryMs({
                        nowMs: now.getTime(),
                        existing: existingActive
                          ? {
                              tierId: existingActive.tierId,
                              expiresAt: existingActive.expiresAt,
                              amountUsdc: existingActive.amountUsdc,
                              paidRateUsdc: existingActive.paidRateUsdc,
                              paidPeriodDays: existingActive.paidPeriodDays,
                            }
                          : null,
                        newTier: tier,
                        oldTier,
                      }),
                    );

                    const subExtId =
                      payload.subscription_id !== undefined && payload.subscription_id !== null
                        ? String(payload.subscription_id)
                        : sessionRow.externalPaymentId;

                    let subRow: typeof subscriptions.$inferSelect | undefined;
                    if (existingActive) {
                      const [updated] = await tx
                        .update(subscriptions)
                        .set({
                          tierId: tier.id,
                          amountUsdc,
                          paidRateUsdc: tier.priceUsdc,
                          paidPeriodDays: tier.billingPeriodDays,
                          paymentRail: "TELEGRAM_TRIBUTE",
                          curatorRefId: curator?.curatorUserId ?? existingActive.curatorRefId,
                          externalSubscriptionId: subExtId,
                          expiresAt,
                          updatedAt: now,
                        })
                        .where(eq(subscriptions.id, existingActive.id))
                        .returning();
                      subRow = updated;
                    } else {
                      const [insertedSub] = await tx
                        .insert(subscriptions)
                        .values({
                          projectId: project.id,
                          tierId: tier.id,
                          subscriberId: buyer.id,
                          subscriberWallet: buyer.walletAddress ?? null,
                          paymentRail: "TELEGRAM_TRIBUTE",
                          amountUsdc,
                          paidRateUsdc: tier.priceUsdc,
                          paidPeriodDays: tier.billingPeriodDays,
                          curatorRefId: curator?.curatorUserId ?? null,
                          externalSubscriptionId: subExtId,
                          status: "ACTIVE",
                          startedAt: now,
                          expiresAt,
                        })
                        .returning();
                      subRow = insertedSub;
                    }

                    if (subRow) {
                      await tx.insert(subscriptionPayments).values({
                        subscriptionId: subRow.id,
                        projectId: project.id,
                        tierId: tier.id,
                        subscriberId: buyer.id,
                        paymentRail: "TELEGRAM_TRIBUTE",
                        amountUsdc,
                        curatorRefId: curator?.curatorUserId ?? null,
                        externalPaymentId: sessionRow.externalPaymentId,
                      });

                      const activePatrons = await tx
                        .select({ subscriberId: subscriptions.subscriberId })
                        .from(subscriptions)
                        .where(
                          and(
                            eq(subscriptions.projectId, project.id),
                            eq(subscriptions.status, "ACTIVE"),
                            gt(subscriptions.expiresAt, now),
                          ),
                        );
                      const uniquePatronsCount = new Set(activePatrons.map((p) => p.subscriberId))
                        .size;

                      await tx
                        .update(projects)
                        .set({
                          activePatronsCount: uniquePatronsCount,
                          totalRaisedUsdc: drizzleSql`${projects.totalRaisedUsdc} + ${amountUsdc}::numeric`,
                          updatedAt: now,
                        })
                        .where(eq(projects.id, project.id));

                      await recordSplitLedgerEntries(tx, {
                        paymentType: "SUBSCRIPTION",
                        paymentId: subRow.id,
                        projectId: project.id,
                        splitConfigId: splitConfig?.id ?? null,
                        fallbackRecipientAddress: payoutAddr,
                        amountUsdc,
                        paymentRail: "TELEGRAM_TRIBUTE",
                        curatorAddress: curator?.curatorWallet ?? null,
                        curatorUserId: curator?.curatorUserId ?? null,
                        curatorBps: curator?.curatorBps ?? 0,
                      });

                      await recalculateProjectDiscoveryScore(tx, project.id);

                      updatedSubscriptionId = subRow.id;
                      activatedFromSession = true;
                      activatedSubEffect = {
                        project,
                        tier,
                        buyer,
                        amountUsdc,
                        downgradedFromPrivateBranch,
                      };
                    }
                  }
                }
              } else if (sessionRow.kind === "DONATION") {
                await tx
                  .update(checkoutSessions)
                  .set({
                    status: "CONFIRMED",
                    consumedAt: now,
                    metadataJson: nextSessMeta,
                    updatedAt: now,
                  })
                  .where(eq(checkoutSessions.id, sessionRow.id));

                const [existingDon] = await tx
                  .select({ id: donations.id })
                  .from(donations)
                  .where(eq(donations.externalPaymentId, sessionRow.externalPaymentId))
                  .limit(1);

                if (!existingDon) {
                  const donorUser =
                    sessionRow.buyerId !== "anonymous"
                      ? (
                          await tx
                            .select({ id: users.id, walletAddress: users.walletAddress })
                            .from(users)
                            .where(eq(users.id, sessionRow.buyerId))
                            .limit(1)
                        )[0]
                      : undefined;

                  const [donation] = await tx
                    .insert(donations)
                    .values({
                      projectId: project.id,
                      donorId: donorUser?.id ?? null,
                      donorWallet: donorUser?.walletAddress?.toLowerCase() ?? null,
                      paymentRail: "TELEGRAM_TRIBUTE",
                      amountUsdc,
                      fiatCurrency: sessionRow.fiatCurrency,
                      fiatAmountMinor: sessionRow.fiatAmountMinor,
                      externalPaymentId: sessionRow.externalPaymentId,
                      curatorRefId: curator?.curatorUserId ?? null,
                      status: "CONFIRMED",
                    })
                    .returning();

                  if (donation) {
                    await tx
                      .update(projects)
                      .set({
                        totalRaisedUsdc: drizzleSql`${projects.totalRaisedUsdc} + ${amountUsdc}::numeric`,
                        updatedAt: now,
                      })
                      .where(eq(projects.id, project.id));

                    await recordSplitLedgerEntries(tx, {
                      paymentType: "DONATION",
                      paymentId: donation.id,
                      projectId: project.id,
                      splitConfigId: splitConfig?.id ?? null,
                      fallbackRecipientAddress: payoutAddr,
                      amountUsdc,
                      paymentRail: "TELEGRAM_TRIBUTE",
                      curatorAddress: curator?.curatorWallet ?? null,
                      curatorUserId: curator?.curatorUserId ?? null,
                      curatorBps: curator?.curatorBps ?? 0,
                    });

                    activatedFromSession = true;
                    activatedDonationEffect = {
                      project,
                      donorUserId: donorUser?.id ?? null,
                      amountUsdc,
                    };
                  }
                }
              }
            } else {
              await tx
                .update(checkoutSessions)
                .set({
                  status: "CONFIRMED",
                  metadataJson: nextSessMeta,
                  updatedAt: now,
                })
                .where(eq(checkoutSessions.id, sessionRow.id));
            }
          } else {
            await tx
              .update(checkoutSessions)
              .set({
                status: "CONFIRMED",
                metadataJson: nextSessMeta,
                updatedAt: now,
              })
              .where(eq(checkoutSessions.id, sessionRow.id));
          }
        }

        const [pendingTransfer] = await tx
          .select()
          .from(cryptoTransfers)
          .where(eq(cryptoTransfers.externalOrderId, externalRef))
          .for("update");

        if (pendingTransfer && pendingTransfer.status === "PENDING") {
          if (eventName !== "new_donation" && eventName !== "recurrent_donation") {
            throw new AppError(
              400,
              ApiErrorCode.VALIDATION_ERROR,
              `Tribute event "${eventName}" cannot confirm a P2P donation transfer`,
            );
          }
          const expectedMinor = Math.round(Number(pendingTransfer.amount) * 100);
          if (!paidCurrency || (paidCurrency !== "USD" && paidCurrency !== pendingTransfer.asset)) {
            throw new AppError(
              400,
              ApiErrorCode.VALIDATION_ERROR,
              `Tribute transfer currency (${paidCurrency || "missing"}) is invalid`,
            );
          }
          if (!Number.isFinite(paidAmount) || paidAmount < expectedMinor) {
            throw new AppError(
              402,
              ApiErrorCode.PAYMENT_REQUIRED,
              `Tribute transfer amount (${String(payload.amount)}) is below expected ${expectedMinor}`,
            );
          }

          const [updated] = await tx
            .update(cryptoTransfers)
            .set({
              status: "CONFIRMED",
              txHash: `tribute_${externalRef}`,
              confirmedAt: new Date(),
            })
            .where(
              and(
                eq(cryptoTransfers.id, pendingTransfer.id),
                eq(cryptoTransfers.status, "PENDING"),
              ),
            )
            .returning();

          if (updated) {
            confirmedTransferId = updated.id;
            transferToNotify = updated;
          }
        }
      }

      if (
        !activatedFromSession &&
        (eventName === "new_subscription" || eventName === "renewed_subscription") &&
        payload.subscription_id !== undefined
      ) {
        const subExtId = String(payload.subscription_id);
        const activeFirstOrder = drizzleSql`CASE WHEN ${subscriptions.status} = 'ACTIVE' THEN 0 ELSE 1 END`;
        let [existingSub] = await tx
          .select()
          .from(subscriptions)
          .where(
            externalRef
              ? or(
                  eq(subscriptions.externalSubscriptionId, subExtId),
                  eq(subscriptions.externalSubscriptionId, externalRef),
                )
              : eq(subscriptions.externalSubscriptionId, subExtId),
          )
          .orderBy(activeFirstOrder, desc(subscriptions.createdAt))
          .limit(1);

        if (!existingSub && linkedSessionRow) {
          const [byBuyer] = await tx
            .select()
            .from(subscriptions)
            .where(
              and(
                eq(subscriptions.projectId, linkedSessionRow.projectId),
                eq(subscriptions.subscriberId, linkedSessionRow.buyerId),
                eq(subscriptions.externalSubscriptionId, linkedSessionRow.externalPaymentId),
              ),
            )
            .orderBy(activeFirstOrder, desc(subscriptions.createdAt))
            .limit(1);
          existingSub = byBuyer;
        }

        if (existingSub) {
          await acquireSubscriptionLock(tx, existingSub.projectId, existingSub.subscriberId);
          const [lockedSub] = await tx
            .select()
            .from(subscriptions)
            .where(eq(subscriptions.id, existingSub.id))
            .for("update")
            .limit(1);
          if (lockedSub) {
            existingSub = lockedSub;
          }

          const expectedMinor = Math.round(Number(existingSub.amountUsdc) * 100);
          if (!paidCurrency || paidCurrency !== "USD") {
            throw new AppError(
              400,
              ApiErrorCode.VALIDATION_ERROR,
              `Tribute subscription currency (${paidCurrency || "missing"}) does not match USD`,
            );
          }
          if (!Number.isFinite(paidAmount) || paidAmount < expectedMinor) {
            throw new AppError(
              402,
              ApiErrorCode.PAYMENT_REQUIRED,
              `Tribute subscription amount (${String(payload.amount)}) is below expected ${expectedMinor}`,
            );
          }

          const [tierRow] = await tx
            .select({
              priceUsdc: projectTiers.priceUsdc,
              billingPeriodDays: projectTiers.billingPeriodDays,
            })
            .from(projectTiers)
            .where(eq(projectTiers.id, existingSub.tierId))
            .limit(1);
          const periodDays = Math.max(1, tierRow?.billingPeriodDays ?? 30);

          const parsedExpiry = payload.expires_at ? new Date(payload.expires_at) : null;
          const nextExpiry =
            parsedExpiry && Number.isFinite(parsedExpiry.getTime())
              ? parsedExpiry
              : eventName === "new_subscription" && existingSub.externalSubscriptionId !== subExtId
                ? existingSub.expiresAt
                : new Date(
                    Math.max(Date.now(), existingSub.expiresAt.getTime()) +
                      periodDays * 24 * 60 * 60 * 1000,
                  );

          const renewalAmountUsdc = (paidAmount / 100).toFixed(6);
          const [updatedSub] = await tx
            .update(subscriptions)
            .set({
              status: "ACTIVE",
              externalSubscriptionId: subExtId,
              paidRateUsdc:
                eventName === "renewed_subscription"
                  ? renewalAmountUsdc
                  : (existingSub.paidRateUsdc ?? renewalAmountUsdc),
              paidPeriodDays: periodDays,
              expiresAt: nextExpiry,
              updatedAt: new Date(),
            })
            .where(eq(subscriptions.id, existingSub.id))
            .returning();

          if (updatedSub) {
            updatedSubscriptionId = updatedSub.id;

            if (eventName === "renewed_subscription") {
              const now = new Date();
              const activePatrons = await tx
                .select({ subscriberId: subscriptions.subscriberId })
                .from(subscriptions)
                .where(
                  and(
                    eq(subscriptions.projectId, existingSub.projectId),
                    eq(subscriptions.status, "ACTIVE"),
                    gt(subscriptions.expiresAt, now),
                  ),
                );
              const uniquePatronsCount = new Set(activePatrons.map((p) => p.subscriberId)).size;

              await tx
                .update(projects)
                .set({
                  activePatronsCount: uniquePatronsCount,
                  totalRaisedUsdc: drizzleSql`${projects.totalRaisedUsdc} + ${renewalAmountUsdc}::numeric`,
                  updatedAt: now,
                })
                .where(eq(projects.id, existingSub.projectId));

              const [projRow] = await tx
                .select({ creatorId: projects.creatorId })
                .from(projects)
                .where(eq(projects.id, existingSub.projectId))
                .limit(1);

              const [cfg] = await tx
                .select({ id: splitConfigs.id })
                .from(splitConfigs)
                .where(eq(splitConfigs.projectId, existingSub.projectId))
                .limit(1);

              const payoutAddr = projRow
                ? await getProjectPayoutAddress(existingSub.projectId, projRow.creatorId, tx)
                : ZERO_ADDRESS;

              let curatorAddress: string | null = null;
              let curatorBps = 0;
              if (existingSub.curatorRefId) {
                const [curUser] = await tx
                  .select({ walletAddress: users.walletAddress })
                  .from(users)
                  .where(eq(users.id, existingSub.curatorRefId))
                  .limit(1);
                const [curEntry] = await tx
                  .select({ curatorSplitBps: curationEntries.curatorSplitBps })
                  .from(curationEntries)
                  .where(
                    and(
                      eq(curationEntries.projectId, existingSub.projectId),
                      eq(curationEntries.curatorId, existingSub.curatorRefId),
                      eq(curationEntries.status, "ACTIVE"),
                    ),
                  )
                  .limit(1);
                if (curUser?.walletAddress && curEntry && curEntry.curatorSplitBps > 0) {
                  curatorAddress = curUser.walletAddress;
                  curatorBps = Math.min(200, curEntry.curatorSplitBps);
                }
              }

              await recordSplitLedgerEntries(tx, {
                paymentType: "SUBSCRIPTION",
                paymentId: updatedSub.id,
                projectId: existingSub.projectId,
                splitConfigId: cfg?.id ?? null,
                fallbackRecipientAddress: payoutAddr,
                amountUsdc: renewalAmountUsdc,
                paymentRail: existingSub.paymentRail,
                curatorAddress,
                curatorUserId: existingSub.curatorRefId,
                curatorBps,
                txHash: null,
              });

              await tx
                .insert(subscriptionPayments)
                .values({
                  subscriptionId: updatedSub.id,
                  projectId: existingSub.projectId,
                  tierId: existingSub.tierId,
                  subscriberId: existingSub.subscriberId,
                  paymentRail: existingSub.paymentRail,
                  amountUsdc: renewalAmountUsdc,
                  curatorRefId: existingSub.curatorRefId,
                  txHash: null,
                  externalPaymentId: `tribute_ren_${deliveryId.slice(0, 32)}`,
                })
                .onConflictDoNothing({ target: subscriptionPayments.externalPaymentId });

              await recalculateProjectDiscoveryScore(tx, existingSub.projectId);
            }
          }
        }
      }

      return {
        ok: true,
        eventName,
        ...(completedSessionId ? { completedSessionId } : {}),
        ...(confirmedTransferId ? { transferId: confirmedTransferId } : {}),
        ...(updatedSubscriptionId ? { subscriptionId: updatedSubscriptionId } : {}),
        ...(!completedSessionId && !confirmedTransferId && !updatedSubscriptionId
          ? { ignored: true }
          : {}),
      };
    }

    if (eventName === "cancelled_subscription" && payload.subscription_id !== undefined) {
      const subExtId = String(payload.subscription_id);
      const activeFirstOrder = drizzleSql`CASE WHEN ${subscriptions.status} = 'ACTIVE' THEN 0 ELSE 1 END`;
      let [existingSub] = await tx
        .select()
        .from(subscriptions)
        .where(
          externalRef
            ? or(
                eq(subscriptions.externalSubscriptionId, subExtId),
                eq(subscriptions.externalSubscriptionId, externalRef),
              )
            : eq(subscriptions.externalSubscriptionId, subExtId),
        )
        .orderBy(activeFirstOrder, desc(subscriptions.createdAt))
        .limit(1);

      if (!existingSub) {
        const [linkedSess] = await tx
          .select({
            externalPaymentId: checkoutSessions.externalPaymentId,
            projectId: checkoutSessions.projectId,
            buyerId: checkoutSessions.buyerId,
          })
          .from(checkoutSessions)
          .where(
            drizzleSql`${checkoutSessions.metadataJson}->>'tributeSubscriptionId' = ${subExtId}`,
          )
          .orderBy(desc(checkoutSessions.createdAt))
          .limit(1);

        if (linkedSess) {
          const [bySess] = await tx
            .select()
            .from(subscriptions)
            .where(
              or(
                eq(subscriptions.externalSubscriptionId, linkedSess.externalPaymentId),
                and(
                  eq(subscriptions.projectId, linkedSess.projectId),
                  eq(subscriptions.subscriberId, linkedSess.buyerId),
                  eq(subscriptions.paymentRail, "TELEGRAM_TRIBUTE"),
                ),
              ),
            )
            .orderBy(activeFirstOrder, desc(subscriptions.createdAt))
            .limit(1);
          existingSub = bySess;
        }
      }

      if (existingSub) {
        await acquireSubscriptionLock(tx, existingSub.projectId, existingSub.subscriberId);
        const [lockedSub] = await tx
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.id, existingSub.id))
          .for("update")
          .limit(1);
        if (lockedSub) {
          existingSub = lockedSub;
        }

        const now = new Date();
        const [updatedSub] = await tx
          .update(subscriptions)
          .set({
            status: "CANCELLED",
            updatedAt: now,
          })
          .where(eq(subscriptions.id, existingSub.id))
          .returning();
        if (updatedSub) {
          const activePatrons = await tx
            .select({ subscriberId: subscriptions.subscriberId })
            .from(subscriptions)
            .where(
              and(
                eq(subscriptions.projectId, existingSub.projectId),
                eq(subscriptions.status, "ACTIVE"),
                gt(subscriptions.expiresAt, now),
              ),
            );
          const uniquePatronsCount = new Set(activePatrons.map((p) => p.subscriberId)).size;
          await tx
            .update(projects)
            .set({ activePatronsCount: uniquePatronsCount, updatedAt: now })
            .where(eq(projects.id, existingSub.projectId));
          await recalculateProjectDiscoveryScore(tx, existingSub.projectId);

          const [projRow] = await tx
            .select()
            .from(projects)
            .where(eq(projects.id, existingSub.projectId))
            .limit(1);
          if (projRow) {
            cancelledSubEffect = {
              project: projRow,
              subscriberId: existingSub.subscriberId,
            };
          }

          return { ok: true, eventName, subscriptionId: updatedSub.id };
        }
      }
    }

    return { ok: true, eventName, ignored: true };
  });

  if (transferToNotify) {
    await emitTransferConfirmedSideEffects(transferToNotify);
  }

  if (activatedSubEffect) {
    const subEff = activatedSubEffect as {
      project: typeof projects.$inferSelect;
      tier: typeof projectTiers.$inferSelect;
      buyer: typeof users.$inferSelect;
      amountUsdc: string;
      downgradedFromPrivateBranch: boolean;
    };
    await evaluateProjectUnlocks(subEff.project.id);
    await recordServerInteractionBestEffort({
      userId: subEff.buyer.id,
      projectId: subEff.project.id,
      eventType: "SUBSCRIBE",
      context: { tierId: subEff.tier.id },
    });
    await dispatchNotification({
      userId: subEff.project.creatorId,
      projectId: subEff.project.id,
      type: "SUBSCRIPTION_CREATED",
      title: `New Patron on ${subEff.project.title}`,
      body: `${subEff.buyer.displayName} subscribed to "${subEff.tier.name}" (${subEff.amountUsdc} USDC via TELEGRAM_TRIBUTE).`,
      payloadJson: {
        projectSlug: subEff.project.slug,
        tierId: subEff.tier.id,
        amountUsdc: subEff.amountUsdc,
        paymentRail: "TELEGRAM_TRIBUTE",
      },
    });
    if (
      subEff.tier.grantsPrivateBranch &&
      subEff.buyer.githubLogin &&
      subEff.project.githubRepoVerified === true &&
      subEff.project.discoveryStatus === "PUBLIC" &&
      subEff.buyer.id !== subEff.project.creatorId
    ) {
      const now = new Date();
      await db
        .insert(patronAccessRequests)
        .values({
          projectId: subEff.project.id,
          patronId: subEff.buyer.id,
          githubUsername: subEff.buyer.githubLogin,
          status: "APPROVED",
          reviewedById: subEff.project.creatorId,
        })
        .onConflictDoUpdate({
          target: [patronAccessRequests.projectId, patronAccessRequests.patronId],
          set: {
            githubUsername: subEff.buyer.githubLogin,
            status: "APPROVED",
            reviewedById: subEff.project.creatorId,
            updatedAt: now,
          },
        });
      try {
        const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
        await octokit.addCollaborator(
          subEff.project.githubOwner,
          subEff.project.githubRepo,
          subEff.buyer.githubLogin,
          "pull",
        );
      } catch {
        // Best-effort collaborator grant
      }
    } else if (subEff.downgradedFromPrivateBranch) {
      await revokePatronPrivateRepoAccessIfIneligible(db, subEff.project, subEff.buyer.id).catch(
        () => undefined,
      );
    }
  }

  if (activatedDonationEffect) {
    const donEff = activatedDonationEffect as {
      project: typeof projects.$inferSelect;
      donorUserId: string | null;
      amountUsdc: string;
    };
    await evaluateProjectUnlocks(donEff.project.id);
    if (donEff.donorUserId) {
      await recordServerInteractionBestEffort({
        userId: donEff.donorUserId,
        projectId: donEff.project.id,
        eventType: "DONATE",
        context: { amountUsdc: donEff.amountUsdc },
      });
    }
  }

  if (cancelledSubEffect) {
    const cancelEff = cancelledSubEffect as {
      project: typeof projects.$inferSelect;
      subscriberId: string;
    };
    await revokePatronPrivateRepoAccessIfIneligible(
      db,
      cancelEff.project,
      cancelEff.subscriberId,
    ).catch(() => undefined);
  }

  return txResult;
}
