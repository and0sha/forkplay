# Contributing to ForkPlay

Thank you for helping build **ForkPlay**—an open-source platform for creator patronage, forkable revenue graphs, crowdfunded Issue-to-PR bounties, and verifiable game modding.

---

## Monorepo Layout

```text
forkplay/
├── packages/
│   ├── contracts/      # Solidity ^0.8.24 smart contracts & Foundry tests
│   ├── shared/         # Zod schemas, forkplay.json, split math, IDs, generated ABIs
│   └── provenance/     # Winnowing/SimHash clone detector, ranking, link safety, GitHub client
├── apps/
│   ├── api/            # Fastify REST API, Drizzle ORM (PostgreSQL), workers & viem indexer
│   └── web/            # Next.js App Router, Tailwind CSS, wagmi/viem, @xyflow/react
├── e2e/                # Playwright & full-stack integration tests
└── docs/               # Modding protocol & source-available license template
```

---

## Local Prerequisites

- **Node.js** `>= 20` (tested on `22.x` LTS and `25.x`)
- **pnpm** `10.x` (`corepack enable && corepack prepare pnpm@10.34.10 --activate`)
- **Foundry** (`forge`, `anvil`, `cast`): [getfoundry.sh](https://getfoundry.sh)
- **PostgreSQL 16** (via Docker or native installation)
- **Redis 7** _(optional)_ — `apps/api` automatically falls back to an in-process worker scheduler when Redis is unavailable.

---

## Local Setup

1. **Install dependencies, install Solidity libraries, and copy `.env`:**

   ```bash
   cp .env.example .env
   pnpm install
   pnpm contracts:install
   ```

2. **Start Postgres, Redis, and Anvil:**

   ```bash
   docker compose up -d postgres redis anvil
   ```

   _(Or start native PostgreSQL and run `anvil --host 127.0.0.1 --port 8545 --chain-id 31337`.)_

3. **Deploy contracts, export ABIs, apply migrations, and seed demo data:**

   ```bash
   pnpm contracts:deploy:local
   pnpm contracts:export
   pnpm db:migrate
   pnpm db:seed
   ```

   > **Windows PowerShell 5.1 tip:** Use `pnpm.cmd` and `npx.cmd`, chain commands with `;` instead of `&&`, and add `$env:PATH = "$env:USERPROFILE\.foundry\bin;$env:PATH"` so `forge`, `cast`, and `anvil` are on `PATH`.

4. **Start dev servers:**
   ```bash
   pnpm dev
   ```

---

## Coding Standards & Principles

1. **Zero-Stub Policy:** Never commit `// TODO: implement` placeholders, mock in-memory arrays in place of PostgreSQL/on-chain persistence, or UI buttons with no-op handlers.
2. **TypeScript Strictness:** All workspace packages inherit `tsconfig.base.json` (`strict: true`, `noUncheckedIndexedAccess: true`, `noImplicitOverride: true`). Run `pnpm typecheck` and `pnpm lint` before committing.
3. **Formatting:** Prettier config is enforced at the root (`.prettierrc`: double quotes, semicolons, 100-char print width). Run `pnpm format:check` before opening a PR.
4. **Smart Contract Parity:**
   - Any change to `packages/contracts` must re-export ABIs/addresses (`pnpm contracts:export`) so `@forkplay/shared` stays in sync.
   - Any change to split math in `RevenueSplitDAG.sol` must be mirrored 1:1 in `packages/shared/src/splits/math.ts` and verified with both `forge test -vvv` and Vitest.
5. **Security Hygiene:**
   - Never leak gated release URLs to non-patrons or for `FROZEN`/`BANNED` projects.
   - Route external asset and webhook URLs through `@forkplay/provenance` link-safety / SSRF checks.
   - Keep `on-chain` event processing idempotent via `indexed_events` deduplication.

---

## Pull Request & Test Expectations

Before submitting a PR, ensure all CI checks pass locally:

| Check              | Command                                   | Scope                                                                                                            |
| ------------------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Smart Contracts    | `pnpm contracts:test` (`forge test -vvv`) | Unit, fuzz, and invariant tests (`RevenueSplitDAG`, `PatronageVault`, `BountyEscrow`, `ListingAndCurationStake`) |
| Linting            | `pnpm lint`                               | ESLint v9 flat config across all TS workspaces                                                                   |
| Formatting         | `pnpm format:check`                       | Prettier formatting check across all workspaces                                                                  |
| Typechecking       | `pnpm typecheck`                          | Strict `tsc` across all packages and apps                                                                        |
| Unit & Integration | `pnpm test`                               | `@forkplay/shared`, `@forkplay/provenance`, `@forkplay/api`                                                      |
| Production Build   | `pnpm build`                              | Compiled `dist/` outputs + Next.js production bundle                                                             |
| Full-Stack E2E     | `pnpm test:e2e`                           | Playwright browser flows + Anvil chain + PostgreSQL assertions                                                   |

Please keep PRs focused, update `ARCHITECTURE.md` or `docs/` when modifying public schemas or contracts, and include test coverage for every bug fix or feature.
