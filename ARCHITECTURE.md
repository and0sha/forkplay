# ForkPlay System Architecture

This document describes the technical architecture of **ForkPlay**, covering the monorepo topology, database schema, on-chain smart contracts and invariants, provenance detection pipeline, playtime anti-slop ranking, and API/worker runtime.

---

## 1. High-Level Topology

```mermaid
flowchart TB
    subgraph Client["Browser / Wallet / AI Agent"]
        UI["Next.js App Router (:3000)<br/>wagmi + viem + @xyflow/react"]
        Agent["AI Coding Agent / CLI<br/>forkplay.json + EIP-191 Signer"]
    end

    subgraph Backend["Backend Services (apps/api :3001)"]
        API["Fastify REST API<br/>Auth · Projects · Bounties · Telemetry"]
        Pay["Payment Adapters<br/>USDC Verifier + MockStripeAdapter"]
        GH["GitHub Integration<br/>Octokit + HMAC Webhook Handler"]
        Workers["Workers (BullMQ / In-Process Fallback)<br/>time-unlock · github-sync · indexer-poll"]
    end

    subgraph Packages["Shared Libraries"]
        Shared["@forkplay/shared<br/>Zod · Branding · Split Math · IDs · ABIs"]
        Prov["@forkplay/provenance<br/>Winnowing/SimHash · Ranking · Link Safety"]
    end

    subgraph Infra["Persistence & Chain"]
        PG[("PostgreSQL 16<br/>29 Drizzle Tables")]
        Redis[("Redis 7<br/>Optional BullMQ")]
        Chain["EVM Chain / Anvil (:8545)<br/>RevenueSplitDAG · PatronageVault<br/>BountyEscrow · ListingAndCurationStake"]
    end

    UI -->|"/api/* proxy"| API
    UI -->|"USDC Tx / SIWE"| Chain
    Agent -->|"Agent Context Pack / PR Claim"| API
    API --> Shared
    API --> Prov
    API --> Pay
    API --> GH
    API --> PG
    Workers --> PG
    Workers --> Redis
    Workers -->|"viem log polling"| Chain
    GH -->|"EIP-712 claimBountyWithSig"| Chain
```

### Dual-Mode Execution & Configurable Branding

- **Containerized Stack:** `docker compose up --build` runs `postgres`, `redis`, `anvil`, one-shot `contracts-deploy`, `api`, and `web`.
- **Native Local Stack:** Works directly on Windows/macOS/Linux with local PostgreSQL + Anvil. When `REDIS_URL` is absent or unreachable, `apps/api` automatically falls back to an in-process interval scheduler.
- **Configurable Branding:** `packages/shared/src/config/branding.ts` reads `APP_NAME` / `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_TAGLINE`, `APP_DOMAIN`, and `CHAIN_ID` / `RPC_URL` at runtime.

---

## 2. Database Schema (PostgreSQL + Drizzle ORM)

The relational schema lives in `apps/api/src/db/schema.ts` and defines **29 tables** with UUID primary keys, timezone-aware timestamps, and `numeric(20, 6)` fixed-precision USDC columns (mapped cleanly to `bigint` 6-decimal base units `1e6` for on-chain calls).

### 2.1 Canonical `bytes32` ID Derivations (`packages/shared/src/splits/ids.ts`)

Shared identically across Solidity scripts, TypeScript backend, and `wagmi` frontend:

- `onChainProjectId = keccak256(toBytes(slug))`
- `onChainBountyId = keccak256(toBytes(`${githubIssueOwner}/${githubIssueRepo}#${githubIssueNumber}`))`
- `onChainStakeId = keccak256(toBytes(`${curatorWallet.toLowerCase()}:${projectSlug}:${curationListSlug}`))`
- `recipientsHash = keccak256(encodeAbiParameters([{ type: 'address[]' }, { type: 'uint16[]' }], [recipients, bps]))`

### 2.2 Table Inventory (29 Tables)

| Domain                       | Tables                                                                                                                                 | Key Responsibilities & Constraints                                                                                                                                                                                                                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Identity & Creators**      | `users`, `creator_profiles`                                                                                                            | Lowercase-normalized `walletAddress`, optional `githubLogin`/`githubId`, `reputationScore`, role flags (`isVerifiedCreator`, `isVerifiedCurator`, `isModerator`), creator `payoutAddress`.                                                                                                              |
| **Catalog & Patronage**      | `projects`, `project_tiers`, `donations`, `subscriptions`                                                                              | Project metadata (`engine`, `language`, `buildFromScratch`), `discoveryStatus` (`DRAFT`, `PENDING_BOND`, `PUBLIC`, `SUSPECTED_PARASITE`, `FROZEN`, `BANNED`), `listingBondStatus`, `forkplayJson` JSONB, `discoveryScore`, `verifiedPlaytimeSeconds`, `retentionD1`/`D7`, USDC/Fiat rail records.       |
| **Distribution & Safety**    | `release_assets`, `malware_reports`, `patron_access_requests`                                                                          | Release URLs with `trustTier`, `sha256`, `isGated`, `unlockConditionType` (`NONE`, `TIME`, `FUNDING_GOAL`), `unlockStatus` (`GATED`, `PUBLIC_FORKABLE`). Partial unique index on open `malware_reports` `(project_id, reporter_id)`; `>= 3` unique reporters or `1` moderator auto-freezes the project. |
| **Fork DAG & Splits**        | `fork_edges`, `split_configs`, `split_recipients`, `split_ledger_entries`                                                              | Enforces `parentProjectId != childProjectId`, acyclicity, and `depth <= 8`. Stores flattened `totalBps = 10000` recipient schedules and off-chain + on-chain split accounting for both USDC and Fiat payments.                                                                                          |
| **Governance & Bounties**    | `feature_proposals`, `feature_votes`, `bounties`, `bounty_contributions`, `bounty_submissions`                                         | Patron-gated roadmap voting (`ONE_PATRON_ONE_VOTE` or `TIER_WEIGHTED`). Issue-to-PR bounties keyed uniquely by `(githubIssueOwner, githubIssueRepo, githubIssueNumber)` with competing PR submissions, EIP-191 signatures, `aiAgentAssisted` metadata, and `coAuthorsJson`.                             |
| **Provenance & Anti-Slop**   | `project_fingerprints`, `provenance_reports`, `playtime_sessions`, `curation_lists`, `curation_entries`, `disputes`, `project_vouches` | Stores Winnowing k-gram hashes & 64-bit SimHash per project; similarity reports; anti-sybil heartbeat telemetry sessions; staked curation entries (`100–200 bps`); dispute resolution & creator/curator vouches.                                                                                        |
| **Notifications & Indexing** | `notifications`, `notification_channel_configs`, `on_chain_cursors`, `indexed_events`                                                  | Multi-channel alert dispatch (`IN_APP`, `WEBHOOK`, `TELEGRAM`, `EMAIL`), block cursor tracking, and `(chainId, txHash, logIndex)` unique deduplication table.                                                                                                                                           |

---

## 3. Smart Contract DAG & Pull-Pattern Design (`packages/contracts`)

All contracts compile with **Solidity `^0.8.24`** and **OpenZeppelin Contracts v5** (`SafeERC20`, `ReentrancyGuard`, `EIP712`, `ECDSA`, `Ownable`, `ERC20`).

### 3.1 Contract Responsibilities

| Contract                      | Purpose                                                                                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MockUSDC.sol`                | 6-decimal ERC-20 token with open `mint(address, uint256)` faucet for local Anvil and testnets.                                                                            |
| `RevenueSplitDAG.sol`         | Stores fork ancestry, precomputes flattened royalty tables, routes ERC-20 payments into `claimable[account][token]`, and exposes pull-based `withdraw(token)`.            |
| `PatronageVault.sol`          | Manages patron `subscribe()` (extending `subscriptionExpiry[projectId][subscriber]`) and `donate()`, forwarding USDC to `RevenueSplitDAG.routePayment()`.                 |
| `BountyEscrow.sol`            | Crowdfunds USDC per GitHub Issue (`bytes32 bountyId`), supports creator/owner cancellation and post-deadline `refund()`, and releases payouts via `claimBountyWithSig()`. |
| `ListingAndCurationStake.sol` | Escrows anti-spam listing bonds (`minListingBondUsdc = 10e6`) and curator stakes, supporting release, unstaking, locking, and governance slashing.                        |

### 3.2 Flattened DAG & Pull-Pattern Accounting (`RevenueSplitDAG.sol`)

To prevent unbounded gas loops during payments or griefing from reverting recipients:

1. **Registration Guard & Depth Bound:** `registerProject` requires `msg.sender == payout || authorizedRegistrars[msg.sender] || msg.sender == owner()`, enforces `depth <= MAX_DEPTH (8)`, and verifies `upstreamBps >= nodes[parentId].minUpstreamBps`.
2. **Deterministic Flattening:**
   - `childBps = 10_000 - upstreamBps` is placed at `_flattenedSplits[projectId][0]` (`recipient == payout`).
   - Each parent split entry is scaled by `floor(parentSplits[i].bps * upstreamBps / 10_000)`.
   - If an ancestor shares the same `payout` address, its scaled share coalesces into index `0` (guaranteeing **zero duplicate recipients**).
   - Integer rounding remainder (`10_000 - allocated`) is added to index `0`, preserving the invariant:
     $$\sum_{i=0}^{n-1} \text{splits}[i].\text{bps} = 10{,}000$$
3. **Zero-Dust Pull Routing (`routePayment`):**
   - If `curator != address(0)` and `0 < curatorBps <= 200` (max 2%), `curatorAmount = floor(amount * curatorBps / 10_000)` is credited to `claimable[curator][token]`.
   - From `netAmount = amount - curatorAmount`, indices `1..n-1` receive `floor(netAmount * splits[i].bps / 10_000)` in `claimable`.
   - Index `0` receives `netAmount - allocated`, ensuring **zero dust wei are ever trapped**.
4. **Pull Withdrawal (`withdraw`):** Zeroes `claimable[msg.sender][token]` before calling `SafeERC20.safeTransfer`, protected by `nonReentrant`.

_Mirror Guarantee:_ `packages/shared/src/splits/math.ts` (`computeFlattenedSplits`, `previewPaymentBreakdown`) replicates the exact integer arithmetic in TypeScript so UI previews match on-chain execution to the last base unit (`1e-6` USDC).

### 3.3 EIP-712 Bounty Claims (`BountyEscrow.sol`)

```solidity
bytes32 public constant CLAIM_TYPEHASH = keccak256(
  "ClaimApproval(bytes32 bountyId,bytes32 recipientsHash,uint256 prNumber,uint256 nonce,uint256 sigExpiry)"
);
```

- `claimBountyWithSig` enforces `status == Open`, `totalEscrowed > 0`, `block.timestamp <= b.deadline` (preventing claim-vs-refund races after expiry), `block.timestamp <= sigExpiry`, `!usedNonces[nonce]`, `sum(bps) == 10_000`, and valid ECDSA recovery against `oracleSigner`.
- Supports multi-recipient splits between PR author and co-authors, with integer remainder routed to `recipients[0]`.

---

## 4. Provenance Pipeline (`packages/provenance/src/detector.ts`)

ForkPlay detects unattributed ("laundered") code clones locally without external AI/SaaS calls:

1. **Normalization:** Strips single-line/multi-line comments and collapses whitespace across repository source files.
2. **k-gram Shingling & Rolling Hash:** Extracts overlapping `k = 25` character shingles and hashes them with FNV-1a.
3. **Winnowing (`w = 16`):** Selects the minimum hash in each sliding window of 16 hashes, producing a compact, position-independent fingerprint set (`winnowingHashesJson`).
4. **64-bit SimHash:** Aggregates token shingles into a 64-bit locality-sensitive signature (`simhash64`) to measure Hamming distance (`0..64`).
5. **Verdict Thresholds:** Comparing a candidate project claiming `upstream == null` against stored `project_fingerprints` triggers `SUSPECTED_PARASITE` when:
   - `jaccardScore >= 0.45`, **OR**
   - `jaccardScore >= 0.25 && simhashDistance <= 12`.

---

## 5. Playtime Ranking & Anti-Sybil Telemetry (`packages/provenance/src/ranking.ts`)

Discovery ranking rewards genuine player retention and skin-in-the-game signals rather than raw likes or fork counts:

$$\text{DiscoveryScore} = 25 \cdot \log_{10}(1 + \text{hours}) + 30 \cdot D_1 + 45 \cdot D_7 + \min(30, 2.5 \cdot \text{patrons}) + \min(15, 0.5 \cdot \text{commits}_{30d}) + \min(15, 5 \cdot \log_{10}(1 + \text{stake}_{\text{USDC}})) - \text{sybilPenalty}$$

### Anti-Sybil Heartbeat Filtering

- `POST /api/telemetry/sessions/heartbeat` clamps elapsed delta between heartbeats to **`[0, 120]` seconds**.
- Anomalies (sub-10s spam polling, continuous `> 12h` sessions without breaks, `> 3` concurrent sessions from the same `ipHash`, low account reputation) increase `sybilScore` (`0..1`).
- Only sessions with `sybilScore < 0.6` (`verified = true`) accumulate `projects.verifiedPlaytimeSeconds`.

---

## 6. API, Idempotent Event Indexing & Background Workers

### 6.1 Idempotent On-Chain Deduplication

Both immediate API `txHash` verification endpoints and the `indexer-poll` background worker wrap state mutations in a PostgreSQL transaction that inserts `(chainId, txHash, logIndex)` into `indexed_events` with `ON CONFLICT DO NOTHING RETURNING id` **first**. State rows (`subscriptions`, `totalRaisedUsdc`, `bounties`, `curation_entries`) mutate only when the insert succeeds—eliminating double-counting races between UI confirmation calls and block polling.

### 6.2 Background Jobs

Scheduled via **BullMQ + Redis** when reachable, or an **in-process interval loop** otherwise:

- `time-unlock`: Evaluates `TIME` (`unlockAt <= now`) and `FUNDING_GOAL` (`totalRaisedUsdc >= fundingGoalUsdc`) releases, flips status to `PUBLIC_FORKABLE`, attempts GitHub branch/release publication when `GITHUB_TOKEN` is set, notifies creators + patrons (`RELEASE_UNLOCKED`), and revokes expired patron repository collaborator access.
- `github-sync`: Refreshes `githubCommits30d`, checks GitHub `/repos/:owner/:repo` `parent`/`source` lineage, and updates open bounty PR `ciStatus`.
- `indexer-poll`: Polls EVM logs from `on_chain_cursors.lastProcessedBlock` via `viem` and reconciles contract events into PostgreSQL.
