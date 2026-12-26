import type { Address } from "viem";
import { z } from "zod";
import { NativeLaunchConfigSchema } from "./native-launcher.js";

export type Bytes32Hex = `0x${string}` & { readonly __brand?: "Bytes32Hex" };

export const ETHEREUM_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
export const BYTES32_HEX_REGEX = /^0x[a-fA-F0-9]{64}$/;
export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
export const ZERO_BYTES32 =
  "0x0000000000000000000000000000000000000000000000000000000000000000" as Bytes32Hex;

export const EthereumAddressSchema = z
  .string()
  .regex(ETHEREUM_ADDRESS_REGEX, "Invalid Ethereum address")
  .refine((addr) => addr.toLowerCase() !== ZERO_ADDRESS, {
    message: "Zero address is not allowed",
  });

export const ForkTypeSchema = z.enum(["MOD", "PLUGIN", "TOTAL_CONVERSION", "FORK"]);
export type ForkType = z.infer<typeof ForkTypeSchema>;

export const CoAuthorSplitSchema = z.object({
  walletAddress: EthereumAddressSchema,
  bps: z.number().int().min(1).max(10_000),
  githubLogin: z.string().min(1).max(100).optional(),
  role: z.string().min(1).max(80).optional(),
});
export type CoAuthorSplit = z.infer<typeof CoAuthorSplitSchema>;

export const CoAuthorSplitsSchema = z
  .array(CoAuthorSplitSchema)
  .max(20, "Maximum 20 co-authors supported")
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    let total = 0;

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry) continue;
      const normalized = entry.walletAddress.toLowerCase();
      if (seen.has(normalized)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate co-author wallet address: ${entry.walletAddress}`,
          path: [i, "walletAddress"],
        });
      }
      seen.add(normalized);
      total += entry.bps;
    }

    if (total > 10_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Total co-author split (${total} bps) exceeds 10000 bps`,
      });
    }
  });

export const UpstreamManifestSchema = z
  .object({
    parentSlug: z
      .string()
      .regex(/^[a-z0-9-]+$/, "Slug must contain lowercase alphanumeric characters and hyphens")
      .min(2)
      .max(100)
      .optional(),
    parentGithub: z
      .string()
      .regex(/^[^/\s]+\/[^/\s]+$/, "Must be in owner/repo format")
      .optional(),
    forkType: ForkTypeSchema,
    splitBps: z.number().int().min(0).max(9000),
  })
  .refine((u) => Boolean(u.parentSlug || u.parentGithub), {
    message: "Upstream manifest must specify parentSlug or parentGithub",
  });
export type UpstreamManifest = z.infer<typeof UpstreamManifestSchema>;

export const AgentContextManifestSchema = z.object({
  entrypoint: z.string().min(1),
  buildCommand: z.string().min(1),
  testCommand: z.string().min(1),
  architectureNotes: z.string().min(1),
  moddingHooks: z.array(z.string()).default([]),
});
export type AgentContextManifest = z.infer<typeof AgentContextManifestSchema>;

export const SaveMigrationConfigSchema = z.object({
  versionFrom: z.number().int().positive().optional(),
  versionTo: z.number().int().positive().optional(),
  fieldRenames: z.record(z.string().min(1).max(120)).optional(),
  fieldDefaults: z.record(z.unknown()).optional(),
});
export type SaveMigrationConfig = z.infer<typeof SaveMigrationConfigSchema>;

export const ForkPlayManifestSchema = z.object({
  schemaVersion: z.literal("1.0"),
  slug: z
    .string()
    .regex(/^[a-z0-9-]+$/, "Slug must contain lowercase alphanumeric characters and hyphens")
    .min(2)
    .max(100),
  title: z.string().min(2).max(160),
  engine: z.string().min(1).max(80),
  language: z.string().min(1).max(80),
  buildFromScratch: z.boolean().default(false),
  license: z.string().min(1).max(100),
  minUpstreamBps: z.number().int().min(0).max(9000).default(1000),
  upstream: UpstreamManifestSchema.optional(),
  agentContext: AgentContextManifestSchema,
  saveMigration: SaveMigrationConfigSchema.optional(),
  nativeLaunch: NativeLaunchConfigSchema.optional(),
});

export type ForkPlayManifestInput = z.input<typeof ForkPlayManifestSchema>;
export type ForkPlayManifest = z.output<typeof ForkPlayManifestSchema>;

export function parseForkPlayManifest(input: unknown): ForkPlayManifest {
  return ForkPlayManifestSchema.parse(input);
}

export function safeParseForkPlayManifest(input: unknown) {
  return ForkPlayManifestSchema.safeParse(input);
}

export interface ResolvedBountyPayoutSplits {
  recipients: `0x${string}`[];
  bps: number[];
}

export function resolveBountyPayoutSplits(
  prAuthorWallet: string,
  coAuthors: readonly CoAuthorSplit[] = [],
): ResolvedBountyPayoutSplits {
  const validAuthor = EthereumAddressSchema.parse(prAuthorWallet);
  const validCoAuthors = CoAuthorSplitsSchema.parse(coAuthors);

  const authorKey = validAuthor.toLowerCase();
  let coAuthorsTotalBps = 0;
  let authorExtraBps = 0;
  const others: Array<{ wallet: `0x${string}`; bps: number }> = [];

  for (const coAuthor of validCoAuthors) {
    coAuthorsTotalBps += coAuthor.bps;
    if (coAuthor.walletAddress.toLowerCase() === authorKey) {
      authorExtraBps += coAuthor.bps;
    } else {
      others.push({
        wallet: coAuthor.walletAddress.toLowerCase() as `0x${string}`,
        bps: coAuthor.bps,
      });
    }
  }

  const authorRemainderBps = 10_000 - coAuthorsTotalBps + authorExtraBps;
  const recipients: `0x${string}`[] = [];
  const bps: number[] = [];

  if (authorRemainderBps > 0) {
    recipients.push(authorKey as `0x${string}`);
    bps.push(authorRemainderBps);
  }

  for (const other of others) {
    recipients.push(other.wallet);
    bps.push(other.bps);
  }

  if (recipients.length === 0) {
    throw new Error("At least one payout recipient is required");
  }

  const sum = bps.reduce((acc, value) => acc + value, 0);
  if (sum !== 10_000) {
    throw new Error(`Resolved bounty split bps must sum to 10000, got ${sum}`);
  }

  return { recipients, bps };
}
