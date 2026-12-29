import { z } from "zod";
import { EthereumAddressSchema } from "./forkplay-manifest.js";
import {
  DiscoveryStatusSchema,
  ListingBondStatusSchema,
  SlugSchema,
  UserSummarySchema,
} from "./api.js";

// ==============================================================================
// Telegram Wallet (@wallet) & P2P Crypto Transfer Schemas
// ==============================================================================

export const TransferRailSchema = z.enum([
  "TELEGRAM_WALLET_TON",
  "TELEGRAM_WALLET_USDT",
  "TELEGRAM_WALLET_PAY",
  "TELEGRAM_TRIBUTE",
  "EVM_USDC_P2P",
]);
export type TransferRail = z.infer<typeof TransferRailSchema>;

export const TransferAssetSchema = z.enum(["TON", "USDT", "USDC"]);
export type TransferAsset = z.infer<typeof TransferAssetSchema>;

export const TransferStatusSchema = z.enum(["PENDING", "CONFIRMED", "FAILED"]);
export type TransferStatus = z.infer<typeof TransferStatusSchema>;

export const RAIL_COMPATIBLE_ASSETS: Record<TransferRail, readonly TransferAsset[]> = {
  TELEGRAM_WALLET_TON: ["TON"],
  TELEGRAM_WALLET_USDT: ["USDT"],
  TELEGRAM_WALLET_PAY: ["TON", "USDT"],
  TELEGRAM_TRIBUTE: ["USDT", "TON"],
  EVM_USDC_P2P: ["USDC"],
};

export function isRailAssetCompatible(rail: TransferRail, asset: TransferAsset): boolean {
  return RAIL_COMPATIBLE_ASSETS[rail].includes(asset);
}

export const TON_FRIENDLY_ADDRESS_REGEX = /^[EU]Q[A-Za-z0-9_-]{46}$/;
export const TON_RAW_ADDRESS_REGEX = /^-?\d+:[a-fA-F0-9]{64}$/;
export const TELEGRAM_USERNAME_REGEX = /^@?[a-zA-Z0-9_]{3,32}$/;

export function isValidTonAddress(value: string): boolean {
  const trimmed = value.trim();
  return TON_FRIENDLY_ADDRESS_REGEX.test(trimmed) || TON_RAW_ADDRESS_REGEX.test(trimmed);
}

export const TonAddressSchema = z.string().trim().refine(isValidTonAddress, {
  message: "Invalid TON address (expected EQ.../UQ... or workchain:hex)",
});

export const TelegramUsernameSchema = z
  .string()
  .trim()
  .regex(TELEGRAM_USERNAME_REGEX, "Invalid Telegram username (3-32 alphanumeric/underscore chars)")
  .transform((val) => val.replace(/^@+/, ""));

export const MAX_TRANSFER_AMOUNT = 1_000_000;

export const TransferAmountStringSchema = z
  .string()
  .trim()
  .regex(/^\d+(\.\d{1,6})?$/, "Invalid crypto amount (max 6 decimal places)")
  .refine(
    (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 && n <= MAX_TRANSFER_AMOUNT;
    },
    { message: `Transfer amount must be > 0 and <= ${MAX_TRANSFER_AMOUNT}` },
  );

export const TelegramWalletChallengeResponseSchema = z.object({
  nonce: z.string().min(16),
  issuedAt: z.string(),
  expiresAt: z.string().optional(),
});
export type TelegramWalletChallengeResponse = z.infer<typeof TelegramWalletChallengeResponseSchema>;

export const TonProofPayloadSchema = z.object({
  timestamp: z.number().int().positive(),
  domain: z.object({
    lengthBytes: z.number().int().positive(),
    value: z.string().min(1).max(255),
  }),
  signature: z.string().min(1).max(512),
  payload: z.string().min(16).max(256),
});
export type TonProofPayload = z.infer<typeof TonProofPayloadSchema>;

export const TelegramWalletConnectRequestSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("ton_connect"),
    tonAddress: TonAddressSchema,
    walletStateInit: z.string().min(1).max(16_384),
    publicKey: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/, "Expected 32-byte hex Ed25519 public key")
      .optional(),
    tonProof: TonProofPayloadSchema,
  }),
  z.object({
    mode: z.literal("telegram_webapp"),
    initData: z.string().min(1).max(16_384),
  }),
  z.object({
    mode: z.literal("demo"),
    telegramUsername: TelegramUsernameSchema,
    telegramUserId: z.string().trim().min(1).max(64).optional(),
    tonAddress: TonAddressSchema.optional(),
  }),
]);
export type TelegramWalletConnectRequest = z.infer<typeof TelegramWalletConnectRequestSchema>;

export const TelegramWalletConnectResponseSchema = z.object({
  user: UserSummarySchema,
  token: z.string().min(1).optional(),
  mode: z.enum(["ton_connect", "telegram_webapp", "demo"]),
  linked: z.boolean(),
});
export type TelegramWalletConnectResponse = z.infer<typeof TelegramWalletConnectResponseSchema>;

export const RecipientSearchQuerySchema = z.object({
  q: z.string().trim().max(500).default(""),
  limit: z.coerce.number().int().min(1).max(20).default(10),
});
export type RecipientSearchQuery = z.infer<typeof RecipientSearchQuerySchema>;

export const RecipientSearchItemSchema = z.object({
  userId: z.string().uuid(),
  displayName: z.string(),
  githubLogin: z.string().nullable(),
  telegramUsername: z.string().nullable(),
  tonWalletAddress: z.string().nullable().optional(),
  walletAddress: EthereumAddressSchema.nullable().optional(),
  hasTonWallet: z.boolean().optional(),
  hasEvmWallet: z.boolean().optional(),
  hasTelegram: z.boolean().optional(),
  avatarUrl: z.string().nullable(),
  tributeUrl: z.string().nullable().optional(),
  tributeDonateUrl: z.string().nullable().optional(),
  supportedRails: z.array(TransferRailSchema),
});
export type RecipientSearchItem = z.infer<typeof RecipientSearchItemSchema>;

export const RecipientSearchResponseSchema = z.object({
  recipients: z.array(RecipientSearchItemSchema),
});
export type RecipientSearchResponse = z.infer<typeof RecipientSearchResponseSchema>;

export const CreateCryptoTransferRequestSchema = z
  .object({
    rail: TransferRailSchema,
    asset: TransferAssetSchema,
    amount: TransferAmountStringSchema,
    recipientUserId: z.string().uuid().optional(),
    recipientAddress: z.string().trim().min(1).max(128).optional(),
    recipientTelegramUsername: TelegramUsernameSchema.optional(),
    projectSlug: SlugSchema.optional(),
    memo: z.string().trim().max(240).optional(),
  })
  .superRefine((val, ctx) => {
    if (!isRailAssetCompatible(val.rail, val.asset)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["asset"],
        message: `Asset ${val.asset} is not supported on rail ${val.rail}`,
      });
    }
    if (!val.recipientUserId && !val.recipientAddress && !val.recipientTelegramUsername) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recipientUserId"],
        message:
          "At least one recipient identifier (recipientUserId, recipientAddress, or recipientTelegramUsername) is required",
      });
    }
  });
export type CreateCryptoTransferRequest = z.infer<typeof CreateCryptoTransferRequestSchema>;

export const ConfirmCryptoTransferRequestSchema = z.object({
  txHash: z.string().trim().min(4).max(128).optional(),
  boc: z.string().trim().min(4).max(32_768).optional(),
  externalOrderId: z.string().trim().min(1).max(128).optional(),
  demoConfirm: z.boolean().optional(),
});
export type ConfirmCryptoTransferRequest = z.infer<typeof ConfirmCryptoTransferRequestSchema>;

export const CryptoTransferItemSchema = z.object({
  id: z.string().uuid(),
  senderId: z.string().uuid().nullable(),
  recipientUserId: z.string().uuid().nullable(),
  projectId: z.string().uuid().nullable(),
  projectSlug: z.string().nullable().optional(),
  projectTitle: z.string().nullable().optional(),
  rail: TransferRailSchema,
  asset: TransferAssetSchema,
  amount: z.string(),
  senderAddress: z.string().nullable(),
  recipientAddress: z.string().nullable(),
  recipientTelegramUsername: z.string().nullable(),
  memo: z.string().nullable(),
  txHash: z.string().nullable(),
  externalOrderId: z.string().nullable(),
  paymentLink: z.string().nullable(),
  status: TransferStatusSchema,
  sender: UserSummarySchema.nullable().optional(),
  recipient: UserSummarySchema.nullable().optional(),
  createdAt: z.string(),
  confirmedAt: z.string().nullable(),
});
export type CryptoTransferItem = z.infer<typeof CryptoTransferItemSchema>;

export const TonConnectMessageSchema = z.object({
  address: z.string(),
  amount: z.string(),
  payload: z.string().optional(),
});
export type TonConnectMessage = z.infer<typeof TonConnectMessageSchema>;

export const TonConnectTransactionPayloadSchema = z.object({
  validUntil: z.number().int().positive(),
  messages: z.array(TonConnectMessageSchema),
});
export type TonConnectTransactionPayload = z.infer<typeof TonConnectTransactionPayloadSchema>;

export const CreateCryptoTransferResponseSchema = z.object({
  transfer: CryptoTransferItemSchema,
  tonConnectTx: TonConnectTransactionPayloadSchema.nullable(),
  telegramDeepLink: z.string().nullable(),
  payLink: z.string().nullable(),
});
export type CreateCryptoTransferResponse = z.infer<typeof CreateCryptoTransferResponseSchema>;

export const TransferListQuerySchema = z.object({
  direction: z.enum(["all", "sent", "received"]).default("all"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type TransferListQuery = z.infer<typeof TransferListQuerySchema>;

export const TransferListResponseSchema = z.object({
  transfers: z.array(CryptoTransferItemSchema),
});
export type TransferListResponse = z.infer<typeof TransferListResponseSchema>;

// ==============================================================================
// Interaction Telemetry, Recommendations & Semantic Search Schemas
// ==============================================================================

export const InteractionEventTypeSchema = z.enum([
  "VIEW",
  "PLAY_START",
  "PLAY_HEARTBEAT",
  "LIKE",
  "BOOKMARK",
  "SHARE",
  "FORK",
  "DONATE",
  "SUBSCRIBE",
  "SEARCH_CLICK",
  "DISMISS",
]);
export type InteractionEventType = z.infer<typeof InteractionEventTypeSchema>;

export const ClientInteractionEventTypeSchema = z.enum([
  "VIEW",
  "PLAY_START",
  "LIKE",
  "BOOKMARK",
  "SHARE",
  "SEARCH_CLICK",
  "DISMISS",
]);
export type ClientInteractionEventType = z.infer<typeof ClientInteractionEventTypeSchema>;

export const RecordInteractionRequestSchema = z.object({
  projectSlug: SlugSchema,
  eventType: ClientInteractionEventTypeSchema,
  active: z.boolean().optional(),
  durationSeconds: z.number().int().min(0).max(86_400).optional(),
  context: z.record(z.unknown()).optional(),
});
export type RecordInteractionRequest = z.infer<typeof RecordInteractionRequestSchema>;

export const RecordInteractionResponseSchema = z.object({
  recorded: z.boolean(),
  active: z.boolean().optional(),
  eventType: InteractionEventTypeSchema,
  projectSlug: SlugSchema,
});
export type RecordInteractionResponse = z.infer<typeof RecordInteractionResponseSchema>;

export const RecommendationReasonCodeSchema = z.enum([
  "FORK_LINEAGE",
  "SEMANTIC_MATCH",
  "COLLABORATIVE_FILTER",
  "CREATOR_AFFINITY",
  "CURATOR_PICK",
  "TRENDING_QUALITY",
  "FRESH_EXPLORATION",
]);
export type RecommendationReasonCode = z.infer<typeof RecommendationReasonCodeSchema>;

export const RecommendationReasonSchema = z.object({
  code: RecommendationReasonCodeSchema,
  label: z.string(),
  weight: z.number(),
});
export type RecommendationReason = z.infer<typeof RecommendationReasonSchema>;

export const RecommendationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(12),
  mood: z.string().trim().max(500).optional(),
  seedSlug: SlugSchema.optional(),
  diversity: z.coerce.number().min(0).max(1).default(0.5),
  context: z.enum(["home", "play_next", "similar"]).default("home"),
});
export type RecommendationQuery = z.infer<typeof RecommendationQuerySchema>;

export const DiscoveryProjectCardSchema = z.object({
  id: z.string().uuid(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  engine: z.string(),
  language: z.string(),
  genre: z.string().nullable(),
  discoveryStatus: DiscoveryStatusSchema,
  listingBondStatus: ListingBondStatusSchema,
  discoveryScore: z.number(),
  verifiedPlaytimeSeconds: z.number().int(),
  activePatronsCount: z.number().int(),
  totalRaisedUsdc: z.string(),
  githubCommits30d: z.number().int(),
  coverMediaUrl: z.string().nullable().optional(),
  hasSandbox: z.boolean().optional(),
  creator: z
    .object({
      id: z.string().uuid(),
      displayName: z.string(),
      githubLogin: z.string().nullable(),
      avatarUrl: z.string().nullable(),
    })
    .optional(),
});
export type DiscoveryProjectCard = z.infer<typeof DiscoveryProjectCardSchema>;

export const RecommendationItemSchema = z.object({
  project: DiscoveryProjectCardSchema,
  score: z.number(),
  channels: z.object({
    semantic: z.number(),
    graph: z.number(),
    collaborative: z.number(),
    momentum: z.number(),
  }),
  matchedConcepts: z.array(z.string()),
  reasons: z.array(RecommendationReasonSchema),
  userSignals: z
    .object({
      liked: z.boolean(),
      bookmarked: z.boolean(),
    })
    .optional(),
});
export type RecommendationItem = z.infer<typeof RecommendationItemSchema>;

export const RecommendationProfileSummarySchema = z.object({
  mode: z.enum(["personalized", "session", "cold_start"]),
  interactionCount: z.number().int().nonnegative(),
  topConcepts: z.array(z.string()),
  topEngines: z.array(z.string()).optional(),
  topGenres: z.array(z.string()).optional(),
});
export type RecommendationProfileSummary = z.infer<typeof RecommendationProfileSummarySchema>;

export const RecommendationResponseSchema = z.object({
  items: z.array(RecommendationItemSchema),
  profileSummary: RecommendationProfileSummarySchema,
});
export type RecommendationResponse = z.infer<typeof RecommendationResponseSchema>;

export const TasteProfileResponseSchema = z.object({
  profileSummary: RecommendationProfileSummarySchema,
  topEngines: z.array(z.object({ name: z.string(), weight: z.number() })),
  topGenres: z.array(z.object({ name: z.string(), weight: z.number() })),
  topConcepts: z.array(
    z.object({
      concept: z.string(),
      label: z.string(),
      weight: z.number(),
    }),
  ),
  positiveAnchors: z.array(
    z.object({
      projectSlug: z.string(),
      title: z.string(),
      weight: z.number(),
    }),
  ),
  dismissedSlugs: z.array(z.string()),
  recentInteractions: z.array(
    z.object({
      projectSlug: z.string(),
      projectTitle: z.string(),
      eventType: InteractionEventTypeSchema,
      weight: z.number(),
      createdAt: z.string(),
    }),
  ),
});
export type TasteProfileResponse = z.infer<typeof TasteProfileResponseSchema>;

export const SemanticSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(50).default(12),
  engine: z.string().trim().max(80).optional(),
  language: z.string().trim().max(80).optional(),
  genre: z.string().trim().max(80).optional(),
});
export type SemanticSearchQuery = z.infer<typeof SemanticSearchQuerySchema>;

export const SemanticSearchRequestSchema = SemanticSearchQuerySchema;
export type SemanticSearchRequest = SemanticSearchQuery;

export const LineageRelationSchema = z.enum([
  "PARENT",
  "CHILD",
  "SIBLING",
  "ANCESTOR",
  "DESCENDANT",
  "INDEPENDENT",
]);
export type LineageRelation = z.infer<typeof LineageRelationSchema>;

export const SemanticSearchResultSchema = z.object({
  project: DiscoveryProjectCardSchema,
  similarityScore: z.number().min(0).max(1),
  signals: z.object({
    dense: z.number(),
    lexical: z.number(),
    concepts: z.number(),
    rrf: z.number(),
  }),
  matchedConcepts: z.array(z.string()),
  explanation: z.string(),
  lineageRelation: LineageRelationSchema.optional(),
});
export type SemanticSearchResult = z.infer<typeof SemanticSearchResultSchema>;

export const SemanticSearchResponseSchema = z.object({
  query: z.string(),
  expandedConcepts: z.array(z.string()),
  expandedTerms: z.array(z.string()),
  provider: z.string(),
  results: z.array(SemanticSearchResultSchema),
});
export type SemanticSearchResponse = z.infer<typeof SemanticSearchResponseSchema>;

export const SimilarProjectsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(6),
});
export type SimilarProjectsQuery = z.infer<typeof SimilarProjectsQuerySchema>;

export const SimilarProjectsResponseSchema = z.object({
  anchorSlug: z.string(),
  results: z.array(SemanticSearchResultSchema),
});
export type SimilarProjectsResponse = z.infer<typeof SimilarProjectsResponseSchema>;
