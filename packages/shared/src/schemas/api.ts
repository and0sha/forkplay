import { z } from "zod";
import {
  CoAuthorSplitsSchema,
  EthereumAddressSchema,
  ForkPlayManifestSchema,
  ForkTypeSchema,
} from "./forkplay-manifest.js";

// ==============================================================================
// Primitive & Format Schemas
// ==============================================================================

export const SlugSchema = z
  .string()
  .regex(/^[a-z0-9-]+$/, "Slug must contain lowercase alphanumeric characters and hyphens")
  .min(2)
  .max(100);

export const Bytes32HexSchema = z
  .string()
  .regex(/^0x[a-fA-F0-9]{64}$/, "Expected 32-byte 0x-prefixed hex string");

export const TxHashSchema = Bytes32HexSchema;

export const Sha256HexSchema = z
  .string()
  .regex(/^[a-fA-F0-9]{64}$/, "Expected 64-char SHA-256 hex digest");

export const GITHUB_IDENTIFIER_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,98}[a-zA-Z0-9])?$/;

export const GitHubIdentifierSchema = z
  .string()
  .regex(GITHUB_IDENTIFIER_REGEX, "Invalid GitHub owner, repository, or username format");

const LOCAL_UPLOAD_OR_MEDIA_PATH_REGEX =
  /^\/(?:api\/uploads\/files|covers|media)\/[a-zA-Z0-9._/-]+$/;

export function isSafeHttpOrLocalUploadUrl(value: string): boolean {
  const trimmed = value.trim();
  if (LOCAL_UPLOAD_OR_MEDIA_PATH_REGEX.test(trimmed)) {
    return !trimmed.includes("..") && !trimmed.includes("\\") && !trimmed.includes("\0");
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const SafeHttpOrLocalUploadUrlSchema = z
  .string()
  .trim()
  .min(1, "URL is required")
  .max(2048)
  .refine(isSafeHttpOrLocalUploadUrl, {
    message:
      "URL must use http://, https://, or a valid /api/uploads/files/, /covers/, or /media/ path",
  });

export const SafeHttpUrlSchema = z
  .string()
  .trim()
  .url("Invalid URL")
  .max(2048)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "URL must use http:// or https:// scheme" },
  );

export const SafeHttpsUrlSchema = z
  .string()
  .trim()
  .url("Invalid URL")
  .max(2048)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "URL must use https:// scheme" },
  );

export const MAX_USDC_AMOUNT = 10_000_000;

export const UsdcAmountStringSchema = z
  .string()
  .regex(/^\d+(\.\d{1,6})?$/, "Invalid USDC decimal amount (max 6 decimals)")
  .refine(
    (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 && n <= MAX_USDC_AMOUNT;
    },
    { message: `USDC amount must be greater than 0 and at most ${MAX_USDC_AMOUNT}` },
  );

export const UsdcNonNegativeStringSchema = z
  .string()
  .regex(/^\d+(\.\d{1,6})?$/, "Invalid USDC decimal amount (max 6 decimals)")
  .refine(
    (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 && n <= MAX_USDC_AMOUNT;
    },
    { message: `USDC amount must be between 0 and ${MAX_USDC_AMOUNT}` },
  );

export const SourceFileSnapshotSchema = z.object({
  path: z.string().min(1).max(500),
  content: z.string().max(500_000),
});
export type SourceFileSnapshot = z.infer<typeof SourceFileSnapshotSchema>;

// ==============================================================================
// Canonical Database / API Enums (SPEC.md §2.2)
// ==============================================================================

export const DiscoveryStatusSchema = z.enum([
  "DRAFT",
  "PENDING_BOND",
  "PUBLIC",
  "SUSPECTED_PARASITE",
  "FROZEN",
  "BANNED",
]);
export type DiscoveryStatus = z.infer<typeof DiscoveryStatusSchema>;

export const ListingBondStatusSchema = z.enum(["NONE", "BONDED", "VOUCHED", "RELEASED", "SLASHED"]);
export type ListingBondStatus = z.infer<typeof ListingBondStatusSchema>;

export const SafeTributeUrlSchema = z
  .string()
  .trim()
  .url("Invalid Tribute URL")
  .max(512)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        if (parsed.protocol !== "https:") return false;
        const host = parsed.hostname.toLowerCase();
        return host === "t.me" || host === "telegram.me" || host === "tribute.tg";
      } catch {
        return false;
      }
    },
    {
      message:
        "Tribute URL must be an https://t.me, https://telegram.me, or https://tribute.tg link",
    },
  );

export const PaymentRailSchema = z.enum(["USDC_ONCHAIN", "FIAT_ADAPTER", "TELEGRAM_TRIBUTE"]);
export type PaymentRail = z.infer<typeof PaymentRailSchema>;

export const PaymentStatusSchema = z.enum(["PENDING", "CONFIRMED", "FAILED"]);
export type PaymentStatus = z.infer<typeof PaymentStatusSchema>;

export const SubscriptionStatusSchema = z.enum(["ACTIVE", "EXPIRED", "CANCELLED"]);
export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>;

export const AssetKindSchema = z.enum([
  "BUILD_BINARY",
  "ASSET_PACK",
  "SOURCE_ARCHIVE",
  "DEV_BRANCH",
]);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const TrustTierSchema = z.enum([
  "TRUSTED_OFFICIAL",
  "COMMUNITY_VERIFIED",
  "UNVERIFIED_WARNING",
  "BLOCKED",
]);
export type TrustTier = z.infer<typeof TrustTierSchema>;

export const UnlockConditionTypeSchema = z.enum(["NONE", "TIME", "FUNDING_GOAL"]);
export type UnlockConditionType = z.infer<typeof UnlockConditionTypeSchema>;

export const UnlockStatusSchema = z.enum(["GATED", "PUBLIC_FORKABLE"]);
export type UnlockStatus = z.infer<typeof UnlockStatusSchema>;

export const MalwareReportStatusSchema = z.enum(["OPEN", "CONFIRMED", "DISMISSED"]);
export type MalwareReportStatus = z.infer<typeof MalwareReportStatusSchema>;

export const LineageBadgeSchema = z.enum([
  "NONE",
  "VERIFIED_LINEAGE",
  "OFFICIAL_FORK",
  "SPLIT_COMPLIANT",
]);
export type LineageBadge = z.infer<typeof LineageBadgeSchema>;

export const SplitRoleSchema = z.enum(["CREATOR", "UPSTREAM", "CURATOR_POOL"]);
export type SplitRole = z.infer<typeof SplitRoleSchema>;

export const VotingModeSchema = z.enum(["ONE_PATRON_ONE_VOTE", "TIER_WEIGHTED"]);
export type VotingMode = z.infer<typeof VotingModeSchema>;

export const ProposalStatusSchema = z.enum(["OPEN", "PLANNED", "IN_PROGRESS", "SHIPPED", "CLOSED"]);
export type ProposalStatus = z.infer<typeof ProposalStatusSchema>;

export const BountyStatusSchema = z.enum([
  "OPEN",
  "PENDING_SETTLEMENT",
  "CLAIMED",
  "REFUNDABLE",
  "CANCELLED",
  "EXPIRED",
]);
export type BountyStatus = z.infer<typeof BountyStatusSchema>;

export const CiStatusSchema = z.enum(["PENDING", "PASSING", "FAILING"]);
export type CiStatus = z.infer<typeof CiStatusSchema>;

export const SubmissionStatusSchema = z.enum(["PENDING", "MERGED_PAID", "REJECTED"]);
export type SubmissionStatus = z.infer<typeof SubmissionStatusSchema>;

export const NotificationTypeSchema = z.enum([
  "GITHUB_FORK_CREATED",
  "FORK_REGISTERED",
  "BOUNTY_PR_OPENED",
  "BOUNTY_PR_MERGED",
  "SUBSCRIPTION_CREATED",
  "PARASITE_ALERT",
  "RELEASE_UNLOCKED",
  "MALWARE_FREEZE",
  "DISPUTE_RESOLVED",
  "CRYPTO_TRANSFER_SENT",
  "CRYPTO_TRANSFER_RECEIVED",
]);
export type NotificationType = z.infer<typeof NotificationTypeSchema>;

export const NotificationChannelSchema = z.enum(["IN_APP", "WEBHOOK", "TELEGRAM", "EMAIL"]);
export type NotificationChannel = z.infer<typeof NotificationChannelSchema>;

export const DeliveryStatusSchema = z.enum(["PENDING", "DELIVERED", "FAILED"]);
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

export const ProvenanceVerdictSchema = z.enum([
  "CLEAN",
  "SUSPECTED_PARASITE",
  "CONFIRMED_PARASITE",
  "RESOLVED_SPLIT",
]);
export type ProvenanceVerdict = z.infer<typeof ProvenanceVerdictSchema>;

export const CurationStatusSchema = z.enum(["ACTIVE", "UNBONDING", "UNSTAKED", "SLASHED"]);
export type CurationStatus = z.infer<typeof CurationStatusSchema>;

export const DisputeStatusSchema = z.enum([
  "OPEN",
  "UNDER_REVIEW",
  "RESOLVED_PARASITE",
  "RESOLVED_ATTACH_SPLIT",
  "DISMISSED",
]);
export type DisputeStatus = z.infer<typeof DisputeStatusSchema>;

export const PatronAccessStatusSchema = z.enum(["PENDING", "APPROVED", "REVOKED"]);
export type PatronAccessStatus = z.infer<typeof PatronAccessStatusSchema>;

// ==============================================================================
// Standardized API Error Types (SPEC.md §4.4)
// ==============================================================================

export const ApiErrorCode = {
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  CONFLICT: "CONFLICT",
  PAYMENT_REQUIRED: "PAYMENT_REQUIRED",
  PENDING_BOND: "PENDING_BOND",
  PROJECT_FROZEN: "PROJECT_FROZEN",
  UNSAFE_LINK: "UNSAFE_LINK",
  PARASITE_DETECTED: "PARASITE_DETECTED",
  INVALID_SIGNATURE: "INVALID_SIGNATURE",
  CHAIN_TX_INVALID: "CHAIN_TX_INVALID",
  NOT_CONFIGURED: "NOT_CONFIGURED",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;
export type ApiErrorCodeType = (typeof ApiErrorCode)[keyof typeof ApiErrorCode];

export const ApiErrorDetailSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.unknown().optional(),
});
export type ApiErrorDetail = z.infer<typeof ApiErrorDetailSchema>;

export const ApiErrorResponseSchema = z.object({
  error: ApiErrorDetailSchema,
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

export function createApiError(code: string, message: string, details?: unknown): ApiErrorResponse {
  return {
    error: details === undefined ? { code, message } : { code, message, details },
  };
}

// ==============================================================================
// Auth & User Schemas
// ==============================================================================

export const UserSummarySchema = z.object({
  id: z.string().uuid(),
  walletAddress: EthereumAddressSchema.nullable(),
  githubLogin: z.string().nullable(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  reputationScore: z.number().int(),
  isVerifiedCreator: z.boolean(),
  isVerifiedCurator: z.boolean(),
  isModerator: z.boolean(),
  telegramUsername: z.string().nullable().optional(),
  tonWalletAddress: z.string().nullable().optional(),
});
export type UserSummary = z.infer<typeof UserSummarySchema>;

export const HealthFeaturesSchema = z.object({
  devAuthEnabled: z.boolean(),
  webhookSimulatorEnabled: z.boolean(),
  fiatCheckoutEnabled: z.boolean(),
  githubOAuthConfigured: z.boolean(),
  githubTokenConfigured: z.boolean(),
  telegramWalletDemoEnabled: z.boolean().optional(),
  telegramWalletPayConfigured: z.boolean().optional(),
  tributeConfigured: z.boolean().optional(),
  embeddingProvider: z.string().optional(),
  storageBackend: z.enum(["local", "s3"]).optional(),
  pgvectorEnabled: z.boolean().optional(),
  clamavConfigured: z.boolean().optional(),
  virusTotalConfigured: z.boolean().optional(),
  reviewMinPlaytimeSeconds: z.number().int().nonnegative().optional(),
});
export type HealthFeatures = z.infer<typeof HealthFeaturesSchema>;

export const HealthResponseSchema = z.object({
  ok: z.boolean(),
  status: z.enum(["healthy", "degraded"]),
  timestamp: z.string(),
  branding: z.record(z.unknown()),
  chain: z.object({
    chainId: z.number().int(),
    rpcConnected: z.boolean(),
    blockNumber: z.number().nullable(),
    supportedChainIds: z.array(z.number().int()),
    contracts: z.record(z.string()),
  }),
  database: z.object({
    connected: z.boolean(),
  }),
  workers: z.record(z.unknown()),
  features: HealthFeaturesSchema,
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const SiweNonceResponseSchema = z.object({
  nonce: z.string().min(8),
  issuedAt: z.string(),
});
export type SiweNonceResponse = z.infer<typeof SiweNonceResponseSchema>;

export const SiweVerifyRequestSchema = z.object({
  message: z.string().min(1),
  signature: z.string().regex(/^0x[a-fA-F0-9]+$/, "Invalid hex signature"),
});
export type SiweVerifyRequest = z.infer<typeof SiweVerifyRequestSchema>;

export const DevLoginRequestSchema = z
  .object({
    walletAddress: EthereumAddressSchema.optional(),
    handle: z.string().min(1).max(100).optional(),
  })
  .refine((v) => Boolean(v.walletAddress || v.handle), {
    message: "Either walletAddress or handle is required",
  });
export type DevLoginRequest = z.infer<typeof DevLoginRequestSchema>;

export const UpdateMeRequestSchema = z.object({
  displayName: z.string().min(1).max(120).optional(),
  avatarUrl: SafeHttpUrlSchema.nullable().optional(),
});
export type UpdateMeRequest = z.infer<typeof UpdateMeRequestSchema>;

export const AuthResponseSchema = z.object({
  user: UserSummarySchema,
  token: z.string().min(1),
});
export type AuthResponse = z.infer<typeof AuthResponseSchema>;

export const CreatorProfileUpdateRequestSchema = z.object({
  bio: z.string().max(2000).default(""),
  websiteUrl: SafeHttpUrlSchema.nullable().optional(),
  githubOrg: z.string().max(120).nullable().optional(),
  payoutAddress: EthereumAddressSchema,
  bannerUrl: SafeHttpUrlSchema.nullable().optional(),
  tributeUrl: SafeTributeUrlSchema.nullable().optional(),
  tributeDonateUrl: SafeTributeUrlSchema.nullable().optional(),
});
export type CreatorProfileUpdateRequest = z.infer<typeof CreatorProfileUpdateRequestSchema>;

export function buildCreatorPayoutSigningMessage(userId: string, payoutAddress: string): string {
  return `ForkPlayCreatorPayout:${userId}:${payoutAddress.toLowerCase()}`;
}

// ==============================================================================
// Projects, Tiers, Releases & Forks Schemas
// ==============================================================================

export const CreateProjectRequestSchema = z.object({
  slug: SlugSchema,
  title: z.string().min(2).max(160),
  description: z.string().min(10).max(10_000),
  engine: z.string().min(1).max(80),
  language: z.string().min(1).max(80),
  buildFromScratch: z.boolean().default(false),
  genre: z.string().max(80).nullable().optional(),
  githubOwner: GitHubIdentifierSchema,
  githubRepo: GitHubIdentifierSchema,
  defaultBranch: z.string().min(1).max(80).default("main"),
  timeDelayedEnabled: z.boolean().default(false),
  defaultMinUpstreamBps: z.number().int().min(0).max(5000).default(1000),
  forkplayJson: ForkPlayManifestSchema.optional(),
  txHash: TxHashSchema.optional(),
  files: z.array(SourceFileSnapshotSchema).max(200).optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const UpdateProjectRequestSchema = z.object({
  title: z.string().min(2).max(160).optional(),
  description: z.string().min(10).max(10_000).optional(),
  engine: z.string().min(1).max(80).optional(),
  language: z.string().min(1).max(80).optional(),
  genre: z.string().max(80).nullable().optional(),
  defaultBranch: z.string().min(1).max(80).optional(),
  timeDelayedEnabled: z.boolean().optional(),
  defaultMinUpstreamBps: z.number().int().min(0).max(5000).optional(),
  forkplayJson: ForkPlayManifestSchema.optional(),
});
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequestSchema>;

export const ProjectsListQuerySchema = z.object({
  q: z.string().max(200).optional(),
  engine: z.string().max(80).optional(),
  language: z.string().max(80).optional(),
  genre: z.string().max(80).optional(),
  status: DiscoveryStatusSchema.optional(),
  sort: z.enum(["discovery", "playtime", "patrons", "newest"]).default("discovery"),
  curatorSlug: SlugSchema.optional(),
});
export type ProjectsListQuery = z.infer<typeof ProjectsListQuerySchema>;

export const PublishProjectRequestSchema = z.object({
  txHash: TxHashSchema.optional(),
  files: z.array(SourceFileSnapshotSchema).max(200).optional(),
});
export type PublishProjectRequest = z.infer<typeof PublishProjectRequestSchema>;

export const VouchProjectRequestSchema = z.object({
  comment: z.string().max(500).optional(),
});
export type VouchProjectRequest = z.infer<typeof VouchProjectRequestSchema>;

export const BondConfirmRequestSchema = z.object({
  txHash: TxHashSchema,
});
export type BondConfirmRequest = z.infer<typeof BondConfirmRequestSchema>;

export const UnfreezeProjectRequestSchema = z.object({
  resolution: z.string().min(3).max(2000).optional(),
  targetStatus: z.enum(["PUBLIC", "PENDING_BOND"]).default("PUBLIC"),
  dismissReports: z.boolean().default(true),
});
export type UnfreezeProjectRequest = z.infer<typeof UnfreezeProjectRequestSchema>;

export const ProjectRegistrationSigRequestSchema = z.object({
  slug: SlugSchema,
  payoutAddress: EthereumAddressSchema.optional(),
  parentSlug: SlugSchema.optional(),
  upstreamBps: z.number().int().min(0).max(5000).default(0),
  minUpstreamBps: z.number().int().min(0).max(5000).default(1000),
});
export type ProjectRegistrationSigRequest = z.infer<typeof ProjectRegistrationSigRequestSchema>;

export const CheckoutSessionKindSchema = z.enum(["SUBSCRIPTION", "DONATION"]);
export type CheckoutSessionKind = z.infer<typeof CheckoutSessionKindSchema>;

export const CheckoutSessionRequestSchema = z
  .object({
    kind: CheckoutSessionKindSchema,
    provider: z.enum(["FIAT_ADAPTER", "TELEGRAM_TRIBUTE"]).optional().default("FIAT_ADAPTER"),
    tierId: z.string().uuid().optional(),
    amountUsdc: UsdcAmountStringSchema.optional(),
    curatorRefId: z.string().uuid().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.kind === "SUBSCRIPTION" && !val.tierId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tierId"],
        message: "tierId is required for SUBSCRIPTION checkout sessions",
      });
    }
    if (val.kind === "DONATION" && !val.amountUsdc) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amountUsdc"],
        message: "amountUsdc is required for DONATION checkout sessions",
      });
    }
    if (
      val.kind === "DONATION" &&
      val.amountUsdc &&
      val.provider === "FIAT_ADAPTER" &&
      Number(val.amountUsdc) < 0.5
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["amountUsdc"],
        message: "Minimum fiat checkout amount is 0.50 USDC",
      });
    }
  });
export type CheckoutSessionRequest = z.infer<typeof CheckoutSessionRequestSchema>;

export const SubscriptionQuoteRequestSchema = z.object({
  tierId: z.string().uuid(),
});
export type SubscriptionQuoteRequest = z.infer<typeof SubscriptionQuoteRequestSchema>;

export const CreateTierRequestSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().min(1).max(100),
  description: z.string().min(1).max(2000),
  priceUsdc: UsdcAmountStringSchema.refine((v) => Number(v) >= 1, {
    message: "Minimum subscription tier price is 1.00 USDC",
  }),
  billingPeriodDays: z.number().int().min(1).max(365).default(30),
  voteWeight: z.number().int().min(1).max(100).default(1),
  grantsPrivateBranch: z.boolean().default(true),
  grantsGatedBuilds: z.boolean().default(true),
  sortOrder: z.number().int().min(0).default(0),
  isActive: z.boolean().default(true),
});
export type CreateTierRequest = z.infer<typeof CreateTierRequestSchema>;

export const SplitPreviewQuerySchema = z.object({
  amountUsdc: UsdcAmountStringSchema.default("10"),
  curatorId: z.string().uuid().optional(),
});
export type SplitPreviewQuery = z.infer<typeof SplitPreviewQuerySchema>;

export const SubscribeRequestSchema = z.object({
  tierId: z.string().uuid(),
  paymentRail: PaymentRailSchema,
  curatorRefId: z.string().uuid().optional(),
  txHash: TxHashSchema.optional(),
  externalPaymentId: z.string().min(1).max(128).optional(),
});
export type SubscribeRequest = z.infer<typeof SubscribeRequestSchema>;

export const DonateRequestSchema = z.object({
  paymentRail: PaymentRailSchema,
  amountUsdc: UsdcAmountStringSchema,
  curatorRefId: z.string().uuid().optional(),
  txHash: TxHashSchema.optional(),
  externalPaymentId: z.string().min(1).max(128).optional(),
});
export type DonateRequest = z.infer<typeof DonateRequestSchema>;

export const CreateReleaseRequestSchema = z
  .object({
    versionTag: z.string().min(1).max(64),
    title: z.string().min(1).max(160),
    kind: AssetKindSchema,
    url: SafeHttpOrLocalUploadUrlSchema.optional(),
    uploadedAssetId: z.string().uuid().optional(),
    sha256: Sha256HexSchema.optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
    signature: z.string().max(1000).optional(),
    isGated: z.boolean().default(false),
    unlockConditionType: UnlockConditionTypeSchema.default("NONE"),
    unlockAt: z.string().datetime().optional(),
    fundingGoalUsdc: UsdcAmountStringSchema.optional(),
    githubBranch: z.string().max(100).optional(),
  })
  .superRefine((val, ctx) => {
    if (!val.url && !val.uploadedAssetId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["url"],
        message: "Either url or uploadedAssetId is required",
      });
    }
    if (val.unlockConditionType === "TIME" && !val.unlockAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["unlockAt"],
        message: "unlockAt is required when unlockConditionType is TIME",
      });
    }
    if (val.unlockConditionType === "FUNDING_GOAL" && !val.fundingGoalUsdc) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fundingGoalUsdc"],
        message: "fundingGoalUsdc is required when unlockConditionType is FUNDING_GOAL",
      });
    }
  });
export type CreateReleaseRequest = z.infer<typeof CreateReleaseRequestSchema>;

export const MalwareReportCategorySchema = z.enum(["MALWARE", "BROKEN_DOWNLOAD"]);
export type MalwareReportCategory = z.infer<typeof MalwareReportCategorySchema>;

export const MalwareReportRequestSchema = z.object({
  assetId: z.string().uuid().optional(),
  category: MalwareReportCategorySchema.default("MALWARE"),
  reason: z.string().min(10).max(2000),
  evidenceUrl: SafeHttpUrlSchema.optional(),
});
export type MalwareReportRequest = z.infer<typeof MalwareReportRequestSchema>;

export const PatronAccessRequestBodySchema = z.object({
  githubUsername: GitHubIdentifierSchema,
});
export type PatronAccessRequestBody = z.infer<typeof PatronAccessRequestBodySchema>;

export const RegisterForkRequestSchema = z.object({
  slug: SlugSchema,
  title: z.string().min(2).max(160),
  description: z.string().min(10).max(10_000),
  engine: z.string().min(1).max(80),
  language: z.string().min(1).max(80),
  genre: z.string().max(80).nullable().optional(),
  githubOwner: GitHubIdentifierSchema,
  githubRepo: GitHubIdentifierSchema,
  defaultBranch: z.string().min(1).max(80).default("main"),
  forkType: ForkTypeSchema,
  upstreamBps: z.number().int().min(0).max(5000),
  defaultMinUpstreamBps: z.number().int().min(0).max(5000).default(1000),
  forkplayJson: ForkPlayManifestSchema.optional(),
  txHash: TxHashSchema.optional(),
  files: z.array(SourceFileSnapshotSchema).max(200).optional(),
});
export type RegisterForkRequest = z.infer<typeof RegisterForkRequestSchema>;

// ==============================================================================
// Proposals & Voting
// ==============================================================================

export const CreateProposalRequestSchema = z.object({
  title: z.string().min(3).max(160),
  description: z.string().min(10).max(5000),
  votingMode: VotingModeSchema.default("ONE_PATRON_ONE_VOTE"),
});
export type CreateProposalRequest = z.infer<typeof CreateProposalRequestSchema>;

export const VoteProposalRequestSchema = z.object({
  support: z.boolean().default(true),
});
export type VoteProposalRequest = z.infer<typeof VoteProposalRequestSchema>;

// ==============================================================================
// Bounties (Issue-to-PR)
// ==============================================================================

export const BountyListQuerySchema = z.object({
  projectSlug: SlugSchema.optional(),
  status: BountyStatusSchema.optional(),
});
export type BountyListQuery = z.infer<typeof BountyListQuerySchema>;

export const CreateBountyRequestSchema = z.object({
  projectSlug: SlugSchema,
  githubIssueOwner: GitHubIdentifierSchema,
  githubIssueRepo: GitHubIdentifierSchema,
  githubIssueNumber: z.number().int().positive(),
  title: z.string().min(3).max(200),
  description: z.string().min(10).max(10_000),
  deadline: z.string().datetime(),
  txHash: TxHashSchema.optional(),
  initialAmountUsdc: UsdcAmountStringSchema.optional(),
});
export type CreateBountyRequest = z.infer<typeof CreateBountyRequestSchema>;

export const ContributeBountyRequestSchema = z.object({
  amountUsdc: UsdcAmountStringSchema,
  txHash: TxHashSchema,
});
export type ContributeBountyRequest = z.infer<typeof ContributeBountyRequestSchema>;

export const SubmitBountyPrRequestSchema = z.object({
  prNumber: z.number().int().positive(),
  prUrl: SafeHttpUrlSchema,
  prAuthorWallet: EthereumAddressSchema,
  signature: z.string().regex(/^0x[a-fA-F0-9]+$/, "Invalid EIP-191 signature"),
  aiAgentAssisted: z.boolean().default(false),
  agentMetadataJson: z.record(z.unknown()).optional(),
  coAuthorsJson: CoAuthorSplitsSchema.default([]),
});
export type SubmitBountyPrRequest = z.infer<typeof SubmitBountyPrRequestSchema>;

export const RefundBountyRequestSchema = z.object({
  txHash: TxHashSchema,
});
export type RefundBountyRequest = z.infer<typeof RefundBountyRequestSchema>;

export function buildBountyPrSigningMessage(
  bountyId: string,
  prNumber: number,
  prAuthorWallet: string,
): string {
  return `ForkPlayBountyPR:${bountyId}:${prNumber}:${prAuthorWallet.toLowerCase()}`;
}

// ==============================================================================
// Telemetry, Curations, Provenance, Disputes & Notifications
// ==============================================================================

export const StartPlaytimeSessionRequestSchema = z.object({
  projectSlug: SlugSchema,
  clientVersion: z.string().max(64).optional(),
});
export type StartPlaytimeSessionRequest = z.infer<typeof StartPlaytimeSessionRequestSchema>;

export const HeartbeatPlaytimeRequestSchema = z.object({
  sessionToken: z.string().min(8).max(128),
});
export type HeartbeatPlaytimeRequest = z.infer<typeof HeartbeatPlaytimeRequestSchema>;

export const CreateCurationListRequestSchema = z.object({
  slug: SlugSchema,
  title: z.string().min(2).max(160),
  description: z.string().min(5).max(5000),
  isPublic: z.boolean().default(true),
});
export type CreateCurationListRequest = z.infer<typeof CreateCurationListRequestSchema>;

export const CreateCurationEntryRequestSchema = z.object({
  projectSlug: SlugSchema,
  note: z.string().max(1000).optional(),
  stakeAmountUsdc: UsdcNonNegativeStringSchema.default("0"),
  curatorSplitBps: z.number().int().min(100).max(200).default(200),
  txHash: TxHashSchema.optional(),
});
export type CreateCurationEntryRequest = z.infer<typeof CreateCurationEntryRequestSchema>;

export const ProvenanceScanRequestSchema = z.object({
  candidateProjectSlug: SlugSchema,
  files: z.array(SourceFileSnapshotSchema).max(200).optional(),
});
export type ProvenanceScanRequest = z.infer<typeof ProvenanceScanRequestSchema>;

export const CreateDisputeRequestSchema = z.object({
  projectSlug: SlugSchema,
  provenanceReportId: z.string().uuid().optional(),
  reason: z.string().min(10).max(5000),
  evidenceJson: z.record(z.unknown()).default({}),
});
export type CreateDisputeRequest = z.infer<typeof CreateDisputeRequestSchema>;

export const ResolveDisputeRequestSchema = z.object({
  outcome: z.enum(["RESOLVED_PARASITE", "RESOLVED_ATTACH_SPLIT", "DISMISSED"]),
  resolution: z.string().min(3).max(5000),
  parentProjectSlug: SlugSchema.optional(),
  forkType: ForkTypeSchema.optional(),
  upstreamBps: z.number().int().min(0).max(5000).optional(),
});
export type ResolveDisputeRequest = z.infer<typeof ResolveDisputeRequestSchema>;

export const UpdateNotificationChannelRequestSchema = z.object({
  channel: NotificationChannelSchema,
  endpointOrTarget: z.string().min(1).max(1000),
  secretOrToken: z.string().max(500).optional(),
  enabled: z.boolean().default(true),
});
export type UpdateNotificationChannelRequest = z.infer<
  typeof UpdateNotificationChannelRequestSchema
>;

export const SimulateGithubWebhookRequestSchema = z.object({
  eventType: z.enum(["fork", "pr_opened", "pr_merged"]),
  owner: GitHubIdentifierSchema,
  repo: GitHubIdentifierSchema,
  prNumber: z.number().int().positive().optional(),
  issueNumber: z.number().int().positive().optional(),
  forkOwner: GitHubIdentifierSchema.optional(),
  forkRepo: GitHubIdentifierSchema.optional(),
  senderLogin: GitHubIdentifierSchema.optional(),
});
export type SimulateGithubWebhookRequest = z.infer<typeof SimulateGithubWebhookRequestSchema>;
