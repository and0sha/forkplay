# ForkPlay

> **Open-source indie game platform for the agentic era: browser & native Rust desktop cartridge launcher, GitHub fork & AI-agent modding graphs (`@forkplay/mcp`), on-chain hierarchical revenue splits, Cloud Saves & WebRTC lobbies, multimodal neural discovery (`pgvector`), and Sankey royalty analytics.**

[![CI](https://img.shields.io/badge/CI-lint%20%7C%20typecheck%20%7C%20forge%20%7C%20cargo%20%7C%20e2e-emerald)](#ci--verification-commands)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Solidity](https://img.shields.io/badge/Solidity-%5E0.8.24-363636)](#core-features)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7+-3178C6)](#repository-layout)
[![Rust + Tauri v2](https://img.shields.io/badge/Rust-Tauri%20v2-orange)](#rust-desktop-app-tauri-v2)

ForkPlay is an open-source alternative to closed storefronts and rigid patronage platforms, designed from the ground up for creators, modders, and AI coding agents. Any author can publish a game built on **any engine or from scratch** (Rust/wgpu, C++/SDL2, Python, Godot, Unity, Unreal, Three.js/WebGL/WebGPU), run playable cartridges in a hardened browser sandbox or native **Rust (Tauri v2)** desktop shell, accept **USDC / Telegram `@wallet` / Tribute / Fiat-adapter** patronage, crowdfund **Issue-to-PR bounties**, and split revenue automatically up the fork DAG via pull-pattern smart contracts.

> **Configurable Branding & Localization:** Platform name, tagline, and domain are driven by environment variables (`APP_NAME`, `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_TAGLINE`, `NEXT_PUBLIC_APP_DOMAIN`) via `@forkplay/shared`. The tactile Cartridge Deck UI ships with built-in **`EN / RU / JA`** switching.

---

## Table of Contents

- [Core Features](#core-features)
- [Architecture Overview](#architecture-overview)
- [Quick Start (Docker Compose)](#quick-start-docker-compose)
- [Native Local Development](#native-local-development)
- [Rust Desktop App (Tauri v2)](#rust-desktop-app-tauri-v2)
- [AI Agent CLI & MCP Server (`@forkplay/mcp`)](#ai-agent-cli--mcp-server-forkplaymcp)
- [Multimodal Neural Embeddings (`pgvector`)](#multimodal-neural-embeddings-pgvector)
- [Seeded Demo World](#seeded-demo-world)
- [Repository Layout](#repository-layout)
- [CI & Verification Commands](#ci--verification-commands)
- [Security & Legal Disclaimers](#security--legal-disclaimers)

---

## Core Features

1. **Creator Patronage (USDC + Telegram `@wallet` / Tribute + Fiat-Ready Adapter)**
   - Multi-tier subscriptions and donations via **USDC** (`PatronageVault.sol` on EVM L2 / Base Sepolia / local Anvil) with `wagmi` + `viem`, **Telegram Tribute (`@tribute`)** with `trbt-signature` HMAC webhooks, and a PostgreSQL-persisted `PaymentProviderAdapter` (`checkout_sessions` with atomic `consumePayment()`).
   - Direct P2P crypto transfers on `/wallet` via **Telegram `@wallet`** (TON Connect 2.0 `ton_proof` Ed25519 + TON / USDT Jetton `0xf8a7ea5` + Wallet Pay), **Tribute**, and **EVM USDC**.
   - Pre-checkout **Revenue Split Breakdown** showing exact cents/USDC routed to the active creator, upstream ancestors, and referring curator.
   - **Safe Distribution & Storage Pipeline:** Allowlist-based `TrustTier` badges (`TRUSTED_OFFICIAL`, `COMMUNITY_VERIFIED`, `UNVERIFIED_WARNING`, `BLOCKED`), SSRF URL validation, mandatory SHA-256 checksums, automatic card freezing (`FROZEN`) on verified malware reports, plus pluggable **Local Disk / S3 / Cloudflare R2** upload storage backed by `MalwareScanner` (SHA-256, ZIP-bomb & SVG-XSS heuristics, optional ClamAV & VirusTotal).

2. **Browser Play Sandbox, Media Gallery & Game SDK v2.0**
   - Instant **`Play`** modal running web builds inside a strict `<iframe sandbox="allow-scripts allow-pointer-lock">` with CSP enforcement, safe ZIP extraction, and a `window.ForkPlay` v2.0 `postMessage` RPC bridge.
   - **Cloud Saves & Parent-Fork Migration:** Versioned player save slots stored in PostgreSQL with 1-click import of upstream saves when moving from a root game to a fork.
   - **Ghost Replays:** Shareable speedrun / score replay recordings scoped to either `local` project or full fork `lineage`.
   - **WebRTC & WebSocket Multiplayer Relay:** Built-in rooms and matchmaking (`HYBRID`, `WEBRTC_MESH`, `WS_RELAY`) supporting cross-fork sessions (`Allow Forks`), optional room passwords, Origin CSWSH validation, 4-hour HMAC `joinToken` auth, and `32 KB` / `64 msg/s` traffic limits.
   - **Media Gallery:** Screenshot, GIF, and video carousel per cartridge alongside 30-second visibility-gated Playtime Telemetry heartbeats.

3. **Full Rust Desktop Platform (`apps/desktop` — Tauri v2)**
   - Native **Rust + Tauri v2** desktop shell (`forkplay-desktop`) that loads the full ForkPlay platform UI when online and falls back to an offline **Native Deck** launcher (`EN / RU / JA`) for locally installed games.
   - **1-Click Native Installs & Integrity:** Downloads native builds (Python, Rust, C++, Godot, etc.), enforces **fail-closed SHA-256 verification** on archive & entrypoint, and blocks zip-slip, symlinks, and SSRF URLs.
   - **Isolated Launch & Telemetry:** Runs games with `env_clear()`, enforces Win32 `JobObject` process-tree cleanup on stop/exit, and streams 30-second verified playtime heartbeats via `/api/auth/desktop-token`.

4. **Interactive Fork, Mod & AI-Agent Hub (`@forkplay/mcp` + AI Fork-Diff)**
   - Visual `@xyflow/react` **Fork & Royalty DAG** (`Game A -> Fork B -> Fork C`) displaying split basis points (`bps`), verified GitHub lineage badges, and real playtime.
   - **Agent Context Pack & `@forkplay/mcp`:** Auto-generated `forkplay.json` manifest, standalone **MCP stdio server** and `forkplay` CLI for listing bounties, exporting context, running local Winnowing clone checks, and EIP-191 signing PRs/forks.
   - **AI Fork-Diff:** Cached structured Before/After diff summaries highlighting mechanics, assets, and code changes between parent and child cartridges.
   - **Real-Time Creator Notifications:** In-app, HMAC-signed Webhook, Telegram, and Email adapters triggered by GitHub webhooks (`fork`, `pull_request`, `check_suite`) or the local webhook simulator.

5. **On-Chain Hierarchical Revenue Split DAG (`RevenueSplitDAG.sol`)**
   - Flattened split tables precomputed at registration (`MAX_DEPTH = 8`, `sum(bps) == 10000`) with `O(depth)` gas and **zero dust loss**.
   - **Pull-pattern withdrawals:** Patronage payments credit `claimable[account][token]` balances on `RevenueSplitDAG` (and bounty settlements credit `claimable[account]` on `BountyEscrow`); recipients call `withdraw` protected by `ReentrancyGuard` and `SafeERC20`.
   - Enforces creator-defined `minUpstreamBps` and optional **1–2% curator referral splits** (`MAX_CURATOR_BPS = 200`).

6. **Creator Analytics (Sankey Revenue Graph & Retention Cohorts)**
   - Interactive SVG **Revenue Flow Sankey** diagram visualizing exact `bigint` micro-USDC streams from Direct USDC, downstream **Fork Royalties** (recursive `fork_edges` traversal), and **Curator Pools** into creator payouts.
   - **Retention Cohorts (`D1 / D7 / D30`):** Cohort curves and breakdown tables computed from verified playtime sessions.

7. **Time-Delayed Open Source & Issue-to-PR Bounties (`BountyEscrow.sol`)**
   - Gate dev builds, private GitHub branches (Octokit collaborator sync + manual fallback queue), and patron roadmap voting behind **time deadlines** or **USDC funding goals** that automatically unlock into `PUBLIC_FORKABLE`.
   - Crowdfund USDC pools onto GitHub Issues (`owner/repo#number`) with deadline refunds, competing EIP-191 PR claims (`AI-Agent Assisted` badge + co-author splits), and automated EIP-712 `ClaimApproval` payouts on PR merge.

8. **Multimodal Neural Discovery (`pgvector`), Anti-Parasite Provenance & Social Layer**
   - **Real Multimodal Neural Embeddings:** Persistent Python CUDA/CPU worker running **`BAAI/bge-m3`** (1024-D multilingual `EN / RU / JA` text) and **`google/siglip-base-patch16-384`** (768-D, `CLIPModel` fallback) for visual screenshot search & cross-modal matching, plus an optional **Gemini Embeddings** REST adapter (`gemini-embedding-001` / `gemini-embedding-2-preview`) over `pgvector` HNSW indexes.
   - **4-Channel `For You` Recommendations:** Fuses neural taste embeddings, fork-lineage affinity, collaborative filtering, and anti-slop playtime scores via RRF + MMR diversity.
   - **Anti-Parasite Provenance & Anti-Slop Gates:** Local **Winnowing (`k=25, w=16`) + 64-bit SimHash + Jaccard** clone detector (`@forkplay/provenance`), dispute arbitration queue, and on-chain **Listing Bond / Vouch** publishing gate (`ListingAndCurationStake.sol`).
   - **Community Social Layer:** Creator **Devlogs** (`PUBLIC` + server-masked `PATRON_ONLY`), **playtime-gated Reviews**, and fork-inheritable **Leaderboards & Achievements** (`scope=local` / `scope=lineage`).

---

## Architecture Overview

```text
+---------------------------------------------------------------------------------+
|  Web App (apps/web :3000)                  |  Rust Desktop App (apps/desktop)   |
|  Next.js 15 · React 19 · Tailwind v4       |  Tauri v2 · WebView2 · Native Deck |
|  Play Sandbox · Sankey · Cloud Saves       |  1-Click Install · SHA-256 Verify  |
|  WebRTC Lobby · Visual Search · EN/RU/JA   |  Isolated Launch · Win32 JobObject |
+---------------------+----------------------+-------------------+----------------+
                      | HTTP / WS / Session Cookies              | Desktop Token & IPC
                      v                                          v
+---------------------------------------------------------------------------------+
|                   Fastify 5 API, WS Relay & Workers (apps/api :3001)            |
| `ForkPlay` (Fastify 5 API, WS Relay & Workers) |
|  SIWE · GitHub OAuth · TON Proof · Dev Auth  |  Drizzle ORM (53 Tables)         |
|  WebRTC/WS Relay · S3/R2 + MalwareScanner    |  viem Indexer · Octokit Webhooks |
+----------+-------------------+------------------------+-------------------------+
           |                   |                        |
           v                   v                        v
+--------------------+  +---------------------+  +--------------------------------+
| PostgreSQL 16/18   |  | Python Neural Worker|  | Foundry Anvil / EVM L2 (:8545) |
| pgvector HNSW      |  | BGE-M3 (1024-D)     |  | MockUSDC · RevenueSplitDAG     |
| 53 Drizzle Tables  |  | SigLIP / CLIP (768) |  | PatronageVault · BountyEscrow  |
| (+ Redis BullMQ)   |  | (+ Gemini REST opt.)|  | ListingAndCurationStake        |
+--------------------+  +---------------------+  +--------------------------------+
                                                 ^
                                                 | MCP stdio / CLI (EIP-191)
                                          +------+-------------------------+
                                          | @forkplay/mcp (AI Agent Tools) |
                                          +--------------------------------+
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for full database schemas, contract invariants, neural embedding pipelines, Game SDK v2.0 protocol, and Rust desktop security model.

---

## Quick Start (Docker Compose)

Prerequisites: **Docker**, **Docker Compose v2**, and **Foundry** (or `pnpm contracts:install` on the host before starting `contracts-deploy`).

1. **Clone, install Solidity dependencies, and prepare environment variables:**

   ```bash
   git clone https://github.com/and0sha/forkplay.git
   cd forkplay
   pnpm contracts:install
   cp .env.example .env
   ```

   > **Demo Seeding:** `AUTO_SEED` defaults to `false`. To automatically seed the showcase demo world on first boot in local dev, set `AUTO_SEED=true` in `.env` (or run `pnpm db:seed` after startup).

2. **Start the local Anvil dev stack (`docker-compose.yml`):**

   ```bash
   docker compose up --build
   ```

This automatically:

- Starts `postgres` (`pgvector/pgvector:pg16`, port `5432`), `redis` (port `6379`), and `anvil` (port `8545`, chain ID `31337`) with persistent volumes and healthchecks.
- Runs `db-migrate` (`Dockerfile.api` `migrator` target) to apply all 11 Drizzle migrations (`0000`–`0010`) before the API starts.
- Runs `contracts-deploy` to deploy all 5 Solidity contracts onto Anvil via `DeployLocal.s.sol` (using cached `packages/contracts/lib` from `pnpm contracts:install`).
- Starts the Fastify API on **http://localhost:3001** (with isolated sandbox origin `SANDBOX_PUBLIC_URL=http://127.0.0.1:3001`).
- Builds and launches the Next.js frontend on **http://localhost:3000** (hydrating contract addresses dynamically from `/api/health`).

> **Production Compose (`docker-compose.prod.yml`):** Production deployments use `docker compose -f docker-compose.prod.yml up -d --build`, which runs `NODE_ENV=production`, omits Anvil/`contracts-deploy`, and strictly requires all non-default secrets, operational keys (`ORACLE_PRIVATE_KEY`, `REGISTRAR_PRIVATE_KEY`, `LOCKER_PRIVATE_KEY`, `ARBITRATOR_PRIVATE_KEY`, `SLASHER_PRIVATE_KEY`, `MANIFEST_SIGNING_PRIVATE_KEY`; note `RESOLVER` is an offline multisig/governance role), `GOVERNANCE_TIMELOCK_ADDRESS`, contract addresses, and distinct `SANDBOX_PUBLIC_URL` / `NEXT_PUBLIC_SANDBOX_URL` origins via `${VAR:?}` checks.

---

## Native Local Development

For local iteration without building app containers, install **Node.js >= 20**, **pnpm 10.x**, **Foundry** (`forge`, `anvil`, `cast`), and **PostgreSQL 16+** (Redis is optional; `apps/api` falls back to an in-process scheduler automatically). For local neural embeddings, also install Python 3.10+ with `torch`, `transformers`, `pillow`, and `numpy`.

### 1. Install dependencies & start infrastructure

**Linux / macOS:**

```bash
cp .env.example .env
pnpm install
pnpm contracts:install

# Start pgvector Postgres + Redis + Anvil via Docker (or use local native instances)
docker compose up -d postgres redis anvil
```

**Windows (PowerShell 5.1):**

```powershell
Copy-Item .env.example .env
$env:PATH = "$env:USERPROFILE\.foundry\bin;$env:PATH"
pnpm.cmd install
pnpm.cmd contracts:install

# Option A: Start containers
docker compose up -d postgres redis anvil

# Option B: Native PostgreSQL + native Foundry Anvil in a separate terminal:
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

## Rust Desktop App (Tauri v2)

Prerequisites: **Rust >= 1.82** (`cargo`, `rustfmt`, `clippy`) and platform WebView dependencies (Windows WebView2 is built into Windows 10/11).

```bash
cd apps/desktop/src-tauri

# Run Rust formatting, linter & integration test suite (8 tests)
cargo fmt --check
cargo clippy -- -D warnings
cargo test

# Build & launch the desktop app (connects to http://localhost:3000 & :3001 by default)
cargo run
```

Override endpoints with `FORKPLAY_WEB_URL`, `FORKPLAY_API_URL`, and `FORKPLAY_INSTALL_ROOT`. When the web server is offline, the desktop shell opens the built-in **Native Deck** UI to verify SHA-256 hashes and launch installed cartridges directly.

---

## AI Agent CLI & MCP Server (`@forkplay/mcp`)

Build `@forkplay/mcp` (`pnpm build`) and run agent workflows directly from a terminal or connect an MCP-compatible coding agent over stdio:

```bash
# List open bounties
pnpm --filter @forkplay/mcp exec forkplay bounties --status OPEN

# Fetch Agent Context Pack and write a split-compliant forkplay.json
pnpm --filter @forkplay/mcp exec forkplay context coral-drift --write-manifest

# Run local Winnowing/SimHash clone check against a parent before publishing
pnpm --filter @forkplay/mcp exec forkplay check . --parent coral-drift

# Sign & submit a competing PR claim with EIP-191
pnpm --filter @forkplay/mcp exec forkplay sign-pr --bounty <id> --pr 42 --ai --submit

# Start the stdio MCP server for AI coding agents
pnpm --filter @forkplay/mcp exec forkplay mcp --api http://127.0.0.1:3001
```

See [docs/AGENT_MODDING_PROTOCOL.md](docs/AGENT_MODDING_PROTOCOL.md) for manifest rules and agent integration guidelines.

---

## Multimodal Neural Embeddings (`pgvector`)

In `development` and `production`, `apps/api` defaults to **`EMBEDDING_PROVIDER=neural-local`** and **`VISUAL_EMBEDDING_PROVIDER=neural-local`**, spawning a persistent Python JSON-RPC worker ([neural_embedder.py](apps/api/python/neural_embedder.py)) that auto-detects CUDA GPU or CPU:

- **Text model:** `BAAI/bge-m3` (`1024-D`, multilingual `EN / RU / JA`, fallback `unsloth/bge-small-en-v1.5`)
- **Vision & cross-modal model:** `google/siglip-base-patch16-384` (`768-D`, fallback `openai/clip-vit-base-patch32`)
- **Cloud alternative (Gemini):** Set `EMBEDDING_PROVIDER=gemini`, `VISUAL_EMBEDDING_PROVIDER=gemini`, and `GEMINI_API_KEY=<key>` to use `gemini-embedding-001` / `gemini-embedding-2-preview` (`768-D`).
- **Lightweight deterministic mode (tests / low-RAM hosts):** Set `EMBEDDING_PROVIDER=hybrid-local` and `VISUAL_EMBEDDING_PROVIDER=local-grid`.

Self-test the local PyTorch worker anytime:

```bash
python apps/api/python/neural_embedder.py --self-test
```

---

## Seeded Demo World

When `AUTO_SEED=true` (or via `pnpm db:seed`), ForkPlay provisions a complete end-to-end showcase across PostgreSQL and Anvil:

- **3-Level Royalty Tree (`60% / 25% / 15%`) with Playable Cartridges & Media Gallery:**
  - `coral-drift` (**Coral Drift** — sunlit underwater coral reef WebGL/GLSL sandbox, `minUpstreamBps: 1500`, seeded Sankey & retention cohorts)
  - `whale-slam` (**Whale Slam** — cel-shaded anime whale slam-redraw arcade, `MOD` of `coral-drift`, `upstreamBps: 3750`)
  - `juniwick-planets` (**Juniwick Planets** — cozy pastel 3D mini-planet diorama builder, `TOTAL_CONVERSION` of `whale-slam`, `upstreamBps: 4000` → 60% creator / 25% parent / 15% root)
- **Time-Delayed Open Source + Native Desktop Bundle:** `eyes-of-a-squirrel` (**Eyes of a Squirrel** — 2,479 lines of procedural Python across 28 scripts) with gated dev builds, countdown timer, funding goal release, active patron subscription, roadmap voting, and a runnable signed native package (`eyes-of-a-squirrel-native-v0.9.0.zip`) for the Rust desktop launcher.
- **Crowdfunded Bounty:** `500 MockUSDC` pooled on-chain in `BountyEscrow` across 3 contributors for an issue on `coral-drift`, with 2 competing PRs (one tagged `AI-Agent Assisted`).
- **Curator Stake (2% Split):** Verified curator list (_"Opus 5.6 Showcase Gems"_) with `50 MockUSDC` staked on `juniwick-planets` earning `200 bps` (2%) on referred payments.
- **Caught Parasitic Fork:** `coral-reef-rip` uploaded without an upstream split, flagged `SUSPECTED_PARASITE` against `coral-drift` by the Winnowing/SimHash detector, with an open dispute and creator alert.

---

## Repository Layout

```text
forkplay/
├── .github/workflows/ci.yml              # Lint, typecheck, build, Forge, cargo audit, unit/integration & E2E CI
├── docker-compose.yml                    # Local dev/demo container stack (pgvector + Redis + Anvil + db-migrate)
├── docker-compose.prod.yml               # Hardened production container stack (strict ${VAR:?} secrets, no Anvil)
├── Dockerfile.api                        # Multi-stage @forkplay/api image (base, builder, migrator, runner)
├── Dockerfile.web                        # Multi-stage @forkplay/web image
├── ARCHITECTURE.md                       # System architecture, 53-table DB schema & contract math
├── CONTRIBUTING.md                       # Development workflow & PR guidelines
├── SECURITY.md                           # Threat model & responsible disclosure
├── LICENSE                               # MIT License for the ForkPlay platform
├── docs/
│   ├── AGENT_MODDING_PROTOCOL.md         # Guide for AI coding agents & modders
│   └── FORKPLAY_REVENUE_SHARE_LICENSE.md # Source-available revenue-share license template
├── packages/
│   ├── contracts/                        # Solidity ^0.8.24 + Foundry unit/fuzz/invariant tests
│   ├── shared/                           # Zod schemas, forkplay.json, split math, ABIs & EN/RU/JA i18n
│   ├── provenance/                       # Winnowing/SimHash clone detector, Fork-Diff, visual & ranking
│   └── mcp/                              # @forkplay/mcp stdio server & `forkplay` agent CLI
├── apps/
│   ├── api/                              # Fastify 5 API, WS Relay, Drizzle (53 tables, 0000–0010), Python embedder
│   ├── web/                              # Next.js 15 App Router, Play Sandbox, Sankey, React Flow DAG
│   └── desktop/                          # Rust + Tauri v2 native desktop platform & Cartridge Deck shell
└── e2e/                                  # Playwright full-stack E2E suite (scenarios 1–9 + UI)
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

# Rust desktop & Python neural/native checks
cd apps/desktop/src-tauri && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
python apps/api/python/neural_embedder.py --self-test
python apps/api/assets/eyes-of-a-squirrel-native/squirrel_world/main.py --headless-check
```

On Windows PowerShell 5.1, run `pnpm.cmd <script>`, use `;` instead of `&&`, and pass `$env:RPC_URL = 'http://127.0.0.1:18545'` during `pnpm.cmd test` if a separate live Anvil node is running on port `8545`.

---

## Security & Legal Disclaimers

1. **Demo Keys & Dev Flags:** Default private keys in `.env.example` and `docker-compose.yml` are standard public Foundry Anvil test keys (`#0`). **Never** use them on mainnet or public testnets with real funds. Disable `ENABLE_DEV_AUTH` and `ENABLE_WEBHOOK_SIMULATOR` in any public deployment.
2. **Smart Contracts:** ForkPlay contracts follow pull-pattern accounting, `ReentrancyGuard`, `SafeERC20`, and EIP-712 replay protections, but have **not** undergone an independent third-party mainnet security audit. Conduct a formal audit before deploying with real value.
3. **License Template:** [docs/FORKPLAY_REVENUE_SHARE_LICENSE.md](docs/FORKPLAY_REVENUE_SHARE_LICENSE.md) is a community template provided for informational purposes only and **does not constitute formal legal advice**. Have qualified legal counsel review any license before adopting it commercially.

For vulnerability reporting, see [SECURITY.md](SECURITY.md).
