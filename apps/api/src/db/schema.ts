import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type {
  CoAuthorSplit,
  ForkDiffCommit,
  ForkDiffFileChange,
  ForkPlayManifest,
  GhostReplayFrame,
} from "@forkplay/shared";

// ==============================================================================
// PostgreSQL Enums (SPEC.md §2.2 + v2 hardening)
// ==============================================================================

export const discoveryStatusEnum = pgEnum("discovery_status", [
  "DRAFT",
  "PENDING_BOND",
  "PUBLIC",
  "SUSPECTED_PARASITE",
  "FROZEN",
  "BANNED",
]);

export const listingBondStatusEnum = pgEnum("listing_bond_status", [
  "NONE",
  "BONDED",
  "VOUCHED",
  "RELEASED",
  "SLASHED",
]);

export const paymentRailEnum = pgEnum("payment_rail", [
  "USDC_ONCHAIN",
  "FIAT_ADAPTER",
  "TELEGRAM_TRIBUTE",
]);

export const paymentStatusEnum = pgEnum("payment_status", ["PENDING", "CONFIRMED", "FAILED"]);

export const subscriptionStatusEnum = pgEnum("subscription_status", [
  "ACTIVE",
  "EXPIRED",
  "CANCELLED",
]);

export const assetKindEnum = pgEnum("asset_kind", [
  "BUILD_BINARY",
  "ASSET_PACK",
  "SOURCE_ARCHIVE",
  "DEV_BRANCH",
]);

export const trustTierEnum = pgEnum("trust_tier", [
  "TRUSTED_OFFICIAL",
  "COMMUNITY_VERIFIED",
  "UNVERIFIED_WARNING",
  "BLOCKED",
]);

export const unlockConditionTypeEnum = pgEnum("unlock_condition_type", [
  "NONE",
  "TIME",
  "FUNDING_GOAL",
]);

export const unlockStatusEnum = pgEnum("unlock_status", ["GATED", "PUBLIC_FORKABLE"]);

export const malwareReportStatusEnum = pgEnum("malware_report_status", [
  "OPEN",
  "CONFIRMED",
  "DISMISSED",
]);

export const malwareReportCategoryEnum = pgEnum("malware_report_category", [
  "MALWARE",
  "BROKEN_DOWNLOAD",
]);

export const forkTypeEnum = pgEnum("fork_type", ["MOD", "PLUGIN", "TOTAL_CONVERSION", "FORK"]);

export const lineageBadgeEnum = pgEnum("lineage_badge", [
  "NONE",
  "VERIFIED_LINEAGE",
  "OFFICIAL_FORK",
  "SPLIT_COMPLIANT",
]);

export const splitRoleEnum = pgEnum("split_role", ["CREATOR", "UPSTREAM", "CURATOR_POOL"]);

export const votingModeEnum = pgEnum("voting_mode", ["ONE_PATRON_ONE_VOTE", "TIER_WEIGHTED"]);

export const proposalStatusEnum = pgEnum("proposal_status", [
  "OPEN",
  "PLANNED",
  "IN_PROGRESS",
  "SHIPPED",
  "CLOSED",
]);

export const bountyStatusEnum = pgEnum("bounty_status", [
  "OPEN",
  "PENDING_SETTLEMENT",
  "CLAIMED",
  "REFUNDABLE",
  "CANCELLED",
  "EXPIRED",
]);

export const ciStatusEnum = pgEnum("ci_status", ["PENDING", "PASSING", "FAILING"]);

export const submissionStatusEnum = pgEnum("submission_status", [
  "PENDING",
  "MERGED_PAID",
  "REJECTED",
]);

export const notificationTypeEnum = pgEnum("notification_type", [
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

export const transferRailEnum = pgEnum("transfer_rail", [
  "TELEGRAM_WALLET_TON",
  "TELEGRAM_WALLET_USDT",
  "TELEGRAM_WALLET_PAY",
  "TELEGRAM_TRIBUTE",
  "EVM_USDC_P2P",
]);

export const transferAssetEnum = pgEnum("transfer_asset", ["TON", "USDT", "USDC"]);

export const transferStatusEnum = pgEnum("transfer_status", ["PENDING", "CONFIRMED", "FAILED"]);

export const interactionEventTypeEnum = pgEnum("interaction_event_type", [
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

export const notificationChannelEnum = pgEnum("notification_channel", [
  "IN_APP",
  "WEBHOOK",
  "TELEGRAM",
  "EMAIL",
]);

export const deliveryStatusEnum = pgEnum("delivery_status", ["PENDING", "DELIVERED", "FAILED"]);

export const provenanceVerdictEnum = pgEnum("provenance_verdict", [
  "CLEAN",
  "SUSPECTED_PARASITE",
  "CONFIRMED_PARASITE",
  "RESOLVED_SPLIT",
]);

export const curationStatusEnum = pgEnum("curation_status", [
  "ACTIVE",
  "UNBONDING",
  "UNSTAKED",
  "SLASHED",
]);

export const disputeStatusEnum = pgEnum("dispute_status", [
  "OPEN",
  "UNDER_REVIEW",
  "RESOLVED_PARASITE",
  "RESOLVED_ATTACH_SPLIT",
  "DISMISSED",
]);

export const patronAccessStatusEnum = pgEnum("patron_access_status", [
  "PENDING",
  "APPROVED",
  "REVOKED",
]);

export const checkoutSessionKindEnum = pgEnum("checkout_session_kind", [
  "SUBSCRIPTION",
  "DONATION",
]);

export const checkoutProviderEnum = pgEnum("checkout_provider", [
  "FIAT_ADAPTER",
  "TELEGRAM_TRIBUTE",
]);

export const checkoutSessionStatusEnum = pgEnum("checkout_session_status", [
  "PENDING",
  "CONFIRMED",
  "FAILED",
]);

export const sandboxRuntimeTypeEnum = pgEnum("sandbox_runtime_type", [
  "HTML5",
  "WEBGL",
  "CANVAS",
  "PYTHON_PYODIDE",
]);

export const mediaKindEnum = pgEnum("media_kind", ["COVER", "SCREENSHOT", "GIF", "VIDEO"]);

export const devlogVisibilityEnum = pgEnum("devlog_visibility", ["PUBLIC", "PATRON_ONLY"]);

export const leaderboardSortDirectionEnum = pgEnum("leaderboard_sort_direction", ["DESC", "ASC"]);

export const uploadScanStatusEnum = pgEnum("upload_scan_status", [
  "PENDING",
  "SCANNING",
  "CLEAN",
  "INFECTED",
  "FAILED",
]);

export const storageBackendEnum = pgEnum("storage_backend", ["LOCAL", "S3_R2"]);

export const multiplayerRoomModeEnum = pgEnum("multiplayer_room_mode", [
  "WEBRTC_MESH",
  "WS_RELAY",
  "HYBRID",
]);

export const multiplayerRoomStatusEnum = pgEnum("multiplayer_room_status", [
  "OPEN",
  "IN_GAME",
  "CLOSED",
]);

// ==============================================================================
// Tables
// ==============================================================================

// 1. users
export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  walletAddress: varchar("wallet_address", { length: 42 }).unique(),
  githubLogin: varchar("github_login", { length: 100 }).unique(),
  githubId: varchar("github_id", { length: 64 }).unique(),
  telegramUserId: varchar("telegram_user_id", { length: 64 }).unique(),
  telegramUsername: varchar("telegram_username", { length: 100 }).unique(),
  tonWalletAddress: varchar("ton_wallet_address", { length: 128 }).unique(),
  tonWalletConnectedAt: timestamp("ton_wallet_connected_at", { withTimezone: true }),
  displayName: varchar("display_name", { length: 120 }).notNull(),
  avatarUrl: text("avatar_url"),
  reputationScore: integer("reputation_score").default(20).notNull(),
  isVerifiedCreator: boolean("is_verified_creator").default(false).notNull(),
  isVerifiedCurator: boolean("is_verified_curator").default(false).notNull(),
  isModerator: boolean("is_moderator").default(false).notNull(),
  tokenVersion: integer("token_version").default(0).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// 2. creator_profiles
export const creatorProfiles = pgTable("creator_profiles", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  bio: text("bio").default("").notNull(),
  websiteUrl: text("website_url"),
  githubOrg: varchar("github_org", { length: 120 }),
  payoutAddress: varchar("payout_address", { length: 42 }).notNull(),
  bannerUrl: text("banner_url"),
  tributeUrl: text("tribute_url"),
  tributeDonateUrl: text("tribute_donate_url"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// 3. projects
export const projects = pgTable(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    creatorId: uuid("creator_id")
      .notNull()
      .references(() => users.id),
    slug: varchar("slug", { length: 100 }).notNull().unique(),
    title: varchar("title", { length: 160 }).notNull(),
    description: text("description").notNull(),
    engine: varchar("engine", { length: 80 }).notNull(),
    language: varchar("language", { length: 80 }).notNull(),
    buildFromScratch: boolean("build_from_scratch").default(false).notNull(),
    genre: varchar("genre", { length: 80 }),
    githubOwner: varchar("github_owner", { length: 100 }).notNull(),
    githubRepo: varchar("github_repo", { length: 100 }).notNull(),
    githubRepoId: varchar("github_repo_id", { length: 64 }),
    githubRepoVerified: boolean("github_repo_verified").default(false).notNull(),
    defaultBranch: varchar("default_branch", { length: 80 }).default("main").notNull(),
    discoveryStatus: discoveryStatusEnum("discovery_status").default("DRAFT").notNull(),
    listingBondStatus: listingBondStatusEnum("listing_bond_status").default("NONE").notNull(),
    timeDelayedEnabled: boolean("time_delayed_enabled").default(false).notNull(),
    defaultMinUpstreamBps: integer("default_min_upstream_bps").default(1000).notNull(),
    forkplayJson: jsonb("forkplay_json").$type<ForkPlayManifest | null>(),
    discoveryScore: doublePrecision("discovery_score").default(0).notNull(),
    verifiedPlaytimeSeconds: integer("verified_playtime_seconds").default(0).notNull(),
    retentionD1: doublePrecision("retention_d1").default(0).notNull(),
    retentionD7: doublePrecision("retention_d7").default(0).notNull(),
    retentionD30: doublePrecision("retention_d30").default(0).notNull(),
    activePatronsCount: integer("active_patrons_count").default(0).notNull(),
    totalRaisedUsdc: numeric("total_raised_usdc", { precision: 20, scale: 6 })
      .default("0")
      .notNull(),
    githubCommits30d: integer("github_commits_30d").default(0).notNull(),
    onChainProjectId: varchar("on_chain_project_id", { length: 66 }).unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("projects_github_repo_idx").on(table.githubOwner, table.githubRepo),
    index("projects_discovery_rank_idx").on(table.discoveryStatus, table.discoveryScore),
  ],
);

// 4. project_tiers
export const projectTiers = pgTable(
  "project_tiers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 100 }).notNull(),
    description: text("description").notNull(),
    priceUsdc: numeric("price_usdc", { precision: 20, scale: 6 }).notNull(),
    billingPeriodDays: integer("billing_period_days").default(30).notNull(),
    voteWeight: integer("vote_weight").default(1).notNull(),
    grantsPrivateBranch: boolean("grants_private_branch").default(true).notNull(),
    grantsGatedBuilds: boolean("grants_gated_builds").default(true).notNull(),
    sortOrder: integer("sort_order").default(0).notNull(),
    isActive: boolean("is_active").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("project_tiers_project_idx").on(table.projectId),
    uniqueIndex("project_tiers_project_sort_order_unique_idx").on(table.projectId, table.sortOrder),
  ],
);

// 5. donations
export const donations = pgTable(
  "donations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    donorId: uuid("donor_id").references(() => users.id),
    donorWallet: varchar("donor_wallet", { length: 42 }),
    paymentRail: paymentRailEnum("payment_rail").notNull(),
    amountUsdc: numeric("amount_usdc", { precision: 20, scale: 6 }).notNull(),
    fiatCurrency: varchar("fiat_currency", { length: 10 }),
    fiatAmountMinor: integer("fiat_amount_minor"),
    externalPaymentId: varchar("external_payment_id", { length: 128 }).unique(),
    txHash: varchar("tx_hash", { length: 66 }),
    logIndex: integer("log_index").default(0).notNull(),
    curatorRefId: uuid("curator_ref_id").references(() => users.id),
    status: paymentStatusEnum("status").default("PENDING").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("donations_tx_log_unique_idx")
      .on(table.txHash, table.logIndex)
      .where(sql`${table.txHash} IS NOT NULL`),
  ],
);

// 6. subscriptions
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    tierId: uuid("tier_id")
      .notNull()
      .references(() => projectTiers.id),
    subscriberId: uuid("subscriber_id")
      .notNull()
      .references(() => users.id),
    subscriberWallet: varchar("subscriber_wallet", { length: 42 }),
    paymentRail: paymentRailEnum("payment_rail").notNull(),
    amountUsdc: numeric("amount_usdc", { precision: 20, scale: 6 }).notNull(),
    paidRateUsdc: numeric("paid_rate_usdc", { precision: 20, scale: 6 }),
    paidPeriodDays: integer("paid_period_days"),
    curatorRefId: uuid("curator_ref_id").references(() => users.id),
    txHash: varchar("tx_hash", { length: 66 }),
    externalSubscriptionId: varchar("external_subscription_id", { length: 128 }),
    status: subscriptionStatusEnum("status").default("ACTIVE").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("subscriptions_project_user_status_idx").on(
      table.projectId,
      table.subscriberId,
      table.status,
    ),
    index("subscriptions_status_expires_idx").on(table.status, table.expiresAt),
    index("subscriptions_subscriber_idx").on(table.subscriberId),
    uniqueIndex("subscriptions_active_unique_idx")
      .on(table.projectId, table.subscriberId)
      .where(sql`${table.status} = 'ACTIVE'`),
  ],
);

// 7. release_assets
export const releaseAssets = pgTable(
  "release_assets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    versionTag: varchar("version_tag", { length: 64 }).notNull(),
    title: varchar("title", { length: 160 }).notNull(),
    kind: assetKindEnum("kind").notNull(),
    url: text("url").notNull(),
    trustTier: trustTierEnum("trust_tier").notNull(),
    sha256: varchar("sha256", { length: 64 }),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    signature: text("signature"),
    isGated: boolean("is_gated").default(false).notNull(),
    unlockConditionType: unlockConditionTypeEnum("unlock_condition_type").default("NONE").notNull(),
    unlockAt: timestamp("unlock_at", { withTimezone: true }),
    fundingGoalUsdc: numeric("funding_goal_usdc", { precision: 20, scale: 6 }),
    unlockStatus: unlockStatusEnum("unlock_status").default("PUBLIC_FORKABLE").notNull(),
    githubBranch: varchar("github_branch", { length: 100 }),
    unlockedAt: timestamp("unlocked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("release_assets_project_idx").on(table.projectId),
    index("release_assets_unlock_status_idx").on(table.unlockStatus),
  ],
);

// 8. malware_reports
export const malwareReports = pgTable(
  "malware_reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    assetId: uuid("asset_id").references(() => releaseAssets.id),
    reporterId: uuid("reporter_id")
      .notNull()
      .references(() => users.id),
    category: malwareReportCategoryEnum("category").default("MALWARE").notNull(),
    reason: text("reason").notNull(),
    evidenceUrl: text("evidence_url"),
    status: malwareReportStatusEnum("status").default("OPEN").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("malware_reports_open_unique_idx")
      .on(table.projectId, table.reporterId)
      .where(sql`${table.status} = 'OPEN'`),
  ],
);

// 9. fork_edges
export const forkEdges = pgTable(
  "fork_edges",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    parentProjectId: uuid("parent_project_id")
      .notNull()
      .references(() => projects.id),
    childProjectId: uuid("child_project_id")
      .notNull()
      .unique()
      .references(() => projects.id),
    forkType: forkTypeEnum("fork_type").notNull(),
    verifiedLineage: boolean("verified_lineage").default(false).notNull(),
    badge: lineageBadgeEnum("badge").default("NONE").notNull(),
    upstreamBps: integer("upstream_bps").notNull(),
    githubForkVerified: boolean("github_fork_verified").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("fork_edges_parent_idx").on(table.parentProjectId),
    check("fork_edges_no_self_loop", sql`${table.parentProjectId} <> ${table.childProjectId}`),
  ],
);

// 10. split_configs
export const splitConfigs = pgTable("split_configs", {
  id: uuid("id").defaultRandom().primaryKey(),
  projectId: uuid("project_id")
    .notNull()
    .unique()
    .references(() => projects.id),
  onChainSplitId: varchar("on_chain_split_id", { length: 66 }),
  splitHash: varchar("split_hash", { length: 66 }).notNull(),
  depth: integer("depth").notNull(),
  totalBps: integer("total_bps").default(10000).notNull(),
  txHash: varchar("tx_hash", { length: 66 }),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// 11. split_recipients
export const splitRecipients = pgTable(
  "split_recipients",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    splitConfigId: uuid("split_config_id")
      .notNull()
      .references(() => splitConfigs.id, { onDelete: "cascade" }),
    recipientProjectId: uuid("recipient_project_id").references(() => projects.id),
    recipientAddress: varchar("recipient_address", { length: 42 }).notNull(),
    role: splitRoleEnum("role").notNull(),
    bps: integer("bps").notNull(),
    depthFromChild: integer("depth_from_child").notNull(),
  },
  (table) => [index("split_recipients_config_idx").on(table.splitConfigId)],
);

// 12. split_ledger_entries
export const splitLedgerEntries = pgTable(
  "split_ledger_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    paymentType: varchar("payment_type", { length: 32 }).notNull(),
    paymentId: uuid("payment_id").notNull(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    recipientAddress: varchar("recipient_address", { length: 42 }).notNull(),
    recipientUserId: uuid("recipient_user_id").references(() => users.id),
    role: splitRoleEnum("role").notNull(),
    amountUsdc: numeric("amount_usdc", { precision: 20, scale: 6 }).notNull(),
    paymentRail: paymentRailEnum("payment_rail").notNull(),
    txHash: varchar("tx_hash", { length: 66 }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("split_ledger_recipient_addr_idx").on(table.recipientAddress),
    index("split_ledger_recipient_user_idx").on(table.recipientUserId),
    index("split_ledger_recipient_user_created_idx").on(table.recipientUserId, table.createdAt),
    index("split_ledger_project_created_idx").on(table.projectId, table.createdAt),
  ],
);

// 13. feature_proposals
export const featureProposals = pgTable(
  "feature_proposals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id),
    title: varchar("title", { length: 160 }).notNull(),
    description: text("description").notNull(),
    votingMode: votingModeEnum("voting_mode").default("ONE_PATRON_ONE_VOTE").notNull(),
    status: proposalStatusEnum("status").default("OPEN").notNull(),
    totalVotesWeight: integer("total_votes_weight").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("feature_proposals_project_idx").on(table.projectId)],
);

// 14. feature_votes
export const featureVotes = pgTable(
  "feature_votes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => featureProposals.id, { onDelete: "cascade" }),
    voterId: uuid("voter_id")
      .notNull()
      .references(() => users.id),
    weight: integer("weight").default(1).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("feature_votes_proposal_voter_unique_idx").on(table.proposalId, table.voterId),
    index("feature_votes_voter_idx").on(table.voterId),
  ],
);

// 15. bounties
export const bounties = pgTable(
  "bounties",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    creatorId: uuid("creator_id")
      .notNull()
      .references(() => users.id),
    githubIssueOwner: varchar("github_issue_owner", { length: 100 }).notNull(),
    githubIssueRepo: varchar("github_issue_repo", { length: 100 }).notNull(),
    githubIssueNumber: integer("github_issue_number").notNull(),
    title: varchar("title", { length: 200 }).notNull(),
    description: text("description").notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    status: bountyStatusEnum("status").default("OPEN").notNull(),
    totalEscrowedUsdc: numeric("total_escrowed_usdc", { precision: 20, scale: 6 })
      .default("0")
      .notNull(),
    onChainBountyId: varchar("on_chain_bounty_id", { length: 66 }).unique(),
    winningSubmissionId: uuid("winning_submission_id"),
    payoutTxHash: varchar("payout_tx_hash", { length: 66 }),
    executableAt: timestamp("executable_at", { withTimezone: true }),
    claimSignatureJson: jsonb("claim_signature_json").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("bounties_github_issue_unique_idx").on(
      table.githubIssueOwner,
      table.githubIssueRepo,
      table.githubIssueNumber,
    ),
    index("bounties_project_status_idx").on(table.projectId, table.status),
  ],
);

// 16. bounty_contributions
export const bountyContributions = pgTable(
  "bounty_contributions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bountyId: uuid("bounty_id")
      .notNull()
      .references(() => bounties.id, { onDelete: "cascade" }),
    contributorId: uuid("contributor_id").references(() => users.id),
    contributorWallet: varchar("contributor_wallet", { length: 42 }).notNull(),
    amountUsdc: numeric("amount_usdc", { precision: 20, scale: 6 }).notNull(),
    txHash: varchar("tx_hash", { length: 66 }),
    logIndex: integer("log_index").default(0).notNull(),
    refunded: boolean("refunded").default(false).notNull(),
    refundTxHash: varchar("refund_tx_hash", { length: 66 }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("bounty_contributions_bounty_idx").on(table.bountyId),
    uniqueIndex("bounty_contributions_tx_log_unique_idx")
      .on(table.txHash, table.logIndex)
      .where(sql`${table.txHash} IS NOT NULL`),
  ],
);

// 17. bounty_submissions
export const bountySubmissions = pgTable(
  "bounty_submissions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bountyId: uuid("bounty_id")
      .notNull()
      .references(() => bounties.id, { onDelete: "cascade" }),
    submitterId: uuid("submitter_id").references(() => users.id),
    prNumber: integer("pr_number").notNull(),
    prUrl: text("pr_url").notNull(),
    prAuthorWallet: varchar("pr_author_wallet", { length: 42 }).notNull(),
    signature: text("signature").notNull(),
    ciStatus: ciStatusEnum("ci_status").default("PENDING").notNull(),
    aiAgentAssisted: boolean("ai_agent_assisted").default(false).notNull(),
    agentMetadataJson: jsonb("agent_metadata_json").$type<Record<string, unknown> | null>(),
    coAuthorsJson: jsonb("co_authors_json")
      .$type<CoAuthorSplit[]>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    status: submissionStatusEnum("status").default("PENDING").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("bounty_submissions_bounty_pr_unique_idx").on(table.bountyId, table.prNumber),
  ],
);

// 18. notifications
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    projectId: uuid("project_id").references(() => projects.id),
    type: notificationTypeEnum("type").notNull(),
    title: varchar("title", { length: 200 }).notNull(),
    body: text("body").notNull(),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    channel: notificationChannelEnum("channel").default("IN_APP").notNull(),
    deliveryStatus: deliveryStatusEnum("delivery_status").default("DELIVERED").notNull(),
    isRead: boolean("is_read").default(false).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("notifications_user_channel_created_idx").on(
      table.userId,
      table.channel,
      table.createdAt,
    ),
  ],
);

// 19. notification_channel_configs
export const notificationChannelConfigs = pgTable(
  "notification_channel_configs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    channel: notificationChannelEnum("channel").notNull(),
    endpointOrTarget: text("endpoint_or_target").notNull(),
    secretOrToken: text("secret_or_token"),
    enabled: boolean("enabled").default(true).notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verificationTokenHash: varchar("verification_token_hash", { length: 128 }),
    verificationExpiresAt: timestamp("verification_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("notification_channel_configs_user_channel_unique_idx").on(
      table.userId,
      table.channel,
    ),
  ],
);

// 20. project_fingerprints
export const projectFingerprints = pgTable(
  "project_fingerprints",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .unique()
      .references(() => projects.id, { onDelete: "cascade" }),
    simhash64: varchar("simhash64", { length: 16 }).notNull(),
    band0: varchar("band0", { length: 8 }),
    band1: varchar("band1", { length: 8 }),
    band2: varchar("band2", { length: 8 }),
    band3: varchar("band3", { length: 8 }),
    winnowingHashesJson: jsonb("winnowing_hashes_json").$type<string[]>().notNull(),
    fileCount: integer("file_count").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("project_fingerprints_band0_idx").on(table.band0),
    index("project_fingerprints_band1_idx").on(table.band1),
    index("project_fingerprints_band2_idx").on(table.band2),
    index("project_fingerprints_band3_idx").on(table.band3),
  ],
);

// 21. provenance_reports
export const provenanceReports = pgTable(
  "provenance_reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    candidateProjectId: uuid("candidate_project_id")
      .notNull()
      .references(() => projects.id),
    matchedProjectId: uuid("matched_project_id")
      .notNull()
      .references(() => projects.id),
    jaccardScore: doublePrecision("jaccard_score").notNull(),
    simhashDistance: integer("simhash_distance").notNull(),
    matchedFileCount: integer("matched_file_count").notNull(),
    matchedKgramsJson: jsonb("matched_kgrams_json")
      .$type<string[]>()
      .default(sql`'[]'::jsonb`)
      .notNull(),
    githubLineageMatch: boolean("github_lineage_match").default(false).notNull(),
    verdict: provenanceVerdictEnum("verdict").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("provenance_reports_candidate_idx").on(table.candidateProjectId)],
);

// 22. playtime_sessions
export const playtimeSessions = pgTable(
  "playtime_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").references(() => users.id),
    sessionToken: varchar("session_token", { length: 128 }).notNull().unique(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    ipHash: varchar("ip_hash", { length: 64 }),
    clientVersion: varchar("client_version", { length: 64 }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }).notNull(),
    durationSeconds: integer("duration_seconds").default(0).notNull(),
    heartbeatCount: integer("heartbeat_count").default(0).notNull(),
    sybilScore: doublePrecision("sybil_score").default(0).notNull(),
    verified: boolean("verified").default(true).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("playtime_sessions_ip_heartbeat_idx").on(table.ipHash, table.lastHeartbeatAt),
    index("playtime_sessions_project_user_idx").on(table.projectId, table.userId),
    index("playtime_sessions_project_verified_started_idx").on(
      table.projectId,
      table.verified,
      table.startedAt,
    ),
  ],
);

// 23. curation_lists
export const curationLists = pgTable("curation_lists", {
  id: uuid("id").defaultRandom().primaryKey(),
  curatorId: uuid("curator_id")
    .notNull()
    .references(() => users.id),
  slug: varchar("slug", { length: 100 }).notNull().unique(),
  title: varchar("title", { length: 160 }).notNull(),
  description: text("description").notNull(),
  isPublic: boolean("is_public").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// 24. curation_entries
export const curationEntries = pgTable(
  "curation_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    listId: uuid("list_id")
      .notNull()
      .references(() => curationLists.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    curatorId: uuid("curator_id")
      .notNull()
      .references(() => users.id),
    note: text("note"),
    stakeAmountUsdc: numeric("stake_amount_usdc", { precision: 20, scale: 6 })
      .default("0")
      .notNull(),
    onChainStakeId: varchar("on_chain_stake_id", { length: 66 }).unique(),
    curatorSplitBps: integer("curator_split_bps").default(200).notNull(),
    status: curationStatusEnum("status").default("ACTIVE").notNull(),
    unbondingEndsAt: timestamp("unbonding_ends_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("curation_entries_project_status_idx").on(table.projectId, table.status),
    uniqueIndex("curation_entries_list_project_unique_idx").on(table.listId, table.projectId),
  ],
);

// 25. disputes
export const disputes = pgTable(
  "disputes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    reporterId: uuid("reporter_id")
      .notNull()
      .references(() => users.id),
    provenanceReportId: uuid("provenance_report_id").references(() => provenanceReports.id),
    reason: text("reason").notNull(),
    evidenceJson: jsonb("evidence_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    status: disputeStatusEnum("status").default("OPEN").notNull(),
    resolution: text("resolution"),
    resolvedById: uuid("resolved_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    index("disputes_project_status_idx").on(table.projectId, table.status),
    uniqueIndex("disputes_open_project_reporter_unique_idx")
      .on(table.projectId, table.reporterId)
      .where(sql`${table.status} = 'OPEN'`),
  ],
);

// 26. project_vouches
export const projectVouches = pgTable(
  "project_vouches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id),
    voucherId: uuid("voucher_id")
      .notNull()
      .references(() => users.id),
    comment: text("comment"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("project_vouches_project_voucher_unique_idx").on(table.projectId, table.voucherId),
  ],
);

// 27. patron_access_requests
export const patronAccessRequests = pgTable(
  "patron_access_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    patronId: uuid("patron_id")
      .notNull()
      .references(() => users.id),
    githubUsername: varchar("github_username", { length: 100 }).notNull(),
    status: patronAccessStatusEnum("status").default("PENDING").notNull(),
    reviewedById: uuid("reviewed_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("patron_access_requests_project_patron_unique_idx").on(
      table.projectId,
      table.patronId,
    ),
  ],
);

// 28. on_chain_cursors
export const onChainCursors = pgTable("on_chain_cursors", {
  id: varchar("id", { length: 64 }).primaryKey(),
  chainId: integer("chain_id").notNull(),
  lastProcessedBlock: bigint("last_processed_block", { mode: "number" }).notNull(),
  blockHash: varchar("block_hash", { length: 66 }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// 29. indexed_events
export const indexedEvents = pgTable(
  "indexed_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    chainId: integer("chain_id").notNull(),
    contractAddress: varchar("contract_address", { length: 42 }).notNull(),
    eventName: varchar("event_name", { length: 100 }).notNull(),
    txHash: varchar("tx_hash", { length: 66 }).notNull(),
    logIndex: integer("log_index").notNull(),
    blockNumber: bigint("block_number", { mode: "number" }).notNull(),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("indexed_events_chain_tx_log_unique_idx").on(
      table.chainId,
      table.txHash,
      table.logIndex,
    ),
    index("indexed_events_chain_block_idx").on(table.chainId, table.blockNumber),
    index("indexed_events_payload_gin_idx").using("gin", table.payloadJson),
  ],
);

// 30. siwe_nonces
export const siweNonces = pgTable(
  "siwe_nonces",
  {
    nonce: varchar("nonce", { length: 64 }).primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("siwe_nonces_expires_idx").on(table.expiresAt)],
);

// 31. slug_reservations
export const slugReservations = pgTable(
  "slug_reservations",
  {
    slug: varchar("slug", { length: 100 }).primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("slug_reservations_expires_idx").on(table.expiresAt)],
);

// 32. processed_webhook_deliveries
export const processedWebhookDeliveries = pgTable(
  "processed_webhook_deliveries",
  {
    deliveryId: varchar("delivery_id", { length: 128 }).primaryKey(),
    eventName: varchar("event_name", { length: 64 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("processed_webhook_deliveries_created_idx").on(table.createdAt)],
);

// 33. ton_proof_nonces
export const tonProofNonces = pgTable(
  "ton_proof_nonces",
  {
    nonce: varchar("nonce", { length: 64 }).primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("ton_proof_nonces_expires_idx").on(table.expiresAt)],
);

// 34. crypto_transfers
export const cryptoTransfers = pgTable(
  "crypto_transfers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    senderId: uuid("sender_id").references(() => users.id),
    recipientUserId: uuid("recipient_user_id").references(() => users.id),
    projectId: uuid("project_id").references(() => projects.id),
    rail: transferRailEnum("rail").notNull(),
    asset: transferAssetEnum("asset").notNull(),
    amount: numeric("amount", { precision: 20, scale: 6 }).notNull(),
    senderAddress: varchar("sender_address", { length: 128 }),
    recipientAddress: varchar("recipient_address", { length: 128 }),
    recipientTelegramUsername: varchar("recipient_telegram_username", { length: 100 }),
    memo: varchar("memo", { length: 240 }),
    txHash: varchar("tx_hash", { length: 128 }),
    externalOrderId: varchar("external_order_id", { length: 128 }).unique(),
    paymentLink: text("payment_link"),
    status: transferStatusEnum("status").default("PENDING").notNull(),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (table) => [
    index("crypto_transfers_sender_created_idx").on(table.senderId, table.createdAt),
    index("crypto_transfers_recipient_created_idx").on(table.recipientUserId, table.createdAt),
    index("crypto_transfers_status_created_idx").on(table.status, table.createdAt),
    uniqueIndex("crypto_transfers_rail_tx_hash_unique_idx")
      .on(table.rail, table.txHash)
      .where(sql`${table.txHash} IS NOT NULL`),
  ],
);

// 35. user_interactions
export const userInteractions = pgTable(
  "user_interactions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    sessionKey: varchar("session_key", { length: 128 }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    eventType: interactionEventTypeEnum("event_type").notNull(),
    weight: doublePrecision("weight").default(1).notNull(),
    durationSeconds: integer("duration_seconds").default(0).notNull(),
    contextJson: jsonb("context_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("user_interactions_user_created_idx").on(table.userId, table.createdAt),
    index("user_interactions_session_created_idx").on(table.sessionKey, table.createdAt),
    index("user_interactions_project_event_idx").on(table.projectId, table.eventType),
    uniqueIndex("user_interactions_user_toggle_unique_idx")
      .on(table.userId, table.projectId, table.eventType)
      .where(
        sql`${table.userId} IS NOT NULL AND ${table.eventType} IN ('LIKE', 'BOOKMARK', 'DISMISS')`,
      ),
    uniqueIndex("user_interactions_session_toggle_unique_idx")
      .on(table.sessionKey, table.projectId, table.eventType)
      .where(
        sql`${table.sessionKey} IS NOT NULL AND ${table.eventType} IN ('LIKE', 'BOOKMARK', 'DISMISS')`,
      ),
  ],
);

// 36. project_embeddings
export const projectEmbeddings = pgTable(
  "project_embeddings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .unique()
      .references(() => projects.id, { onDelete: "cascade" }),
    embeddingModel: varchar("embedding_model", { length: 120 }).notNull(),
    embeddingDim: integer("embedding_dim").notNull(),
    embeddingVector: doublePrecision("embedding_vector").array().notNull(),
    provider: varchar("provider", { length: 64 }).default("hybrid-local").notNull(),
    clipModel: varchar("clip_model", { length: 120 }),
    clipDim: integer("clip_dim"),
    clipTextVector: doublePrecision("clip_text_vector").array(),
    facetsJson: jsonb("facets_json")
      .$type<Record<string, number>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    searchText: text("search_text").notNull(),
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("project_embeddings_search_en_gin_idx").using(
      "gin",
      sql`to_tsvector('english', ${table.searchText})`,
    ),
    index("project_embeddings_search_ru_gin_idx").using(
      "gin",
      sql`to_tsvector('russian', ${table.searchText})`,
    ),
    index("project_embeddings_search_trgm_gin_idx").using(
      "gin",
      sql`${table.searchText} gin_trgm_ops`,
    ),
  ],
);

// ==============================================================================
// Platform v2 Tables (Checkout Persistence, Sandbox, Media, Social, Storage, Visual)
// Note: `embedding_pgvec` is intentionally NOT mapped in Drizzle schema.ts so
// Windows PostgreSQL 18.2 without pgvector continues working seamlessly.
// ==============================================================================

// 37. checkout_sessions
export const checkoutSessions = pgTable(
  "checkout_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    externalPaymentId: varchar("external_payment_id", { length: 128 }).notNull().unique(),
    kind: checkoutSessionKindEnum("kind").notNull(),
    provider: checkoutProviderEnum("provider").default("FIAT_ADAPTER").notNull(),
    projectId: uuid("project_id").notNull(),
    tierId: uuid("tier_id"),
    buyerId: varchar("buyer_id", { length: 128 }).notNull(),
    curatorRefId: uuid("curator_ref_id"),
    amountUsdc: numeric("amount_usdc", { precision: 20, scale: 6 }).notNull(),
    fiatCurrency: varchar("fiat_currency", { length: 10 }).default("USD").notNull(),
    fiatAmountMinor: integer("fiat_amount_minor").notNull(),
    checkoutUrl: text("checkout_url").notNull(),
    status: checkoutSessionStatusEnum("status").default("PENDING").notNull(),
    refunded: boolean("refunded").default(false).notNull(),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("checkout_sessions_project_status_idx").on(table.projectId, table.status),
    index("checkout_sessions_created_idx").on(table.createdAt),
  ],
);

// 38. project_sandbox_builds
export const projectSandboxBuilds = pgTable("project_sandbox_builds", {
  id: uuid("id").defaultRandom().primaryKey(),
  projectId: uuid("project_id")
    .notNull()
    .unique()
    .references(() => projects.id, { onDelete: "cascade" }),
  runtimeType: sandboxRuntimeTypeEnum("runtime_type").default("HTML5").notNull(),
  entryFile: varchar("entry_file", { length: 200 }).default("index.html").notNull(),
  bundleStorageKey: text("bundle_storage_key"),
  inlineHtml: text("inline_html"),
  filesJson: jsonb("files_json")
    .$type<Record<string, string>>()
    .default(sql`'{}'::jsonb`)
    .notNull(),
  allowPointerLock: boolean("allow_pointer_lock").default(true).notNull(),
  allowAudio: boolean("allow_audio").default(true).notNull(),
  sdkVersion: varchar("sdk_version", { length: 32 }).default("1.0").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// 39. project_media
export const projectMedia = pgTable(
  "project_media",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: mediaKindEnum("kind").notNull(),
    url: text("url").notNull(),
    thumbnailUrl: text("thumbnail_url"),
    storageKey: text("storage_key"),
    mimeType: varchar("mime_type", { length: 100 }).notNull(),
    width: integer("width"),
    height: integer("height"),
    durationSeconds: integer("duration_seconds"),
    caption: varchar("caption", { length: 240 }),
    sortOrder: integer("sort_order").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("project_media_project_sort_idx").on(table.projectId, table.sortOrder)],
);

// 40. project_devlogs
export const projectDevlogs = pgTable(
  "project_devlogs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id),
    title: varchar("title", { length: 160 }).notNull(),
    bodyMarkdown: text("body_markdown").notNull(),
    visibility: devlogVisibilityEnum("visibility").default("PUBLIC").notNull(),
    releaseTag: varchar("release_tag", { length: 64 }),
    coverMediaUrl: text("cover_media_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("project_devlogs_project_created_idx").on(table.projectId, table.createdAt)],
);

// 41. project_reviews
export const projectReviews = pgTable(
  "project_reviews",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    rating: integer("rating").notNull(),
    title: varchar("title", { length: 120 }).notNull(),
    body: text("body").notNull(),
    verifiedPlaytimeSecondsAtPost: integer("verified_playtime_seconds_at_post").notNull(),
    helpfulCount: integer("helpful_count").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("project_reviews_project_author_unique_idx").on(table.projectId, table.authorId),
    check("project_reviews_rating_range", sql`${table.rating} >= 1 AND ${table.rating} <= 5`),
  ],
);

// 42. project_leaderboards
export const projectLeaderboards = pgTable(
  "project_leaderboards",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    boardKey: varchar("board_key", { length: 64 }).notNull(),
    title: varchar("title", { length: 120 }).notNull(),
    unit: varchar("unit", { length: 32 }).default("pts").notNull(),
    sortDirection: leaderboardSortDirectionEnum("sort_direction").default("DESC").notNull(),
    inheritedFromBoardId: uuid("inherited_from_board_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("project_leaderboards_project_key_unique_idx").on(table.projectId, table.boardKey),
  ],
);

// 43. leaderboard_entries
export const leaderboardEntries = pgTable(
  "leaderboard_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    leaderboardId: uuid("leaderboard_id")
      .notNull()
      .references(() => projectLeaderboards.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    score: doublePrecision("score").notNull(),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    achievedAt: timestamp("achieved_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("leaderboard_entries_board_user_project_unique_idx").on(
      table.leaderboardId,
      table.userId,
      table.projectId,
    ),
    index("leaderboard_entries_board_score_idx").on(table.leaderboardId, table.score),
  ],
);

// 44. project_achievements
export const projectAchievements = pgTable(
  "project_achievements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    code: varchar("code", { length: 64 }).notNull(),
    title: varchar("title", { length: 120 }).notNull(),
    description: varchar("description", { length: 400 }).notNull(),
    iconBadge: varchar("icon_badge", { length: 32 }).default("TROPHY").notNull(),
    points: integer("points").default(10).notNull(),
    inheritedFromAchievementId: uuid("inherited_from_achievement_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("project_achievements_project_code_unique_idx").on(table.projectId, table.code),
  ],
);

// 45. user_achievements
export const userAchievements = pgTable(
  "user_achievements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    achievementId: uuid("achievement_id")
      .notNull()
      .references(() => projectAchievements.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    unlockedInProjectId: uuid("unlocked_in_project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    unlockedAt: timestamp("unlocked_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("user_achievements_achievement_user_unique_idx").on(
      table.achievementId,
      table.userId,
    ),
  ],
);

// 46. fork_diffs
export const forkDiffs = pgTable("fork_diffs", {
  id: uuid("id").defaultRandom().primaryKey(),
  childProjectId: uuid("child_project_id")
    .notNull()
    .unique()
    .references(() => projects.id, { onDelete: "cascade" }),
  parentProjectId: uuid("parent_project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  summaryText: text("summary_text").notNull(),
  provider: varchar("provider", { length: 64 }).default("deterministic-ast").notNull(),
  changedFilesJson: jsonb("changed_files_json")
    .$type<ForkDiffFileChange[]>()
    .default(sql`'[]'::jsonb`)
    .notNull(),
  commitsJson: jsonb("commits_json")
    .$type<ForkDiffCommit[]>()
    .default(sql`'[]'::jsonb`)
    .notNull(),
  hookChangesJson: jsonb("hook_changes_json")
    .$type<{ added: string[]; removed: string[]; preserved: string[] }>()
    .notNull(),
  beforeScreenshotUrl: text("before_screenshot_url"),
  afterScreenshotUrl: text("after_screenshot_url"),
  computedAt: timestamp("computed_at", { withTimezone: true }).defaultNow().notNull(),
});

// 47. uploaded_assets
export const uploadedAssets = pgTable(
  "uploaded_assets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    uploaderId: uuid("uploader_id")
      .notNull()
      .references(() => users.id),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    storageBackend: storageBackendEnum("storage_backend").notNull(),
    storageKey: varchar("storage_key", { length: 512 }).notNull().unique(),
    publicUrl: text("public_url").notNull(),
    originalFilename: varchar("original_filename", { length: 255 }).notNull(),
    mimeType: varchar("mime_type", { length: 120 }).notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    scanStatus: uploadScanStatusEnum("scan_status").default("PENDING").notNull(),
    scanEngine: varchar("scan_engine", { length: 64 }).default("heuristic").notNull(),
    scanDetailJson: jsonb("scan_detail_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("uploaded_assets_uploader_created_idx").on(table.uploaderId, table.createdAt)],
);

// 48. project_visual_embeddings
export const projectVisualEmbeddings = pgTable("project_visual_embeddings", {
  id: uuid("id").defaultRandom().primaryKey(),
  projectId: uuid("project_id")
    .notNull()
    .unique()
    .references(() => projects.id, { onDelete: "cascade" }),
  mediaId: uuid("media_id").references(() => projectMedia.id, { onDelete: "set null" }),
  embeddingModel: varchar("embedding_model", { length: 120 })
    .default("forkplay-visual-grid-v1")
    .notNull(),
  embeddingDim: integer("embedding_dim").default(64).notNull(),
  embeddingVector: doublePrecision("embedding_vector").array().notNull(),
  provider: varchar("provider", { length: 64 }).default("local-grid").notNull(),
  modality: varchar("modality", { length: 32 }).default("IMAGE").notNull(),
  clipTextAlignmentScore: doublePrecision("clip_text_alignment_score").default(0),
  paletteJson: jsonb("palette_json")
    .$type<string[]>()
    .default(sql`'[]'::jsonb`)
    .notNull(),
  styleTagsJson: jsonb("style_tags_json")
    .$type<string[]>()
    .default(sql`'[]'::jsonb`)
    .notNull(),
  contentHash: varchar("content_hash", { length: 64 }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ==============================================================================
// Game SDK v2.0 Tables (Cloud Saves, Ghost Replays & Multiplayer Rooms)
// ==============================================================================

// 49. cloud_saves
export const cloudSaves = pgTable(
  "cloud_saves",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    slotKey: varchar("slot_key", { length: 64 }).notNull(),
    revision: integer("revision").default(1).notNull(),
    schemaVersion: integer("schema_version").default(1).notNull(),
    lineageRootProjectId: uuid("lineage_root_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    migratedFromProjectId: uuid("migrated_from_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    migratedFromSaveId: uuid("migrated_from_save_id"),
    stateJson: jsonb("state_json").$type<Record<string, unknown>>().notNull(),
    stateSha256: varchar("state_sha256", { length: 64 }).notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    playtimeSeconds: integer("playtime_seconds").default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("cloud_saves_user_project_slot_unique_idx").on(
      table.userId,
      table.projectId,
      table.slotKey,
    ),
    index("cloud_saves_user_updated_idx").on(table.userId, table.updatedAt),
  ],
);

// 50. ghost_replays
export const ghostReplays = pgTable(
  "ghost_replays",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    boardKey: varchar("board_key", { length: 64 }).default("default").notNull(),
    title: varchar("title", { length: 120 }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    score: doublePrecision("score").notNull(),
    tickRateHz: integer("tick_rate_hz").default(30).notNull(),
    framesJson: jsonb("frames_json").$type<GhostReplayFrame[]>().notNull(),
    framesSha256: varchar("frames_sha256", { length: 64 }).notNull(),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("ghost_replays_project_board_score_idx").on(table.projectId, table.boardKey, table.score),
  ],
);

// 51. multiplayer_rooms
export const multiplayerRooms = pgTable(
  "multiplayer_rooms",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    roomCode: varchar("room_code", { length: 12 }).notNull().unique(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    hostUserId: uuid("host_user_id").references(() => users.id, { onDelete: "set null" }),
    hostPeerId: varchar("host_peer_id", { length: 64 }).notNull(),
    name: varchar("name", { length: 80 }).notNull(),
    mode: multiplayerRoomModeEnum("mode").default("HYBRID").notNull(),
    maxPlayers: integer("max_players").default(4).notNull(),
    isPublic: boolean("is_public").default(true).notNull(),
    allowForks: boolean("allow_forks").default(true).notNull(),
    passwordHash: varchar("password_hash", { length: 128 }),
    status: multiplayerRoomStatusEnum("status").default("OPEN").notNull(),
    metadataJson: jsonb("metadata_json")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("multiplayer_rooms_project_status_public_idx").on(
      table.projectId,
      table.status,
      table.isPublic,
    ),
    check(
      "multiplayer_rooms_max_players_range",
      sql`${table.maxPlayers} >= 2 AND ${table.maxPlayers} <= 16`,
    ),
  ],
);

// ==============================================================================
// Wave 2 Security Tables (Subscription Payments Ledger & Pending Split Attachments)
// ==============================================================================

// 52. subscription_payments
export const subscriptionPayments = pgTable(
  "subscription_payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    subscriptionId: uuid("subscription_id")
      .references(() => subscriptions.id, { onDelete: "cascade" })
      .notNull(),
    projectId: uuid("project_id")
      .references(() => projects.id, { onDelete: "cascade" })
      .notNull(),
    tierId: uuid("tier_id")
      .references(() => projectTiers.id, { onDelete: "cascade" })
      .notNull(),
    subscriberId: uuid("subscriber_id")
      .references(() => users.id, { onDelete: "cascade" })
      .notNull(),
    paymentRail: varchar("payment_rail", { length: 32 }).notNull(),
    amountUsdc: numeric("amount_usdc", { precision: 18, scale: 6 }).notNull(),
    curatorRefId: uuid("curator_ref_id").references(() => users.id, { onDelete: "set null" }),
    txHash: varchar("tx_hash", { length: 128 }),
    logIndex: integer("log_index").default(0).notNull(),
    externalPaymentId: varchar("external_payment_id", { length: 128 }).unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("subscription_payments_project_idx").on(table.projectId),
    index("subscription_payments_subscriber_idx").on(table.subscriberId),
    index("subscription_payments_curator_ref_idx").on(table.curatorRefId),
    index("subscription_payments_created_idx").on(table.createdAt),
    uniqueIndex("subscription_payments_tx_log_unique_idx")
      .on(table.txHash, table.logIndex)
      .where(sql`${table.txHash} IS NOT NULL`),
  ],
);

// 53. pending_split_attachments
export const pendingSplitAttachments = pgTable(
  "pending_split_attachments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    disputeId: uuid("dispute_id").references(() => disputes.id, { onDelete: "set null" }),
    childProjectId: uuid("child_project_id")
      .references(() => projects.id, { onDelete: "cascade" })
      .notNull(),
    parentProjectId: uuid("parent_project_id")
      .references(() => projects.id, { onDelete: "cascade" })
      .notNull(),
    onChainChildId: varchar("on_chain_child_id", { length: 66 }).notNull(),
    onChainParentId: varchar("on_chain_parent_id", { length: 66 }).notNull(),
    upstreamBps: integer("upstream_bps").notNull(),
    executeAfter: timestamp("execute_after", { withTimezone: true }).notNull(),
    scheduleTxHash: varchar("schedule_tx_hash", { length: 128 }),
    executeTxHash: varchar("execute_tx_hash", { length: 128 }),
    status: varchar("status", { length: 32 }).default("SCHEDULED").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    lastError: text("last_error"),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("pending_split_attachments_status_execute_after_idx").on(
      table.status,
      table.executeAfter,
    ),
    index("pending_split_attachments_child_idx").on(table.childProjectId),
  ],
);

// ==============================================================================
// Round 3 Remediation Tables (Custodial Obligations Ledger)
// ==============================================================================

// 54. custodial_obligations
export const custodialObligations = pgTable(
  "custodial_obligations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    transferId: uuid("transfer_id")
      .notNull()
      .unique()
      .references(() => cryptoTransfers.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    beneficiaryUserId: uuid("beneficiary_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    rail: transferRailEnum("rail").notNull(),
    asset: transferAssetEnum("asset").notNull(),
    amount: numeric("amount", { precision: 20, scale: 6 }).notNull(),
    status: varchar("status", { length: 24 }).default("ACCRUED").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (table) => [
    index("custodial_obligations_beneficiary_status_idx").on(table.beneficiaryUserId, table.status),
    index("custodial_obligations_project_idx").on(table.projectId),
  ],
);
