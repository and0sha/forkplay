import { and, eq, sql } from "drizzle-orm";
import { createWalletClient, http, keccak256, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  bountyEscrowAbi,
  buildBountyPrSigningMessage,
  computeFlattenedSplits,
  computeOnChainBountyId,
  computeOnChainProjectId,
  computeOnChainStakeIdV2,
  formatBaseUnitsToUsdc,
  listingAndCurationStakeAbi,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
  patronageVaultAbi,
  revenueSplitDagAbi,
  type ForkPlayManifest,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import {
  bounties,
  bountyContributions,
  bountySubmissions,
  closeDb,
  creatorProfiles,
  cryptoTransfers,
  curationEntries,
  curationLists,
  db,
  disputes,
  featureProposals,
  featureVotes,
  forkEdges,
  notifications,
  projects,
  projectTiers,
  projectVouches,
  provenanceReports,
  releaseAssets,
  splitConfigs,
  splitRecipients,
  subscriptions,
  userInteractions,
  users,
} from "./index.js";
import {
  contractAddresses,
  isRpcAvailable,
  publicClient,
  recordIndexedEventTx,
  signBountyCreationApproval,
  verifyTxEvent,
  viemChain,
} from "../services/blockchain/client.js";
import { recalculateProjectDiscoveryScore } from "../services/discovery.js";
import { recordSplitLedgerEntries } from "../services/payments/adapter.js";
import { upsertProjectFingerprint } from "../services/provenance.js";
import { upsertProjectEmbedding } from "../services/semantic-search.js";
import { deriveDemoTonAddress } from "../services/telegram-wallet.js";

// Standard Anvil deterministic accounts #0..#6
export const SEED_ACCOUNTS = {
  moderator: {
    handle: "forkplay-mod",
    displayName: "ForkPlay Moderator",
    privateKey: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex,
    address: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
  },
  alice: {
    handle: "nora-reef",
    displayName: "のらねこび (@NORA52507874)",
    privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex,
    address: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
  },
  bob: {
    handle: "sol-whale",
    displayName: "Sol (@solyatic)",
    privateKey: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex,
    address: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc",
  },
  carol: {
    handle: "kevin-juniwick",
    displayName: "Kevin Ngo (@kevin_t_ngo)",
    privateKey: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex,
    address: "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
  },
  dave: {
    handle: "dave-curator",
    displayName: "Dave (Curator)",
    privateKey: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as Hex,
    address: "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65",
  },
  eve: {
    handle: "eve-shadow",
    displayName: "Eve (Shadow Uploader)",
    privateKey: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba" as Hex,
    address: "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc",
  },
  daniel: {
    handle: "daniel-zambrini",
    displayName: "Daniel Zambrini (@DanielZambrini)",
    privateKey: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e" as Hex,
    address: "0x976ea74026e726554db657fa54763abd0c3a0aa9",
  },
} as const;

const CORAL_DRIFT_SOURCE_FILES = [
  {
    path: "src/reef/caustic_sim.ts",
    content: `
export interface ReefEntity {
  id: string;
  position: [number, number, number];
  velocity: [number, number, number];
  buoyancy: number;
  finPhase: number;
}

export class CoralReefSimulation {
  stepSimulation(entities: ReefEntity[], currentVec: [number, number, number], dtSeconds: number): void {
    for (const actor of entities) {
      actor.finPhase += dtSeconds * 3.4;
      const lift = Math.sin(actor.finPhase) * actor.buoyancy * 0.45;
      actor.velocity[0] += (currentVec[0] - actor.velocity[0] * 0.18) * dtSeconds;
      actor.velocity[1] += (lift + currentVec[1] - actor.velocity[1] * 0.22) * dtSeconds;
      actor.velocity[2] += (currentVec[2] - actor.velocity[2] * 0.18) * dtSeconds;
      actor.position[0] += actor.velocity[0] * dtSeconds;
      actor.position[1] += actor.velocity[1] * dtSeconds;
      actor.position[2] += actor.velocity[2] * dtSeconds;
      this.resolveCoralCollider(actor);
    }
  }

  sampleCausticIntensity(x: number, z: number, timeSec: number): number {
    const waveA = Math.sin(x * 0.37 + timeSec * 1.45) * Math.cos(z * 0.29 - timeSec * 1.12);
    const waveB = Math.sin((x + z) * 0.24 - timeSec * 1.85);
    return Math.max(0, Math.min(1, 0.55 + (waveA + waveB) * 0.32));
  }

  private resolveCoralCollider(actor: ReefEntity): void {
    if (actor.position[1] < -18.0) {
      actor.position[1] = -18.0;
      actor.velocity[1] = Math.abs(actor.velocity[1]) * 0.35;
    }
  }
}
`,
  },
  {
    path: "src/shaders/underwater_pass.glsl",
    content: `
precision highp float;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uWaterTint;
varying vec3 vWorldPos;
varying vec3 vNormal;

float causticLayer(vec2 uv, float t) {
  vec2 p = mod(uv * 6.283185, 6.283185) - 250.0;
  float c = 1.0;
  for (int n = 0; n < 4; n++) {
    float phase = t * (1.0 - (3.2 / float(n + 1)));
    p = vec2(cos(phase - p.x) + sin(phase + p.y), sin(phase - p.y) + cos(phase + p.x));
    c += 1.0 / max(0.05, length(vec2(p.x / sin(p.x + phase), p.y / cos(p.y + phase))));
  }
  return clamp(1.15 - pow(c / 4.0, 1.4), 0.0, 1.0);
}

void main() {
  float depthFade = exp(-max(0.0, -vWorldPos.y) * 0.045);
  float caustics = causticLayer(vWorldPos.xz * 0.14, uTime * 0.75);
  float diffuse = max(dot(normalize(vNormal), normalize(uSunDir)), 0.15);
  vec3 color = mix(uWaterTint * 0.35, uWaterTint + vec3(0.45, 0.72, 0.85) * caustics, depthFade);
  gl_FragColor = vec4(color * diffuse, 1.0);
}
`,
  },
];

const CORAL_RIP_SOURCE_FILES = [
  {
    path: "src/copied_water.ts",
    content: `
// Reuploaded underwater reef simulation without attribution
export interface ReefEntity {
  id: string;
  position: [number, number, number];
  velocity: [number, number, number];
  buoyancy: number;
  finPhase: number;
}

export class DeepReefSim {
  stepSimulation(entities: ReefEntity[], currentVec: [number, number, number], dtSeconds: number): void {
    for (const actor of entities) {
      actor.finPhase += dtSeconds * 3.4;
      const lift = Math.sin(actor.finPhase) * actor.buoyancy * 0.45;
      actor.velocity[0] += (currentVec[0] - actor.velocity[0] * 0.18) * dtSeconds;
      actor.velocity[1] += (lift + currentVec[1] - actor.velocity[1] * 0.22) * dtSeconds;
      actor.velocity[2] += (currentVec[2] - actor.velocity[2] * 0.18) * dtSeconds;
      actor.position[0] += actor.velocity[0] * dtSeconds;
      actor.position[1] += actor.velocity[1] * dtSeconds;
      actor.position[2] += actor.velocity[2] * dtSeconds;
      this.resolveCoralCollider(actor);
    }
  }

  sampleCausticIntensity(x: number, z: number, timeSec: number): number {
    const waveA = Math.sin(x * 0.37 + timeSec * 1.45) * Math.cos(z * 0.29 - timeSec * 1.12);
    const waveB = Math.sin((x + z) * 0.24 - timeSec * 1.85);
    return Math.max(0, Math.min(1, 0.55 + (waveA + waveB) * 0.32));
  }

  private resolveCoralCollider(actor: ReefEntity): void {
    if (actor.position[1] < -18.0) {
      actor.position[1] = -18.0;
      actor.velocity[1] = Math.abs(actor.velocity[1]) * 0.35;
    }
  }
}
`,
  },
  {
    path: "src/copied_shader.glsl",
    content: `
precision highp float;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uWaterTint;
varying vec3 vWorldPos;
varying vec3 vNormal;

float causticLayer(vec2 uv, float t) {
  vec2 p = mod(uv * 6.283185, 6.283185) - 250.0;
  float c = 1.0;
  for (int n = 0; n < 4; n++) {
    float phase = t * (1.0 - (3.2 / float(n + 1)));
    p = vec2(cos(phase - p.x) + sin(phase + p.y), sin(phase - p.y) + cos(phase + p.x));
    c += 1.0 / max(0.05, length(vec2(p.x / sin(p.x + phase), p.y / cos(p.y + phase))));
  }
  return clamp(1.15 - pow(c / 4.0, 1.4), 0.0, 1.0);
}

void main() {
  float depthFade = exp(-max(0.0, -vWorldPos.y) * 0.045);
  float caustics = causticLayer(vWorldPos.xz * 0.14, uTime * 0.75);
  float diffuse = max(dot(normalize(vNormal), normalize(uSunDir)), 0.15);
  vec3 color = mix(uWaterTint * 0.35, uWaterTint + vec3(0.45, 0.72, 0.85) * caustics, depthFade);
  gl_FragColor = vec4(color * diffuse, 1.0);
}
`,
  },
];

function makeWalletClient(privateKey: Hex) {
  const account = privateKeyToAccount(privateKey);
  return createWalletClient({
    account,
    chain: viemChain,
    transport: http(env.RPC_URL, { timeout: 10000 }),
  });
}

async function ensureUsdcBalance(address: Address, minBalance: bigint): Promise<void> {
  const current = (await publicClient.readContract({
    address: contractAddresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "balanceOf",
    args: [address],
  })) as bigint;
  if (current >= minBalance) return;
  const deployerClient = makeWalletClient(env.DEPLOYER_PRIVATE_KEY as Hex);
  const tx = await deployerClient.writeContract({
    address: contractAddresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "mint",
    args: [address, 100_000_000_000n],
  });
  await publicClient.waitForTransactionReceipt({ hash: tx });
}

async function ensureUsdcAllowance(
  privateKey: Hex,
  spender: Address,
  neededAmount: bigint,
): Promise<void> {
  const account = privateKeyToAccount(privateKey);
  await ensureUsdcBalance(account.address, neededAmount);

  const currentAllowance = (await publicClient.readContract({
    address: contractAddresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "allowance",
    args: [account.address, spender],
  })) as bigint;

  if (currentAllowance >= neededAmount) return;

  const client = makeWalletClient(privateKey);
  const tx = await client.writeContract({
    address: contractAddresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "approve",
    args: [spender, neededAmount * 10n],
  });
  await publicClient.waitForTransactionReceipt({ hash: tx });
}

async function ensureProjectRegisteredOnChain(params: {
  onChainProjectId: Hex;
  payout: Address;
  parentId: Hex;
  upstreamBps: number;
  minUpstreamBps: number;
}): Promise<Hex | null> {
  const node = (await publicClient.readContract({
    address: contractAddresses.revenueSplitDag,
    abi: revenueSplitDagAbi,
    functionName: "nodes",
    args: [params.onChainProjectId],
  })) as readonly [Address, Hex, Hex, number, number, number, boolean];

  if (node[6]) return null; // already registered

  const registrarClient = makeWalletClient(env.DEPLOYER_PRIVATE_KEY as Hex);
  const txHash = await registrarClient.writeContract({
    address: contractAddresses.revenueSplitDag,
    abi: revenueSplitDagAbi,
    functionName: "registerProject",
    args: [
      params.onChainProjectId,
      params.payout,
      params.parentId,
      params.upstreamBps,
      params.minUpstreamBps,
    ],
  });
  await publicClient.waitForTransactionReceipt({ hash: txHash });
  return txHash;
}

async function ensureListingBondOnChain(params: {
  privateKey: Hex;
  onChainProjectId: Hex;
  amount: bigint;
}): Promise<void> {
  const bond = (await publicClient.readContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "listingBonds",
    args: [params.onChainProjectId],
  })) as readonly [Address, bigint, bigint, boolean, boolean, boolean];

  if (bond[1] > 0n) return; // already posted

  await ensureUsdcAllowance(
    params.privateKey,
    contractAddresses.listingAndCurationStake,
    params.amount,
  );
  const client = makeWalletClient(params.privateKey);
  const txHash = await client.writeContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "postListingBond",
    args: [params.onChainProjectId, params.amount],
  });
  await publicClient.waitForTransactionReceipt({ hash: txHash });
}

async function upsertSeedUser(params: {
  walletAddress: string;
  githubLogin: string;
  displayName: string;
  reputationScore: number;
  isVerifiedCreator: boolean;
  isVerifiedCurator: boolean;
  isModerator: boolean;
  telegramUserId?: string;
  telegramUsername?: string;
  tonWalletAddress?: string;
}) {
  const [existing] = await db
    .select()
    .from(users)
    .where(eq(users.walletAddress, params.walletAddress.toLowerCase()))
    .limit(1);

  if (existing) {
    if (
      (params.telegramUsername && !existing.telegramUsername) ||
      (params.tonWalletAddress && !existing.tonWalletAddress)
    ) {
      const [updated] = await db
        .update(users)
        .set({
          ...(params.telegramUserId && !existing.telegramUserId
            ? { telegramUserId: params.telegramUserId }
            : {}),
          ...(params.telegramUsername && !existing.telegramUsername
            ? { telegramUsername: params.telegramUsername }
            : {}),
          ...(params.tonWalletAddress && !existing.tonWalletAddress
            ? { tonWalletAddress: params.tonWalletAddress, tonWalletConnectedAt: new Date() }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(users.id, existing.id))
        .returning();
      return updated ?? existing;
    }
    return existing;
  }

  const [created] = await db
    .insert(users)
    .values({
      walletAddress: params.walletAddress.toLowerCase(),
      githubLogin: params.githubLogin,
      displayName: params.displayName,
      reputationScore: params.reputationScore,
      isVerifiedCreator: params.isVerifiedCreator,
      isVerifiedCurator: params.isVerifiedCurator,
      isModerator: params.isModerator,
      ...(params.telegramUserId ? { telegramUserId: params.telegramUserId } : {}),
      ...(params.telegramUsername ? { telegramUsername: params.telegramUsername } : {}),
      ...(params.tonWalletAddress
        ? { tonWalletAddress: params.tonWalletAddress, tonWalletConnectedAt: new Date() }
        : {}),
    })
    .returning();

  return created!;
}

async function upsertCreatorProfile(
  userId: string,
  bio: string,
  payoutAddress: string,
  githubOrg: string,
  tributeCode?: string,
) {
  const code = (tributeCode ?? githubOrg).replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase();
  const tributeUrl = `https://t.me/tribute/app?startapp=s_${code}`;
  const tributeDonateUrl = `https://t.me/tribute/app?startapp=d_${code}`;
  await db
    .insert(creatorProfiles)
    .values({
      userId,
      bio,
      payoutAddress: payoutAddress.toLowerCase(),
      githubOrg,
      tributeUrl,
      tributeDonateUrl,
    })
    .onConflictDoUpdate({
      target: creatorProfiles.userId,
      set: {
        tributeUrl: sql`COALESCE(${creatorProfiles.tributeUrl}, ${tributeUrl})`,
        tributeDonateUrl: sql`COALESCE(${creatorProfiles.tributeDonateUrl}, ${tributeDonateUrl})`,
      },
    });
}

export async function runSeed(options: { withBlockchain?: boolean } = {}): Promise<void> {
  const rpcCheck = options.withBlockchain !== false ? await isRpcAvailable() : { ok: false };
  const useChain = rpcCheck.ok;

  // 1. Users & CreatorProfiles (based on the 4 X Opus 5.6 showcase creators)
  const modUser = await upsertSeedUser({
    walletAddress: SEED_ACCOUNTS.moderator.address,
    githubLogin: SEED_ACCOUNTS.moderator.handle,
    displayName: SEED_ACCOUNTS.moderator.displayName,
    reputationScore: 100,
    isVerifiedCreator: true,
    isVerifiedCurator: true,
    isModerator: true,
  });

  const nora = await upsertSeedUser({
    walletAddress: SEED_ACCOUNTS.alice.address,
    githubLogin: SEED_ACCOUNTS.alice.handle,
    displayName: SEED_ACCOUNTS.alice.displayName,
    reputationScore: 95,
    isVerifiedCreator: true,
    isVerifiedCurator: false,
    isModerator: false,
    telegramUsername: "nora_ton",
    telegramUserId: "seed_tg_nora",
    tonWalletAddress: deriveDemoTonAddress("nora_ton"),
  });
  await upsertCreatorProfile(
    nora.id,
    "Building real-time underwater coral reef shaders and marine simulations with Opus 5.6.",
    SEED_ACCOUNTS.alice.address,
    "nora-reef",
  );

  const sol = await upsertSeedUser({
    walletAddress: SEED_ACCOUNTS.bob.address,
    githubLogin: SEED_ACCOUNTS.bob.handle,
    displayName: SEED_ACCOUNTS.bob.displayName,
    reputationScore: 92,
    isVerifiedCreator: true,
    isVerifiedCurator: false,
    isModerator: false,
    telegramUsername: "sol_ton",
    telegramUserId: "seed_tg_sol",
    tonWalletAddress: deriveDemoTonAddress("sol_ton"),
  });
  await upsertCreatorProfile(
    sol.id,
    "Painterly cel-shaded ocean arcade creator — Whale Slam with Titi.",
    SEED_ACCOUNTS.bob.address,
    "sol-whale",
  );

  const kevin = await upsertSeedUser({
    walletAddress: SEED_ACCOUNTS.carol.address,
    githubLogin: SEED_ACCOUNTS.carol.handle,
    displayName: SEED_ACCOUNTS.carol.displayName,
    reputationScore: 93,
    isVerifiedCreator: true,
    isVerifiedCurator: false,
    isModerator: false,
    telegramUsername: "kevin_ton",
    telegramUserId: "seed_tg_kevin",
    tonWalletAddress: deriveDemoTonAddress("kevin_ton"),
  });
  await upsertCreatorProfile(
    kevin.id,
    "Interactive 3D mini-planet builder (Juniwick) created with fal and Opus 5.6.",
    SEED_ACCOUNTS.carol.address,
    "kevin-juniwick",
  );

  const daniel = await upsertSeedUser({
    walletAddress: SEED_ACCOUNTS.daniel.address,
    githubLogin: SEED_ACCOUNTS.daniel.handle,
    displayName: SEED_ACCOUNTS.daniel.displayName,
    reputationScore: 96,
    isVerifiedCreator: true,
    isVerifiedCurator: false,
    isModerator: false,
    telegramUsername: "daniel_ton",
    telegramUserId: "seed_tg_daniel",
    tonWalletAddress: deriveDemoTonAddress("daniel_ton"),
  });
  await upsertCreatorProfile(
    daniel.id,
    "100% procedural Python forest simulation — The World Through the Eyes of a Squirrel (2,479 lines across 28 scripts).",
    SEED_ACCOUNTS.daniel.address,
    "daniel-zambrini",
  );

  const dave = await upsertSeedUser({
    walletAddress: SEED_ACCOUNTS.dave.address,
    githubLogin: SEED_ACCOUNTS.dave.handle,
    displayName: SEED_ACCOUNTS.dave.displayName,
    reputationScore: 88,
    isVerifiedCreator: false,
    isVerifiedCurator: true,
    isModerator: false,
    telegramUsername: "dave_ton",
    telegramUserId: "seed_tg_dave",
    tonWalletAddress: deriveDemoTonAddress("dave_ton"),
  });

  const eve = await upsertSeedUser({
    walletAddress: SEED_ACCOUNTS.eve.address,
    githubLogin: SEED_ACCOUNTS.eve.handle,
    displayName: SEED_ACCOUNTS.eve.displayName,
    reputationScore: 20,
    isVerifiedCreator: false,
    isVerifiedCurator: false,
    isModerator: false,
  });

  const ZERO_BYTES32 = `0x${"0".repeat(64)}` as Hex;

  // 2. Game A (Root): coral-drift — X screenshot #1 (@NORA52507874)
  const coralDriftId = computeOnChainProjectId("coral-drift");
  const coralDriftManifest: ForkPlayManifest = {
    schemaVersion: "1.0",
    slug: "coral-drift",
    title: "Coral Drift",
    engine: "WebGL / GLSL",
    language: "TypeScript",
    buildFromScratch: true,
    license: "ForkPlay-RS-1.0",
    minUpstreamBps: 1500,
    agentContext: {
      entrypoint: "src/reef/caustic_sim.ts",
      buildCommand: "pnpm build",
      testCommand: "pnpm test",
      architectureNotes:
        "Photorealistic sunlit underwater coral reef sandbox with procedural GLSL water caustics, flocking fish, and gliding sea turtle physics.",
      moddingHooks: [
        "CoralReefSimulation::stepSimulation",
        "CoralReefSimulation::sampleCausticIntensity",
        "UnderwaterPass::renderCaustics",
      ],
    },
  };

  if (useChain) {
    await ensureProjectRegisteredOnChain({
      onChainProjectId: coralDriftId,
      payout: SEED_ACCOUNTS.alice.address as Address,
      parentId: ZERO_BYTES32,
      upstreamBps: 0,
      minUpstreamBps: 1500,
    });
    await ensureListingBondOnChain({
      privateKey: SEED_ACCOUNTS.alice.privateKey,
      onChainProjectId: coralDriftId,
      amount: 10_000_000n,
    });
  }

  let [coralDrift] = await db
    .select()
    .from(projects)
    .where(eq(projects.slug, "coral-drift"))
    .limit(1);

  if (!coralDrift) {
    const [inserted] = await db
      .insert(projects)
      .values({
        creatorId: nora.id,
        slug: "coral-drift",
        title: "Coral Drift",
        description:
          "Sunlit underwater coral reef exploration with real-time caustic light rays, shoals of fish, and sea turtle glide physics built with Opus 5.6.",
        engine: "WebGL / GLSL",
        language: "TypeScript",
        buildFromScratch: true,
        genre: "Underwater Sandbox",
        githubOwner: "nora-reef",
        githubRepo: "coral-drift",
        defaultBranch: "main",
        discoveryStatus: "PUBLIC",
        listingBondStatus: "BONDED",
        timeDelayedEnabled: false,
        defaultMinUpstreamBps: 1500,
        forkplayJson: coralDriftManifest,
        verifiedPlaytimeSeconds: 185_400,
        retentionD1: 0.72,
        retentionD7: 0.48,
        activePatronsCount: 2,
        totalRaisedUsdc: "145.000000",
        githubCommits30d: 42,
        onChainProjectId: coralDriftId,
      })
      .returning();
    coralDrift = inserted!;
  }

  await upsertProjectFingerprint(db, coralDrift.id, CORAL_DRIFT_SOURCE_FILES);

  const splitA = computeFlattenedSplits({
    payout: SEED_ACCOUNTS.alice.address,
    projectId: coralDrift.id,
    upstreamBps: 0,
  });

  const [existingSplitA] = await db
    .select()
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, coralDrift.id))
    .limit(1);
  if (!existingSplitA) {
    const [cfgA] = await db
      .insert(splitConfigs)
      .values({
        projectId: coralDrift.id,
        onChainSplitId: coralDriftId,
        splitHash: splitA.splitHash,
        depth: splitA.depth,
        totalBps: splitA.totalBps,
        syncedAt: new Date(),
      })
      .returning();
    if (cfgA) {
      await db.insert(splitRecipients).values(
        splitA.splits.map((s) => ({
          splitConfigId: cfgA.id,
          recipientProjectId: coralDrift!.id,
          recipientAddress: s.recipient.toLowerCase(),
          role: s.role,
          bps: s.bps,
          depthFromChild: s.depthFromChild,
        })),
      );
    }
  }

  const existingTiersA = await db
    .select()
    .from(projectTiers)
    .where(eq(projectTiers.projectId, coralDrift.id));
  if (existingTiersA.length === 0) {
    await db.insert(projectTiers).values([
      {
        projectId: coralDrift.id,
        name: "Reef Diver",
        description: "Early shader scenes, voting rights, and monthly marine devlogs.",
        priceUsdc: "5.000000",
        billingPeriodDays: 30,
        voteWeight: 1,
        grantsPrivateBranch: false,
        grantsGatedBuilds: true,
        sortOrder: 0,
      },
      {
        projectId: coralDrift.id,
        name: "Ocean Patron",
        description: "Nightly WebGL builds, private shader branch, and 3x vote weight.",
        priceUsdc: "15.000000",
        billingPeriodDays: 30,
        voteWeight: 3,
        grantsPrivateBranch: true,
        grantsGatedBuilds: true,
        sortOrder: 1,
      },
    ]);
  }

  const existingReleasesA = await db
    .select()
    .from(releaseAssets)
    .where(eq(releaseAssets.projectId, coralDrift.id));
  if (existingReleasesA.length === 0) {
    await db.insert(releaseAssets).values([
      {
        projectId: coralDrift.id,
        versionTag: "v1.2.0",
        title: "Coral Drift v1.2.0 Source Archive",
        kind: "SOURCE_ARCHIVE",
        url: "https://github.com/nora-reef/coral-drift/archive/refs/tags/v1.2.0.tar.gz",
        trustTier: "TRUSTED_OFFICIAL",
        isGated: false,
        unlockConditionType: "NONE",
        unlockStatus: "PUBLIC_FORKABLE",
        unlockedAt: new Date(),
      },
      {
        projectId: coralDrift.id,
        versionTag: "v1.3.0-rc1",
        title: "Coral Drift v1.3.0 High-Res Caustic Build",
        kind: "BUILD_BINARY",
        url: "https://github.com/nora-reef/coral-drift/releases/download/v1.3.0-rc1/coral-drift.tar.gz",
        trustTier: "TRUSTED_OFFICIAL",
        sha256: "a".repeat(64),
        isGated: true,
        unlockConditionType: "NONE",
        unlockStatus: "GATED",
      },
    ]);
  }

  // 3. Fork B: whale-slam — X screenshot #2 (@solyatic / Titi)
  // 37.5% upstream -> Sol: 62.5%, Nora: 37.5%
  const forkBId = computeOnChainProjectId("whale-slam");
  const forkBManifest: ForkPlayManifest = {
    schemaVersion: "1.0",
    slug: "whale-slam",
    title: "Whale Slam",
    engine: "Canvas / WebGL",
    language: "TypeScript",
    buildFromScratch: false,
    license: "ForkPlay-RS-1.0",
    minUpstreamBps: 1500,
    upstream: {
      parentSlug: "coral-drift",
      parentGithub: "nora-reef/coral-drift",
      forkType: "MOD",
      splitBps: 3750,
    },
    agentContext: {
      entrypoint: "src/whale/slam_redraw.ts",
      buildCommand: "pnpm build",
      testCommand: "pnpm test",
      architectureNotes:
        "Vibrant cel-shaded sunset anime whale arcade built over Coral Drift waves where every slam triggers concentric splash rings and redraws the entire canvas.",
      moddingHooks: ["WhaleSlam::triggerShockwave", "StyleRedraw::repaintHorizon"],
    },
  };

  if (useChain) {
    await ensureProjectRegisteredOnChain({
      onChainProjectId: forkBId,
      payout: SEED_ACCOUNTS.bob.address as Address,
      parentId: coralDriftId,
      upstreamBps: 3750,
      minUpstreamBps: 1500,
    });
  }

  let [whaleSlam] = await db
    .select()
    .from(projects)
    .where(eq(projects.slug, "whale-slam"))
    .limit(1);

  if (!whaleSlam) {
    const [inserted] = await db
      .insert(projects)
      .values({
        creatorId: sol.id,
        slug: "whale-slam",
        title: "Whale Slam",
        description:
          "Painterly cel-shaded sunset anime whale arcade built with Opus 5.6 — launch above turquoise waves and slam down to redraw the entire ocean world in real time.",
        engine: "Canvas / WebGL",
        language: "TypeScript",
        buildFromScratch: false,
        genre: "Arcade Action",
        githubOwner: "sol-whale",
        githubRepo: "whale-slam",
        defaultBranch: "main",
        discoveryStatus: "PUBLIC",
        listingBondStatus: "VOUCHED",
        timeDelayedEnabled: false,
        defaultMinUpstreamBps: 1500,
        forkplayJson: forkBManifest,
        verifiedPlaytimeSeconds: 118_400,
        retentionD1: 0.68,
        retentionD7: 0.44,
        activePatronsCount: 2,
        totalRaisedUsdc: "95.000000",
        githubCommits30d: 29,
        onChainProjectId: forkBId,
      })
      .returning();
    whaleSlam = inserted!;
  }

  await db
    .insert(projectVouches)
    .values({
      projectId: whaleSlam.id,
      voucherId: nora.id,
      comment: "Incredible cel-shaded slam-redraw remix of Coral Drift waves.",
    })
    .onConflictDoNothing();

  await db
    .insert(forkEdges)
    .values({
      parentProjectId: coralDrift.id,
      childProjectId: whaleSlam.id,
      forkType: "MOD",
      verifiedLineage: true,
      badge: "OFFICIAL_FORK",
      upstreamBps: 3750,
      githubForkVerified: true,
    })
    .onConflictDoNothing();

  const splitB = computeFlattenedSplits({
    payout: SEED_ACCOUNTS.bob.address,
    projectId: whaleSlam.id,
    upstreamBps: 3750,
    minUpstreamBps: 1500,
    parentSplits: splitA.splits,
    parentDepth: splitA.depth,
    parentMinUpstreamBps: 1500,
    rootProjectId: coralDrift.id,
    rootMinUpstreamBps: 1500,
  });

  const [existingSplitB] = await db
    .select()
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, whaleSlam.id))
    .limit(1);
  if (!existingSplitB) {
    const [cfgB] = await db
      .insert(splitConfigs)
      .values({
        projectId: whaleSlam.id,
        onChainSplitId: forkBId,
        splitHash: splitB.splitHash,
        depth: splitB.depth,
        totalBps: splitB.totalBps,
        syncedAt: new Date(),
      })
      .returning();
    if (cfgB) {
      await db.insert(splitRecipients).values(
        splitB.splits.map((s) => ({
          splitConfigId: cfgB.id,
          recipientProjectId: s.projectId ?? whaleSlam!.id,
          recipientAddress: s.recipient.toLowerCase(),
          role: s.role,
          bps: s.bps,
          depthFromChild: s.depthFromChild,
        })),
      );
    }
  }

  const existingTiersB = await db
    .select()
    .from(projectTiers)
    .where(eq(projectTiers.projectId, whaleSlam.id));
  if (existingTiersB.length === 0) {
    await db.insert(projectTiers).values([
      {
        projectId: whaleSlam.id,
        name: "Wave Rider",
        description: "Custom soundtrack mode, brush presets, and early arcade builds.",
        priceUsdc: "8.000000",
        billingPeriodDays: 30,
        voteWeight: 1,
        grantsPrivateBranch: false,
        grantsGatedBuilds: true,
        sortOrder: 0,
      },
    ]);
  }

  // 4. Fork C: juniwick-planets — X screenshot #3 (@kevin_t_ngo)
  // 40% upstream of Whale Slam -> Kevin: 60%, Sol: 25%, Nora: 15%
  const forkCId = computeOnChainProjectId("juniwick-planets");
  const forkCManifest: ForkPlayManifest = {
    schemaVersion: "1.0",
    slug: "juniwick-planets",
    title: "Juniwick Planets",
    engine: "Three.js / WebGPU",
    language: "TypeScript",
    buildFromScratch: false,
    license: "ForkPlay-RS-1.0",
    minUpstreamBps: 1500,
    upstream: {
      parentSlug: "whale-slam",
      parentGithub: "sol-whale/whale-slam",
      forkType: "TOTAL_CONVERSION",
      splitBps: 4000,
    },
    agentContext: {
      entrypoint: "src/planet/juniwick_builder.ts",
      buildCommand: "pnpm build",
      testCommand: "pnpm test",
      architectureNotes:
        "Cozy pastel 3D mini-planet diorama builder made with fal and Opus 5.6 featuring spherical terrain sculpting, teal cottages, cherry trees, oceans, and orbital moons.",
      moddingHooks: ["PlanetBrush::sculptBiome", "DioramaExport::serializePlanet"],
    },
  };

  if (useChain) {
    await ensureProjectRegisteredOnChain({
      onChainProjectId: forkCId,
      payout: SEED_ACCOUNTS.carol.address as Address,
      parentId: forkBId,
      upstreamBps: 4000,
      minUpstreamBps: 1500,
    });
    await ensureListingBondOnChain({
      privateKey: SEED_ACCOUNTS.carol.privateKey,
      onChainProjectId: forkCId,
      amount: 10_000_000n,
    });
  }

  let [juniwick] = await db
    .select()
    .from(projects)
    .where(eq(projects.slug, "juniwick-planets"))
    .limit(1);

  if (!juniwick) {
    const [inserted] = await db
      .insert(projects)
      .values({
        creatorId: kevin.id,
        slug: "juniwick-planets",
        title: "Juniwick Planets",
        description:
          "Cozy pastel 3D mini-planet diorama builder made with fal and Opus 5.6 — paint land, water, nature, places, and starry skies with 60%/25%/15% automatic revenue splits.",
        engine: "Three.js / WebGPU",
        language: "TypeScript",
        buildFromScratch: false,
        genre: "Planet Builder",
        githubOwner: "kevin-juniwick",
        githubRepo: "juniwick-planets",
        defaultBranch: "main",
        discoveryStatus: "PUBLIC",
        listingBondStatus: "BONDED",
        timeDelayedEnabled: false,
        defaultMinUpstreamBps: 1500,
        forkplayJson: forkCManifest,
        verifiedPlaytimeSeconds: 142_600,
        retentionD1: 0.74,
        retentionD7: 0.52,
        activePatronsCount: 3,
        totalRaisedUsdc: "120.000000",
        githubCommits30d: 35,
        onChainProjectId: forkCId,
      })
      .returning();
    juniwick = inserted!;
  }

  await db
    .insert(forkEdges)
    .values({
      parentProjectId: whaleSlam.id,
      childProjectId: juniwick.id,
      forkType: "TOTAL_CONVERSION",
      verifiedLineage: true,
      badge: "SPLIT_COMPLIANT",
      upstreamBps: 4000,
      githubForkVerified: true,
    })
    .onConflictDoNothing();

  const splitC = computeFlattenedSplits({
    payout: SEED_ACCOUNTS.carol.address,
    projectId: juniwick.id,
    upstreamBps: 4000,
    minUpstreamBps: 1500,
    parentSplits: splitB.splits,
    parentInternalSplits: splitB.internalSplits,
    parentDepth: splitB.depth,
    parentMinUpstreamBps: 1500,
    rootProjectId: coralDrift.id,
    rootMinUpstreamBps: 1500,
  });

  const [existingSplitC] = await db
    .select()
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, juniwick.id))
    .limit(1);
  if (!existingSplitC) {
    const [cfgC] = await db
      .insert(splitConfigs)
      .values({
        projectId: juniwick.id,
        onChainSplitId: forkCId,
        splitHash: splitC.splitHash,
        depth: splitC.depth,
        totalBps: splitC.totalBps,
        syncedAt: new Date(),
      })
      .returning();
    if (cfgC) {
      await db.insert(splitRecipients).values(
        splitC.splits.map((s) => ({
          splitConfigId: cfgC.id,
          recipientProjectId: s.projectId ?? juniwick!.id,
          recipientAddress: s.recipient.toLowerCase(),
          role: s.role,
          bps: s.bps,
          depthFromChild: s.depthFromChild,
        })),
      );
    }
  }

  const existingTiersC = await db
    .select()
    .from(projectTiers)
    .where(eq(projectTiers.projectId, juniwick.id));
  if (existingTiersC.length === 0) {
    await db.insert(projectTiers).values([
      {
        projectId: juniwick.id,
        name: "Planet Architect",
        description: "Multi-planet orbital slots, custom brush packs, and GLB export.",
        priceUsdc: "10.000000",
        billingPeriodDays: 30,
        voteWeight: 1,
        grantsPrivateBranch: true,
        grantsGatedBuilds: true,
        sortOrder: 0,
      },
    ]);
  }

  // 5. Curator list + 50 USDC stake on Fork C (juniwick-planets) at 2% (200 bps)
  const listSalt = keccak256(toBytes("opus-showcase-gems"));
  const stakeIdC = computeOnChainStakeIdV2(
    SEED_ACCOUNTS.dave.address,
    forkCId,
    "opus-showcase-gems",
  );
  if (useChain) {
    const stakeState = (await publicClient.readContract({
      address: contractAddresses.listingAndCurationStake,
      abi: listingAndCurationStakeAbi,
      functionName: "curationStakes",
      args: [stakeIdC],
    })) as readonly [Address, Hex, bigint, bigint, boolean, boolean, boolean];
    if (!stakeState[4] && !stakeState[6]) {
      await ensureUsdcAllowance(
        SEED_ACCOUNTS.dave.privateKey,
        contractAddresses.listingAndCurationStake,
        50_000_000n,
      );
      const daveClient = makeWalletClient(SEED_ACCOUNTS.dave.privateKey);
      const tx = await daveClient.writeContract({
        address: contractAddresses.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        functionName: "stakeCuration",
        args: [forkCId, listSalt, 50_000_000n],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
    }

    const fundedTotal = (await publicClient.readContract({
      address: contractAddresses.patronageVault,
      abi: patronageVaultAbi,
      functionName: "totalFundedUsdc",
      args: [forkCId],
    })) as bigint;
    if (fundedTotal === 0n) {
      await ensureUsdcAllowance(
        SEED_ACCOUNTS.eve.privateKey,
        contractAddresses.patronageVault,
        20_000_000n,
      );
      const eveClient = makeWalletClient(SEED_ACCOUNTS.eve.privateKey);
      const tx = await eveClient.writeContract({
        address: contractAddresses.patronageVault,
        abi: patronageVaultAbi,
        functionName: "donate",
        args: [forkCId, 20_000_000n, SEED_ACCOUNTS.dave.address as Address, 200],
      });
      await publicClient.waitForTransactionReceipt({ hash: tx });
    }
  }

  let [gemsList] = await db
    .select()
    .from(curationLists)
    .where(eq(curationLists.slug, "opus-showcase-gems"))
    .limit(1);
  if (!gemsList) {
    const [inserted] = await db
      .insert(curationLists)
      .values({
        curatorId: dave.id,
        slug: "opus-showcase-gems",
        title: "Opus 5.6 Showcase Gems",
        description:
          "Standout AI-era procedural games and mini-world sandboxes backed by curator USDC stakes.",
        isPublic: true,
      })
      .returning();
    gemsList = inserted!;
  }

  const [existingCurC] = await db
    .select()
    .from(curationEntries)
    .where(eq(curationEntries.onChainStakeId, stakeIdC))
    .limit(1);
  if (!existingCurC) {
    await db.insert(curationEntries).values({
      listId: gemsList.id,
      projectId: juniwick.id,
      curatorId: dave.id,
      note: "Toy-like pastel mini-planet diorama builder with 60/25/15 hierarchical splits.",
      stakeAmountUsdc: "50.000000",
      onChainStakeId: stakeIdC,
      curatorSplitBps: 200,
      status: "ACTIVE",
    });
  }

  // 6. Time-Delayed Open Source + Voting: eyes-of-a-squirrel — X screenshot #4 (@DanielZambrini)
  const squirrelId = computeOnChainProjectId("eyes-of-a-squirrel");
  if (useChain) {
    await ensureProjectRegisteredOnChain({
      onChainProjectId: squirrelId,
      payout: SEED_ACCOUNTS.daniel.address as Address,
      parentId: ZERO_BYTES32,
      upstreamBps: 0,
      minUpstreamBps: 1000,
    });
    await ensureListingBondOnChain({
      privateKey: SEED_ACCOUNTS.daniel.privateKey,
      onChainProjectId: squirrelId,
      amount: 10_000_000n,
    });
  }

  let [squirrelGame] = await db
    .select()
    .from(projects)
    .where(eq(projects.slug, "eyes-of-a-squirrel"))
    .limit(1);
  if (!squirrelGame) {
    const [inserted] = await db
      .insert(projects)
      .values({
        creatorId: daniel.id,
        slug: "eyes-of-a-squirrel",
        title: "Eyes of a Squirrel",
        description:
          "First-person procedural autumn oak forest parkour through the eyes of a squirrel. 100% code in 2,479 lines of Python across 28 scripts — zero downloaded 3D assets, photos, or prerecorded audio.",
        engine: "Python / Procedural 3D",
        language: "Python",
        buildFromScratch: true,
        genre: "Nature Parkour",
        githubOwner: "daniel-zambrini",
        githubRepo: "eyes-of-a-squirrel",
        defaultBranch: "main",
        discoveryStatus: "PUBLIC",
        listingBondStatus: "BONDED",
        timeDelayedEnabled: true,
        defaultMinUpstreamBps: 1000,
        forkplayJson: {
          schemaVersion: "1.0",
          slug: "eyes-of-a-squirrel",
          title: "Eyes of a Squirrel",
          engine: "Python / Procedural 3D",
          language: "Python",
          buildFromScratch: true,
          license: "ForkPlay-RS-1.0",
          minUpstreamBps: 1000,
          agentContext: {
            entrypoint: "squirrel_world/main.py",
            buildCommand: "python -m squirrel_world.main",
            testCommand: "pytest -q",
            architectureNotes:
              "2,479 lines of pure Python across 28 scripts generating procedural oak bark, foliage, morning fog, squirrel paw IK, and synthesized woodland audio.",
            moddingHooks: ["CanopyGen::grow_oak_branch", "SquirrelRig::step_paw_leap"],
          },
        },
        verifiedPlaytimeSeconds: 162_800,
        retentionD1: 0.76,
        retentionD7: 0.54,
        activePatronsCount: 2,
        totalRaisedUsdc: "250.000000",
        githubCommits30d: 38,
        onChainProjectId: squirrelId,
      })
      .returning();
    squirrelGame = inserted!;
  }

  const splitSquirrel = computeFlattenedSplits({
    payout: SEED_ACCOUNTS.daniel.address,
    projectId: squirrelGame.id,
    upstreamBps: 0,
  });
  const [existingSplitSq] = await db
    .select()
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, squirrelGame.id))
    .limit(1);
  if (!existingSplitSq) {
    const [cfgSq] = await db
      .insert(splitConfigs)
      .values({
        projectId: squirrelGame.id,
        onChainSplitId: squirrelId,
        splitHash: splitSquirrel.splitHash,
        depth: splitSquirrel.depth,
        totalBps: splitSquirrel.totalBps,
        syncedAt: new Date(),
      })
      .returning();
    if (cfgSq) {
      await db.insert(splitRecipients).values(
        splitSquirrel.splits.map((s) => ({
          splitConfigId: cfgSq.id,
          recipientProjectId: squirrelGame!.id,
          recipientAddress: s.recipient.toLowerCase(),
          role: s.role,
          bps: s.bps,
          depthFromChild: s.depthFromChild,
        })),
      );
    }
  }

  const existingSqTiers = await db
    .select()
    .from(projectTiers)
    .where(eq(projectTiers.projectId, squirrelGame.id));
  let sqTier = existingSqTiers[0];
  if (!sqTier) {
    const [insertedTier] = await db
      .insert(projectTiers)
      .values({
        projectId: squirrelGame.id,
        name: "Canopy Early Access",
        description: "Immediate access to all 28 Python scripts, dev branch & 2x roadmap voting.",
        priceUsdc: "12.000000",
        billingPeriodDays: 30,
        voteWeight: 2,
        grantsPrivateBranch: true,
        grantsGatedBuilds: true,
        sortOrder: 0,
      })
      .returning();
    sqTier = insertedTier!;
  }

  const existingSqReleases = await db
    .select()
    .from(releaseAssets)
    .where(eq(releaseAssets.projectId, squirrelGame.id));
  if (existingSqReleases.length === 0) {
    const sevenDaysLater = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await db.insert(releaseAssets).values([
      {
        projectId: squirrelGame.id,
        versionTag: "v0.9.0-dev",
        title: "Eyes of a Squirrel v0.9.0 Patron Dev Branch (Time-Delayed)",
        kind: "DEV_BRANCH",
        url: "https://github.com/daniel-zambrini/eyes-of-a-squirrel/tree/dev-0.9",
        trustTier: "TRUSTED_OFFICIAL",
        isGated: true,
        unlockConditionType: "TIME",
        unlockAt: sevenDaysLater,
        unlockStatus: "GATED",
        githubBranch: "dev-0.9",
      },
      {
        projectId: squirrelGame.id,
        versionTag: "v0.9.5-goal",
        title: "Procedural Winter Snow & Fox AI Milestone Build (500 USDC Goal)",
        kind: "BUILD_BINARY",
        url: "https://github.com/daniel-zambrini/eyes-of-a-squirrel/releases/download/v0.9.5/eyes-of-a-squirrel.tar.gz",
        trustTier: "TRUSTED_OFFICIAL",
        sha256: "b".repeat(64),
        isGated: true,
        unlockConditionType: "FUNDING_GOAL",
        fundingGoalUsdc: "500.000000",
        unlockStatus: "GATED",
      },
    ]);
  }

  const existingSqSubs = await db
    .select()
    .from(subscriptions)
    .where(
      and(eq(subscriptions.projectId, squirrelGame.id), eq(subscriptions.subscriberId, sol.id)),
    );
  if (existingSqSubs.length === 0) {
    const now = new Date();
    const [sub] = await db
      .insert(subscriptions)
      .values({
        projectId: squirrelGame.id,
        tierId: sqTier.id,
        subscriberId: sol.id,
        subscriberWallet: sol.walletAddress,
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "12.000000",
        externalSubscriptionId: "mock_stripe_seed_squirrel_01",
        status: "ACTIVE",
        startedAt: now,
        expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
      })
      .returning();

    if (sub) {
      await recordSplitLedgerEntries(db, {
        paymentType: "SUBSCRIPTION",
        paymentId: sub.id,
        projectId: squirrelGame.id,
        splitConfigId: null,
        fallbackRecipientAddress: SEED_ACCOUNTS.daniel.address,
        amountUsdc: "12.000000",
        paymentRail: "FIAT_ADAPTER",
      });
    }
  }

  // Also seed an active ledger entry for Nora so Nora's creator payouts history is non-empty
  const existingNoraSubs = await db
    .select()
    .from(subscriptions)
    .where(
      and(eq(subscriptions.projectId, coralDrift.id), eq(subscriptions.subscriberId, kevin.id)),
    );
  if (existingNoraSubs.length === 0) {
    const noraTiers = await db
      .select()
      .from(projectTiers)
      .where(eq(projectTiers.projectId, coralDrift.id));
    const noraTier = noraTiers[0];
    if (noraTier) {
      const now = new Date();
      const [sub] = await db
        .insert(subscriptions)
        .values({
          projectId: coralDrift.id,
          tierId: noraTier.id,
          subscriberId: kevin.id,
          subscriberWallet: kevin.walletAddress,
          paymentRail: "TELEGRAM_TRIBUTE",
          amountUsdc: noraTier.priceUsdc,
          externalSubscriptionId: "tribute_seed_coral_01",
          status: "ACTIVE",
          startedAt: now,
          expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000),
        })
        .returning();
      if (sub) {
        await recordSplitLedgerEntries(db, {
          paymentType: "SUBSCRIPTION",
          paymentId: sub.id,
          projectId: coralDrift.id,
          splitConfigId: null,
          fallbackRecipientAddress: SEED_ACCOUNTS.alice.address,
          amountUsdc: noraTier.priceUsdc,
          paymentRail: "TELEGRAM_TRIBUTE",
        });
      }
    }
  }

  const existingProposals = await db
    .select()
    .from(featureProposals)
    .where(eq(featureProposals.projectId, squirrelGame.id));
  if (existingProposals.length === 0) {
    const [p1] = await db
      .insert(featureProposals)
      .values([
        {
          projectId: squirrelGame.id,
          authorId: daniel.id,
          title: "Procedural Autumn Wind Canopy Sway & Falling Leaves",
          description: "Simulate gust-driven branch bending and leaf lift forces in pure Python.",
          votingMode: "TIER_WEIGHTED",
          status: "OPEN",
          totalVotesWeight: 2,
        },
        {
          projectId: squirrelGame.id,
          authorId: sol.id,
          title: "Flying Squirrel Glide Membrane Mod Hook",
          description: "Expose aerodynamic glide lift hooks for community tree-to-tree mods.",
          votingMode: "ONE_PATRON_ONE_VOTE",
          status: "PLANNED",
          totalVotesWeight: 1,
        },
      ])
      .returning();

    if (p1) {
      await db
        .insert(featureVotes)
        .values({
          proposalId: p1.id,
          voterId: sol.id,
          weight: 2,
        })
        .onConflictDoNothing();
    }
  }

  // 7. 500 USDC Crowdfunded Bounty on coral-drift with 3 contributions + 2 competing PRs
  const bountyIdOnChain = computeOnChainBountyId("nora-reef", "coral-drift", 42);
  const bountyDeadline = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  const bountyDeadlineSec = BigInt(Math.floor(bountyDeadline.getTime() / 1000));

  const seededBountyFundEvents: Array<{
    contributorWallet: string;
    amountUsdc: string;
    txHash: string;
    logIndex: number;
    blockNumber: number;
    args: Record<string, unknown>;
  }> = [];

  if (useChain) {
    const onChainBounty = (await publicClient.readContract({
      address: contractAddresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "bounties",
      args: [bountyIdOnChain],
    })) as readonly [bigint, bigint, Address, number, boolean, bigint];

    if (
      onChainBounty[0] === 0n &&
      onChainBounty[2] === "0x0000000000000000000000000000000000000000"
    ) {
      const noraAmt = parseUsdcToBaseUnits("200");
      await ensureUsdcAllowance(
        SEED_ACCOUNTS.alice.privateKey,
        contractAddresses.bountyEscrow,
        noraAmt,
      );
      const creationSig = await signBountyCreationApproval({
        bountyId: bountyIdOnChain,
        creator: SEED_ACCOUNTS.alice.address as Address,
        deadline: bountyDeadlineSec,
      });
      const noraClient = makeWalletClient(SEED_ACCOUNTS.alice.privateKey);
      const createTx = await noraClient.writeContract({
        address: contractAddresses.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "createBountyWithSig",
        args: [
          bountyIdOnChain,
          SEED_ACCOUNTS.alice.address as Address,
          bountyDeadlineSec,
          noraAmt,
          BigInt(creationSig.nonce),
          BigInt(creationSig.sigExpiry),
          creationSig.signature,
        ],
      });
      await publicClient.waitForTransactionReceipt({ hash: createTx });
      const createVerified = await verifyTxEvent({
        txHash: createTx,
        contractAddress: contractAddresses.bountyEscrow,
        abi: bountyEscrowAbi,
        expectedEventName: "BountyFunded",
      });
      seededBountyFundEvents.push({
        contributorWallet: SEED_ACCOUNTS.alice.address.toLowerCase(),
        amountUsdc: "200.000000",
        txHash: createTx.toLowerCase(),
        logIndex: createVerified.logIndex,
        blockNumber: createVerified.blockNumber,
        args: createVerified.args,
      });

      const funders = [
        {
          pk: SEED_ACCOUNTS.bob.privateKey,
          addr: SEED_ACCOUNTS.bob.address.toLowerCase(),
          amt: parseUsdcToBaseUnits("200"),
          amtStr: "200.000000",
        },
        {
          pk: SEED_ACCOUNTS.dave.privateKey,
          addr: SEED_ACCOUNTS.dave.address.toLowerCase(),
          amt: parseUsdcToBaseUnits("100"),
          amtStr: "100.000000",
        },
      ];
      for (const funder of funders) {
        await ensureUsdcAllowance(funder.pk, contractAddresses.bountyEscrow, funder.amt);
        const wc = makeWalletClient(funder.pk);
        const tx = await wc.writeContract({
          address: contractAddresses.bountyEscrow,
          abi: bountyEscrowAbi,
          functionName: "fundBounty",
          args: [bountyIdOnChain, funder.amt],
        });
        await publicClient.waitForTransactionReceipt({ hash: tx });
        const verified = await verifyTxEvent({
          txHash: tx,
          contractAddress: contractAddresses.bountyEscrow,
          abi: bountyEscrowAbi,
          expectedEventName: "BountyFunded",
        });
        seededBountyFundEvents.push({
          contributorWallet: funder.addr,
          amountUsdc: funder.amtStr,
          txHash: tx.toLowerCase(),
          logIndex: verified.logIndex,
          blockNumber: verified.blockNumber,
          args: verified.args,
        });
      }
    } else {
      try {
        const logs = await publicClient.getLogs({
          address: contractAddresses.bountyEscrow,
          event: {
            type: "event",
            name: "BountyFunded",
            inputs: [
              { name: "bountyId", type: "bytes32", indexed: true },
              { name: "contributor", type: "address", indexed: true },
              { name: "amount", type: "uint256", indexed: false },
              { name: "totalEscrowed", type: "uint256", indexed: false },
              { name: "deadline", type: "uint64", indexed: false },
            ],
          },
          args: { bountyId: bountyIdOnChain },
          fromBlock: BigInt(env.INDEXER_START_BLOCK),
          toBlock: "latest",
        });
        for (const log of logs) {
          if (!log.transactionHash || log.logIndex === null || log.blockNumber === null) continue;
          const contributor = (log.args.contributor ?? "").toLowerCase();
          const amt = log.args.amount ?? 0n;
          seededBountyFundEvents.push({
            contributorWallet: contributor,
            amountUsdc: formatBaseUnitsToUsdc(amt),
            txHash: log.transactionHash.toLowerCase(),
            logIndex: Number(log.logIndex),
            blockNumber: Number(log.blockNumber),
            args: {
              bountyId: bountyIdOnChain,
              contributor,
              amount: amt.toString(),
            },
          });
        }
      } catch {
        // Non-fatal if RPC log query fails
      }
    }
  }

  let [bounty] = await db
    .select()
    .from(bounties)
    .where(eq(bounties.onChainBountyId, bountyIdOnChain))
    .limit(1);

  if (!bounty) {
    const [inserted] = await db
      .insert(bounties)
      .values({
        projectId: coralDrift.id,
        creatorId: nora.id,
        githubIssueOwner: "nora-reef",
        githubIssueRepo: "coral-drift",
        githubIssueNumber: 42,
        title: "Add Volumetric God-Rays & Procedural Caustic Wave Coupling",
        description:
          "Couple surface Snell refraction waves directly to seafloor caustic projections at 60 FPS WebGL2 without texture lookups.",
        deadline: bountyDeadline,
        status: "OPEN",
        totalEscrowedUsdc: "500.000000",
        onChainBountyId: bountyIdOnChain,
      })
      .returning();
    bounty = inserted!;
  }

  for (const evt of seededBountyFundEvents) {
    await recordIndexedEventTx(db, {
      chainId: env.CHAIN_ID,
      contractAddress: contractAddresses.bountyEscrow,
      eventName: "BountyFunded",
      txHash: evt.txHash,
      logIndex: evt.logIndex,
      blockNumber: evt.blockNumber,
      payloadJson: evt.args,
    });
  }

  const txHashByContributor = new Map(
    seededBountyFundEvents.map((e) => [e.contributorWallet, e.txHash]),
  );

  const existingContribs = await db
    .select()
    .from(bountyContributions)
    .where(eq(bountyContributions.bountyId, bounty.id));
  if (existingContribs.length === 0) {
    await db.insert(bountyContributions).values([
      {
        bountyId: bounty.id,
        contributorId: nora.id,
        contributorWallet: SEED_ACCOUNTS.alice.address,
        amountUsdc: "200.000000",
        txHash: txHashByContributor.get(SEED_ACCOUNTS.alice.address.toLowerCase()) ?? null,
      },
      {
        bountyId: bounty.id,
        contributorId: sol.id,
        contributorWallet: SEED_ACCOUNTS.bob.address,
        amountUsdc: "200.000000",
        txHash: txHashByContributor.get(SEED_ACCOUNTS.bob.address.toLowerCase()) ?? null,
      },
      {
        bountyId: bounty.id,
        contributorId: dave.id,
        contributorWallet: SEED_ACCOUNTS.dave.address,
        amountUsdc: "100.000000",
        txHash: txHashByContributor.get(SEED_ACCOUNTS.dave.address.toLowerCase()) ?? null,
      },
    ]);
  }

  const existingSubs = await db
    .select()
    .from(bountySubmissions)
    .where(eq(bountySubmissions.bountyId, bounty.id));
  if (existingSubs.length === 0) {
    const solMsg = buildBountyPrSigningMessage(bounty.id, 101, SEED_ACCOUNTS.bob.address);
    const solSig = await privateKeyToAccount(SEED_ACCOUNTS.bob.privateKey).signMessage({
      message: solMsg,
    });

    const kevinMsg = buildBountyPrSigningMessage(bounty.id, 102, SEED_ACCOUNTS.carol.address);
    const kevinSig = await privateKeyToAccount(SEED_ACCOUNTS.carol.privateKey).signMessage({
      message: kevinMsg,
    });

    await db.insert(bountySubmissions).values([
      {
        bountyId: bounty.id,
        submitterId: sol.id,
        prNumber: 101,
        prUrl: "https://github.com/nora-reef/coral-drift/pull/101",
        prAuthorWallet: SEED_ACCOUNTS.bob.address,
        signature: solSig,
        ciStatus: "PASSING",
        aiAgentAssisted: false,
        coAuthorsJson: [],
        status: "PENDING",
      },
      {
        bountyId: bounty.id,
        submitterId: kevin.id,
        prNumber: 102,
        prUrl: "https://github.com/nora-reef/coral-drift/pull/102",
        prAuthorWallet: SEED_ACCOUNTS.carol.address,
        signature: kevinSig,
        ciStatus: "PASSING",
        aiAgentAssisted: true,
        agentMetadataJson: {
          agent: "Opus 5.6 Coding Agent",
          model: "opus-5.6",
          summary: "Implemented analytical volumetric god-rays coupled to Gerstner reef waves.",
        },
        coAuthorsJson: [
          {
            walletAddress: SEED_ACCOUNTS.bob.address,
            bps: 2000,
            githubLogin: "sol-whale",
            role: "Shader Review",
          },
        ],
        status: "PENDING",
      },
    ]);
  }

  // 8. Caught Parasitic Fork: coral-reef-rip (hidden from PUBLIC catalog, visible in Provenance queue)
  const ripId = computeOnChainProjectId("coral-reef-rip");
  if (useChain) {
    await ensureProjectRegisteredOnChain({
      onChainProjectId: ripId,
      payout: SEED_ACCOUNTS.eve.address as Address,
      parentId: ZERO_BYTES32,
      upstreamBps: 0,
      minUpstreamBps: 0,
    });
    await ensureListingBondOnChain({
      privateKey: SEED_ACCOUNTS.eve.privateKey,
      onChainProjectId: ripId,
      amount: 10_000_000n,
    });
  }

  let [coralRip] = await db
    .select()
    .from(projects)
    .where(eq(projects.slug, "coral-reef-rip"))
    .limit(1);

  if (!coralRip) {
    const [inserted] = await db
      .insert(projects)
      .values({
        creatorId: eve.id,
        slug: "coral-reef-rip",
        title: "Deep Reef Clone",
        description:
          "Underwater coral reef shader sandbox uploaded independently without upstream attribution.",
        engine: "WebGL / GLSL",
        language: "TypeScript",
        buildFromScratch: true,
        genre: "Underwater Sandbox",
        githubOwner: "eve-shadow",
        githubRepo: "coral-reef-rip",
        defaultBranch: "main",
        discoveryStatus: "SUSPECTED_PARASITE",
        listingBondStatus: "BONDED",
        defaultMinUpstreamBps: 0,
        onChainProjectId: ripId,
      })
      .returning();
    coralRip = inserted!;
  }

  await upsertProjectFingerprint(db, coralRip.id, CORAL_RIP_SOURCE_FILES);

  const existingReports = await db
    .select()
    .from(provenanceReports)
    .where(eq(provenanceReports.candidateProjectId, coralRip.id));

  let report = existingReports[0];
  if (!report) {
    const [insertedReport] = await db
      .insert(provenanceReports)
      .values({
        candidateProjectId: coralRip.id,
        matchedProjectId: coralDrift.id,
        jaccardScore: 0.84,
        simhashDistance: 4,
        matchedFileCount: 2,
        matchedKgramsJson: ["1a2b3c4d", "5e6f7a8b", "9c0d1e2f"],
        githubLineageMatch: false,
        verdict: "SUSPECTED_PARASITE",
      })
      .returning();
    report = insertedReport!;
  }

  const existingDisputes = await db
    .select()
    .from(disputes)
    .where(eq(disputes.projectId, coralRip.id));
  if (existingDisputes.length === 0) {
    await db.insert(disputes).values({
      projectId: coralRip.id,
      reporterId: nora.id,
      provenanceReportId: report.id,
      reason:
        "Winnowing/SimHash detector matched 84% of Coral Drift WebGL/GLSL caustic & marine physics k-grams with no forkplay.json upstream split.",
      evidenceJson: {
        matchedProjectSlug: "coral-drift",
        jaccardScore: 0.84,
        simhashDistance: 4,
        matchedFileCount: 2,
      },
      status: "OPEN",
    });

    await db.insert(notifications).values({
      userId: nora.id,
      projectId: coralDrift.id,
      type: "PARASITE_ALERT",
      title: "Parasitic Fork Alert: Deep Reef Clone",
      body: "Winnowing provenance scan detected 84% code overlap with Coral Drift without an upstream revenue split.",
      payloadJson: {
        candidateProjectSlug: "coral-reef-rip",
        matchedProjectSlug: "coral-drift",
        jaccardScore: 0.84,
        simhashDistance: 4,
      },
      channel: "IN_APP",
      deliveryStatus: "DELIVERED",
      isRead: false,
    });
  }

  // 9. Recalculate discovery scores & semantic embeddings for all seeded projects
  for (const projId of [coralDrift.id, whaleSlam.id, juniwick.id, squirrelGame.id]) {
    await recalculateProjectDiscoveryScore(db, projId);
  }
  for (const projId of [coralDrift.id, whaleSlam.id, juniwick.id, squirrelGame.id, coralRip.id]) {
    await upsertProjectEmbedding(db, projId);
  }

  // 10. Idempotently seed sample user_interactions for collaborative filtering & live recs
  const existingInteractions = await db
    .select({ id: userInteractions.id })
    .from(userInteractions)
    .limit(1);
  if (existingInteractions.length === 0) {
    await db
      .insert(userInteractions)
      .values([
        {
          userId: nora.id,
          projectId: coralDrift.id,
          eventType: "LIKE",
          weight: 2.5,
          durationSeconds: 0,
        },
        {
          userId: nora.id,
          projectId: whaleSlam.id,
          eventType: "LIKE",
          weight: 2.5,
          durationSeconds: 0,
        },
        {
          userId: sol.id,
          projectId: whaleSlam.id,
          eventType: "LIKE",
          weight: 2.5,
          durationSeconds: 0,
        },
        {
          userId: sol.id,
          projectId: juniwick.id,
          eventType: "PLAY_START",
          weight: 1.5,
          durationSeconds: 0,
        },
        {
          userId: sol.id,
          projectId: squirrelGame.id,
          eventType: "LIKE",
          weight: 2.5,
          durationSeconds: 0,
        },
        {
          userId: kevin.id,
          projectId: juniwick.id,
          eventType: "LIKE",
          weight: 2.5,
          durationSeconds: 0,
        },
        {
          userId: kevin.id,
          projectId: squirrelGame.id,
          eventType: "BOOKMARK",
          weight: 3.0,
          durationSeconds: 0,
        },
        {
          userId: dave.id,
          projectId: juniwick.id,
          eventType: "LIKE",
          weight: 2.5,
          durationSeconds: 0,
        },
        {
          userId: dave.id,
          projectId: coralDrift.id,
          eventType: "BOOKMARK",
          weight: 3.0,
          durationSeconds: 0,
        },
      ])
      .onConflictDoNothing();
  }

  // 11. Idempotently seed sample Telegram @wallet crypto transfers
  const existingTransfers = await db
    .select({ id: cryptoTransfers.id })
    .from(cryptoTransfers)
    .limit(1);
  if (existingTransfers.length === 0) {
    const now = new Date();
    await db.insert(cryptoTransfers).values([
      {
        senderId: sol.id,
        recipientUserId: nora.id,
        projectId: coralDrift.id,
        rail: "TELEGRAM_WALLET_TON",
        asset: "TON",
        amount: "12.500000",
        senderAddress: sol.tonWalletAddress ?? deriveDemoTonAddress("sol_ton"),
        recipientAddress: nora.tonWalletAddress ?? deriveDemoTonAddress("nora_ton"),
        recipientTelegramUsername: "nora_ton",
        memo: "Thanks for the caustic reef shader hooks!",
        txHash: "seed_ton_transfer_coral_drift_001",
        status: "CONFIRMED",
        createdAt: new Date(now.getTime() - 3600_000),
        confirmedAt: new Date(now.getTime() - 3540_000),
      },
      {
        senderId: dave.id,
        recipientUserId: kevin.id,
        projectId: juniwick.id,
        rail: "TELEGRAM_WALLET_USDT",
        asset: "USDT",
        amount: "25.000000",
        senderAddress: dave.tonWalletAddress ?? deriveDemoTonAddress("dave_ton"),
        recipientAddress: kevin.tonWalletAddress ?? deriveDemoTonAddress("kevin_ton"),
        recipientTelegramUsername: "kevin_ton",
        memo: "Curator tip for Juniwick Planets",
        txHash: "seed_usdt_transfer_juniwick_002",
        status: "CONFIRMED",
        createdAt: new Date(now.getTime() - 1800_000),
        confirmedAt: new Date(now.getTime() - 1740_000),
      },
    ]);
  }

  console.log(
    `[seed] Seeded ForkPlay X-showcase world (on-chain=${useChain}, mod=${modUser.githubLogin}, projects=5, bounty=500 USDC)`,
  );
}

// Allow running directly via `tsx src/db/seed.ts`
const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1]?.replace(/\\/g, "/").endsWith("/src/db/seed.ts");

if (isDirectExecution) {
  runSeed({ withBlockchain: true })
    .then(async () => {
      await closeDb();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error("[seed] Failed:", err);
      await closeDb();
      process.exit(1);
    });
}
