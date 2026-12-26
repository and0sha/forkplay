import type {
  AssetKind,
  BountyStatus,
  CheckoutSessionRequest,
  CiStatus,
  ConfirmCryptoTransferRequest,
  CreateBountyRequest,
  CreateCryptoTransferRequest,
  CreateCryptoTransferResponse,
  CreateCurationEntryRequest,
  CreateCurationListRequest,
  CreateDisputeRequest,
  CreateProjectRequest,
  CreateProposalRequest,
  CreateReleaseRequest,
  CreateTierRequest,
  CreatorProfileUpdateRequest,
  CryptoTransferItem,
  CurationStatus,
  DeliveryStatus,
  DiscoveryStatus,
  DisputeStatus,
  DonateRequest,
  ForkPlayManifest,
  ForkType,
  LineageBadge,
  ListingBondStatus,
  MalwareReportRequest,
  NotificationChannel,
  NotificationType,
  PatronAccessStatus,
  PaymentRail,
  ProjectRegistrationSigRequest,
  ProposalStatus,
  ProvenanceVerdict,
  RecipientSearchItem,
  RecommendationResponse,
  RecordInteractionRequest,
  RecordInteractionResponse,
  RegisterForkRequest,
  ResolveDisputeRequest,
  SemanticSearchResponse,
  SimilarProjectsResponse,
  SplitRole,
  SubmissionStatus,
  SubscriptionStatus,
  TasteProfileResponse,
  TelegramWalletChallengeResponse,
  TelegramWalletConnectRequest,
  TelegramWalletConnectResponse,
  TrustTier,
  UnfreezeProjectRequest,
  UnlockConditionType,
  UnlockStatus,
  UpdateMeRequest,
  UpdateNotificationChannelRequest,
  UpdateProjectRequest,
  UserSummary,
  VotingMode,
} from "@forkplay/shared";

// ==============================================================================
// Typed Frontend API Client (uses same-origin /api/... rewritten by next.config.ts)
// ==============================================================================

export class ApiClientError extends Error {
  status: number;
  code: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(path, {
    ...init,
    headers,
    credentials: "include",
    cache: "no-store",
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const errObj =
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      parsed.error &&
      typeof parsed.error === "object"
        ? (parsed.error as { code?: string; message?: string; details?: unknown })
        : null;
    throw new ApiClientError(
      res.status,
      errObj?.code || `HTTP_${res.status}`,
      errObj?.message || `Request failed (${res.status})`,
      errObj?.details,
    );
  }

  return parsed as T;
}

// ==============================================================================
// Domain View Models
// ==============================================================================

export interface RuntimeFeatures {
  devAuthEnabled: boolean;
  webhookSimulatorEnabled: boolean;
  fiatCheckoutEnabled: boolean;
  githubOAuthConfigured: boolean;
  githubTokenConfigured: boolean;
  telegramWalletDemoEnabled: boolean;
  telegramWalletPayConfigured: boolean;
  tributeConfigured?: boolean;
  embeddingProvider: string;
}

export interface ProjectRegistrationSigResponse {
  projectId: `0x${string}`;
  payout: `0x${string}`;
  parentId: `0x${string}`;
  upstreamBps: number;
  minUpstreamBps: number;
  deadline: string;
  nonce: string;
  signature: `0x${string}`;
}

export interface BountyCreationSigResponse {
  bountyId: `0x${string}`;
  creator: `0x${string}`;
  deadline: string;
  nonce: string;
  sigExpiry: string;
  signature: `0x${string}`;
}

export interface CheckoutSessionResponse {
  externalPaymentId: string;
  checkoutUrl: string;
  provider: string;
  status: "PENDING" | "CONFIRMED" | "FAILED";
  fiatCurrency: string;
  fiatAmountMinor: number;
  amountUsdc: string;
}

export interface ProjectListItem {
  id: string;
  creatorId: string;
  slug: string;
  title: string;
  description: string;
  engine: string;
  language: string;
  buildFromScratch: boolean;
  genre: string | null;
  githubOwner: string;
  githubRepo: string;
  defaultBranch: string;
  discoveryStatus: DiscoveryStatus;
  listingBondStatus: ListingBondStatus;
  timeDelayedEnabled: boolean;
  defaultMinUpstreamBps: number;
  discoveryScore: number;
  verifiedPlaytimeSeconds: number;
  retentionD1: number;
  retentionD7: number;
  activePatronsCount: number;
  totalRaisedUsdc: string;
  githubCommits30d: number;
  onChainProjectId: string | null;
  createdAt: string;
  updatedAt: string;
  creator?: UserSummary | null;
  forkEdge?: {
    parentProjectId: string;
    forkType: ForkType;
    verifiedLineage: boolean;
    badge: LineageBadge;
    upstreamBps: number;
  } | null;
  parentEdge?: {
    parentProjectId: string;
    parentSlug?: string;
    parentTitle?: string;
    forkType: ForkType;
    verifiedLineage: boolean;
    badge: LineageBadge;
    upstreamBps: number;
  } | null;
  curationSummary?: {
    totalStakeUsdc: string;
    count: number;
  };
  trustTierSummary?: TrustTier | null;
}

export interface ProjectTier {
  id: string;
  projectId: string;
  name: string;
  description: string;
  priceUsdc: string;
  billingPeriodDays: number;
  voteWeight: number;
  grantsPrivateBranch: boolean;
  grantsGatedBuilds: boolean;
  sortOrder: number;
  isActive: boolean;
}

export interface ReleaseAssetItem {
  id: string;
  projectId: string;
  versionTag: string;
  title: string;
  kind: AssetKind;
  url?: string | null;
  hasUrl?: boolean;
  trustTier: TrustTier;
  sha256: string | null;
  sizeBytes: number | null;
  isGated: boolean;
  unlockConditionType: UnlockConditionType;
  unlockAt: string | null;
  fundingGoalUsdc: string | null;
  unlockStatus: UnlockStatus;
  githubBranch: string | null;
  unlockedAt: string | null;
  createdAt: string;
}

export interface SplitRecipientItem {
  projectId?: string | null;
  recipientProjectId?: string | null;
  recipient?: string;
  recipientAddress?: string;
  recipientSlug?: string;
  recipientTitle?: string;
  recipientName?: string;
  role: SplitRole;
  bps: number;
  depthFromChild: number;
}

export interface FeatureProposalItem {
  id: string;
  projectId: string;
  authorId: string;
  title: string;
  description: string;
  votingMode: VotingMode;
  status: ProposalStatus;
  totalVotesWeight: number;
  createdAt: string;
  hasVoted?: boolean;
}

export interface PatronAccessRequestItem {
  id: string;
  projectId: string;
  patronId: string;
  githubUsername: string;
  status: PatronAccessStatus;
  createdAt: string;
  patron?: UserSummary | null;
}

export interface ProvenanceReportItem {
  id: string;
  candidateProjectId: string;
  matchedProjectId: string;
  jaccardScore: number;
  simhashDistance: number;
  matchedFileCount: number;
  matchedKgramsJson: string[];
  githubLineageMatch: boolean;
  verdict: ProvenanceVerdict;
  createdAt: string;
  candidateProject?: {
    id: string;
    slug: string;
    title: string;
    discoveryStatus: DiscoveryStatus;
  } | null;
  matchedProject?: { id: string; slug: string; title: string } | null;
}

export interface ProjectDetailResponse {
  project: ProjectListItem & { forkplayJson: ForkPlayManifest | null };
  creator: UserSummary | null;
  creatorProfile?: {
    bio: string;
    websiteUrl: string | null;
    githubOrg: string | null;
    payoutAddress: string;
    bannerUrl: string | null;
    tributeUrl?: string | null;
    tributeDonateUrl?: string | null;
  } | null;
  tiers: ProjectTier[];
  releases: ReleaseAssetItem[];
  frozen?: boolean;
  splitConfig?: {
    depth: number;
    totalBps: number;
    splitHash: string;
    recipients?: SplitRecipientItem[];
  } | null;
  splitRecipients?: SplitRecipientItem[];
  parentFork?: {
    edge: {
      forkType: ForkType;
      upstreamBps: number;
      verifiedLineage: boolean;
      badge: LineageBadge;
    };
    project: { id: string; slug: string; title: string } | null;
  } | null;
  childForks?: Array<{
    edge: { forkType: ForkType; upstreamBps: number; badge: LineageBadge };
    project: { id: string; slug: string; title: string; discoveryStatus: DiscoveryStatus };
  }>;
  proposals?: FeatureProposalItem[];
  provenanceReports?: ProvenanceReportItem[];
  patronAccessRequests?: PatronAccessRequestItem[];
  viewerContext?: {
    isCreator: boolean;
    isModerator?: boolean;
    isActivePatron?: boolean;
    hasActiveSubscription?: boolean;
    subscriptionExpiresAt?: string | null;
    activeTierId?: string | null;
    vouchCount?: number;
  };
  openBounties?: BountyListItem[];
  curatorEntries?: Array<{
    id: string;
    listId: string;
    curatorId: string;
    curatorSplitBps: number;
    stakeAmountUsdc: string;
    status: CurationStatus;
    curator?: UserSummary;
    list?: { id: string; slug: string; title: string };
  }>;
}

export interface ForkGraphNode {
  id: string;
  projectId?: string;
  slug: string;
  title: string;
  engine: string;
  language: string;
  discoveryStatus: DiscoveryStatus;
  verifiedPlaytimeSeconds: number;
  activePatronsCount?: number;
  defaultMinUpstreamBps?: number;
  payoutAddress?: string | null;
  depth: number;
  isFocus?: boolean;
  isRoot?: boolean;
  badge?: LineageBadge;
  verifiedLineage?: boolean;
  splits?: SplitRecipientItem[];
  splitSummary?: SplitRecipientItem[];
}

export interface ForkGraphEdge {
  id: string;
  source: string;
  target: string;
  parentSlug?: string;
  childSlug?: string;
  forkType: ForkType;
  upstreamBps: number;
  verifiedLineage: boolean;
  badge: LineageBadge;
}

export interface ForkGraphResponse {
  rootProjectId?: string;
  focusProjectId?: string;
  focusSlug?: string;
  nodes: ForkGraphNode[];
  edges: ForkGraphEdge[];
}

export interface AgentContextResponse {
  project: {
    id?: string;
    slug: string;
    title: string;
    engine: string;
    language: string;
    githubOwner: string;
    githubRepo: string;
    defaultBranch?: string;
    defaultMinUpstreamBps: number;
  };
  forkplayJson: ForkPlayManifest;
  projectManifest?: ForkPlayManifest;
  forkManifestTemplate?: ForkPlayManifest;
  manifestTemplate?: ForkPlayManifest;
  systemPrompt: string;
  cliSnippet: string;
  cliCommand?: string;
  openBounties: Array<{
    id: string;
    githubIssueOwner: string;
    githubIssueRepo: string;
    githubIssueNumber: number;
    title: string;
    totalEscrowedUsdc: string;
    deadline: string;
  }>;
  protocolEndpoints?: Record<string, string>;
}

export interface BountyListItem {
  id: string;
  projectId: string;
  projectSlug?: string;
  projectTitle?: string;
  creatorId: string;
  githubIssueOwner: string;
  githubIssueRepo: string;
  githubIssueNumber: number;
  title: string;
  description: string;
  deadline: string;
  status: BountyStatus;
  totalEscrowedUsdc: string;
  onChainBountyId: string | null;
  winningSubmissionId: string | null;
  payoutTxHash: string | null;
  executableAt?: string | null;
  claimSignatureJson?: Record<string, unknown> | null;
  createdAt: string;
  submissionsCount?: number;
}

export interface BountyContributionItem {
  id: string;
  contributorWallet: string;
  amountUsdc: string;
  txHash: string | null;
  refunded: boolean;
  createdAt: string;
}

export interface BountySubmissionItem {
  id: string;
  bountyId: string;
  prNumber: number;
  prUrl: string;
  prAuthorWallet: string;
  signature: string;
  ciStatus: CiStatus;
  aiAgentAssisted: boolean;
  agentMetadataJson: Record<string, unknown> | null;
  coAuthorsJson: Array<{
    walletAddress: string;
    bps: number;
    githubLogin?: string;
    role?: string;
  }>;
  status: SubmissionStatus;
  createdAt: string;
}

export interface BountyDetailResponse {
  bounty: BountyListItem & {
    project?: { id: string; slug: string; title: string; githubOwner: string; githubRepo: string };
  };
  project?: { id: string; slug: string; title: string; githubOwner: string; githubRepo: string };
  creator?: UserSummary;
  contributions: BountyContributionItem[];
  submissions: BountySubmissionItem[];
}

export interface CurationEntryItem {
  id: string;
  listId: string;
  projectId: string;
  curatorId: string;
  note: string | null;
  stakeAmountUsdc: string;
  onChainStakeId: string | null;
  curatorSplitBps: number;
  status: CurationStatus;
  unbondingEndsAt?: string | null;
  createdAt: string;
  project?: ProjectListItem;
}

export interface CurationListItem {
  id: string;
  curatorId: string;
  slug: string;
  title: string;
  description: string;
  isPublic: boolean;
  createdAt: string;
  curator?: UserSummary;
  entries: CurationEntryItem[];
}

export interface DisputeItem {
  id: string;
  projectId: string;
  reporterId: string;
  provenanceReportId: string | null;
  reason: string;
  evidenceJson: Record<string, unknown>;
  status: DisputeStatus;
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
  project?: ProjectListItem | null;
  provenanceReport?: ProvenanceReportItem | null;
  reporter?: UserSummary | null;
}

export interface NotificationItem {
  id: string;
  userId: string;
  projectId: string | null;
  type: NotificationType;
  title: string;
  body: string;
  payloadJson: Record<string, unknown>;
  channel: NotificationChannel;
  deliveryStatus: DeliveryStatus;
  isRead: boolean;
  createdAt: string;
}

export interface NotificationChannelConfigItem {
  id: string;
  channel: NotificationChannel;
  endpointOrTarget: string;
  enabled: boolean;
  updatedAt: string;
}

export interface PayoutHistoryEntry {
  id: string;
  source: "ONCHAIN_EVENT" | "SPLIT_LEDGER";
  paymentType: string;
  projectSlug?: string;
  projectTitle?: string;
  role?: SplitRole | string;
  recipientAddress: string;
  amountUsdc: string;
  paymentRail: PaymentRail | string;
  txHash: string | null;
  createdAt: string;
}

export interface UserSubscriptionItem {
  id: string;
  projectId: string;
  tierId: string;
  paymentRail: PaymentRail;
  amountUsdc: string;
  status: SubscriptionStatus;
  startedAt: string;
  expiresAt: string;
  txHash: string | null;
  project?: { slug: string; title: string; engine: string };
  tier?: { name: string; priceUsdc: string; grantsPrivateBranch: boolean };
}

export interface CreatorDetailResponse {
  creator: UserSummary;
  user?: UserSummary;
  profile: {
    bio: string;
    websiteUrl: string | null;
    githubOrg: string | null;
    payoutAddress: string;
    bannerUrl: string | null;
    tributeUrl?: string | null;
    tributeDonateUrl?: string | null;
  } | null;
  projects: ProjectListItem[];
  stats: {
    totalProjects: number;
    totalRaisedUsdc: string;
    activePatronsCount: number;
    totalActivePatrons?: number;
    totalVerifiedPlaytimeSeconds: number;
  };
}

export interface SplitPreviewResponse {
  projectSlug?: string;
  amountUsdc: string;
  protocolFeeBaseUnits?: string;
  protocolFeeUsdc?: string;
  protocolFeeEntry?: {
    recipient: string;
    role: string;
    bps: number;
    amountUsdc: string;
  } | null;
  netAmountUsdc: string;
  curatorEntry: {
    recipient: string;
    role: SplitRole;
    bps: number;
    amountUsdc: string;
  } | null;
  entries: Array<{
    recipient: string;
    role: SplitRole;
    bps: number;
    amountUsdc: string;
    projectId?: string;
    projectSlug?: string;
    projectTitle?: string;
  }>;
}

// ==============================================================================
// API Functions
// ==============================================================================

export const api = {
  // Health & Meta
  health: () =>
    requestJson<{
      ok: boolean;
      status: string;
      timestamp: string;
      branding?: { appName: string; tagline: string; domain: string };
      chain?: {
        chainId: number;
        rpcConnected: boolean;
        blockNumber: number | null;
        supportedChainIds?: number[];
        contracts: Record<string, string>;
      };
      database?: { connected: boolean };
      workers?: { mode: string; redisConnected: boolean; running: boolean };
      features?: Partial<RuntimeFeatures>;
    }>("/api/health"),

  // Auth
  me: async (): Promise<UserSummary | null> => {
    try {
      const data = await requestJson<{ user?: UserSummary | null } | UserSummary>("/api/auth/me");
      if (data && typeof data === "object" && "user" in data) {
        return data.user ?? null;
      }
      return (data as UserSummary) ?? null;
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) return null;
      throw err;
    }
  },
  siweNonce: () =>
    requestJson<{ nonce: string; issuedAt: string }>("/api/auth/siwe/nonce", { method: "POST" }),
  siweVerify: (payload: { message: string; signature: string }) =>
    requestJson<{ user: UserSummary; token: string }>("/api/auth/siwe/verify", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  devLogin: (payload: { walletAddress?: string; handle?: string }) =>
    requestJson<{ user: UserSummary; token: string }>("/api/auth/dev-login", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateMe: (payload: UpdateMeRequest) =>
    requestJson<{ user: UserSummary }>("/api/auth/me", {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  logout: () => requestJson<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),

  // Creators
  getCreator: (handleOrId: string) =>
    requestJson<CreatorDetailResponse>(`/api/creators/${encodeURIComponent(handleOrId)}`),
  updateMyCreatorProfile: (payload: CreatorProfileUpdateRequest) =>
    requestJson<{ profile: CreatorDetailResponse["profile"] }>("/api/creators/me", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),

  // Projects & Discovery
  listProjects: async (params?: {
    q?: string;
    engine?: string;
    language?: string;
    genre?: string;
    status?: DiscoveryStatus;
    sort?: "discovery" | "playtime" | "patrons" | "newest";
    curatorSlug?: string;
  }): Promise<ProjectListItem[]> => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set("q", params.q);
    if (params?.engine) sp.set("engine", params.engine);
    if (params?.language) sp.set("language", params.language);
    if (params?.genre) sp.set("genre", params.genre);
    if (params?.status) sp.set("status", params.status);
    if (params?.sort) sp.set("sort", params.sort);
    if (params?.curatorSlug) sp.set("curatorSlug", params.curatorSlug);
    const qs = sp.toString();
    const data = await requestJson<{ projects?: ProjectListItem[] } | ProjectListItem[]>(
      `/api/projects${qs ? `?${qs}` : ""}`,
    );
    return Array.isArray(data) ? data : (data.projects ?? []);
  },

  createProjectRegistrationSig: (payload: ProjectRegistrationSigRequest) =>
    requestJson<ProjectRegistrationSigResponse>("/api/projects/registration-sig", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  createSlugRegistrationSig: (slug: string, payload: Partial<ProjectRegistrationSigRequest> = {}) =>
    requestJson<ProjectRegistrationSigResponse>(
      `/api/projects/${encodeURIComponent(slug)}/registration-sig`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  createProject: (payload: CreateProjectRequest) =>
    requestJson<{ project: ProjectListItem }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  getProject: (slug: string) =>
    requestJson<ProjectDetailResponse>(`/api/projects/${encodeURIComponent(slug)}`),

  updateProject: (slug: string, payload: UpdateProjectRequest) =>
    requestJson<{ project: ProjectListItem }>(`/api/projects/${encodeURIComponent(slug)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  publishProject: (
    slug: string,
    payload: { txHash?: string; files?: Array<{ path: string; content: string }> } = {},
  ) =>
    requestJson<{ project: ProjectListItem; provenanceReport?: ProvenanceReportItem | null }>(
      `/api/projects/${encodeURIComponent(slug)}/publish`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  confirmBond: (slug: string, txHash: string) =>
    requestJson<{ project: ProjectListItem }>(
      `/api/projects/${encodeURIComponent(slug)}/bond-confirm`,
      {
        method: "POST",
        body: JSON.stringify({ txHash }),
      },
    ),

  releaseListingBond: (slug: string, txHash?: string) =>
    requestJson<{ project: ProjectListItem; txHash: string | null }>(
      `/api/projects/${encodeURIComponent(slug)}/bond-release`,
      {
        method: "POST",
        body: JSON.stringify(txHash ? { txHash } : {}),
      },
    ),

  unfreezeProject: (
    slug: string,
    payload: UnfreezeProjectRequest = { targetStatus: "PUBLIC", dismissReports: true },
  ) =>
    requestJson<{ project: ProjectListItem; dismissedReportsCount: number }>(
      `/api/projects/${encodeURIComponent(slug)}/unfreeze`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  vouchProject: (slug: string, comment?: string) =>
    requestJson<{ project: ProjectListItem }>(`/api/projects/${encodeURIComponent(slug)}/vouch`, {
      method: "POST",
      body: JSON.stringify({ comment }),
    }),

  // Tiers, Split Preview, Checkout Session, Subscribe & Donate
  upsertTier: (slug: string, payload: CreateTierRequest) =>
    requestJson<{ tier: ProjectTier }>(`/api/projects/${encodeURIComponent(slug)}/tiers`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  splitPreview: (slug: string, amountUsdc: string, curatorId?: string) => {
    const sp = new URLSearchParams({ amountUsdc });
    if (curatorId) sp.set("curatorId", curatorId);
    return requestJson<SplitPreviewResponse>(
      `/api/projects/${encodeURIComponent(slug)}/split-preview?${sp.toString()}`,
    );
  },

  createCheckoutSession: (slug: string, payload: CheckoutSessionRequest) =>
    requestJson<CheckoutSessionResponse>(
      `/api/projects/${encodeURIComponent(slug)}/checkout-session`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  completeMockCheckout: (externalPaymentId: string) =>
    requestJson<{ externalPaymentId: string; status: string; confirmed: boolean }>(
      "/api/dev/mock-stripe/complete",
      {
        method: "POST",
        body: JSON.stringify({ externalPaymentId }),
      },
    ),

  subscribe: (
    slug: string,
    payload: {
      tierId: string;
      paymentRail: PaymentRail;
      curatorRefId?: string;
      txHash?: string;
      externalPaymentId?: string;
    },
  ) =>
    requestJson<{ subscription: UserSubscriptionItem; unlockedAssets?: ReleaseAssetItem[] }>(
      `/api/projects/${encodeURIComponent(slug)}/subscribe`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  donate: (slug: string, payload: DonateRequest) =>
    requestJson<{ donation: unknown; unlockedAssets?: ReleaseAssetItem[] }>(
      `/api/projects/${encodeURIComponent(slug)}/donate`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  // Releases, Link Safety, Patron Access, Malware Reports
  createRelease: (slug: string, payload: CreateReleaseRequest) =>
    requestJson<{ asset: ReleaseAssetItem; linkSafety?: unknown }>(
      `/api/projects/${encodeURIComponent(slug)}/releases`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  accessRelease: (assetId: string) =>
    requestJson<{
      assetId: string;
      projectSlug: string;
      versionTag: string;
      title: string;
      kind: AssetKind;
      url: string | null;
      sha256: string | null;
      trustTier: TrustTier;
      unlockStatus: UnlockStatus;
      accessToken: string;
    }>(`/api/releases/${encodeURIComponent(assetId)}/access`),

  requestPatronAccess: (slug: string, githubUsername: string) =>
    requestJson<{ accessRequest?: PatronAccessRequestItem; request?: PatronAccessRequestItem }>(
      `/api/projects/${encodeURIComponent(slug)}/patron-access-requests`,
      { method: "POST", body: JSON.stringify({ githubUsername }) },
    ),

  approvePatronAccess: (slug: string, requestId: string) =>
    requestJson<{ accessRequest?: PatronAccessRequestItem; request?: PatronAccessRequestItem }>(
      `/api/projects/${encodeURIComponent(slug)}/patron-access-requests/${encodeURIComponent(requestId)}/approve`,
      { method: "POST" },
    ),

  revokePatronAccess: (slug: string, requestId: string) =>
    requestJson<{ accessRequest?: PatronAccessRequestItem; request?: PatronAccessRequestItem }>(
      `/api/projects/${encodeURIComponent(slug)}/patron-access-requests/${encodeURIComponent(requestId)}/revoke`,
      { method: "POST" },
    ),

  reportMalware: (slug: string, payload: MalwareReportRequest) =>
    requestJson<{ report: unknown; frozen: boolean }>(
      `/api/projects/${encodeURIComponent(slug)}/malware-reports`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  // Forks, DAG, Agent Context & License
  getForkGraph: (slug: string) =>
    requestJson<ForkGraphResponse>(`/api/projects/${encodeURIComponent(slug)}/fork-graph`),

  getAgentContext: (slug: string) =>
    requestJson<AgentContextResponse>(`/api/projects/${encodeURIComponent(slug)}/agent-context`),

  getLicenseText: async (slug: string): Promise<string> => {
    const res = await fetch(`/api/projects/${encodeURIComponent(slug)}/license`, {
      credentials: "include",
      cache: "no-store",
    });
    if (!res.ok) throw new ApiClientError(res.status, "LICENSE_ERROR", "Failed to load license");
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const json = (await res.json()) as { markdown?: string; license?: string };
      return json.markdown || json.license || JSON.stringify(json, null, 2);
    }
    return res.text();
  },

  registerFork: (parentSlug: string, payload: RegisterForkRequest) =>
    requestJson<{ project: ProjectListItem; forkEdge: unknown }>(
      `/api/projects/${encodeURIComponent(parentSlug)}/forks`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  // Time-Delayed Open Source & Feature Proposals
  listProposals: async (
    slug: string,
  ): Promise<{
    proposals: FeatureProposalItem[];
    votedProposalIds: string[];
  }> => {
    const data = await requestJson<{
      proposals?: FeatureProposalItem[];
      votedProposalIds?: string[];
    }>(`/api/projects/${encodeURIComponent(slug)}/proposals`);
    return {
      proposals: data.proposals ?? [],
      votedProposalIds: data.votedProposalIds ?? [],
    };
  },

  createProposal: (slug: string, payload: CreateProposalRequest) =>
    requestJson<{ proposal: FeatureProposalItem }>(
      `/api/projects/${encodeURIComponent(slug)}/proposals`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  voteProposal: (proposalId: string, support = true) =>
    requestJson<{ proposal: FeatureProposalItem }>(
      `/api/proposals/${encodeURIComponent(proposalId)}/vote`,
      { method: "POST", body: JSON.stringify({ support }) },
    ),

  triggerUnlockCheck: (slug: string) =>
    requestJson<{
      projectSlug: string;
      unlockedCount: number;
      unlocked: ReleaseAssetItem[];
    }>(`/api/projects/${encodeURIComponent(slug)}/unlock-check`, { method: "POST" }),

  // Bounties
  listBounties: async (params?: {
    projectSlug?: string;
    status?: BountyStatus;
  }): Promise<BountyListItem[]> => {
    const sp = new URLSearchParams();
    if (params?.projectSlug) sp.set("projectSlug", params.projectSlug);
    if (params?.status) sp.set("status", params.status);
    const qs = sp.toString();
    const data = await requestJson<{ bounties?: BountyListItem[] } | BountyListItem[]>(
      `/api/bounties${qs ? `?${qs}` : ""}`,
    );
    return Array.isArray(data) ? data : (data.bounties ?? []);
  },

  createBounty: (payload: CreateBountyRequest) =>
    requestJson<{
      bounty: BountyListItem;
      bountyCreationSig?: BountyCreationSigResponse | null;
    }>("/api/bounties", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  createBountyCreationSig: (bountyId: string) =>
    requestJson<{ bountyCreationSig: BountyCreationSigResponse }>(
      `/api/bounties/${encodeURIComponent(bountyId)}/creation-sig`,
      { method: "POST" },
    ),

  getBounty: (id: string) =>
    requestJson<BountyDetailResponse>(`/api/bounties/${encodeURIComponent(id)}`),

  contributeBounty: (id: string, payload: { amountUsdc: string; txHash: string }) =>
    requestJson<{ contribution: BountyContributionItem; bounty: BountyListItem }>(
      `/api/bounties/${encodeURIComponent(id)}/contribute`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  submitBountyPr: (
    id: string,
    payload: {
      prNumber: number;
      prUrl: string;
      prAuthorWallet: string;
      signature: string;
      aiAgentAssisted: boolean;
      agentMetadataJson?: Record<string, unknown>;
      coAuthorsJson?: Array<{
        walletAddress: string;
        bps: number;
        githubLogin?: string;
        role?: string;
      }>;
    },
  ) =>
    requestJson<{ submission: BountySubmissionItem }>(
      `/api/bounties/${encodeURIComponent(id)}/submissions`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  cancelBounty: (id: string) =>
    requestJson<{ bounty: BountyListItem }>(`/api/bounties/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
    }),

  refundBounty: (id: string, txHash: string) =>
    requestJson<{ ok: boolean }>(`/api/bounties/${encodeURIComponent(id)}/refund`, {
      method: "POST",
      body: JSON.stringify({ txHash }),
    }),

  simulateGithubWebhook: (payload: {
    eventType: "fork" | "pr_opened" | "pr_merged";
    owner: string;
    repo: string;
    prNumber?: number;
    issueNumber?: number;
    forkOwner?: string;
    forkRepo?: string;
    senderLogin?: string;
  }) =>
    requestJson<{
      simulated: boolean;
      eventName: string;
      result?: unknown;
    }>("/api/webhooks/github/simulate", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  // Telemetry
  startPlaytimeSession: (projectSlug: string, clientVersion = "web-demo-1.0") =>
    requestJson<{ sessionToken: string; heartbeatIntervalSeconds: number }>(
      "/api/telemetry/sessions/start",
      { method: "POST", body: JSON.stringify({ projectSlug, clientVersion }) },
    ),

  heartbeatPlaytime: (sessionToken: string) =>
    requestJson<{
      durationSeconds: number;
      verified: boolean;
      sybilScore: number;
      projectVerifiedPlaytimeSeconds: number;
      discoveryScore: number;
    }>("/api/telemetry/sessions/heartbeat", {
      method: "POST",
      body: JSON.stringify({ sessionToken }),
    }),

  // Curations
  listCurations: async (): Promise<CurationListItem[]> => {
    const data = await requestJson<
      { curations?: CurationListItem[]; lists?: CurationListItem[] } | CurationListItem[]
    >("/api/curations");
    if (Array.isArray(data)) return data;
    return data.curations ?? data.lists ?? [];
  },

  createCurationList: (payload: CreateCurationListRequest) =>
    requestJson<{ curationList: CurationListItem }>("/api/curations", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  createCurationEntry: (listId: string, payload: CreateCurationEntryRequest) =>
    requestJson<{ entry: CurationEntryItem }>(
      `/api/curations/${encodeURIComponent(listId)}/entries`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  unstakeCurationEntry: (
    entryId: string,
    payload: { txHash?: string; stage?: "REQUEST" | "COMPLETE" } = {},
  ) =>
    requestJson<{ entry: CurationEntryItem }>(
      `/api/curations/entries/${encodeURIComponent(entryId)}/unstake`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  deleteCurationEntry: (entryId: string, txHash?: string) =>
    requestJson<{ entry: CurationEntryItem }>(
      `/api/curations/entries/${encodeURIComponent(entryId)}${txHash ? `?txHash=${encodeURIComponent(txHash)}` : ""}`,
      {
        method: "DELETE",
      },
    ),

  // Provenance & Disputes
  scanProvenance: (
    candidateProjectSlug: string,
    files?: Array<{ path: string; content: string }>,
  ) =>
    requestJson<{
      candidateProjectId?: string;
      candidateSlug?: string;
      hasUpstreamSplit?: boolean;
      isSuspectedParasite?: boolean;
      suspectedParasite?: boolean;
      reports: ProvenanceReportItem[];
    }>("/api/provenance/scan", {
      method: "POST",
      body: JSON.stringify({ candidateProjectSlug, files }),
    }),

  listDisputes: async (): Promise<{
    disputes: DisputeItem[];
    provenanceReports?: ProvenanceReportItem[];
  }> => {
    const data = await requestJson<
      { disputes?: DisputeItem[]; provenanceReports?: ProvenanceReportItem[] } | DisputeItem[]
    >("/api/disputes");
    if (Array.isArray(data)) return { disputes: data };
    return {
      disputes: data.disputes ?? [],
      provenanceReports: data.provenanceReports,
    };
  },

  createDispute: (payload: CreateDisputeRequest) =>
    requestJson<{ dispute: DisputeItem }>("/api/disputes", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  resolveDispute: (disputeId: string, payload: ResolveDisputeRequest) =>
    requestJson<{ dispute: DisputeItem }>(
      `/api/disputes/${encodeURIComponent(disputeId)}/resolve`,
      { method: "POST", body: JSON.stringify(payload) },
    ),

  // Notifications
  listNotifications: async (): Promise<{
    notifications: NotificationItem[];
    unreadCount: number;
    channelConfigs: NotificationChannelConfigItem[];
  }> => {
    const data = await requestJson<{
      notifications?: NotificationItem[];
      unreadCount?: number;
      channels?: NotificationChannelConfigItem[];
      channelConfigs?: NotificationChannelConfigItem[];
    }>("/api/notifications");
    const notifications = data.notifications ?? [];
    const unreadCount = data.unreadCount ?? notifications.filter((n) => !n.isRead).length;
    return {
      notifications,
      unreadCount,
      channelConfigs: data.channels ?? data.channelConfigs ?? [],
    };
  },

  markNotificationRead: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/notifications/${encodeURIComponent(id)}/read`, {
      method: "POST",
    }),

  updateNotificationChannel: (payload: UpdateNotificationChannelRequest) =>
    requestJson<{ channel: NotificationChannelConfigItem }>("/api/notifications/channels", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),

  // Subscriptions & Payouts
  mySubscriptions: async (): Promise<UserSubscriptionItem[]> => {
    const data = await requestJson<
      { subscriptions?: UserSubscriptionItem[] } | UserSubscriptionItem[]
    >("/api/users/me/subscriptions");
    return Array.isArray(data) ? data : (data.subscriptions ?? []);
  },

  payoutHistory: async (wallet?: string): Promise<PayoutHistoryEntry[]> => {
    const qs = wallet ? `?wallet=${encodeURIComponent(wallet)}` : "";
    const data = await requestJson<
      | {
          entries?: PayoutHistoryEntry[];
          ledgerEntries?: Array<{
            id: string;
            paymentType: string;
            projectSlug?: string;
            projectTitle?: string;
            role?: string;
            recipientAddress: string;
            amountUsdc: string;
            paymentRail: string;
            txHash: string | null;
            createdAt: string;
          }>;
          onChainEvents?: Array<{
            id: string;
            eventName: string;
            txHash: string;
            processedAt: string;
            payloadJson: Record<string, unknown>;
          }>;
        }
      | PayoutHistoryEntry[]
    >(`/api/payouts/history${qs}`);

    if (Array.isArray(data)) return data;
    if (data.entries) return data.entries;

    const ledger: PayoutHistoryEntry[] = (data.ledgerEntries ?? []).map((e) => ({
      id: e.id,
      source: "SPLIT_LEDGER",
      paymentType: e.paymentType,
      projectSlug: e.projectSlug,
      projectTitle: e.projectTitle,
      role: e.role,
      recipientAddress: e.recipientAddress,
      amountUsdc: e.amountUsdc,
      paymentRail: e.paymentRail,
      txHash: e.txHash,
      createdAt: e.createdAt,
    }));

    const events: PayoutHistoryEntry[] = (data.onChainEvents ?? []).map((evt) => ({
      id: `evt_${evt.id}`,
      source: "ONCHAIN_EVENT",
      paymentType: evt.eventName,
      recipientAddress: wallet ?? "",
      amountUsdc:
        typeof evt.payloadJson?.amount === "string"
          ? (Number(BigInt(evt.payloadJson.amount)) / 1_000_000).toFixed(6)
          : "0",
      paymentRail: "USDC_ONCHAIN",
      txHash: evt.txHash,
      createdAt: evt.processedAt,
    }));

    return [...ledger, ...events];
  },

  // Telegram Wallet (@wallet) & P2P Crypto Transfers
  tonChallenge: () =>
    requestJson<TelegramWalletChallengeResponse>("/api/telegram/wallet/challenge", {
      method: "POST",
      body: JSON.stringify({}),
    }),

  connectTelegramWallet: (payload: TelegramWalletConnectRequest) =>
    requestJson<TelegramWalletConnectResponse>("/api/telegram/wallet/connect", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  disconnectTelegramWallet: () =>
    requestJson<{ user: UserSummary }>("/api/telegram/wallet/disconnect", {
      method: "DELETE",
    }),

  searchTransferRecipients: async (q = "", limit = 10): Promise<RecipientSearchItem[]> => {
    const sp = new URLSearchParams();
    if (q.trim()) sp.set("q", q.trim());
    sp.set("limit", String(limit));
    const data = await requestJson<{ recipients: RecipientSearchItem[] }>(
      `/api/transfers/recipients?${sp.toString()}`,
    );
    return data.recipients ?? [];
  },

  createTransfer: (payload: CreateCryptoTransferRequest) =>
    requestJson<CreateCryptoTransferResponse>("/api/transfers", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  confirmTransfer: (id: string, payload: ConfirmCryptoTransferRequest = {}) =>
    requestJson<{ transfer: CryptoTransferItem }>(
      `/api/transfers/${encodeURIComponent(id)}/confirm`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  listTransfers: async (params?: {
    direction?: "all" | "sent" | "received";
    limit?: number;
  }): Promise<CryptoTransferItem[]> => {
    const sp = new URLSearchParams();
    if (params?.direction) sp.set("direction", params.direction);
    if (params?.limit) sp.set("limit", String(params.limit));
    const qs = sp.toString();
    const data = await requestJson<{ transfers: CryptoTransferItem[] }>(
      `/api/transfers${qs ? `?${qs}` : ""}`,
    );
    return data.transfers ?? [];
  },

  // Interactions, Recommendations & Abstract Similarity Search
  recordInteraction: (payload: RecordInteractionRequest) =>
    requestJson<RecordInteractionResponse>("/api/interactions", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  getRecommendations: (params?: {
    limit?: number;
    mood?: string;
    seedSlug?: string;
    diversity?: number;
    context?: "home" | "play_next" | "similar";
  }) => {
    const sp = new URLSearchParams();
    if (params?.limit !== undefined) sp.set("limit", String(params.limit));
    if (params?.mood?.trim()) sp.set("mood", params.mood.trim());
    if (params?.seedSlug?.trim()) sp.set("seedSlug", params.seedSlug.trim());
    if (params?.diversity !== undefined) sp.set("diversity", String(params.diversity));
    if (params?.context) sp.set("context", params.context);
    const qs = sp.toString();
    return requestJson<RecommendationResponse>(`/api/recommendations${qs ? `?${qs}` : ""}`);
  },

  getTasteProfile: () => requestJson<TasteProfileResponse>("/api/users/me/taste-profile"),

  semanticSearch: (params: {
    q: string;
    limit?: number;
    engine?: string;
    language?: string;
    genre?: string;
  }) => {
    const sp = new URLSearchParams({ q: params.q });
    if (params.limit !== undefined) sp.set("limit", String(params.limit));
    if (params.engine?.trim()) sp.set("engine", params.engine.trim());
    if (params.language?.trim()) sp.set("language", params.language.trim());
    if (params.genre?.trim()) sp.set("genre", params.genre.trim());
    return requestJson<SemanticSearchResponse>(`/api/search/semantic?${sp.toString()}`);
  },

  getSimilarProjects: (slug: string, limit = 6) =>
    requestJson<SimilarProjectsResponse>(
      `/api/projects/${encodeURIComponent(slug)}/similar?limit=${encodeURIComponent(String(limit))}`,
    ),
};
