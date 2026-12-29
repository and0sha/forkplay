import { describe, expect, it, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";

const VALID_NONCE = "0123456789abcdef0123456789abcdef";

vi.mock("../src/db/index.js", () => ({
  db: {
    delete: () => ({
      where: () => ({
        returning: async () => [{ nonce: VALID_NONCE }],
      }),
    }),
    insert: () => ({
      values: async () => undefined,
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [],
        }),
      }),
    }),
  },
  siweNonces: { nonce: "nonce", expiresAt: "expiresAt" },
  users: { id: "id" },
}));

import { ANVIL_DEFAULT_KEY_0, loadEnv } from "../src/config/env.js";
import { verifySiweSignature } from "../src/services/auth/session.js";

describe("Gate 2 Challenger: Isolated Env & SIWE Session Unit Probes", () => {
  const testAccount = privateKeyToAccount(ANVIL_DEFAULT_KEY_0);

  async function buildSignedSiwe(overrides: {
    domain?: string;
    uri?: string;
    chainId?: number;
    nonce?: string;
    issuedAt?: string;
    expirationTime?: string;
  }) {
    const domain = overrides.domain ?? "localhost:3000";
    const uri = overrides.uri ?? "http://localhost:3000";
    const chainId = overrides.chainId ?? 31337;
    const nonce = overrides.nonce ?? VALID_NONCE;
    const lines = [
      `${domain} wants you to sign in with your Ethereum account:`,
      testAccount.address,
      "",
      "Sign in to ForkPlay",
      "",
      `URI: ${uri}`,
      "Version: 1",
      `Chain ID: ${chainId}`,
      `Nonce: ${nonce}`,
    ];
    if (overrides.issuedAt !== undefined) {
      lines.push(`Issued At: ${overrides.issuedAt}`);
    } else {
      lines.push(`Issued At: ${new Date().toISOString()}`);
    }
    if (overrides.expirationTime !== undefined) {
      lines.push(`Expiration Time: ${overrides.expirationTime}`);
    }

    const message = lines.join("\n");
    const signature = await testAccount.signMessage({ message });
    return { message, signature };
  }

  it("loadEnv fails fast in production on Anvil #0 keys, weak SESSION_SECRET, ENABLE_DEV_AUTH, and ENABLE_WEBHOOK_SIMULATOR", () => {
    const baseProd = {
      NODE_ENV: "production",
      CHAIN_ID: "8453",
      USDC_ADDRESS: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      REVENUE_SPLIT_DAG_ADDRESS: "0x1000000000000000000000000000000000000001",
      PATRONAGE_VAULT_ADDRESS: "0x2000000000000000000000000000000000000002",
      BOUNTY_ESCROW_ADDRESS: "0x3000000000000000000000000000000000000003",
      LISTING_AND_CURATION_STAKE_ADDRESS: "0x4000000000000000000000000000000000000004",
      DEPLOYER_PRIVATE_KEY: `0x${"1".repeat(64)}`,
      ORACLE_PRIVATE_KEY: `0x${"2".repeat(64)}`,
      REGISTRAR_PRIVATE_KEY: `0x${"3".repeat(64)}`,
      LOCKER_PRIVATE_KEY: `0x${"4".repeat(64)}`,
      ARBITRATOR_PRIVATE_KEY: `0x${"5".repeat(64)}`,
      SLASHER_PRIVATE_KEY: `0x${"6".repeat(64)}`,
      MANIFEST_SIGNING_PRIVATE_KEY: "test-prod-ed25519-manifest-key",
      SESSION_SECRET: "a-very-strong-random-production-session-secret-64chars",
      GITHUB_WEBHOOK_SECRET: "prod-github-webhook-secret",
      GITHUB_TOKEN: "ghp_prod_token_1234567890",
      ENABLE_DEV_AUTH: "false",
      ENABLE_WEBHOOK_SIMULATOR: "false",
    };

    expect(loadEnv(baseProd).NODE_ENV).toBe("production");

    expect(() => loadEnv({ ...baseProd, CHAIN_ID: "31337" })).toThrow(/31337/);

    expect(() =>
      loadEnv({
        ...baseProd,
        REVENUE_SPLIT_DAG_ADDRESS: "0x0000000000000000000000000000000000000000",
      }),
    ).toThrow(/contract addresses/i);

    expect(() => loadEnv({ ...baseProd, DEPLOYER_PRIVATE_KEY: ANVIL_DEFAULT_KEY_0 })).toThrow(
      /DEPLOYER_PRIVATE_KEY/,
    );

    expect(() => loadEnv({ ...baseProd, ORACLE_PRIVATE_KEY: ANVIL_DEFAULT_KEY_0 })).toThrow(
      /ORACLE_PRIVATE_KEY/,
    );

    expect(() => loadEnv({ ...baseProd, ARBITRATOR_PRIVATE_KEY: ANVIL_DEFAULT_KEY_0 })).toThrow(
      /ARBITRATOR_PRIVATE_KEY/,
    );

    expect(() => loadEnv({ ...baseProd, SLASHER_PRIVATE_KEY: "" })).toThrow(/SLASHER_PRIVATE_KEY/);

    expect(() =>
      loadEnv({ ...baseProd, REGISTRAR_SIGNER_PRIVATE_KEY: ANVIL_DEFAULT_KEY_0 }),
    ).toThrow(/REGISTRAR_SIGNER_PRIVATE_KEY/);

    expect(() => loadEnv({ ...baseProd, STORAGE_BACKEND: "s3", S3_PRIVATE_BUCKET: "" })).toThrow(
      /S3_PRIVATE_BUCKET/,
    );

    expect(() => loadEnv({ ...baseProd, MANIFEST_SIGNING_PRIVATE_KEY: "" })).toThrow(
      /MANIFEST_SIGNING_PRIVATE_KEY/,
    );

    expect(() => loadEnv({ ...baseProd, SESSION_SECRET: "weak-16-chars-!!" })).toThrow(
      /SESSION_SECRET/,
    );

    expect(() => loadEnv({ ...baseProd, ENABLE_DEV_AUTH: "true" })).toThrow(/ENABLE_DEV_AUTH/);

    expect(() => loadEnv({ ...baseProd, ENABLE_WEBHOOK_SIMULATOR: "true" })).toThrow(
      /ENABLE_WEBHOOK_SIMULATOR/,
    );
  });

  it("verifySiweSignature rejects cross-domain, wrong chainId, expired expirationTime, stale issuedAt, and missing cookie nonce", async () => {
    const crossDomain = await buildSignedSiwe({ domain: "evil.example.com" });
    await expect(verifySiweSignature({ ...crossDomain, cookieNonce: VALID_NONCE })).rejects.toThrow(
      /not allowlisted/,
    );

    const crossUri = await buildSignedSiwe({
      domain: "localhost:3000",
      uri: "https://evil.example.com/callback",
    });
    await expect(verifySiweSignature({ ...crossUri, cookieNonce: VALID_NONCE })).rejects.toThrow(
      /not allowlisted/,
    );

    const wrongChain = await buildSignedSiwe({ chainId: 1 });
    await expect(verifySiweSignature({ ...wrongChain, cookieNonce: VALID_NONCE })).rejects.toThrow(
      /chainId/,
    );

    const expired = await buildSignedSiwe({
      expirationTime: new Date(Date.now() - 60_000).toISOString(),
    });
    await expect(verifySiweSignature({ ...expired, cookieNonce: VALID_NONCE })).rejects.toThrow(
      /EIP-4361 validation/,
    );

    const staleIssued = await buildSignedSiwe({
      issuedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    });
    await expect(verifySiweSignature({ ...staleIssued, cookieNonce: VALID_NONCE })).rejects.toThrow(
      /Issued At/,
    );

    const malformedIssued = await buildSignedSiwe({
      issuedAt: "not-a-date",
    });
    await expect(
      verifySiweSignature({ ...malformedIssued, cookieNonce: VALID_NONCE }),
    ).rejects.toThrow(/EIP-4361 validation/);

    const valid = await buildSignedSiwe({});
    await expect(verifySiweSignature({ ...valid, cookieNonce: null })).rejects.toThrow(
      /nonce cookie/,
    );

    const ok = await verifySiweSignature({ ...valid, cookieNonce: VALID_NONCE });
    expect(ok.address).toBe(testAccount.address.toLowerCase());
  });
});
