# Security Policy & Threat Model

## 1. Threat Model & Mitigations

ForkPlay handles on-chain USDC patronage, crowdfunded bounty escrows, sandboxed browser games, native desktop downloads, GitHub webhooks, AI/ML search workers, and user telemetry. Below are the security invariants enforced across all layers.

### 1.1 Smart Contracts, Custody & Operational Separation (`packages/contracts`)

- **Pull Pattern & Bounded Gas (`RevenueSplitDAG.sol`):**
  - Fork depth is strictly bounded to `MAX_DEPTH = 8`.
  - Split tables (`getInternalSplits`, `getEffectiveNode`) are resolved dynamically along the ancestor chain in `O(MAX_DEPTH)` without unbounded descendant recursion, coalescing duplicate payout addresses and enforcing `MIN_DIRECT_PARENT_BPS` so multi-hop forks cannot zero out the direct parent's share.
  - `routePayment()` credits pull-based `claimable[account][token]` balances without pushing external ERC-20 transfers in loops; `withdraw(token)` zeroes balances **before** `SafeERC20.safeTransfer` under `ReentrancyGuard`.
  - `registerProject()` requires `msg.sender == payout || authorizedRegistrars[msg.sender] || msg.sender == owner()`. Only `node.payout` may call `updatePayoutAddress()`.
  - Reducing `arbitrationTimelockSeconds` requires waiting the active timelock period; `_executeAttach()` clears `pendingAttachments[childId]`; `sweepExcess()` recovers stray ERC-20 transfers without touching `accountedBalances`.
- **Patronage Vault (`PatronageVault.sol`):**
  - Enforces `MIN_SUBSCRIPTION_AMOUNT` (`1 USDC`) and `MAX_BILLING_PERIOD` (`365 days`), supports on-chain `TierConfig` pricing/duration enforcement and EIP-712 `subscribeWithSig` quotes, and includes `sweepExcess()` for accidental non-USDC tokens.
- **Bounty Escrow (`BountyEscrow.sol`):**
  - Uses EIP-712 domain separation (`"ForkPlayBountyEscrow"`, `"1"`, `chainId`, `verifyingContract`) and signs `(bountyId, recipientsHash, prNumber, nonce, sigExpiry)`.
  - `createBountyWithSig()` requires `msg.sender == creator` to prevent front-running.
  - `claimBountyWithSig()` requires `!usedNonces[nonce]`, `block.timestamp <= sigExpiry`, and `block.timestamp <= b.deadline`.
  - `challengeBountyClaim()` remains callable even when paused and requires contributor stake + `challengeBondUsdc`; `ownerCancelPendingClaim()` prevents deadlock of disputed escrows.
  - PR claims on the API verify an EIP-191 signature over `ForkPlayBountyPR:${bountyId}:${prNumber}:${prAuthorWallet.toLowerCase()}` via `viem.verifyMessage`.
- **Listing & Curation Stakes (`ListingAndCurationStake.sol`):**
  - `postListingBond()` verifies authorization via `splitDag` payout ownership, `authorizedLockers`, or `owner()`.
  - `requestUnstakeCuration()` immediately revokes active referral eligibility when unbonding starts; `slashCuration()` credits `withdrawableRefunds` via pull pattern so blacklisted addresses cannot brick slashing.
- **Governance & Signer Isolation (`Deploy.s.sol`):**
  - Production deployments require non-zero `GOVERNANCE_TIMELOCK_ADDRESS` (`Ownable2Step` ownership transfer across all 4 contracts) and separate operational signer keys (`REGISTRAR_PRIVATE_KEY`, `LOCKER_PRIVATE_KEY`, `ARBITRATOR_PRIVATE_KEY`, `SLASHER_PRIVATE_KEY`, `ORACLE_PRIVATE_KEY`, `MANIFEST_SIGNING_PRIVATE_KEY`) so the hot API never holds contract `owner()` keys in memory (`RESOLVER` is an offline multisig/governance role never held by the API).
  - `PatronageVault.subscribe()` is fail-closed on active `TierConfig`, `subscribeWithSig()` verifies EIP-712 `TierQuote` signatures from `quoteSigner`, and `BountyEscrow` credits challenged bond refunds via pull-pattern `claimable` balances with `sweepExcess()` preserving accounted balances.

### 1.2 Sandbox Origin Isolation, Web Security Headers & CSRF

- **Cross-Origin Sandbox Isolation (`apps/api/src/routes/sandbox.ts`, `apps/web/next.config.ts`):**
  - Next.js excludes `/api/sandbox/*` from its same-origin `/api/*` proxy rewrite and issues a 307 redirect to the isolated `SANDBOX_PUBLIC_URL` origin.
  - `/api/sandbox/:slug/index.html` and `/assets/*` emit `Content-Security-Policy: sandbox allow-scripts ...` (plus `allow-pointer-lock` only when enabled; never `allow-same-origin`, `allow-popups`, `allow-top-navigation`, or `allow-forms`).
  - Sandbox routes never honor ambient `forkplay_session` cookies; non-`PUBLIC` draft previews require a short-lived HMAC-SHA256 `previewToken` scoped to `{ projectId, slug, sub, exp }`.
  - Non-sandbox API responses set `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` and `X-Content-Type-Options: nosniff`.
- **Next.js Security Headers & CSRF Protection (`apps/web/next.config.ts`, `apps/api/src/app.ts`):**
  - Next.js disables `X-Powered-By` (`poweredByHeader: false`) and sets `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy`.
  - Cookie-authenticated state-changing API requests (`POST`/`PUT`/`PATCH`/`DELETE`) enforce `Sec-Fetch-Site`, `Origin`/`Referer` allowlist validation, and double-submit `X-CSRF-Token` comparison against the `forkplay_csrf` cookie using constant-time `timingSafeEqual`.
- **Multiplayer Transport Consent & Auth (`apps/api/src/services/multiplayer-relay.ts`, `PlaySandboxModal.tsx`):**
  - WebSocket connections authenticate via first-frame `{ type: "AUTH", token }` or `Sec-WebSocket-Protocol` (`forkplay-v1` / `forkplay-token.<token>`), never via `?token=` URL query parameters.
  - Joining or hosting a room from inside the sandbox iframe requires explicit host-UI confirmation and lineage verification, and P2P WebRTC is opt-in (defaulting to server-relayed `WS_RELAY` to avoid STUN IP disclosure).

### 1.3 Authentication, Token Scoping, Revocation & Proxy Trust

- **Safe-by-Default Flags (`apps/api/src/config/env.ts`):**
  - `ENABLE_DEV_AUTH`, `ENABLE_WEBHOOK_SIMULATOR`, `AUTO_SEED`, and `TRUST_PROXY` all default to `false`.
  - In `NODE_ENV=production`, `validateProductionEnv()` refuses startup if `CHAIN_ID === 31337`, contract addresses are unconfigured, default Anvil keys or dev secrets are present, `GITHUB_TOKEN` is missing, or dev shortcuts are enabled.
- **Token Scoping & Revocation (`apps/api/src/services/auth/session.ts`):**
  - Tokens with `scope: "desktop"` are restricted strictly to desktop endpoints (`GET /api/auth/me`, `POST /api/telemetry/sessions/*`, `GET /api/releases/:assetId/access`, `GET /api/projects/:slug/native-*`) and cannot access general API routes or mint new tokens.
  - Session and desktop tokens embed `ver: user.tokenVersion`; logout and revocation increment `users.tokenVersion`, immediately invalidating all previously issued tokens.
  - OAuth `state` and SIWE cookie `nonce` comparisons use SHA-256 constant-time `timingSafeEqual`.

### 1.4 ForkPlay Desktop Hardening (`apps/desktop/src-tauri`)

- **WebView & IPC Confinement:**
  - `withGlobalTauri` is disabled (`false`), `ui/` scripts and styles are externalized without `'unsafe-inline'`, and `on_navigation` blocks navigation away from `web_base_url` or into `/api/sandbox/*` and `/api/uploads/*`.
  - `api_base_url` is fixed at startup (`set_desktop_auth` cannot override it), `auth_token` uses `Zeroizing` memory wiping and is redacted in `Debug` output, and commands verify the calling window's origin and prompt for native OS user confirmation before installing or launching native games.
- **Supply-Chain, Ed25519 Manifests, SSRF, ZIP-Bomb & Integrity Verification:**
  - `install_native_game` requires a valid UUID `asset_id`, fetches authoritative URL, SHA-256, `runtime`, `entrypoint`, `args`, `trustTier`, and Ed25519-signed canonical manifest from `api_base_url/api/releases/{asset_id}/access`, verifies the Ed25519 signature against the embedded trusted public key before extraction, and prompts via native OS confirmation (`MessageBoxW` on Windows / absolute-path clean-env dialogs on Unix) after verification.
  - Local receipt HMAC keys are protected via Windows DPAPI (`CryptProtectData`/`CryptUnprotectData`) or `0600` isolated paths outside launched game environments.
  - HTTP requests use a custom `SsrfSafeDnsResolver` pinning validated non-private IPv4/IPv6 addresses with redirects disabled, send `X-Release-Access-Token` for gated same-origin downloads, and enforce bounded ZIP extraction limits.

### 1.5 `@forkplay/mcp` Agent Security (`packages/mcp`)

- **Fixed Origin & Workspace Confinement:**
  - All 6 MCP tools omit `apiBaseUrl` and `privateKey` from their input schemas; `ForkPlayMcpServer` locks `apiBaseUrl` at initialization and reads signing keys solely from `FORKPLAY_PRIVATE_KEY` (or `--key-file` / `--token-file` in CLI, never `--key`/`--token` argv).
  - Local file reads/uploads resolve paths with `fs.realpath` + `fs.lstat` (rejecting symlinks and paths outside `workspaceRoot`), and `authenticateWithPrivateKey()` derives SIWE `domain` and `uri` strictly from the configured `apiBaseUrl` with validated nonces.
  - Stdio JSON-RPC enforces a 1 MB line limit, bounded concurrency, strict notification suppression, API request timeouts, and `wx` exclusive file writes unless `--force` is passed.

### 1.6 Payments, Webhooks, Provenance, Paywall & AI/ML Isolation

- **Payments & Indexer (`apps/api`):**
  - Checkout sessions bind `buyerId` and `curatorRefId` and execute `consumePayment()` inside the DB transaction; Stripe uses the live REST adapter when `STRIPE_SECRET_KEY` is configured and enforces timestamp freshness (`<= 300s`), currency, amount, and idempotency.
  - `TELEGRAM_WALLET_PAY` verifies strictly against `transfer.externalOrderId` via Wallet Pay API; TON/USDT transfers verify via `/v2/events/{txHash}` with canonical hashes, `stateInit.code` allowlists, and replay protection; `INDEXER_CONFIRMATIONS` is enforced on non-local chains alongside `subscription_payments` and `pg_advisory_xact_lock` deployer TX serialization.
- **GitHub Webhooks & Repository Verification:**
  - `POST /api/webhooks/github` requires `X-GitHub-Delivery`, verifies `X-Hub-Signature-256` with `timingSafeEqual`, requires `conclusion === "success"` on `check_suite`, and checks `pr.user.login` against the submitter's verified `githubLogin`.
  - GitHub collaborator grants/revocations require `githubRepoVerified === true` and `PUBLIC` discovery status.
- **Gated Assets, Malware Scanning & Provenance:**
  - `GET /api/uploads/files/*`, `/api/releases/:assetId/access`, `/native-manifest`, and `/native-bundle` fail closed on unscanned, quarantined (`FROZEN`/`BANNED`/`SUSPECTED_PARASITE`), or unauthorized `GATED` assets (`Cache-Control: private, no-store`).
  - `MalwareScanner` validates trailing ZIP EOCD headers, rejects unsupported compression/symlinks, enforces strict SVG sanitization, and fails closed when ClamAV or VirusTotal is configured and unreachable.
  - `scanProjectProvenance()` checks non-ancestor references with `{ hasUpstream: false }` (blocking self-fork parasite bypasses), uses extension-aware comment stripping and per-file Winnowing sampling, and protects public `/fork-diff` endpoints against `DRAFT` leaks and cache stampedes.
- **AI/ML Worker & Vector Search:**
  - Python `neural_embedder.py` runs under a minimal environment variable allowlist (no database, session, GitHub, Stripe, or blockchain private keys), bounded RPC line/queue/timeout limits, `defusedxml`/depth/vertex caps, `x-goog-api-key` header auth for Gemini, and model-scoped `pgvector` HNSW queries.

### 1.7 Anti-Sybil Telemetry & Discovery Hygiene

- Telemetry heartbeats bind sessions to `session.userId`, enforce `TRUST_PROXY=false` by default with HMAC-hashed `ipHash`, clamp elapsed intervals to `[0, 120]` seconds, reject `< 10s` polling, `> 12h` sessions, and `> 3` concurrent sessions per IP hash, and gate auto-freeze malware reports to active project patrons or mature accounts.
- Public discovery requires a slashable USDC `ListingBond` or verified `Vouch` and centralizes `PUBLIC` visibility filtering across catalog, lineage, creator analytics, and fork endpoints.

---

## 2. Deployment Hardening Checklist

Before deploying ForkPlay to any public or production environment:

1. **Replace all default secrets and keys** from `.env.example` (`DEPLOYER_PRIVATE_KEY`, `ORACLE_PRIVATE_KEY`, `SESSION_SECRET`, `GITHUB_WEBHOOK_SECRET`, `REDIS_PASSWORD`, `MANIFEST_SIGNING_PRIVATE_KEY`).
2. **Isolate governance & operational keys:** Set `GOVERNANCE_TIMELOCK_ADDRESS` so `Deploy.s.sol` transfers contract `owner()` via `Ownable2Step`, and provision dedicated `REGISTRAR_PRIVATE_KEY`, `LOCKER_PRIVATE_KEY`, `ARBITRATOR_PRIVATE_KEY`, `SLASHER_PRIVATE_KEY`, and `ORACLE_PRIVATE_KEY` signers in KMS/HSM without passing `DEPLOYER_PRIVATE_KEY` (or the offline `RESOLVER` governance role key) to `docker-compose.prod.yml`.
3. **Separate the sandbox origin:** Configure `SANDBOX_PUBLIC_URL` and `NEXT_PUBLIC_SANDBOX_URL` on a distinct origin/domain from `WEB_PUBLIC_URL` (e.g., `http://127.0.0.1:3001` locally vs `http://localhost:3000`, or a dedicated sandbox subdomain in production) so untrusted game HTML never shares cookies or origin privileges with the main web app.
4. **Enforce production flags:** Use `docker-compose.prod.yml` with `NODE_ENV=production`, `ENABLE_DEV_AUTH=false`, `ENABLE_WEBHOOK_SIMULATOR=false`, `AUTO_SEED=false`, configure `TRUST_PROXY` accurately for your ingress topology, and set `INDEXER_CONFIRMATIONS >= 3`.
5. **Audit smart contracts:** ForkPlay contracts have not been independently audited for mainnet value; conduct a formal third-party audit before deploying outside testnets/local chains.

---

## 3. CI & Supply-Chain Controls

- `.github/workflows/ci.yml` restricts default token scope via `permissions: { contents: read }`, pins all GitHub Actions to 40-character commit SHAs, pins Docker base and test service images (`node:22-alpine`, `pgvector/pgvector:pg16`, `redis:7-alpine`, `ghcr.io/foundry-rs/foundry:v1.1.0`) by manifest digest, pins Python ML dependencies in `apps/api/python/requirements-ml.txt`, and executes workspace lint/typecheck/build, `pnpm audit --prod --audit-level=high`, `cargo-audit`, Foundry contract tests, Rust `cargo fmt`/`clippy`/`test`, Python ML & headless game checks, `pgvector` Drizzle migrations (`0000`–`0010`), Docker `migrator`/`api`/`web` smoke builds + Compose config validation, and Playwright full-stack E2E tests.

---

## 4. Responsible Disclosure

If you discover a security vulnerability in ForkPlay:

- **Do not** open a public GitHub issue with exploit details.
- Report the issue privately to the maintainers via GitHub Security Advisories (**Security -> Advisories -> Report a vulnerability**) or email the project maintainers directly.
- Include reproduction steps, affected files/contracts, and potential impact. We aim to acknowledge reports within **48 hours** and coordinate a fix before public disclosure.
