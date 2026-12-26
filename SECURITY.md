# Security Policy & Threat Model

## 1. Threat Model & Mitigations

ForkPlay handles on-chain USDC patronage, crowdfunded bounty escrows, executable game downloads, GitHub webhooks, and user telemetry. Below are the core security invariants built into the architecture.

### 1.1 Smart Contract Pull Pattern & Gas Bounds (`RevenueSplitDAG.sol`)

- **Threat:** Denial-of-Service (DoS) or gas-limit exhaustion if a malicious recipient contract reverts on `transfer()`, or if a fork chain grows arbitrarily deep.
- **Mitigation:**
  - Fork depth is strictly bounded to `MAX_DEPTH = 8`.
  - Flattened split tables are precomputed at `registerProject()` time, coalescing duplicate payout addresses and assigning integer remainder bps to index `0` (`sum(bps) == 10_000`).
  - `routePayment()` credits pull-based `claimable[account][token]` balances without pushing external ERC-20 transfers in loops.
  - `withdraw(token)` zeroes `claimable[msg.sender][token]` **before** `SafeERC20.safeTransfer`, guarded by OpenZeppelin `ReentrancyGuard`.
  - `registerProject()` prevents front-running/squatting by requiring `msg.sender == payout || authorizedRegistrars[msg.sender] || msg.sender == owner()`.

### 1.2 EIP-712 Bounty Payout & EIP-191 PR Ownership (`BountyEscrow.sol`)

- **Threat:** Signature replay across bounties/chains, claim-vs-refund race conditions after deadlines, or hijacking another developer's PR payout.
- **Mitigation:**
  - `BountyEscrow` uses EIP-712 domain separation (`"ForkPlayBountyEscrow"`, `"1"`, `chainId`, `verifyingContract`) and signs `(bountyId, recipientsHash, prNumber, nonce, sigExpiry)` where `recipientsHash = keccak256(abi.encode(recipients, bps))`.
  - `claimBountyWithSig()` requires `!usedNonces[nonce]`, `block.timestamp <= sigExpiry`, and `block.timestamp <= b.deadline` (preventing post-deadline race conditions against contributor `refund()`).
  - PR claims on the API verify an EIP-191 signature over the canonical string `ForkPlayBountyPR:${bountyId}:${prNumber}:${prAuthorWallet.toLowerCase()}` via `viem.verifyMessage`.

### 1.3 SSRF Prevention & Binary Distribution Hygiene (`packages/provenance/src/link-safety.ts`)

- **Threat:** Server-Side Request Forgery (SSRF) via user-configured notification `WEBHOOK` URLs, or distribution of malicious executables disguised as game builds.
- **Mitigation:**
  - Link-safety validation rejects non-HTTP(S) schemes (`javascript:`, `data:`, `file:`) and private, loopback, or link-local IP ranges/hostnames (`127.0.0.1`, `localhost`, `10.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `::1`).
  - Release assets are classified into trust tiers (`TRUSTED_OFFICIAL`, `COMMUNITY_VERIFIED`, `UNVERIFIED_WARNING`, `BLOCKED`) against curated hosting allowlists, flag dangerous binary extensions (`.exe`, `.msi`, `.bat`, `.cmd`, `.ps1`, `.scr`, `.vbs`), and enforce SHA-256 checksums for `BUILD_BINARY` assets.

### 1.4 GitHub Webhook HMAC Verification & Simulator Gating

- **Threat:** Forged `pull_request` merge payloads triggering unauthorized `BountyEscrow` payouts.
- **Mitigation:**
  - `POST /api/webhooks/github` verifies `X-Hub-Signature-256` against `GITHUB_WEBHOOK_SECRET` using constant-time `crypto.timingSafeEqual` over the raw request body.
  - The local demo simulator (`POST /api/webhooks/github/simulate`) is disabled by default unless `ENABLE_WEBHOOK_SIMULATOR=true`, and `POST /api/auth/dev-login` is blocked whenever `NODE_ENV=production` or `ENABLE_DEV_AUTH !== 'true'`.

### 1.5 Gated Asset Authorization & Auto-Freeze

- **Threat:** Unauthenticated scraping of patron-only dev builds or continued distribution of reported malware.
- **Mitigation:**
  - Public project endpoints omit gated release URLs unless the caller is authenticated as the creator, a moderator, or an active `Subscription` patron.
  - `GET /api/releases/:assetId/access` enforces active subscription checks and immediately returns `403` when a project's `discoveryStatus` is `FROZEN` or `BANNED`.
  - Reaching `>= 3` unique open `malware_reports` (or `1` moderator report) atomically freezes the project (`FROZEN`) and alerts the creator.

### 1.6 Anti-Sybil Playtime Telemetry & Spam Prevention

- **Threat:** Bot farms inflating playtime metrics or flooding the catalog with AI-generated clones.
- **Mitigation:**
  - Telemetry heartbeats clamp elapsed intervals to `[0, 120]` seconds, detect sub-10s polling, `> 12h` continuous sessions, and `> 3` concurrent sessions per `ipHash`, and reject unverified sessions (`sybilScore >= 0.6`).
  - Public discovery requires a slashable USDC `ListingBond` or a `Vouch` from a verified creator/curator, while Winnowing/SimHash provenance scanning flags unattributed clones (`SUSPECTED_PARASITE`).

---

## 2. Deployment Hardening Checklist

Before deploying ForkPlay to any public or production environment:

1. **Replace all default secrets and keys** from `.env.example` (`DEPLOYER_PRIVATE_KEY`, `ORACLE_PRIVATE_KEY`, `SESSION_SECRET`, `GITHUB_WEBHOOK_SECRET`).
2. **Disable development shortcuts:** Set `NODE_ENV=production`, `ENABLE_DEV_AUTH=false`, `ENABLE_WEBHOOK_SIMULATOR=false`, and `AUTO_SEED=false`.
3. **Rotate & isolate `ORACLE_PRIVATE_KEY`:** Keep the bounty oracle signer key in a dedicated secret manager (KMS/HSM) separate from deployment keys.
4. **Audit smart contracts:** ForkPlay contracts have not been independently audited for mainnet value; conduct a formal third-party audit before deploying outside testnets/local chains.

---

## 3. Responsible Disclosure

If you discover a security vulnerability in ForkPlay:

- **Do not** open a public GitHub issue with exploit details.
- Report the issue privately to the maintainers via GitHub Security Advisories (**Security -> Advisories -> Report a vulnerability**) or email the project maintainers directly.
- Include reproduction steps, affected files/contracts, and potential impact. We aim to acknowledge reports within **48 hours** and coordinate a fix before public disclosure.
