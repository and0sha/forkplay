import { createHmac, generateKeyPairSync, randomUUID, sign as cryptoSign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Address, beginCell, Cell, contractAddress, storeStateInit } from "@ton/core";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { closeDb, db, notifications, users } from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { buildTonProofSigningDigest } from "../src/services/telegram-wallet.js";
import { eq } from "drizzle-orm";

function extractEd25519RawPubkeyFromSpki(spkiDer: Buffer): Buffer {
  // Ed25519 SPKI DER is always 12-byte header + 32-byte raw public key
  return spkiDer.subarray(spkiDer.length - 32);
}

const WALLET_V4R2_CODE_BASE64 =
  "te6ccgECFAEAAtQAART/APSkE/S88sgLAQIBIAIDAgFIBAUE+PKDCNcYINMf0x/THwL4I7vyZO1E0NMf0x/T//QE0VFDuvKhUVG68qIF+QFUEGT5EPKj+AAkpMjLH1JAyx9SMMv/UhD0AMntVPgPAdMHIcAAn2xRkyDXSpbTB9QC+wDoMOAhwAHjACHAAuMAAcADkTDjDQOkyMsfEssfy/8QERITAubQAdDTAyFxsJJfBOAi10nBIJJfBOAC0x8hghBwbHVnvSKCEGRzdHK9sJJfBeAD+kAwIPpEAcjKB8v/ydDtRNCBAUDXIfQEMFyBAQj0Cm+hMbOSXwfgBdM/yCWCEHBsdWe6kjgw4w0DghBkc3RyupJfBuMNBgcCASAICQB4AfoA9AQw+CdvIjBQCqEhvvLgUIIQcGx1Z4MesXCAGFAEywUmzxZY+gIZ9ADLaRfLH1Jgyz8gyYBA+wAGAIpQBIEBCPRZMO1E0IEBQNcgyAHPFvQAye1UAXKwjiOCEGRzdHKDHrFwgBhQBcsFUAPPFiP6AhPLassfyz/JgED7AJJfA+ICASAKCwBZvSQrb2omhAgKBrkPoCGEcNQICEekk30pkQzmkD6f+YN4EoAbeBAUiYcVnzGEAgFYDA0AEbjJftRNDXCx+AA9sp37UTQgQFA1yH0BDACyMoHy//J0AGBAQj0Cm+hMYAIBIA4PABmtznaiaEAga5Drhf/AABmvHfaiaEAQa5DrhY/AAG7SB/oA1NQi+QAFyMoHFcv/ydB3dIAYyMsFywIizxZQBfoCFMtrEszMyXP7AMhAFIEBCPRR8qcCAHCBAQjXGPoA0z/IVCBHgQEI9FHyp4IQbm90ZXB0gBjIywXLAlAGzxZQBPoCFMtqEssfyz/Jc/sAAgBsgQEI1xj6ANM/MFIkgQEI9Fnyp4IQZHN0cnB0gBjIywXLAlAFzxZQA/oCE8tqyx8Syz/Jc/sAAAr0AMntVA==";

function buildTestTonWallet(_seedTag: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPubkey = extractEd25519RawPubkeyFromSpki(spkiDer);

  const code = Cell.fromBase64(WALLET_V4R2_CODE_BASE64);
  const data = beginCell()
    .storeUint(0, 32) // seqno
    .storeUint(698983191, 32) // subwallet_id
    .storeBuffer(rawPubkey, 32)
    .endCell();

  const stateInit = { code, data };
  const stateInitCell = beginCell().store(storeStateInit(stateInit)).endCell();
  const addr = contractAddress(0, stateInit);

  return {
    privateKey,
    rawPubkeyHex: rawPubkey.toString("hex"),
    tonAddress: addr.toString({ urlSafe: true, bounceable: true }),
    parsedAddress: addr,
    walletStateInitBase64: stateInitCell.toBoc().toString("base64"),
  };
}

function signTonProof(params: {
  wallet: ReturnType<typeof buildTestTonWallet>;
  nonce: string;
  domain?: string;
  timestamp?: number;
}) {
  const domainValue = params.domain ?? "localhost:3000";
  const lengthBytes = Buffer.byteLength(domainValue, "utf8");
  const timestamp = params.timestamp ?? Math.floor(Date.now() / 1000);

  const digest = buildTonProofSigningDigest({
    address: params.wallet.parsedAddress,
    domainLengthBytes: lengthBytes,
    domainValue,
    timestamp,
    payload: params.nonce,
  });

  const sig = cryptoSign(null, digest, params.wallet.privateKey);
  return {
    timestamp,
    domain: { lengthBytes, value: domainValue },
    signature: sig.toString("base64"),
    payload: params.nonce,
  };
}

function buildSignedTelegramInitData(params: {
  botToken: string;
  userId: number;
  username: string;
  authDate?: number;
}) {
  const authDate = params.authDate ?? Math.floor(Date.now() / 1000);
  const userJson = JSON.stringify({
    id: params.userId,
    first_name: "TG",
    last_name: "Tester",
    username: params.username,
  });

  const entries: Array<[string, string]> = [
    ["auth_date", String(authDate)],
    ["query_id", "AAHdF6IQAAAAAN0XohDhrOrc"],
    ["user", userJson],
  ];
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join("\n");

  const secretKey = createHmac("sha256", "WebAppData").update(params.botToken).digest();
  const hash = createHmac("sha256", secretKey).update(dataCheckString).digest("hex");

  const search = new URLSearchParams();
  for (const [k, v] of entries) {
    search.set(k, v);
  }
  search.set("hash", hash);
  return search.toString();
}

describe("Telegram Wallet (@wallet) & P2P Crypto Transfers API", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false, rateLimitMax: 10_000 });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeDb();
  });

  async function devLogin(handle: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      token: string;
      user: { id: string; tonWalletAddress?: string | null; telegramUsername?: string | null };
    };
  }

  it("serves TON Connect manifest at GET /api/telegram/tonconnect-manifest", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/telegram/tonconnect-manifest",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.url).toBeTruthy();
    expect(body.name).toBeTruthy();
    expect(body.iconUrl).toBeTruthy();
  });

  it("verifies real Ed25519 ton_proof + StateInit hash, blocks replay, rejects bad domain/StateInit, enforces 409 conflicts, and supports disconnect", async () => {
    const wallet = buildTestTonWallet(`ton-proof-${randomUUID()}`);
    const otherWallet = buildTestTonWallet(`ton-other-${randomUUID()}`);

    const challengeRes = await app.inject({
      method: "POST",
      url: "/api/telegram/wallet/challenge",
    });
    expect(challengeRes.statusCode).toBe(200);
    const { nonce } = challengeRes.json() as { nonce: string };
    expect(nonce.length).toBeGreaterThanOrEqual(32);

    // 1. Mismatched StateInit must fail with 401
    const badStateInitProof = signTonProof({ wallet, nonce });
    const badStateInitRes = await app.inject({
      method: "POST",
      url: "/api/telegram/wallet/connect",
      payload: {
        mode: "ton_connect",
        tonAddress: wallet.tonAddress,
        walletStateInit: otherWallet.walletStateInitBase64,
        publicKey: wallet.rawPubkeyHex,
        tonProof: badStateInitProof,
      },
    });
    expect(badStateInitRes.statusCode).toBe(401);

    // 2. Non-allowlisted domain must fail with 401
    const badDomainProof = signTonProof({ wallet, nonce, domain: "phishing.evil.example" });
    const badDomainRes = await app.inject({
      method: "POST",
      url: "/api/telegram/wallet/connect",
      payload: {
        mode: "ton_connect",
        tonAddress: wallet.tonAddress,
        walletStateInit: wallet.walletStateInitBase64,
        publicKey: wallet.rawPubkeyHex,
        tonProof: badDomainProof,
      },
    });
    expect(badDomainRes.statusCode).toBe(401);

    // 3. Valid proof connects & creates session for guest, ignoring any self-asserted telegramUsername
    const validProof = signTonProof({ wallet, nonce });
    const connectRes = await app.inject({
      method: "POST",
      url: "/api/telegram/wallet/connect",
      payload: {
        mode: "ton_connect",
        tonAddress: wallet.tonAddress,
        walletStateInit: wallet.walletStateInitBase64,
        publicKey: wallet.rawPubkeyHex,
        tonProof: validProof,
        telegramUsername: `squatted_${randomUUID().slice(0, 6)}`,
      },
    });
    expect(connectRes.statusCode).toBe(200);
    const connectBody = connectRes.json() as {
      token: string;
      linked: boolean;
      user: { id: string; tonWalletAddress: string | null; telegramUsername: string | null };
    };
    expect(connectBody.token).toBeTruthy();
    expect(connectBody.user.tonWalletAddress).toBe(wallet.tonAddress);
    expect(connectBody.user.telegramUsername).toBeNull();
    expect(connectRes.headers["set-cookie"]).toBeDefined();

    // 4. Replaying the exact same proof nonce must fail with 401
    const replayRes = await app.inject({
      method: "POST",
      url: "/api/telegram/wallet/connect",
      payload: {
        mode: "ton_connect",
        tonAddress: wallet.tonAddress,
        walletStateInit: wallet.walletStateInitBase64,
        publicKey: wallet.rawPubkeyHex,
        tonProof: validProof,
      },
    });
    expect(replayRes.statusCode).toBe(401);

    // 5. Linking the same TON wallet to a different authenticated user returns 409 CONFLICT
    const alice = await devLogin("nora-reef");
    const challengeRes2 = await app.inject({
      method: "POST",
      url: "/api/telegram/wallet/challenge",
    });
    const { nonce: nonce2 } = challengeRes2.json() as { nonce: string };
    const conflictRes = await app.inject({
      method: "POST",
      url: "/api/telegram/wallet/connect",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        mode: "ton_connect",
        tonAddress: wallet.tonAddress,
        walletStateInit: wallet.walletStateInitBase64,
        publicKey: wallet.rawPubkeyHex,
        tonProof: signTonProof({ wallet, nonce: nonce2 }),
      },
    });
    expect(conflictRes.statusCode).toBe(409);

    // 6. Disconnecting the user's last auth method is forbidden (400), but succeeds once another auth credential exists
    const lastAuthDisconnect = await app.inject({
      method: "DELETE",
      url: "/api/telegram/wallet/disconnect",
      headers: { authorization: `Bearer ${connectBody.token}` },
    });
    expect(lastAuthDisconnect.statusCode).toBe(400);

    await db
      .update(users)
      .set({ walletAddress: `0x${randomUUID().replace(/-/g, "").padEnd(40, "a")}` })
      .where(eq(users.id, connectBody.user.id));

    const disconnectRes = await app.inject({
      method: "DELETE",
      url: "/api/telegram/wallet/disconnect",
      headers: { authorization: `Bearer ${connectBody.token}` },
    });
    expect(disconnectRes.statusCode).toBe(200);
    expect(disconnectRes.json().user.tonWalletAddress).toBeNull();
    expect(disconnectRes.json().user.telegramUsername).toBeNull();
  });

  it("verifies Telegram Mini App initData HMAC and fails closed when TELEGRAM_BOT_TOKEN is unset", async () => {
    const prevToken = env.TELEGRAM_BOT_TOKEN;
    try {
      // Unset -> 501 NOT_CONFIGURED
      (env as { TELEGRAM_BOT_TOKEN: string }).TELEGRAM_BOT_TOKEN = "";
      const unconfigured = await app.inject({
        method: "POST",
        url: "/api/telegram/wallet/connect",
        payload: {
          mode: "telegram_webapp",
          initData: "auth_date=1700000000&user=%7B%22id%22%3A123%7D&hash=" + "0".repeat(64),
        },
      });
      expect(unconfigured.statusCode).toBe(501);

      // Configured -> verify HMAC & reject stale / tampered
      const botToken = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
      (env as { TELEGRAM_BOT_TOKEN: string }).TELEGRAM_BOT_TOKEN = botToken;

      const staleInit = buildSignedTelegramInitData({
        botToken,
        userId: 9001001,
        username: `tg_stale_${randomUUID().slice(0, 6)}`,
        authDate: Math.floor(Date.now() / 1000) - 2000,
      });
      const staleRes = await app.inject({
        method: "POST",
        url: "/api/telegram/wallet/connect",
        payload: { mode: "telegram_webapp", initData: staleInit },
      });
      expect(staleRes.statusCode).toBe(401);

      const tgHandle = `tgweb_${randomUUID().slice(0, 6)}`;
      const validInit = buildSignedTelegramInitData({
        botToken,
        userId: Math.floor(100_000_000 + Math.random() * 800_000_000),
        username: tgHandle,
      });
      const validRes = await app.inject({
        method: "POST",
        url: "/api/telegram/wallet/connect",
        payload: { mode: "telegram_webapp", initData: validInit },
      });
      expect(validRes.statusCode).toBe(200);
      expect(validRes.json().user.telegramUsername).toBe(tgHandle);
    } finally {
      (env as { TELEGRAM_BOT_TOKEN: string }).TELEGRAM_BOT_TOKEN = prevToken;
    }
  });

  it("blocks demo @wallet mode and unconfigured production TON confirm in NODE_ENV=production", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");

    // Create a pending TON transfer in dev mode first
    const createRes = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_TON",
        asset: "TON",
        amount: "2.5",
        recipientUserId: bob.user.id,
        memo: "Prod fail-closed test",
      },
    });
    expect(createRes.statusCode).toBe(201);
    const transferId = createRes.json().transfer.id as string;

    const prevNodeEnv = env.NODE_ENV;
    const prevTonApi = env.TON_API_URL;
    try {
      (env as { NODE_ENV: string }).NODE_ENV = "production";
      (env as { TON_API_URL: string }).TON_API_URL = "";

      const prodDemoConnect = await app.inject({
        method: "POST",
        url: "/api/telegram/wallet/connect",
        payload: { mode: "demo", telegramUsername: "prod_bypass" },
      });
      expect(prodDemoConnect.statusCode).toBe(403);

      const prodDemoConfirm = await app.inject({
        method: "POST",
        url: `/api/transfers/${transferId}/confirm`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { demoConfirm: true },
      });
      expect(prodDemoConfirm.statusCode).toBe(403);

      const prodUnconfiguredConfirm = await app.inject({
        method: "POST",
        url: `/api/transfers/${transferId}/confirm`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: "unconfigured_prod_ton_hash" },
      });
      expect(prodUnconfiguredConfirm.statusCode).toBe(501);
    } finally {
      (env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv;
      (env as { TON_API_URL: string }).TON_API_URL = prevTonApi;
    }
  });

  it("searches recipients, validates rail-asset matrix, builds USDT Jetton 0xf8a7ea5 BOC, enforces auth/replay, and dispatches notifications", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const carol = await devLogin("kevin-juniwick");

    // 1. Recipient search
    const recipRes = await app.inject({
      method: "GET",
      url: "/api/transfers/recipients?q=@sol_ton&limit=10",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(recipRes.statusCode).toBe(200);
    const recipients = recipRes.json().recipients as Array<{
      userId: string;
      telegramUsername: string | null;
      supportedRails: string[];
    }>;
    expect(
      recipients.some((r) => r.userId === bob.user.id && r.telegramUsername === "sol_ton"),
    ).toBe(true);

    // 2. Rail-asset mismatch rejected (400)
    const mismatchRes = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_TON",
        asset: "USDT",
        amount: "5",
        recipientUserId: bob.user.id,
      },
    });
    expect(mismatchRes.statusCode).toBe(400);

    // 3. Self-transfer rejected (400)
    const selfRes = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_TON",
        asset: "TON",
        amount: "1",
        recipientUserId: alice.user.id,
      },
    });
    expect(selfRes.statusCode).toBe(400);

    // 4. @username-only recipient without TON address rejected on TON/USDT, allowed on TELEGRAM_WALLET_PAY
    const unlinkedUsername = `unlinked_${randomUUID().slice(0, 6)}`;
    const onChainUnlinked = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_TON",
        asset: "TON",
        amount: "3",
        recipientTelegramUsername: unlinkedUsername,
      },
    });
    expect(onChainUnlinked.statusCode).toBe(400);

    const wpayUnlinked = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_PAY",
        asset: "USDT",
        amount: "7.50",
        recipientTelegramUsername: unlinkedUsername,
        memo: "Wallet Pay @username transfer",
      },
    });
    expect(wpayUnlinked.statusCode).toBe(201);
    expect(wpayUnlinked.json().payLink).toContain("t.me/wallet");

    // 5. TELEGRAM_WALLET_USDT builds valid TEP-74 Jetton 0xf8a7ea5 transfer cell BOC
    //    Non-creator recipient (bob) with projectSlug="coral-drift" is rejected (403); P2P tip without projectSlug succeeds.
    const spoofedUsdtCreate = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_USDT",
        asset: "USDT",
        amount: "15.25",
        recipientUserId: bob.user.id,
        projectSlug: "coral-drift",
        memo: "Should fail because bob is not coral-drift creator",
      },
    });
    expect(spoofedUsdtCreate.statusCode).toBe(403);

    const usdtCreate = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_USDT",
        asset: "USDT",
        amount: "15.25",
        recipientUserId: bob.user.id,
        memo: "Co-op netcode appreciation",
      },
    });
    expect(usdtCreate.statusCode).toBe(201);
    const usdtData = usdtCreate.json();
    expect(usdtData.tonConnectTx.messages).toHaveLength(1);

    const payloadCell = Cell.fromBase64(usdtData.tonConnectTx.messages[0].payload);
    const slice = payloadCell.beginParse();
    expect(slice.loadUint(32)).toBe(0xf8a7ea5); // op::transfer
    expect(slice.loadUint(64)).toBe(0); // query_id
    expect(slice.loadCoins()).toBe(15_250_000n); // 15.25 USDT (6 decimals)
    const destAddr = slice.loadAddress();
    expect(destAddr.equals(Address.parse(bob.user.tonWalletAddress!))).toBe(true);

    const usdtTransferId = usdtData.transfer.id as string;

    // 6. Non-sender (carol) cannot confirm alice's transfer (403)
    const unauthConfirm = await app.inject({
      method: "POST",
      url: `/api/transfers/${usdtTransferId}/confirm`,
      headers: { authorization: `Bearer ${carol.token}` },
      payload: { demoConfirm: true },
    });
    expect(unauthConfirm.statusCode).toBe(403);

    // 7. Sender confirms transfer -> CONFIRMED + notifications + idempotent + replay blocked
    const uniqueTonTxHash = `ton_test_hash_${randomUUID()}`;
    const confirmRes = await app.inject({
      method: "POST",
      url: `/api/transfers/${usdtTransferId}/confirm`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { txHash: uniqueTonTxHash },
    });
    expect(confirmRes.statusCode).toBe(200);
    expect(confirmRes.json().transfer.status).toBe("CONFIRMED");
    expect(confirmRes.json().duplicate).toBe(false);

    // Idempotent re-confirm on same transfer
    const idempotentRes = await app.inject({
      method: "POST",
      url: `/api/transfers/${usdtTransferId}/confirm`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { txHash: uniqueTonTxHash },
    });
    expect(idempotentRes.statusCode).toBe(200);
    expect(idempotentRes.json().duplicate).toBe(true);

    // Replay of same txHash on a second transfer MUST fail with 409 CONFLICT
    const secondCreate = await app.inject({
      method: "POST",
      url: "/api/transfers",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        rail: "TELEGRAM_WALLET_USDT",
        asset: "USDT",
        amount: "15.25",
        recipientUserId: bob.user.id,
      },
    });
    expect(secondCreate.statusCode).toBe(201);
    const replayConfirm = await app.inject({
      method: "POST",
      url: `/api/transfers/${secondCreate.json().transfer.id}/confirm`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { txHash: uniqueTonTxHash },
    });
    expect(replayConfirm.statusCode).toBe(409);

    // Check notifications & history
    const bobNotifs = await db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, bob.user.id));
    expect(bobNotifs.some((n) => n.type === "CRYPTO_TRANSFER_RECEIVED")).toBe(true);

    const bobReceived = await app.inject({
      method: "GET",
      url: "/api/transfers?direction=received&limit=20",
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobReceived.statusCode).toBe(200);
    expect(bobReceived.json().transfers.some((t: { id: string }) => t.id === usdtTransferId)).toBe(
      true,
    );
  });

  it("verifies Wallet Pay webhook HMAC signature, freshness window, and deduplication", async () => {
    const prevKey = env.TELEGRAM_WALLET_PAY_API_KEY;
    try {
      // Unset -> 501
      (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY = "";
      const unconfigured = await app.inject({
        method: "POST",
        url: "/api/webhooks/telegram-wallet-pay",
        payload: [],
      });
      expect(unconfigured.statusCode).toBe(501);

      // Configured -> test signature & ORDER_PAID confirmation
      const wpayKey = "test-wpay-store-secret-key";
      (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY = wpayKey;

      const alice = await devLogin("nora-reef");
      const bob = await devLogin("sol-whale");

      // Insert a pending Wallet Pay transfer directly with externalOrderId
      const [pending] = await db.select().from(users).where(eq(users.id, alice.user.id)).limit(1);
      expect(pending).toBeDefined();

      const { cryptoTransfers } = await import("../src/db/index.js");
      const orderId = `wpay_order_${randomUUID().slice(0, 10)}`;
      const [insertedTransfer] = await db
        .insert(cryptoTransfers)
        .values({
          senderId: alice.user.id,
          recipientUserId: bob.user.id,
          rail: "TELEGRAM_WALLET_PAY",
          asset: "TON",
          amount: "4.000000",
          recipientTelegramUsername: "sol_ton",
          externalOrderId: orderId,
          status: "PENDING",
        })
        .returning();

      const eventPayload = [
        {
          eventId: `evt_${randomUUID()}`,
          type: "ORDER_PAID",
          payload: {
            id: orderId,
            externalId: insertedTransfer!.id,
            status: "PAID",
            amount: { currencyCode: "TON", amount: "4.00" },
          },
        },
      ];
      const rawBodyStr = JSON.stringify(eventPayload);
      const timestamp = String(Date.now());
      const signingPayload = `POST./api/webhooks/telegram-wallet-pay.${timestamp}.${Buffer.from(rawBodyStr, "utf8").toString("base64")}`;
      const validSig = createHmac("sha256", wpayKey).update(signingPayload).digest("base64");

      // Bad signature -> 401
      const badSigRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/telegram-wallet-pay",
        headers: {
          "content-type": "application/json",
          "walletpay-timestamp": timestamp,
          "walletpay-signature": "invalid-sig",
        },
        payload: rawBodyStr,
      });
      expect(badSigRes.statusCode).toBe(401);

      // Valid webhook -> confirms transfer
      const okRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/telegram-wallet-pay",
        headers: {
          "content-type": "application/json",
          "walletpay-timestamp": timestamp,
          "walletpay-signature": validSig,
        },
        payload: rawBodyStr,
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().transferId).toBe(insertedTransfer!.id);

      // Duplicate delivery -> duplicate: true
      const dupRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/telegram-wallet-pay",
        headers: {
          "content-type": "application/json",
          "walletpay-timestamp": timestamp,
          "walletpay-signature": validSig,
        },
        payload: rawBodyStr,
      });
      expect(dupRes.statusCode).toBe(200);
      expect(dupRes.json().duplicate).toBe(true);

      // Batch payload containing [duplicateEvent, freshEvent] must still process freshEvent
      const orderId2 = `wpay_order_${randomUUID().slice(0, 10)}`;
      const [insertedTransfer2] = await db
        .insert(cryptoTransfers)
        .values({
          senderId: alice.user.id,
          recipientUserId: bob.user.id,
          rail: "TELEGRAM_WALLET_PAY",
          asset: "TON",
          amount: "2.000000",
          recipientTelegramUsername: "sol_ton",
          externalOrderId: orderId2,
          status: "PENDING",
        })
        .returning();

      const batchPayload = [
        eventPayload[0],
        {
          eventId: `evt_${randomUUID()}`,
          type: "ORDER_PAID",
          payload: {
            id: orderId2,
            externalId: insertedTransfer2!.id,
            status: "PAID",
            amount: { currencyCode: "TON", amount: "2.00" },
          },
        },
      ];
      const batchRaw = JSON.stringify(batchPayload);
      const batchTs = String(Date.now());
      const batchSign = createHmac("sha256", wpayKey)
        .update(
          `POST./api/webhooks/telegram-wallet-pay.${batchTs}.${Buffer.from(batchRaw, "utf8").toString("base64")}`,
        )
        .digest("base64");

      const batchRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/telegram-wallet-pay",
        headers: {
          "content-type": "application/json",
          "walletpay-timestamp": batchTs,
          "walletpay-signature": batchSign,
        },
        payload: batchRaw,
      });
      expect(batchRes.statusCode).toBe(200);
      expect(batchRes.json().transferId).toBe(insertedTransfer2!.id);
    } finally {
      (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY = prevKey;
    }
  });

  it("blocks telegram_webapp ATO via unverified tonAddress, blocks prod demoConfirm bypass with TON_API_URL, and verifies USDT Jetton master/recipient/amount", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    expect(alice.user.tonWalletAddress).toBeTruthy();
    expect(bob.user.tonWalletAddress).toBeTruthy();

    const prevToken = env.TELEGRAM_BOT_TOKEN;
    const prevNodeEnv = env.NODE_ENV;
    const prevTonApi = env.TON_API_URL;
    let mockServer: Server | null = null;

    try {
      // 1. Critical #1: telegram_webapp MUST NOT log into victim by passing victim's tonAddress
      const botToken = "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11";
      (env as { TELEGRAM_BOT_TOKEN: string }).TELEGRAM_BOT_TOKEN = botToken;
      const attackerHandle = `ato_attacker_${randomUUID().slice(0, 6)}`;
      const attackerInit = buildSignedTelegramInitData({
        botToken,
        userId: Math.floor(200_000_000 + Math.random() * 600_000_000),
        username: attackerHandle,
      });

      const atoRes = await app.inject({
        method: "POST",
        url: "/api/telegram/wallet/connect",
        payload: {
          mode: "telegram_webapp",
          initData: attackerInit,
          tonAddress: alice.user.tonWalletAddress,
        },
      });
      expect(atoRes.statusCode).toBe(200);
      const atoBody = atoRes.json() as {
        user: { id: string; tonWalletAddress: string | null; telegramUsername: string | null };
      };
      expect(atoBody.user.id).not.toBe(alice.user.id);
      expect(atoBody.user.tonWalletAddress).toBeNull();
      expect(atoBody.user.telegramUsername).toBe(attackerHandle);

      // 2. Spin up local mock TON API to test Critical #2 (prod demoConfirm bypass) and High #3 (USDT Jetton check)
      const USDT_MASTER = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
      const WRONG_JETTON = "EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT";
      const wrongJettonTx = `tx_wrong_jetton_${randomUUID()}`;
      const validUsdtTx = `tx_valid_usdt_${randomUUID()}`;
      mockServer = createServer((req, res) => {
        const url = req.url ?? "";
        res.setHeader("content-type", "application/json");
        if (url.startsWith("/v2/blockchain/transactions/")) {
          res.end(
            JSON.stringify({
              success: true,
              aborted: false,
              account: { address: alice.user.tonWalletAddress },
              out_msgs: [],
            }),
          );
          return;
        }
        if (url.includes(`/v2/events/${wrongJettonTx}`)) {
          res.end(
            JSON.stringify({
              in_progress: false,
              timestamp: Math.floor(Date.now() / 1000),
              actions: [
                {
                  type: "JettonTransfer",
                  status: "ok",
                  JettonTransfer: {
                    amount: "20000000",
                    sender: { address: alice.user.tonWalletAddress },
                    recipient: { address: bob.user.tonWalletAddress },
                    jetton: { address: WRONG_JETTON },
                  },
                },
              ],
            }),
          );
          return;
        }
        if (url.includes(`/v2/events/${validUsdtTx}`)) {
          res.end(
            JSON.stringify({
              in_progress: false,
              timestamp: Math.floor(Date.now() / 1000),
              actions: [
                {
                  type: "JettonTransfer",
                  status: "ok",
                  JettonTransfer: {
                    amount: "12000000",
                    sender: { address: alice.user.tonWalletAddress },
                    recipient: { address: bob.user.tonWalletAddress },
                    jetton: { address: USDT_MASTER },
                  },
                },
              ],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      });
      await new Promise<void>((resolve) => mockServer!.listen(0, "127.0.0.1", () => resolve()));
      const port = (mockServer.address() as AddressInfo).port;

      // Create a pending USDT transfer
      const usdtCreate = await app.inject({
        method: "POST",
        url: "/api/transfers",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          rail: "TELEGRAM_WALLET_USDT",
          asset: "USDT",
          amount: "12",
          recipientUserId: bob.user.id,
        },
      });
      expect(usdtCreate.statusCode).toBe(201);
      const transferId = usdtCreate.json().transfer.id as string;

      (env as { TON_API_URL: string }).TON_API_URL = `http://127.0.0.1:${port}`;
      (env as { NODE_ENV: string }).NODE_ENV = "production";

      // Critical #2: demoConfirm:true with arbitrary txHash in production MUST fail 403
      const bypassRes = await app.inject({
        method: "POST",
        url: `/api/transfers/${transferId}/confirm`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: "arbitrary-fake-hash", demoConfirm: true },
      });
      expect(bypassRes.statusCode).toBe(403);

      // High #3: wrong Jetton master MUST fail 400 CHAIN_TX_INVALID
      const wrongJettonRes = await app.inject({
        method: "POST",
        url: `/api/transfers/${transferId}/confirm`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: wrongJettonTx },
      });
      expect(wrongJettonRes.statusCode).toBe(400);

      // High #3: valid USDT JettonTransfer action MUST succeed 200
      const validUsdtRes = await app.inject({
        method: "POST",
        url: `/api/transfers/${transferId}/confirm`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: validUsdtTx },
      });
      expect(validUsdtRes.statusCode).toBe(200);
      expect(validUsdtRes.json().transfer.status).toBe("CONFIRMED");
    } finally {
      if (mockServer) {
        await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
      }
      (env as { TELEGRAM_BOT_TOKEN: string }).TELEGRAM_BOT_TOKEN = prevToken;
      (env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv;
      (env as { TON_API_URL: string }).TON_API_URL = prevTonApi;
    }
  });

  it("separates read-only GET auth/transfer lookups from sensitive mutation rate-limit bucket", async () => {
    const prevNodeEnv = env.NODE_ENV;
    let limitedApp: Awaited<ReturnType<typeof buildApp>> | null = null;
    try {
      (env as { NODE_ENV: string }).NODE_ENV = "development";
      limitedApp = await buildApp({ logger: false });
      await limitedApp.ready();

      // 18 consecutive GET /api/auth/me calls must NOT hit the 15/min sensitive limit
      for (let i = 0; i < 18; i++) {
        const res = await limitedApp.inject({ method: "GET", url: "/api/auth/me" });
        expect(res.statusCode).toBe(200);
      }

      // 16 consecutive POST /api/telegram/wallet/challenge calls MUST trip the 15/min sensitive bucket on #16
      let hit429 = false;
      for (let i = 0; i < 16; i++) {
        const res = await limitedApp.inject({
          method: "POST",
          url: "/api/telegram/wallet/challenge",
        });
        if (res.statusCode === 429) {
          hit429 = true;
          break;
        }
      }
      expect(hit429).toBe(true);
    } finally {
      (env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv;
      if (limitedApp) {
        await limitedApp.close();
      }
    }
  });

  it("supports Telegram Tribute subscriptions, donations, P2P transfer rail, creator URLs, and trbt-signature HMAC webhooks", async () => {
    const prevTributeKey = env.TRIBUTE_API_KEY;
    const prevNodeEnv = env.NODE_ENV;
    const tributeSecret = "test_tribute_api_key_secret_12345";

    try {
      const alice = await devLogin("nora-reef");
      const bob = await devLogin("sol-whale");

      // 1. Creator profile update persists safe Tribute links and rejects untrusted hosts
      const badProfileRes = await app.inject({
        method: "PUT",
        url: "/api/creators/me",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          bio: "Coral Drift creator",
          payoutAddress: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
          tributeUrl: "https://evil.example/steal",
        },
      });
      expect(badProfileRes.statusCode).toBe(400);

      const goodProfileRes = await app.inject({
        method: "PUT",
        url: "/api/creators/me",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          bio: "Coral Drift creator",
          payoutAddress: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
          tributeUrl: "https://t.me/tribute/app?startapp=s_nora_reef",
          tributeDonateUrl: "https://t.me/tribute/app?startapp=d_nora_reef",
        },
      });
      expect(goodProfileRes.statusCode).toBe(200);
      expect(goodProfileRes.json().profile.tributeUrl).toBe(
        "https://t.me/tribute/app?startapp=s_nora_reef",
      );

      // 2. Recipient search exposes TELEGRAM_TRIBUTE rail and creator Tribute URLs
      const recRes = await app.inject({
        method: "GET",
        url: "/api/transfers/recipients?q=nora&limit=5",
        headers: { authorization: `Bearer ${bob.token}` },
      });
      expect(recRes.statusCode).toBe(200);
      const aliceRec = (
        recRes.json().recipients as Array<{
          userId: string;
          tributeUrl?: string | null;
          supportedRails: string[];
        }>
      ).find((r) => r.userId === alice.user.id);
      expect(aliceRec?.supportedRails).toContain("TELEGRAM_TRIBUTE");
      expect(aliceRec?.tributeUrl).toContain("t.me/tribute");

      // 3. Project Tribute subscription checkout -> signed Tribute webhook -> subscribe
      const projRes = await app.inject({ method: "GET", url: "/api/projects/coral-drift" });
      expect(projRes.statusCode).toBe(200);
      const tierId = projRes.json().tiers[0].id as string;

      const subSessionRes = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/checkout-session",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { kind: "SUBSCRIPTION", provider: "TELEGRAM_TRIBUTE", tierId },
      });
      expect(subSessionRes.statusCode).toBe(201);
      const subSession = subSessionRes.json() as {
        externalPaymentId: string;
        checkoutUrl: string;
        provider: string;
      };
      expect(subSession.externalPaymentId.startsWith("tribute_")).toBe(true);
      expect(subSession.checkoutUrl).toContain("https://t.me/tribute/app?startapp=s_nora_reef");
      expect(subSession.checkoutUrl).toContain(`external_id=${subSession.externalPaymentId}`);
      expect(subSession.provider).toBe("telegram-tribute");

      // Unconfigured TRIBUTE_API_KEY fails closed with 501 on webhook
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = "";
      const unconfWebhook = await app.inject({
        method: "POST",
        url: "/api/webhooks/tribute",
        payload: {
          name: "new_subscription",
          payload: { external_id: subSession.externalPaymentId },
        },
      });
      expect(unconfWebhook.statusCode).toBe(501);

      // Configured key rejects bad signature with 401
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = tributeSecret;
      const badSigWebhook = await app.inject({
        method: "POST",
        url: "/api/webhooks/tribute",
        headers: { "trbt-signature": "deadbeef" },
        payload: {
          name: "new_subscription",
          payload: { external_id: subSession.externalPaymentId },
        },
      });
      expect(badSigWebhook.statusCode).toBe(401);

      // Valid HMAC-SHA256 trbt-signature confirms the Tribute checkout session
      const subWebhookBody = JSON.stringify({
        name: "new_subscription",
        created_at: new Date().toISOString(),
        payload: {
          external_id: subSession.externalPaymentId,
          subscription_id: subSession.externalPaymentId,
          amount: 1000,
          currency: "usd",
        },
      });
      const subSig = createHmac("sha256", tributeSecret).update(subWebhookBody).digest("hex");
      const okSubWebhook = await app.inject({
        method: "POST",
        url: "/api/webhooks/tribute",
        headers: {
          "content-type": "application/json",
          "trbt-signature": subSig,
        },
        payload: subWebhookBody,
      });
      expect(okSubWebhook.statusCode).toBe(200);
      expect(okSubWebhook.json().completedSessionId).toBe(subSession.externalPaymentId);

      // Duplicate delivery is deduplicated
      const dupSubWebhook = await app.inject({
        method: "POST",
        url: "/api/webhooks/tribute",
        headers: {
          "content-type": "application/json",
          "trbt-signature": subSig,
        },
        payload: subWebhookBody,
      });
      expect(dupSubWebhook.statusCode).toBe(200);
      expect(dupSubWebhook.json().duplicate).toBe(true);

      // Finalize Tribute subscription on project (already activated idempotently by handleTributeWebhook)
      const subscribeRes = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/subscribe",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          tierId,
          paymentRail: "TELEGRAM_TRIBUTE",
          externalPaymentId: subSession.externalPaymentId,
        },
      });
      expect(subscribeRes.statusCode).toBe(200);
      expect(subscribeRes.json().duplicate).toBe(true);
      expect(subscribeRes.json().subscription.paymentRail).toBe("TELEGRAM_TRIBUTE");

      // 4. Cancelled subscription webhook marks subscription CANCELED
      const cancelBody = JSON.stringify({
        name: "cancelled_subscription",
        created_at: new Date().toISOString(),
        payload: {
          subscription_id: subSession.externalPaymentId,
          period_id: `cancel_${randomUUID().slice(0, 8)}`,
        },
      });
      const cancelSig = createHmac("sha256", tributeSecret).update(cancelBody).digest("hex");
      const cancelRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/tribute",
        headers: { "content-type": "application/json", "trbt-signature": cancelSig },
        payload: cancelBody,
      });
      expect(cancelRes.statusCode).toBe(200);
      expect(cancelRes.json().subscriptionId).toBe(subscribeRes.json().subscription.id);

      // 5. Tribute donation checkout + provider binding check
      const donSessionRes = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/checkout-session",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { kind: "DONATION", provider: "TELEGRAM_TRIBUTE", amountUsdc: "15" },
      });
      expect(donSessionRes.statusCode).toBe(201);
      const donSession = donSessionRes.json() as { externalPaymentId: string; checkoutUrl: string };
      expect(donSession.checkoutUrl).toContain("https://t.me/tribute/app?startapp=d_nora_reef");
      expect(donSession.checkoutUrl).toContain(`external_id=${donSession.externalPaymentId}`);

      const devCompleteRes = await app.inject({
        method: "POST",
        url: "/api/dev/mock-stripe/complete",
        payload: { externalPaymentId: donSession.externalPaymentId },
      });
      expect(devCompleteRes.statusCode).toBe(200);

      // Trying to redeem Tribute session as FIAT_ADAPTER fails with 402
      const wrongRailRes = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/donate",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          amountUsdc: "15",
          paymentRail: "FIAT_ADAPTER",
          externalPaymentId: donSession.externalPaymentId,
        },
      });
      expect(wrongRailRes.statusCode).toBe(402);

      // Redeeming on TELEGRAM_TRIBUTE succeeds
      const donRes = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/donate",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          amountUsdc: "15",
          paymentRail: "TELEGRAM_TRIBUTE",
          externalPaymentId: donSession.externalPaymentId,
        },
      });
      expect(donRes.statusCode).toBe(201);

      // 6. P2P transfer via TELEGRAM_TRIBUTE rail confirmed by new_donation webhook
      const trRes = await app.inject({
        method: "POST",
        url: "/api/transfers",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          rail: "TELEGRAM_TRIBUTE",
          asset: "USDT",
          amount: "8",
          recipientUserId: alice.user.id,
          projectSlug: "coral-drift",
          memo: "Tribute tip",
        },
      });
      expect(trRes.statusCode).toBe(201);
      const tr = trRes.json().transfer as {
        id: string;
        externalOrderId: string;
        paymentLink: string;
      };
      expect(tr.paymentLink).toBe(
        `https://t.me/tribute/app?startapp=d_nora_reef&external_id=${encodeURIComponent(tr.externalOrderId)}`,
      );

      const trWebhookBody = JSON.stringify({
        name: "new_donation",
        created_at: new Date().toISOString(),
        payload: {
          external_id: tr.externalOrderId,
          amount: 800,
          currency: "usd",
        },
      });
      const trSig = createHmac("sha256", tributeSecret).update(trWebhookBody).digest("hex");
      const trWebhookRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/tribute",
        headers: { "content-type": "application/json", "trbt-signature": trSig },
        payload: trWebhookBody,
      });
      expect(trWebhookRes.statusCode).toBe(200);
      expect(trWebhookRes.json().transferId).toBe(tr.id);

      // 7. Production fail-closed for unconfigured Tribute checkout session
      (env as { NODE_ENV: string }).NODE_ENV = "production";
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = "";
      const prodSessionRes = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/checkout-session",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { kind: "DONATION", provider: "TELEGRAM_TRIBUTE", amountUsdc: "5" },
      });
      expect(prodSessionRes.statusCode).toBe(501);
    } finally {
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = prevTributeKey;
      (env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv;
    }
  });
});
