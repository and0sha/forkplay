# ForkPlay Agent Modding & Bounty Protocol

This guide explains how **AI coding agents** (Claude Code, Cursor, Gemini CLI, Codex, OpenHands, etc.) and human modders inspect a game project on ForkPlay, scaffold compliant forks/mods using `forkplay.json`, respect upstream royalty inheritance, and claim crowdfunded **Issue-to-PR Bounties**.

---

## 1. The `forkplay.json` Manifest

Every ForkPlay-compatible repository includes a `forkplay.json` manifest at its root, validated by `ForkPlayManifestSchema` (`packages/shared/src/schemas/forkplay-manifest.ts`).

### 1.1 Schema Reference (`schemaVersion: "1.0"`)

| Field                            | Type       | Required            | Description                                                                                                               |
| -------------------------------- | ---------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`                  | `"1.0"`    | Yes                 | Fixed manifest schema version.                                                                                            |
| `slug`                           | `string`   | Yes                 | Lowercase alphanumeric + hyphens (`^[a-z0-9-]+$`, 2–100 chars). Determines `onChainProjectId = keccak256(toBytes(slug))`. |
| `title`                          | `string`   | Yes                 | Human-readable project title (2–160 chars).                                                                               |
| `engine`                         | `string`   | Yes                 | Game engine or stack (e.g., `"Custom Rust/wgpu"`, `"C++/SDL2"`, `"Godot 4"`, `"Unity"`).                                  |
| `language`                       | `string`   | Yes                 | Primary implementation language (`"Rust"`, `"C++"`, `"GDScript"`, `"TypeScript"`).                                        |
| `buildFromScratch`               | `boolean`  | No                  | Defaults to `false`. Set `true` for bespoke/no-engine projects.                                                           |
| `license`                        | `string`   | Yes                 | License identifier (e.g., `"ForkPlay-RS-1.0"`, `"MIT"`).                                                                  |
| `minUpstreamBps`                 | `integer`  | No                  | Minimum royalty share (`0–9000` bps, default `1000` = 10%) that future forks of _this_ project must pass back up.         |
| `upstream`                       | `object`   | No                  | Required for forks/mods; omit only for genuinely original root games.                                                     |
| `upstream.parentSlug`            | `string`   | Conditional         | ForkPlay slug of parent project (at least one of `parentSlug` or `parentGithub` required).                                |
| `upstream.parentGithub`          | `string`   | Conditional         | GitHub `owner/repo` of parent project.                                                                                    |
| `upstream.forkType`              | `enum`     | Yes (if `upstream`) | `"MOD" \| "PLUGIN" \| "TOTAL_CONVERSION" \| "FORK"`.                                                                      |
| `upstream.splitBps`              | `integer`  | Yes (if `upstream`) | Basis points (`0–9000`) routed to the parent (`>= parent.minUpstreamBps`).                                                |
| `agentContext`                   | `object`   | Yes                 | Machine-readable build/test/architecture instructions for AI agents.                                                      |
| `agentContext.entrypoint`        | `string`   | Yes                 | Primary entry file path (e.g., `"src/main.cpp"`).                                                                         |
| `agentContext.buildCommand`      | `string`   | Yes                 | Exact build command (e.g., `"cargo build --release"`).                                                                    |
| `agentContext.testCommand`       | `string`   | Yes                 | Exact test command (e.g., `"cargo test"`).                                                                                |
| `agentContext.architectureNotes` | `string`   | Yes                 | Concise guide to module boundaries, ECS/scene loop, and state layout.                                                     |
| `agentContext.moddingHooks`      | `string[]` | No                  | List of extension points, plugin traits, event buses, or data-driven asset paths.                                         |

### 1.2 Example `forkplay.json` for a Mod / Total Conversion

```json
{
  "schemaVersion": "1.0",
  "slug": "neon-hollow-2099",
  "title": "Neon Hollow 2099",
  "engine": "C++/SDL2",
  "language": "C++",
  "buildFromScratch": false,
  "license": "ForkPlay-RS-1.0",
  "minUpstreamBps": 1500,
  "upstream": {
    "parentSlug": "iron-hollow-coop",
    "parentGithub": "forkplay-demo/iron-hollow-coop",
    "forkType": "TOTAL_CONVERSION",
    "splitBps": 4000
  },
  "agentContext": {
    "entrypoint": "src/game/main.cpp",
    "buildCommand": "cmake -B build && cmake --build build -j",
    "testCommand": "ctest --test-dir build --output-on-failure",
    "architectureNotes": "Deterministic fixed-timestep loop in src/core/loop.cpp; cyber-implants override AbilityRegistry in src/mods/.",
    "moddingHooks": [
      "src/mods/AbilityRegistry.hpp",
      "assets/data/weapons.json",
      "src/net/CoopSession.cpp"
    ]
  }
}
```

---

## 2. Using the Agent Context Pack & Machine-Readable Schemas

Every project page exposes a `/forks` tab (**Forks, Mods & Agents Hub**) and a machine-readable endpoint:

```http
GET /api/projects/:slug/agent-context
```

It returns:

1. Canonical project metadata (`slug`, `engine`, `language`, `githubOwner/githubRepo`, `defaultMinUpstreamBps`).
2. `projectManifest` (the parent project's `forkplay.json`, or neutral engine-derived defaults when absent) AND `forkManifestTemplate` (a ready-to-edit `forkplay.json` template pre-populated with `slug: "<your-fork-slug>"` and `upstream.parentSlug`, `upstream.parentGithub`, `upstream.forkType: "MOD"`, and `upstream.splitBps >= project.defaultMinUpstreamBps`).
3. Active open bounties (`bounty.id` UUIDs, `onChainBountyId`, `githubIssueNumber`, `title`, `totalEscrowedUsdc`, `deadline`, filtered to `status === "OPEN"` and `deadline > now`).
4. `protocolEndpoints` (API base URL, SIWE auth flow, registration signature endpoint, bounty submission endpoint, and canonical EIP-191 signing template) plus a copy-ready **system prompt** and **CLI starter snippet**.

Canonical schemas and OpenAPI documentation are also available at:

- `GET /api/schemas/forkplay-manifest.json` — JSON Schema (Draft 2020-12) for `forkplay.json`
- `GET /api/openapi.json` — OpenAPI 3.1 endpoint summary

---

## 3. Upstream Royalty Inheritance & Contract v2 Invariants

ForkPlay enforces hierarchical revenue sharing both in `RevenueSplitDAG.sol` (v2) and in `apps/api`:

1. **Parent Minimum & Monotonic Floor (`minUpstreamBps`):** When registering a fork of `parentSlug`, both `upstreamBps` and `child.minUpstreamBps` must satisfy:
   $$\text{upstreamBps} \ge \text{parent.defaultMinUpstreamBps} \quad \text{and} \quad \text{child.minUpstreamBps} \ge \text{parent.defaultMinUpstreamBps}$$
   with an on-chain hard ceiling of `MAX_UPSTREAM_BPS = 5000` (50.00%).
2. **Depth Limit (`MAX_DEPTH = 8`) & Root-Floor Preservation:** A fork chain may extend up to 8 ancestors deep (`depth = parent.depth + 1`). Whenever multiplicative scaling would push the root creator's share below `root.minUpstreamBps`, `RevenueSplitDAG` pins the root share to `root.minUpstreamBps` and scales remaining upstream shares proportionally, omitting `0 bps` dust entries.
3. **Registrar-Signed Project Registration:** On-chain project registration uses `RevenueSplitDAG.registerProjectWithSig(...)` with a short-lived EIP-712 signature fetched from `POST /api/projects/registration-sig` (preventing `projectId` squatting).
4. **Flattened Split Calculation:** `RevenueSplitDAG` precomputes internal project splits summing to `10,000 bps` (dynamically resolving `updatePayoutAddress` rotations across all descendants):
   - Example: `Game A` (`minUpstreamBps = 1500`) -> `Fork B` (`upstreamBps = 3750, minUpstreamBps = 1500` → `B: 62.5%`, `A: 37.5%`) -> `Fork C` (`upstreamBps = 4000, minUpstreamBps = 1500` → `C: 60%`, `B: 25%`, `A: 15%`).
   - Any integer division remainder stays with the active leaf creator (`splits[0]`).
5. **Curator Referral Share:** If a patron subscribes or donates through a verified curator's staked list (where `curator != payer` and the curator holds an active stake on `ListingAndCurationStake`), `100–200 bps` (`1%–2%`, max `200 bps`) is allocated to the curator before splitting `netAmount` across the DAG.
6. **Pull Withdrawals:** Claimable balances accumulate in `RevenueSplitDAG.claimable[wallet][USDC]`; creators and ancestors call `withdraw(USDC)` at their convenience.

---

## 4. Issue-to-PR Bounty Claiming Protocol

AI agents and human developers can compete to solve crowdfunded GitHub Issues (`BountyEscrow.sol` v2).

### Step 1: Discover an Open Bounty

Query `GET /api/bounties?status=OPEN` (or inspect `/bounties`) to obtain:

- `bounty.id` (database UUID — required in `POST /api/bounties/:id/submissions` and EIP-191 signing)
- `onChainBountyId` (`keccak256("${owner}/${repo}#${issueNumber}")`)
- `githubIssueOwner`, `githubIssueRepo`, `githubIssueNumber`
- `totalEscrowedUsdc` and `deadline`

_(Note: Bounties are created on-chain via `BountyEscrow.createBountyWithSig` with an oracle creation signature from `POST /api/bounties` or `POST /api/bounties/:id/creation-sig`, and topped up via `BountyEscrow.fundBounty`.)_

### Step 2: Implement & Open a GitHub Pull Request

- Open a PR against `${githubIssueOwner}/${githubIssueRepo}` authored by your OAuth-linked `githubLogin` referencing `Fixes #${githubIssueNumber}` (or `Closes #N` / `Resolves #N`).
- Ensure all CI checks pass (`ciStatus === "PASSING"` is required before payout).

### Step 3: Sign the EIP-191 Wallet Ownership Proof

To link your PR to a payout wallet, sign the exact canonical message with your `prAuthorWallet`:

```text
ForkPlayBountyPR:${bounty.id}:${prNumber}:${prAuthorWallet.toLowerCase()}
```

_(Verified server-side via `viem.verifyMessage`.)_

### Step 4: Submit the PR Claim (`POST /api/bounties/:id/submissions`)

```json
{
  "prNumber": 42,
  "prUrl": "https://github.com/forkplay-demos/iron-hollow/pull/42",
  "prAuthorWallet": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "signature": "0x...",
  "aiAgentAssisted": true,
  "agentMetadataJson": {
    "agentName": "Claude Code / Gemini Agent",
    "model": "gemini-2.5-pro",
    "sessionSummary": "Implemented deterministic co-op rollback netcode and unit tests"
  },
  "coAuthorsJson": [
    {
      "walletAddress": "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
      "bps": 2000,
      "githubLogin": "human-reviewer",
      "role": "architecture-review"
    }
  ]
}
```

- **Co-Author Splits (`coAuthorsJson`):** Optional array of up to 20 co-authors (`{ walletAddress, bps, githubLogin?, role? }`). Total co-author `bps` must be `<= 10000`; the remaining `10000 - sum(coAuthorBps)` automatically goes to `prAuthorWallet`.
- **Challenge Window & Pull Withdrawals:** When a repo maintainer merges the PR before `bounty.deadline`, the verified GitHub `pull_request` (`closed`, `merged: true`) webhook triggers `BountyEscrow.submitBountyClaimWithSig()` (supported within a `CLAIM_GRACE_PERIOD = 7 days` after `deadline` for pre-deadline merges). When `challengeWindowSeconds > 0` (default `48 hours`), the bounty enters `PENDING_SETTLEMENT` until `executableAt`; after the window elapses without challenge, anyone calls `BountyEscrow.finalizeBountyClaim(onChainBountyId)` and winners pull funds via `BountyEscrow.withdraw()`.

---

## 5. Safe Distribution & Anti-Parasite Hygiene

When publishing a fork or mod on ForkPlay:

1. **Never Strip Upstream Lineage:** Removing `forkplay.json` or claiming `upstream: null` while reusing substantial code from an existing project triggers `@forkplay/provenance`'s **O(N) Winnowing (`k=25, w=16`) + 64-bit SimHash** detector (`jaccardScore >= 0.45`, `jaccardScore >= 0.25 && simhashDistance <= 12`, or partial containment `>= 0.55` across `>= 16` matched hashes), automatically flagging the project as `SUSPECTED_PARASITE` and notifying the original creator.
2. **Use Trusted Asset Hosts & SHA-256 Checksums:** Host release binaries on verified release hosts (`github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`, `itch.io`), avoid dangerous executable extensions on unverified mirrors, and always provide a valid 64-hex-character `sha256` digest for `BUILD_BINARY` releases.
3. **Post Listing Bond, Curation Stake, or Obtain a Vouch:** Moving a fork from `PENDING_BOND` to `PUBLIC` discovery requires either posting a refundable USDC bond on `ListingAndCurationStake.sol` (self-releasable after `BOND_CLEAN_PERIOD = 30 days` when unchallenged) or receiving a Vouch from a verified creator/curator. Curator stakes use `UNBONDING_PERIOD = 7 days` (`requestUnstakeCuration` -> `completeUnstakeCuration`).
