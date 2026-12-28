# ForkPlay System Architecture

This document describes the technical architecture of **ForkPlay**, covering the monorepo topology, 53-table PostgreSQL/`pgvector` database schema, on-chain smart contracts and invariants, multimodal neural search, Game SDK v2.0 (Cloud Saves, Ghost Replays, WebRTC/WS relay), Creator Analytics, provenance detection, and the Rust (Tauri v2) desktop launcher.

---

## 1. High-Level Topology

```mermaid
flowchart TB
    subgraph Clients["Clients & AI Agents"]
        Web["Next.js 15 App Router (:3000)<br/>Play Sandbox · Sankey · React Flow DAG · EN/RU/JA"]
        Desktop["Rust Desktop App (apps/desktop · Tauri v2)<br/>1-Click Native Install · SHA-256 · Win32 JobObject"]
        Agent["AI Coding Agent (@forkplay/mcp)<br/>MCP stdio Server & forkplay CLI (EIP-191)"]
    end

    subgraph Backend["Backend Services (apps/api :3001)"]
        API["Fastify 5 REST API & WS Relay<br/>Auth · Projects · Bounties · Saves · Analytics"]
        Pay["Payment & Wallet Adapters<br/>USDC · TON/@wallet · Tribute · PG Checkout"]
        Storage["Storage & Security<br/>Local / S3-R2 · MalwareScanner (ClamAV/VT)"]
        GH["GitHub Integration<br/>Octokit + HMAC Webhook Handler"]
        Workers["Workers (BullMQ / In-Process Fallback)<br/>time-unlock · github-sync · indexer-poll"]
    end

    subgraph Packages["Shared Libraries"]
        Shared["@forkplay/shared<br/>Zod · Branding · Split Math · IDs · ABIs · i18n"]
        Prov["@forkplay/provenance<br/>Winnowing/SimHash · Fork-Diff · Visual · Ranking"]
    end

    subgraph Infra["Persistence, ML & Chain"]
        PG[("PostgreSQL 16/18 + pgvector<br/>53 Drizzle Tables (0000–0010)")]
        Neural["Python Neural Worker (CUDA/CPU)<br/>BAAI/bge-m3 (1024-D) · SigLIP/CLIP (768-D)<br/>(+ Optional Gemini REST Adapter)"]
        Redis[("Redis 7<br/>Optional BullMQ")]
        Chain["EVM Chain / Anvil (:8545)<br/>RevenueSplitDAG · PatronageVault<br/>BountyEscrow · ListingAndCurationStake"]
    end

    Web -->|"/api/* proxy & WS"| API
    Web -->|"USDC Tx / SIWE / TON Proof"| Chain
    Desktop -->|"Desktop Token · Native Bundles · Telemetry"| API
    Agent -->|"Agent Context Pack / PR Claim / MCP"| API
    API --> Shared
    API --> Prov
    API --> Pay
    API --> Storage
    API --> GH
    API --> PG
    API -->|"JSON-RPC stdio"| Neural
    Workers --> PG
    Workers --> Redis
    Workers -->|"viem log polling"| Chain
    GH -->|"EIP-712 claimBountyWithSig"| Chain
```

### Dual-Mode Execution & Configurable Branding

- **Containerized Stack:** `docker compose up --build` runs the local Anvil dev stack (`postgres` `pgvector/pgvector:pg16`, `redis`, `anvil`, one-shot `contracts-deploy` requiring host `pnpm contracts:install`, `db-migrate`, `api`, and `web` with isolated `SANDBOX_PUBLIC_URL=http://127.0.0.1:3001`). Production deployments use `docker-compose.prod.yml` (`NODE_ENV=production`, strict `${VAR:?}` required secrets, no Anvil).
- **Native Local Stack:** Works directly on Windows/macOS/Linux with native PostgreSQL + Anvil. When `REDIS_URL` is absent or unreachable, `apps/api` automatically falls back to an in-process interval scheduler. When the `pgvector` binary is absent on native Windows PostgreSQL, queries transparently fall back to exact normalized cosine similarity in PostgreSQL/TypeScript.
- **Configurable Branding & i18n:** `packages/shared/src/config/branding.ts` reads `APP_NAME` / `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_TAGLINE`, `APP_DOMAIN`, and `CHAIN_ID` / `RPC_URL` at runtime. `packages/shared/src/i18n/` ships synchronized `en`, `ru`, and `ja` dictionaries.

---

## 2. Database Schema (PostgreSQL + Drizzle ORM + `pgvector`)

The relational schema lives in `apps/api/src/db/schema.ts` across 11 migrations (`0000`–`0010`) and defines **53 tables** with UUID primary keys, timezone-aware timestamps, and `numeric(20, 6)` fixed-precision USDC columns (mapped cleanly to `bigint` 6-decimal base units `1e6` for on-chain and analytics accounting).

### 2.1 Canonical `bytes32` ID Derivations (`packages/shared/src/splits/ids.ts`)

Shared identically across Solidity scripts, TypeScript backend, and `wagmi` frontend:

- `onChainProjectId = keccak256(toBytes(slug))`
- `onChainBountyId = keccak256(toBytes(`${githubIssueOwner}/${githubIssueRepo}#${githubIssueNumber}`))`
- `onChainStakeId = keccak256(toBytes(`${curatorWallet.toLowerCase()}:${projectSlug}:${curationListSlug}`))`
- `recipientsHash = keccak256(encodeAbiParameters([{ type: 'address[]' }, { type: 'uint16[]' }], [recipients, bps]))`

### 2.2 Table Inventory (53 Tables)

| Domain                       | Tables                                                                                                                                                                                | Key Responsibilities & Constraints                                                                                                                                                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Identity, Auth & Wallets** | `users`, `creator_profiles`, `siwe_nonces`, `ton_proof_nonces`, `slug_reservations`, `crypto_transfers`                                                                               | Lowercase-normalized `walletAddress`, GitHub OAuth fields, TON Connect 2.0 `ton_proof` nonces, creator `payoutAddress` & Tribute URLs, atomic slug reservation, P2P transfer ledger (`TON`, `USDT_TON`, `USDC_EVM`, `WALLET_PAY`, `TRIBUTE`).                                          |
| **Catalog & Patronage**      | `projects`, `project_tiers`, `donations`, `subscriptions`, `subscription_payments`, `checkout_sessions`                                                                               | Project metadata (`engine`, `language`, `buildFromScratch`), `discoveryStatus`, `forkplayJson` JSONB, `discoveryScore`, `verifiedPlaytimeSeconds`, `retentionD1`/`D7`, USDC/Tribute/Fiat records, per-payment `subscription_payments` ledger, atomic PG-persisted `checkout_sessions`. |
| **Distribution & Uploads**   | `release_assets`, `malware_reports`, `patron_access_requests`, `uploaded_assets`, `project_sandbox_builds`, `project_media`                                                           | Release URLs with `trustTier`, `sha256`, `isGated`, `unlockConditionType` (`NONE`, `TIME`, `FUNDING_GOAL`), malware auto-freeze (`>= 3` unique reporters or `1` moderator), quarantine-to-clean S3/R2/local scanned uploads, extracted browser sandbox bundles & media gallery.        |
| **Fork DAG, Splits & Diffs** | `fork_edges`, `split_configs`, `split_recipients`, `split_ledger_entries`, `pending_split_attachments`, `fork_diffs`                                                                  | Enforces `parentProjectId != childProjectId`, acyclicity, and `depth <= 8`. Stores flattened `totalBps = 10000` recipient schedules, deduplicated split ledger entries for Sankey analytics, timelocked `pending_split_attachments`, and cached AI Before/After `fork_diffs`.          |
| **Governance & Bounties**    | `feature_proposals`, `feature_votes`, `bounties`, `bounty_contributions`, `bounty_submissions`                                                                                        | Patron-gated roadmap voting (`ONE_PATRON_ONE_VOTE` or `TIER_WEIGHTED`). Issue-to-PR bounties keyed uniquely by `(githubIssueOwner, githubIssueRepo, githubIssueNumber)` with EIP-191 PR claims, `aiAgentAssisted` metadata, and `coAuthorsJson`.                                       |
| **Provenance & Anti-Slop**   | `project_fingerprints`, `provenance_reports`, `playtime_sessions`, `curation_lists`, `curation_entries`, `disputes`, `project_vouches`                                                | Winnowing k-gram hashes & 64-bit SimHash per project; similarity reports; anti-sybil heartbeat telemetry sessions; staked curation entries (`100–200 bps`); dispute resolution & creator/curator vouches.                                                                              |
| **Embeddings & Discovery**   | `user_interactions`, `project_embeddings`, `project_visual_embeddings`                                                                                                                | User taste signals (`PLAY`, `SUBSCRIBE`, `DONATE`, `STAR`, `VIEW`), multilingual neural text embeddings (`BGE-M3` 1024-D / `Gemini` 768-D), SigLIP/CLIP cross-modal & visual embeddings, conditional `pgvector` HNSW indexes, palette & style tags.                                    |
| **Game SDK v2.0 & Social**   | `cloud_saves`, `ghost_replays`, `multiplayer_rooms`, `project_devlogs`, `project_reviews`, `project_leaderboards`, `leaderboard_entries`, `project_achievements`, `user_achievements` | Versioned cloud save slots with parent-fork migration lineage, ghost replay recordings, WebRTC/WS multiplayer rooms, `PUBLIC`/`PATRON_ONLY` devlogs, playtime-gated reviews, and fork-inheritable leaderboards & achievements.                                                         |
| **Notifications & Indexing** | `notifications`, `notification_channel_configs`, `on_chain_cursors`, `indexed_events`, `processed_webhook_deliveries`                                                                 | Multi-channel alert dispatch (`IN_APP`, `WEBHOOK`, `TELEGRAM`, `EMAIL`), block cursor tracking, webhook replay deduplication, and `(chainId, txHash, logIndex)` unique event deduplication.                                                                                            |

---

## 3. Smart Contract DAG & Pull-Pattern Design (`packages/contracts`)

All contracts compile with **Solidity `^0.8.24`** and **OpenZeppelin Contracts v5** (`SafeERC20`, `ReentrancyGuard`, `EIP712`, `ECDSA`, `Ownable2Step`, `Pausable`, `ERC20`).

### 3.1 Contract Responsibilities

| Contract                      | Purpose                                                                                                                                                                                                               |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MockUSDC.sol`                | 6-decimal ERC-20 token with open `mint(address, uint256)` faucet for local Anvil and testnets.                                                                                                                        |
| `RevenueSplitDAG.sol`         | Stores fork ancestry (`nodes`), dynamically resolves flattened royalty tables along the ancestor chain in `O(MAX_DEPTH)` gas, routes ERC-20 payments into `claimable[account][token]`, and exposes pull `withdraw()`. |
| `PatronageVault.sol`          | Manages fail-closed `subscribe()` (`TierConfig`), EIP-712 `subscribeWithSig()` (`TierQuote`), and `donate()`, forwarding USDC to `RevenueSplitDAG.creditPayment()`.                                                   |
| `BountyEscrow.sol`            | Crowdfunds USDC per GitHub Issue (`bytes32 bountyId`), supports creator/owner cancellation, post-deadline `refund()`, challenge-window settlement (`challengeBountyClaim`), and EIP-712 `claimBountyWithSig()`.       |
| `ListingAndCurationStake.sol` | Escrows anti-spam listing bonds (`minListingBondUsdc = 10e6`) and curator stakes, supporting release, unstaking, locking, and pull-based slashing refunds.                                                            |

### 3.2 Dynamic DAG & Pull-Pattern Accounting (`RevenueSplitDAG.sol`)

1. **Registration Guard & Depth Bound:** `registerProject` / `registerProjectWithSig` enforces `depth <= MAX_DEPTH (8)`, verifies `upstreamBps >= computeRequiredUpstreamBps(depth, effectiveMin, rootFloor)` (enforcing `MIN_DIRECT_PARENT_BPS = 100` for multi-hop forks), and permits `payout`, `authorizedRegistrars`, or `owner()`.
2. **Dynamic Ancestor Resolution (`getInternalSplits` / `getEffectiveNode`):**
   - Resolves splits dynamically along the up-to-8-hop ancestor chain at read/payment time in `O(MAX_DEPTH)` gas — eliminating unbounded descendant recursion during `updatePayoutAddress()` or timelocked `executeAttachUpstreamSplit()`.
   - Duplicate ancestor payout addresses coalesce into index `0`, and integer remainder (`10_000 - allocated`) goes to index `0`:
     $$\sum_{i=0}^{n-1} \text{splits}[i].\text{bps} = 10{,}000$$
3. **Zero-Dust Pull Routing (`creditPayment`):** Credits up to `200 bps` (2%) to referring curators and routes `netAmount` into `claimable[recipient][token]` with zero trapped dust.
4. **Pull Withdrawal (`withdraw`):** Zeroes `claimable[msg.sender][token]` before `SafeERC20.safeTransfer`, protected by `nonReentrant`.

_Mirror Guarantee:_ `packages/shared/src/splits/math.ts` replicates the exact dynamic ancestor arithmetic in TypeScript (`computeFlattenedSplits` / `computeRequiredUpstreamBps`) so UI previews and `recomputeDescendantSplits()` match on-chain execution to the last base unit (`1e-6` USDC).

### 3.3 EIP-712 Bounty Claims (`BountyEscrow.sol`)

```solidity
bytes32 public constant CLAIM_TYPEHASH = keccak256(
  "ClaimApproval(bytes32 bountyId,bytes32 recipientsHash,uint256 prNumber,uint256 nonce,uint256 sigExpiry)"
);
```

- Enforces `status == Open`, `totalEscrowed > 0`, `block.timestamp <= b.deadline`, `block.timestamp <= sigExpiry`, `!usedNonces[nonce]`, `sum(bps) == 10_000`, and valid ECDSA recovery against `oracleSigner`.

---

## 4. Multimodal Neural Search & Recommendations

1. **Persistent Python Worker (`apps/api/python/neural_embedder.py`):**
   - Communicates over line-delimited JSON-RPC stdio (`apps/api/src/services/neural-embeddings.ts`) with startup/request timeouts and bounded auto-restarts.
   - Text embeddings: **`BAAI/bge-m3`** (`1024-D`, `EN / RU / JA`, fallback `unsloth/bge-small-en-v1.5`), L2-normalized to unit norm.
   - Vision & cross-modal text embeddings: **`google/siglip-base-patch16-384`** (`768-D`, fallback `openai/clip-vit-base-patch32`). Includes a pure-Python SVG rasterizer rejecting `<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`, DTD/ENTITY declarations, `javascript:` URIs, and `on*` attributes.
2. **Gemini REST Adapter:** Optional cloud path (`gemini-embedding-001` & `gemini-embedding-2-preview`, `outputDimensionality: 768`) failing closed with `501 NOT_CONFIGURED` when no API key is set.
3. **Storage & Hybrid Ranking:** Migrations `0004_multimodal_embeddings.sql` and `0010_round2_security.sql` provision `pgvector` HNSW indexes (`embedding_pgvec` and `neural_pgvec_1536`) at migration time (without runtime DDL) and store exact normalized `double precision[]` vectors as a portable fallback. `For You` recommendations blend neural taste similarity, fork-lineage affinity, collaborative signals, and discovery score with RRF + MMR diversity.

---

## 5. Game SDK v2.0 (Browser Sandbox, Cloud Saves & WebRTC Relay)

- **Hardened Sandbox (`apps/api/src/services/sandbox-builds.ts`):** Cartridges run inside `<iframe sandbox="allow-scripts allow-pointer-lock">` with opaque origin isolation and strict CSP headers; `window.ForkPlay` communicates via structured `postMessage` RPC (`saveState`, `loadState`, `migrateParentSave`, `submitGhost`, `listGhosts`, `joinRoom`, `sendRoomMessage`, `submitScore`, `unlockAchievement`).
- **Cloud Saves & Ghost Replays (`apps/api/src/services/cloud-saves.ts`):** Supports per-user versioned slots, lineage-validated migration from any ancestor project in `fork_edges`, and replay sharing (`local` vs `lineage`).
- **Multiplayer Relay (`apps/api/src/services/multiplayer-relay.ts` & `@fastify/websocket`):** Supports `WEBRTC_MESH` signaling (SDP offers/answers + ICE candidates), `WS_RELAY` state broadcast, and `HYBRID` fallback. Enforces Origin CSWSH validation, 4-hour HMAC `joinToken` verification, `32 KB` max message size, and `64 msg/s` per-peer rate limiting.

---

## 6. Creator Analytics (`apps/api/src/services/analytics.ts`)

- **Sankey Revenue Accounting:** Aggregates `split_ledger_entries` using exact `bigint` micro-USDC arithmetic (`1e-6`), walking `fork_edges` recursively to separate **Direct USDC**, downstream **Fork Royalties**, and **Curator Pool** referrals while deduplicating overlapping ledger entries.
- **Retention Cohorts:** Computes `D0 / D1 / D3 / D7 / D14 / D30` retention curves and daily cohort tables exclusively from verified `playtime_sessions` (`sybilScore < 0.6`).

---

## 7. Rust Desktop Platform (`apps/desktop` — Tauri v2)

- **Dual-Mode Shell (`apps/desktop/src-tauri/src/lib.rs`):** Probes `FORKPLAY_WEB_URL` on startup to host the complete ForkPlay platform inside WebView2 with Tauri IPC commands (`install_native_game`, `verify_installed_game`, `launch_native_game`, `stop_native_game`, `get_active_sessions`, `set_desktop_auth`), and renders an offline Cartridge Deck UI (`apps/desktop/ui/index.html`) when offline.
- **Installer Security (`installer.rs`):** Rejects non-HTTP(S) / unsafe SSRF URLs, streams archives while computing SHA-256, verifies archive and entrypoint hashes in constant time (`subtle`), rejects path traversal (`zip-slip`), symlinks, and oversized files before writing an install receipt.
- **Process Isolation & Telemetry (`launcher.rs`, `telemetry.rs`):** Re-verifies entrypoint SHA-256 before every launch, clears inherited secrets with `Command::env_clear()`, binds child processes to a Win32 `JobObject` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) on Windows, and reports 30-second playtime heartbeats back to `/api/telemetry/sessions/heartbeat` using scoped tokens from `/api/auth/desktop-token`.

---

## 8. Provenance, Anti-Slop Ranking & Background Workers

### 8.1 Provenance Pipeline (`packages/provenance/src/detector.ts`)

1. Strips comments and collapses whitespace across repository files.
2. Computes FNV-1a rolling hashes over `k = 25` shingles, Winnowing (`w = 16`), and 64-bit SimHash.
3. Flags unattributed clones as `SUSPECTED_PARASITE` when `jaccardScore >= 0.45` or (`jaccardScore >= 0.25 && simhashDistance <= 12`).

### 8.2 Playtime Ranking & Anti-Sybil Telemetry (`packages/provenance/src/ranking.ts`)

$$\text{DiscoveryScore} = 25 \cdot \log_{10}(1 + \text{hours}) + 30 \cdot D_1 + 45 \cdot D_7 + \min(30, 2.5 \cdot \text{patrons}) + \min(15, 0.5 \cdot \text{commits}_{30d}) + \min(15, 5 \cdot \log_{10}(1 + \text{stake}_{\text{USDC}})) - \text{sybilPenalty}$$

Heartbeats clamp deltas to `[0, 120]` seconds; sessions with `sybilScore >= 0.6` are excluded from `verifiedPlaytimeSeconds`, reviews, and retention cohorts.

### 8.3 Idempotent Indexing & Workers

Both API confirmation routes and `indexer-poll` insert `(chainId, txHash, logIndex)` into `indexed_events` with `ON CONFLICT DO NOTHING RETURNING id` inside a transaction before mutating state. Background jobs (`time-unlock`, `github-sync`, `indexer-poll`) run on BullMQ + Redis or gracefully fall back to in-process intervals.
