# ForkPlay

> **Open-source creator patronage, interactive GitHub fork & AI-agent modding graphs, on-chain hierarchical revenue splits, time-delayed open source, and crowdfunded Issue-to-PR bounties for indie games.**

[![CI](https://img.shields.io/badge/CI-lint%20%7C%20typecheck%20%7C%20forge%20%7C%20e2e-emerald)](#ci--verification)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Solidity](https://img.shields.io/badge/Solidity-%5E0.8.24-363636)](#smart-contracts)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7+-3178C6)](#tech-stack)

ForkPlay is an open-source alternative to closed storefronts and rigid funding platforms, purpose-built for the **agentic era of game development**. Any creator can publish a game built on **any engine or from scratch** (Rust/wgpu, C++/SDL2, Godot, Unity, Unreal, WebGPU/JS), accept **USDC** and **fiat-adapter** patronage, let players crowdfund **Issue-to-PR bounties**, and allow developers and AI coding agents to fork, mod, and share revenue automatically up the fork DAG via pull-pattern smart contracts.

> **Configurable Branding:** The platform name, tagline, and domain are driven by environment variables (`APP_NAME`, `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_TAGLINE`, `NEXT_PUBLIC_APP_DOMAIN`) via `@forkplay/shared/config`—so self-hosted communities can rebrand their instance cleanly without touching core code.

---

## Table of Contents

- [Core Features](#core-features)
- [Architecture Overview](#architecture-overview)
- [Quick Start (Docker Compose)](#quick-start-docker-compose)
- [Native Local Development (No Docker App Build Required)](#native-local-development)
- [Seeded Demo World](#seeded-demo-world)
- [Repository Layout](#repository-layout)
- [CI & Verification Commands](#ci--verification-commands)
- [Security & Legal Disclaimers](#security--legal-disclaimers)

---

## Core Features

1. **Creator Patronage (USDC + Telegram `@wallet` / Tribute + Fiat-Ready Adapter)**
   - Multi-tier subscriptions and one-time donations via **USDC** (`PatronageVault.sol` on EVM L2 / Base Sepolia / local Anvil) with `wagmi` + `viem`, **Telegram Tribute (`@tribute`)** with `trbt-signature` HMAC webhooks, and a clean `PaymentProviderAdapter` (`MockStripeAdapter`) for card checkout parity.
   - Direct P2P crypto transfers on `/wallet` via **Telegram `@wallet`** (TON Connect 2.0 `ton_proof` Ed25519 + TON / USDT Jetton `0xf8a7ea5` + Wallet Pay), **Tribute**, and **EVM USDC**.
   - Pre-checkout **Revenue Split Breakdown** showing exact cents/USDC routed to the active creator, upstream ancestors, and referring curator.
   - **Safe Distribution Hygiene:** Allowlist-based `TrustTier` badges (`TRUSTED_OFFICIAL`, `COMMUNITY_VERIFIED`, `UNVERIFIED_WARNING`, `BLOCKED`), SSRF URL validation, mandatory SHA-256 checksums for binaries, and automatic card freezing (`FROZEN`) on verified malware reports.

2. **Interactive Fork, Mod & AI-Agent Hub**
   - Visual `@xyflow/react` **Fork & Royalty DAG** (`Game A -> Fork B -> Fork C`) displaying split basis points (`bps`), verified GitHub lineage badges, and real playtime.
   - **Agent Context Pack:** Auto-generated manifest (`forkplay.json`), open bounty summary, royalty inheritance rules, and 1-click copyable system prompt & CLI workflow for AI coding agents.
   - **Real-Time Creator Notifications:** In-app, HMAC-signed Webhook, Telegram, and Email adapters triggered by GitHub webhooks (`fork`, `pull_request`, `check_suite`) or the local webhook simulator.

3. **On-Chain Hierarchical Revenue Split DAG (`RevenueSplitDAG.sol`)**
   - Flattened split tables precomputed at registration (`MAX_DEPTH = 8`, `sum(bps) == 10000`) with `O(depth)` gas and **zero dust loss**.
   - **Pull-pattern withdrawals:** Patronage payments credit `claimable[account][token]` balances on `RevenueSplitDAG` (and bounty settlements credit `claimable[account]` on `BountyEscrow`); recipients call `withdraw` protected by `ReentrancyGuard` and `SafeERC20`.
   - Enforces creator-defined `minUpstreamBps` and optional **1–2% curator referral splits** (`MAX_CURATOR_BPS = 200`).

4. **Time-Delayed Open Source ("Live Development" Patronage)**
   - Creators gate dev builds, private GitHub branches (automated collaborator sync via Octokit + manual fallback queue), and roadmap feature voting to active patrons.
   - Releases unlock automatically into `PUBLIC_FORKABLE` upon reaching a **time deadline** or **USDC funding goal**, monitored by background workers (`BullMQ` on Redis or built-in in-process fallback).

5. **Issue-to-PR Crowdfunded Bounties (`BountyEscrow.sol`)**
   - Players and patrons pool USDC onto specific GitHub Issues (`owner/repo#number`) with deadline-enforced refunds and cancellation support.
   - Developers and AI agents claim competing PRs via **EIP-191 wallet ownership signatures** (`AI-Agent Assisted` badge + co-author split support).
   - Verified merged PR webhooks trigger EIP-712 `ClaimApproval` signatures from the oracle signer to release escrowed USDC directly to the winning author and co-authors.

6. **Anti-Parasite Provenance Detection**
   - Combines GitHub Fork Graph verification with a local **Winnowing (`k=25, w=16`) + 64-bit SimHash + Jaccard similarity** engine (`@forkplay/provenance`).
   - Flags unattributed clones (`SUSPECTED_PARASITE`), notifies original creators, depresses discovery visibility, and routes disputes through a moderation queue capable of slashing bonds or attaching missing upstream splits.

7. **Anti-Slop Discovery, Hybrid Recommendations & Bilingual EN/RU Semantic Search**
   - Discovery ranking prioritizes **verified playtime**, **D1/D7 retention**, **active patrons**, **recent GitHub commits**, and **curator USDC stake**—with heartbeat delta clamping (`[0, 120]s`) and sybil anomaly scoring.
   - **4-Channel Recommendations (`For You`):** Combines semantic taste embeddings, fork-lineage affinity, collaborative filtering, and anti-slop discovery via Reciprocal Rank Fusion (RRF) + Maximal Marginal Relevance (MMR) diversity.
   - **Abstract Similarity Search (`SEMANTIC`):** Bilingual English & Russian concept + lexical + HyDE query expansion search (`GET/POST /api/search/semantic`) and lineage-aware similar projects (`GET /api/projects/:slug/similar`).
   - Publishing to `PUBLIC` discovery requires either an on-chain **Listing Bond** (`ListingAndCurationStake.sol`) or a **Vouch** from a verified creator/curator.

---

## Architecture Overview

```text
+-----------------------------------------------------------------------------+
|                        Next.js App Router (apps/web :3000)                  |
|   Discovery | Project Hub | Forks & Agents DAG | Bounties | Curations       |
|   wagmi + viem | @xyflow/react | Tailwind + shadcn/ui | /api/* proxy        |
+--------------------------------------+--------------------------------------+
                                       | HTTP + Session Cookies (SameSite=Lax)
                                       v
+-----------------------------------------------------------------------------+
|                        Fastify API & Workers (apps/api :3001)               |
|   SIWE / GitHub OAuth / Dev Auth  |  Drizzle ORM  |  Fiat & Crypto Adapters |
|   BullMQ (Redis) / In-Process Scheduler  |  viem Event Indexer  |  Octokit  |
+----------+-------------------+------------------------+---------------------+
           |                   |                        |
           v                   v                        v
+------------------+  +------------------+   +--------------------------------+
|  PostgreSQL 16   |  |  Redis 7 (opt.)  |   |   Foundry Anvil / EVM L2 :8545 |
|  29 Tables       |  |  BullMQ Queues   |   |   MockUSDC · RevenueSplitDAG   |
|  Indexed Events  |  |  (graceful skip) |   |   PatronageVault · BountyEscrow|
+------------------+  +------------------+   |   ListingAndCurationStake      |
                                             +--------------------------------+
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for full database schemas, contract invariants, provenance algorithms, and ranking formulas.

---

## Quick Start (Docker Compose)

Prerequisites: **Docker** and **Docker Compose v2**.

1. **Clone and prepare environment variables:**

   ```bash
   git clone https://github.com/and0sha/forkplay.git
   cd forkplay
   cp .env.example .env
   ```

2. **Start the full stack in one command:**
   ```bash
   docker compose up --build
   ```

This automatically:

- Starts `postgres` (port `5432`), `redis` (port `6379`), and `anvil` (port `8545`, chain ID `31337`) with persistent volumes and healthchecks.
- Runs `contracts-deploy` (read-only contract mount) to deploy all 5 Solidity contracts onto Anvil via `DeployLocal.s.sol`.
- Applies Drizzle migrations (`db:migrate`), seeds the demo world (`AUTO_SEED=true` when empty), and starts the Fastify API on **http://localhost:3001**.
- Builds and launches the Next.js frontend on **http://localhost:3000** (hydrating contract addresses dynamically from `/api/health`).

---

## Native Local Development

For rapid iteration without building app Docker images, you only need **Node.js >= 20**, **pnpm 10.x**, **Foundry** (`forge`, `anvil`, `cast`), and **PostgreSQL 16** (Redis is optional; `apps/api` automatically falls back to an in-process scheduler when Redis is unavailable).

### 1. Install dependencies & start infrastructure

**Linux / macOS:**

```bash
cp .env.example .env
pnpm install
pnpm contracts:install

# Start Postgres + Redis + Anvil via Docker (or run native local Postgres & `anvil`)
docker compose up -d postgres redis anvil
```

**Windows (PowerShell 5.1):**

```powershell
Copy-Item .env.example .env
$env:PATH = "$env:USERPROFILE\.foundry\bin;$env:PATH"
pnpm.cmd install
pnpm.cmd contracts:install

# Option A: Start Postgres, Redis, and Anvil containers
docker compose up -d postgres redis anvil

# Option B: Use native PostgreSQL + native Foundry Anvil in a separate terminal:
# anvil.exe --host 127.0.0.1 --port 8545 --chain-id 31337
```

### 2. Deploy contracts, migrate DB schema & seed demo data

```bash
pnpm contracts:deploy:local
pnpm contracts:export
pnpm db:migrate
pnpm db:seed
```

_(On Windows PowerShell 5.1, use `pnpm.cmd` and `;` instead of `&&`.)_

### 3. Run API + Web in dev mode

```bash
pnpm dev
```

- Web UI: **http://localhost:3000**
- API Health: **http://localhost:3001/api/health**

---

## Seeded Demo World

When `AUTO_SEED=true` (or via `pnpm db:seed`), ForkPlay provisions a complete end-to-end showcase across PostgreSQL and Anvil:

- **3-Level Royalty Tree (`60% / 25% / 15%`):**
  - `coral-drift` (**Coral Drift** — sunlit underwater coral reef WebGL/GLSL sandbox, `minUpstreamBps: 1500`)
  - `whale-slam` (**Whale Slam** — cel-shaded anime whale slam-redraw arcade, `MOD` of `coral-drift`, `upstreamBps: 3750`)
  - `juniwick-planets` (**Juniwick Planets** — cozy pastel 3D mini-planet diorama builder, `TOTAL_CONVERSION` of `whale-slam`, `upstreamBps: 4000` → 60% creator / 25% parent / 15% root)
- **Time-Delayed Open Source + Feature Voting:** `eyes-of-a-squirrel` (**Eyes of a Squirrel** — 2,479 lines of 100% procedural Python across 28 scripts) with gated dev builds, countdown timer, funding goal release, active patron subscription, and roadmap proposals.
- **Crowdfunded Bounty:** `500 MockUSDC` pooled on-chain in `BountyEscrow` across 3 contributors for an issue on `coral-drift`, with 2 competing PRs (one tagged `AI-Agent Assisted`).
- **Curator Stake (2% Split):** Verified curator list (_"Opus 5.6 Showcase Gems"_) with `50 MockUSDC` staked on `juniwick-planets` earning `200 bps` (2%) on referred payments.
- **Caught Parasitic Fork:** `coral-reef-rip` uploaded without an upstream split, flagged `SUSPECTED_PARASITE` against `coral-drift` by the Winnowing/SimHash detector, with an open dispute and creator alert.

---

## Repository Layout

```text
forkplay/
├── .github/workflows/ci.yml              # Lint, typecheck, build, Forge, unit/integration & E2E CI
├── docker-compose.yml                    # Full local/demo container stack
├── Dockerfile.api                        # Multi-stage @forkplay/api image
├── Dockerfile.web                        # Multi-stage @forkplay/web image
├── ARCHITECTURE.md                       # System architecture, DB schema & contract math
├── CONTRIBUTING.md                       # Development workflow & PR guidelines
├── SECURITY.md                           # Threat model & responsible disclosure
├── LICENSE                               # MIT License for the ForkPlay platform
├── docs/
│   ├── AGENT_MODDING_PROTOCOL.md         # Guide for AI coding agents & modders
│   └── FORKPLAY_REVENUE_SHARE_LICENSE.md # Source-available revenue-share license template
├── packages/
│   ├── contracts/                        # Solidity ^0.8.24 + Foundry unit/fuzz/invariant tests
│   ├── shared/                           # Zod schemas, forkplay.json, split math, ABIs & branding
│   └── provenance/                       # Winnowing/SimHash clone detector, ranking & GitHub adapter
├── apps/
│   ├── api/                              # Fastify REST API, Drizzle ORM, workers & viem indexer
│   └── web/                              # Next.js App Router, wagmi/viem & React Flow DAG UI
└── e2e/                                  # Playwright & full-stack integration tests
```

---

## CI & Verification Commands

Run the full verification suite locally before opening a pull request:

```bash
pnpm contracts:test   # Runs `forge test -vvv` in packages/contracts
pnpm lint             # ESLint across the monorepo
pnpm typecheck        # Strict TypeScript checks across all packages/apps
pnpm format:check     # Prettier formatting check across the workspace
pnpm test             # Vitest unit & integration tests (requires Postgres)
pnpm build            # Production build for all packages and Next.js
pnpm test:e2e         # Full-stack Playwright + Anvil + API + Web E2E suite
```

On Windows PowerShell 5.1, run `pnpm.cmd <script>` and `npx.cmd ...`.

---

## Security & Legal Disclaimers

1. **Demo Keys & Dev Flags:** Default private keys in `.env.example` and `docker-compose.yml` are standard public Foundry Anvil test keys (`#0`). **Never** use them on mainnet or public testnets with real funds. Disable `ENABLE_DEV_AUTH` and `ENABLE_WEBHOOK_SIMULATOR` in any public deployment.
2. **Smart Contracts:** ForkPlay contracts follow pull-pattern accounting, `ReentrancyGuard`, `SafeERC20`, and EIP-712 replay protections, but have **not** undergone an independent third-party mainnet security audit. Conduct a formal audit before deploying with real value.
3. **License Template:** [docs/FORKPLAY_REVENUE_SHARE_LICENSE.md](docs/FORKPLAY_REVENUE_SHARE_LICENSE.md) is a community template provided for informational purposes only and **does not constitute formal legal advice**. Have qualified legal counsel review any license before adopting it commercially.

For vulnerability reporting, see [SECURITY.md](SECURITY.md).
