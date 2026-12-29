import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import {
  type ContractAddresses,
  ETHEREUM_ADDRESS_REGEX,
  getBrandingConfig,
  getChainConfig,
  isConfiguredContractAddresses,
  mergeContractAddresses,
  ZERO_ADDRESS,
} from "@forkplay/shared";

// Load .env from repo root or apps/api without overriding already-set process.env values
const candidateEnvPaths = [resolve(process.cwd(), ".env"), resolve(process.cwd(), "../../.env")];
for (const envPath of candidateEnvPaths) {
  if (existsSync(envPath)) {
    loadDotenv({ path: envPath, override: false });
  }
}

export const ANVIL_DEFAULT_KEY_0 =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const DEFAULT_DEV_SESSION_SECRET =
  "forkplay-local-dev-session-secret-change-in-production-32bytes";
export const DEFAULT_DEV_WEBHOOK_SECRET = "forkplay-local-webhook-secret";

const BooleanFlagSchema = z.union([z.boolean(), z.string()]).transform((val) => {
  if (typeof val === "boolean") return val;
  const normalized = val.trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes";
});

const OptionalAddressSchema = z
  .string()
  .trim()
  .default("")
  .refine((val) => val === "" || ETHEREUM_ADDRESS_REGEX.test(val), {
    message: "Expected empty string or valid 0x Ethereum address",
  });

const OptionalPrivateKeySchema = z
  .string()
  .trim()
  .default("")
  .refine((val) => val === "" || /^0x[a-fA-F0-9]{64}$/.test(val), {
    message: "Expected empty string or 32-byte 0x-prefixed hex private key",
  });

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_NAME: z.string().min(1).default("ForkPlay"),
  APP_TAGLINE: z.string().default("Patronage, Forkable Revenue Graphs & Crowdfunded Game Bounties"),
  APP_DOMAIN: z.string().default("localhost:3000"),

  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  API_HOST: z.string().default("0.0.0.0"),
  API_PUBLIC_URL: z.string().default("http://localhost:3001"),
  WEB_PUBLIC_URL: z.string().default("http://localhost:3000"),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),

  DATABASE_URL: z.string().min(1).default("postgresql://postgres:postgres@127.0.0.1:5432/forkplay"),
  REDIS_URL: z.string().optional().default("redis://127.0.0.1:6379"),

  CHAIN_ID: z.coerce.number().int().positive().default(31337),
  RPC_URL: z.string().url().default("http://127.0.0.1:8545"),
  CONTRACTS_BROADCAST_PATH: z.string().optional().default(""),
  INDEXER_START_BLOCK: z.coerce.number().int().nonnegative().optional(),
  INDEXER_CONFIRMATIONS: z.coerce.number().int().nonnegative().optional(),

  PROTOCOL_TREASURY_ADDRESS: OptionalAddressSchema,
  PROTOCOL_FEE_BPS: z.coerce.number().int().min(0).max(500).default(0),

  DEPLOYER_PRIVATE_KEY: OptionalPrivateKeySchema,
  ORACLE_PRIVATE_KEY: z
    .string()
    .regex(/^0x[a-fA-F0-9]{64}$/)
    .optional()
    .default(ANVIL_DEFAULT_KEY_0),
  REGISTRAR_PRIVATE_KEY: OptionalPrivateKeySchema,
  REGISTRAR_SIGNER_PRIVATE_KEY: OptionalPrivateKeySchema,
  LOCKER_PRIVATE_KEY: OptionalPrivateKeySchema,
  ARBITRATOR_PRIVATE_KEY: OptionalPrivateKeySchema,
  SLASHER_PRIVATE_KEY: OptionalPrivateKeySchema,
  MANIFEST_SIGNING_PRIVATE_KEY: z.string().optional().default(""),
  SANDBOX_PUBLIC_URL: z.string().optional().default(""),

  SESSION_SECRET: z.string().min(16).default(DEFAULT_DEV_SESSION_SECRET),

  GITHUB_CLIENT_ID: z.string().optional().default(""),
  GITHUB_CLIENT_SECRET: z.string().optional().default(""),
  GITHUB_TOKEN: z.string().optional().default(""),
  GITHUB_WEBHOOK_SECRET: z.string().default(DEFAULT_DEV_WEBHOOK_SECRET),

  STRIPE_SECRET_KEY: z.string().optional().default(""),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(""),

  ENABLE_DEV_AUTH: BooleanFlagSchema.default(false),
  ENABLE_WEBHOOK_SIMULATOR: BooleanFlagSchema.default(false),
  AUTO_SEED: BooleanFlagSchema.default(false),
  DISABLE_WORKERS: BooleanFlagSchema.default(false),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),

  TELEGRAM_BOT_TOKEN: z.string().optional().default(""),
  TELEGRAM_WALLET_PAY_API_KEY: z.string().optional().default(""),
  TRIBUTE_API_KEY: z.string().optional().default(""),
  TRIBUTE_APP_URL: z.string().default("https://t.me/tribute/app"),
  TON_API_URL: z.string().optional().default(""),
  TON_API_KEY: z.string().optional().default(""),
  TON_NETWORK: z.enum(["mainnet", "testnet"]).default("testnet"),

  EMBEDDING_PROVIDER: z
    .enum(["hybrid-local", "neural-local", "onnx", "openai", "gemini"])
    .optional(),
  EMBEDDING_API_KEY: z.string().optional().default(""),
  GEMINI_API_KEY: z.string().optional().default(""),
  EMBEDDING_BASE_URL: z.string().optional().default(""),
  EMBEDDING_MODEL: z.string().optional().default(""),
  NEURAL_TEXT_MODEL: z.string().optional().default("BAAI/bge-m3"),
  NEURAL_VISION_MODEL: z.string().optional().default("google/siglip-base-patch16-384"),
  NEURAL_PYTHON_BIN: z.string().optional().default("python"),
  EMBEDDING_ALLOW_FALLBACK: BooleanFlagSchema.default(false),

  STORAGE_BACKEND: z.enum(["local", "s3"]).default("local"),
  LOCAL_UPLOAD_DIR: z.string().default(".forkplay-uploads"),
  S3_ENDPOINT: z.string().optional().default(""),
  S3_BUCKET: z.string().optional().default(""),
  S3_PRIVATE_BUCKET: z.string().optional().default(""),
  S3_PRIVATE_ENDPOINT: z.string().optional().default(""),
  S3_REGION: z.string().default("auto"),
  S3_ACCESS_KEY_ID: z.string().optional().default(""),
  S3_SECRET_ACCESS_KEY: z.string().optional().default(""),
  S3_PUBLIC_BASE_URL: z.string().optional().default(""),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(52_428_800),
  CLAMAV_HOST: z.string().optional().default(""),
  CLAMAV_PORT: z.coerce.number().int().positive().default(3310),
  VIRUSTOTAL_API_KEY: z.string().optional().default(""),
  REVIEW_MIN_PLAYTIME_SECONDS: z.coerce.number().int().nonnegative().default(60),
  VISUAL_EMBEDDING_PROVIDER: z
    .enum(["local-grid", "neural-local", "gemini", "gemini-vision", "openai-vision"])
    .optional(),
  PYODIDE_CDN_URL: z.string().optional().default(""),

  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASS: z.string().optional().default(""),
  SMTP_FROM: z.string().default("noreply@forkplay.local"),
});

export type AppEnv = Omit<
  z.infer<typeof EnvSchema>,
  | "INDEXER_START_BLOCK"
  | "INDEXER_CONFIRMATIONS"
  | "EMBEDDING_PROVIDER"
  | "VISUAL_EMBEDDING_PROVIDER"
> & {
  INDEXER_START_BLOCK: number;
  INDEXER_CONFIRMATIONS: number;
  EMBEDDING_PROVIDER: "hybrid-local" | "neural-local" | "onnx" | "openai" | "gemini";
  VISUAL_EMBEDDING_PROVIDER:
    "local-grid" | "neural-local" | "gemini" | "gemini-vision" | "openai-vision";
  branding: ReturnType<typeof getBrandingConfig>;
  chain: ReturnType<typeof getChainConfig>;
};

export function readContractAddressOverrides(
  source: Record<string, string | undefined>,
): Partial<Omit<ContractAddresses, "chainId">> {
  const pick = (publicKey: string, serverKey: string): `0x${string}` | undefined => {
    const candidate = (source[publicKey] ?? source[serverKey])?.trim();
    if (candidate && ETHEREUM_ADDRESS_REGEX.test(candidate)) {
      return candidate as `0x${string}`;
    }
    return undefined;
  };

  const out: Partial<Omit<ContractAddresses, "chainId">> = {};
  const mockUsdc = pick("NEXT_PUBLIC_USDC_ADDRESS", "USDC_ADDRESS");
  const revenueSplitDag = pick(
    "NEXT_PUBLIC_REVENUE_SPLIT_DAG_ADDRESS",
    "REVENUE_SPLIT_DAG_ADDRESS",
  );
  const patronageVault = pick("NEXT_PUBLIC_PATRONAGE_VAULT_ADDRESS", "PATRONAGE_VAULT_ADDRESS");
  const bountyEscrow = pick("NEXT_PUBLIC_BOUNTY_ESCROW_ADDRESS", "BOUNTY_ESCROW_ADDRESS");
  const listingAndCurationStake = pick(
    "NEXT_PUBLIC_LISTING_AND_CURATION_STAKE_ADDRESS",
    "LISTING_AND_CURATION_STAKE_ADDRESS",
  );

  if (mockUsdc) out.mockUsdc = mockUsdc;
  if (revenueSplitDag) out.revenueSplitDag = revenueSplitDag;
  if (patronageVault) out.patronageVault = patronageVault;
  if (bountyEscrow) out.bountyEscrow = bountyEscrow;
  if (listingAndCurationStake) out.listingAndCurationStake = listingAndCurationStake;
  return out;
}

export function validateProductionEnv(
  parsed: z.infer<typeof EnvSchema>,
  source: Record<string, string | undefined> = process.env,
): void {
  if (parsed.NODE_ENV !== "production") return;

  const errors: string[] = [];

  if (parsed.CHAIN_ID === 31337) {
    errors.push("CHAIN_ID must not use local Anvil chain 31337 in production");
  }
  const resolvedContracts = mergeContractAddresses(
    parsed.CHAIN_ID,
    readContractAddressOverrides(source),
  );
  if (!isConfiguredContractAddresses(resolvedContracts)) {
    errors.push(
      `All contract addresses for CHAIN_ID=${parsed.CHAIN_ID} must be configured to non-zero addresses in production`,
    );
  }
  if (
    parsed.DEPLOYER_PRIVATE_KEY &&
    parsed.DEPLOYER_PRIVATE_KEY.toLowerCase() === ANVIL_DEFAULT_KEY_0
  ) {
    errors.push("DEPLOYER_PRIVATE_KEY must not use the default Anvil #0 key in production");
  }
  if (parsed.ORACLE_PRIVATE_KEY.toLowerCase() === ANVIL_DEFAULT_KEY_0) {
    errors.push("ORACLE_PRIVATE_KEY must not use the default Anvil #0 key in production");
  }
  if (!parsed.REGISTRAR_PRIVATE_KEY) {
    errors.push("REGISTRAR_PRIVATE_KEY must be configured in production");
  } else if (parsed.REGISTRAR_PRIVATE_KEY.toLowerCase() === ANVIL_DEFAULT_KEY_0) {
    errors.push("REGISTRAR_PRIVATE_KEY must not use the default Anvil #0 key in production");
  }
  if (!parsed.LOCKER_PRIVATE_KEY) {
    errors.push("LOCKER_PRIVATE_KEY must be configured in production");
  } else if (parsed.LOCKER_PRIVATE_KEY.toLowerCase() === ANVIL_DEFAULT_KEY_0) {
    errors.push("LOCKER_PRIVATE_KEY must not use the default Anvil #0 key in production");
  }
  if (!parsed.ARBITRATOR_PRIVATE_KEY) {
    errors.push("ARBITRATOR_PRIVATE_KEY must be configured in production");
  } else if (parsed.ARBITRATOR_PRIVATE_KEY.toLowerCase() === ANVIL_DEFAULT_KEY_0) {
    errors.push("ARBITRATOR_PRIVATE_KEY must not use the default Anvil #0 key in production");
  }
  if (!parsed.SLASHER_PRIVATE_KEY) {
    errors.push("SLASHER_PRIVATE_KEY must be configured in production");
  } else if (parsed.SLASHER_PRIVATE_KEY.toLowerCase() === ANVIL_DEFAULT_KEY_0) {
    errors.push("SLASHER_PRIVATE_KEY must not use the default Anvil #0 key in production");
  }
  if (
    parsed.REGISTRAR_SIGNER_PRIVATE_KEY &&
    parsed.REGISTRAR_SIGNER_PRIVATE_KEY.toLowerCase() === ANVIL_DEFAULT_KEY_0
  ) {
    errors.push("REGISTRAR_SIGNER_PRIVATE_KEY must not use the default Anvil #0 key in production");
  }
  if (parsed.STORAGE_BACKEND === "s3") {
    if (!parsed.S3_ENDPOINT.trim()) {
      errors.push("S3_ENDPOINT must be configured when STORAGE_BACKEND === 's3' in production");
    }
    if (!parsed.S3_BUCKET.trim()) {
      errors.push("S3_BUCKET must be configured when STORAGE_BACKEND === 's3' in production");
    }
    if (!parsed.S3_ACCESS_KEY_ID.trim()) {
      errors.push(
        "S3_ACCESS_KEY_ID must be configured when STORAGE_BACKEND === 's3' in production",
      );
    }
    if (!parsed.S3_SECRET_ACCESS_KEY.trim()) {
      errors.push(
        "S3_SECRET_ACCESS_KEY must be configured when STORAGE_BACKEND === 's3' in production",
      );
    }
    if (!parsed.S3_PRIVATE_BUCKET.trim()) {
      errors.push(
        "S3_PRIVATE_BUCKET must be configured when STORAGE_BACKEND === 's3' in production",
      );
    }
    const hasDistinctPrivateEndpoint =
      Boolean(parsed.S3_PRIVATE_ENDPOINT.trim()) &&
      parsed.S3_PRIVATE_ENDPOINT.trim() !== parsed.S3_ENDPOINT.trim();
    if (
      parsed.S3_BUCKET.trim() &&
      parsed.S3_PRIVATE_BUCKET.trim() &&
      parsed.S3_PRIVATE_BUCKET.trim() === parsed.S3_BUCKET.trim() &&
      !hasDistinctPrivateEndpoint
    ) {
      errors.push(
        "S3_PRIVATE_BUCKET must differ from S3_BUCKET unless a distinct S3_PRIVATE_ENDPOINT is configured",
      );
    }
  }
  if (!parsed.MANIFEST_SIGNING_PRIVATE_KEY || !parsed.MANIFEST_SIGNING_PRIVATE_KEY.trim()) {
    errors.push("MANIFEST_SIGNING_PRIVATE_KEY must be configured in production");
  }
  if (!parsed.GITHUB_TOKEN || parsed.GITHUB_TOKEN.trim().length === 0) {
    errors.push("GITHUB_TOKEN must be set to a non-empty token in production");
  }
  if (parsed.SESSION_SECRET === DEFAULT_DEV_SESSION_SECRET || parsed.SESSION_SECRET.length < 32) {
    errors.push(
      "SESSION_SECRET must be a strong non-default secret of at least 32 characters in production",
    );
  }
  if (
    !parsed.GITHUB_WEBHOOK_SECRET ||
    parsed.GITHUB_WEBHOOK_SECRET === DEFAULT_DEV_WEBHOOK_SECRET
  ) {
    errors.push("GITHUB_WEBHOOK_SECRET must be set to a non-default secret in production");
  }
  if (parsed.ENABLE_DEV_AUTH) {
    errors.push("ENABLE_DEV_AUTH must be false in production");
  }
  if (parsed.ENABLE_WEBHOOK_SIMULATOR) {
    errors.push("ENABLE_WEBHOOK_SIMULATOR must be false in production");
  }

  if (errors.length > 0) {
    throw new Error(`Unsafe production environment configuration:\n- ${errors.join("\n- ")}`);
  }
}

export function loadEnv(source: Record<string, string | undefined> = process.env): AppEnv {
  const parsed = EnvSchema.parse(source);
  validateProductionEnv(parsed, source);

  if (
    parsed.PROTOCOL_FEE_BPS > 0 &&
    (!parsed.PROTOCOL_TREASURY_ADDRESS ||
      parsed.PROTOCOL_TREASURY_ADDRESS.toLowerCase() === ZERO_ADDRESS)
  ) {
    throw new Error(
      "PROTOCOL_TREASURY_ADDRESS must be a non-zero Ethereum address when PROTOCOL_FEE_BPS > 0",
    );
  }

  const isLocalChain = parsed.CHAIN_ID === 31337;
  const indexerStartBlock = parsed.INDEXER_START_BLOCK ?? 0;
  const rawConfirmations = parsed.INDEXER_CONFIRMATIONS ?? (isLocalChain ? 0 : 3);
  const indexerConfirmations = isLocalChain ? rawConfirmations : Math.max(3, rawConfirmations);

  const isTestEnv = parsed.NODE_ENV === "test";
  const embeddingProvider =
    parsed.EMBEDDING_PROVIDER ?? (isTestEnv ? "hybrid-local" : "neural-local");
  const visualEmbeddingProvider =
    parsed.VISUAL_EMBEDDING_PROVIDER ?? (isTestEnv ? "local-grid" : "neural-local");

  return {
    ...parsed,
    EMBEDDING_PROVIDER: embeddingProvider,
    VISUAL_EMBEDDING_PROVIDER: visualEmbeddingProvider,
    INDEXER_START_BLOCK: indexerStartBlock,
    INDEXER_CONFIRMATIONS: indexerConfirmations,
    branding: getBrandingConfig(source),
    chain: getChainConfig({
      ...source,
      CHAIN_ID: String(parsed.CHAIN_ID),
      RPC_URL: parsed.RPC_URL,
    }),
  };
}

export const env: AppEnv = loadEnv(process.env);
