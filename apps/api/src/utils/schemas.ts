import { env } from "../config/env.js";

export function buildForkPlayManifestJsonSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `${env.API_PUBLIC_URL}/api/schemas/forkplay-manifest.json`,
    title: "ForkPlayManifest",
    description:
      "Canonical forkplay.json manifest for ForkPlay projects, revenue-split lineage, and AI modding agents.",
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "slug", "title", "engine", "language", "license", "agentContext"],
    properties: {
      schemaVersion: {
        type: "string",
        const: "1.0",
      },
      slug: {
        type: "string",
        pattern: "^[a-z0-9-]+$",
        minLength: 2,
        maxLength: 100,
      },
      title: {
        type: "string",
        minLength: 2,
        maxLength: 160,
      },
      engine: {
        type: "string",
        minLength: 1,
        maxLength: 80,
      },
      language: {
        type: "string",
        minLength: 1,
        maxLength: 80,
      },
      buildFromScratch: {
        type: "boolean",
        default: false,
      },
      license: {
        type: "string",
        minLength: 1,
        maxLength: 100,
        examples: ["ForkPlay-RS-1.0", "MIT", "Apache-2.0", "BSD-3-Clause", "GPL-3.0", "MPL-2.0"],
      },
      minUpstreamBps: {
        type: "integer",
        minimum: 0,
        maximum: 5000,
        default: 1000,
      },
      upstream: {
        type: "object",
        additionalProperties: false,
        required: ["forkType", "splitBps"],
        anyOf: [{ required: ["parentSlug"] }, { required: ["parentGithub"] }],
        properties: {
          parentSlug: {
            type: "string",
            pattern: "^[a-z0-9-]+$",
            minLength: 2,
            maxLength: 100,
          },
          parentGithub: {
            type: "string",
            pattern: "^[^/\\s]+/[^/\\s]+$",
          },
          forkType: {
            type: "string",
            enum: ["MOD", "PLUGIN", "TOTAL_CONVERSION", "FORK"],
          },
          splitBps: {
            type: "integer",
            minimum: 0,
            maximum: 5000,
          },
        },
      },
      agentContext: {
        type: "object",
        additionalProperties: false,
        required: ["entrypoint", "buildCommand", "testCommand", "architectureNotes"],
        properties: {
          entrypoint: { type: "string", minLength: 1 },
          buildCommand: { type: "string", minLength: 1 },
          testCommand: { type: "string", minLength: 1 },
          architectureNotes: { type: "string", minLength: 1 },
          moddingHooks: {
            type: "array",
            items: { type: "string" },
            default: [],
          },
        },
      },
    },
  };
}

export function buildOpenApiDocument() {
  return {
    openapi: "3.1.0",
    info: {
      title: `${env.branding.appName} API`,
      version: "2.0.0",
      description:
        "Patronage, hierarchical revenue-split DAGs, time-delayed source unlocks, provenance detection, and crowdfunded issue-to-PR bounties.",
    },
    servers: [{ url: env.API_PUBLIC_URL }],
    paths: {
      "/api/health": {
        get: { summary: "Health, chain contracts, and feature flags" },
      },
      "/api/schemas/forkplay-manifest.json": {
        get: { summary: "Canonical JSON Schema 2020-12 for forkplay.json" },
      },
      "/api/openapi.json": {
        get: { summary: "OpenAPI 3.1 specification" },
      },
      "/api/auth/siwe/nonce": {
        post: { summary: "Issue SIWE nonce cookie + persisted nonce" },
      },
      "/api/auth/siwe/verify": {
        post: { summary: "Verify EIP-4361 SIWE message & signature" },
      },
      "/api/auth/github": {
        get: { summary: "Start GitHub OAuth login" },
      },
      "/api/auth/me": {
        get: { summary: "Get authenticated user summary" },
        patch: { summary: "Update display name or avatar URL" },
      },
      "/api/projects": {
        get: { summary: "List public discovery projects" },
        post: { summary: "Create project draft" },
      },
      "/api/projects/registration-sig": {
        post: {
          summary: "Issue EIP-712 registrar signature for RevenueSplitDAG.registerProjectWithSig",
        },
      },
      "/api/projects/{slug}": {
        get: { summary: "Get project details, splits, releases, and lineage" },
        patch: { summary: "Update project metadata" },
      },
      "/api/projects/{slug}/registration-sig": {
        post: { summary: "Issue EIP-712 registrar signature for existing project slug" },
      },
      "/api/projects/{slug}/publish": {
        post: { summary: "Run provenance scan and publish project to PUBLIC" },
      },
      "/api/projects/{slug}/bond-confirm": {
        post: { summary: "Confirm ListingBondPosted on-chain transaction" },
      },
      "/api/projects/{slug}/bond-release": {
        post: { summary: "Release clean listing bond on-chain or confirm depositor self-release" },
      },
      "/api/projects/{slug}/unfreeze": {
        post: { summary: "Moderator unfreeze of a FROZEN project" },
      },
      "/api/projects/{slug}/split-preview": {
        get: {
          summary: "Preview USDC split breakdown including protocol fee and curator referral",
        },
      },
      "/api/projects/{slug}/checkout-session": {
        post: { summary: "Create fiat checkout session for subscription or donation" },
      },
      "/api/projects/{slug}/subscribe": {
        post: { summary: "Confirm USDC on-chain or fiat subscription" },
      },
      "/api/projects/{slug}/donate": {
        post: { summary: "Confirm USDC on-chain or fiat donation" },
      },
      "/api/projects/{slug}/fork-graph": {
        get: { summary: "Fetch connected fork DAG via recursive CTE" },
      },
      "/api/projects/{slug}/forks": {
        post: { summary: "Register fork with monotonic upstream split enforcement" },
      },
      "/api/projects/{slug}/agent-context": {
        get: { summary: "Fetch AI agent modding pack, fork manifest template, and open bounties" },
      },
      "/api/projects/{slug}/license": {
        get: { summary: "Generate project license document (ForkPlay-RS-1.0 or OSI)" },
      },
      "/api/projects/{slug}/releases": {
        post: { summary: "Attach SSRF-validated release asset" },
      },
      "/api/releases/{assetId}/access": {
        get: { summary: "Resolve gated/public release download access" },
      },
      "/api/projects/{slug}/malware-reports": {
        post: { summary: "Submit malware or broken-download report" },
      },
      "/api/bounties": {
        get: { summary: "List bounties" },
        post: { summary: "Create bounty and issue EIP-712 BountyCreationApproval" },
      },
      "/api/bounties/{id}": {
        get: { summary: "Get bounty details, contributions, and PR submissions" },
      },
      "/api/bounties/{id}/creation-sig": {
        post: { summary: "Issue EIP-712 BountyCreationApproval for deferred first funding" },
      },
      "/api/bounties/{id}/contribute": {
        post: { summary: "Confirm BountyFunded contribution" },
      },
      "/api/bounties/{id}/submissions": {
        post: { summary: "Submit signed PR claim against bounty" },
      },
      "/api/bounties/{id}/cancel": {
        post: { summary: "Cancel uncontested bounty" },
      },
      "/api/bounties/{id}/refund": {
        post: { summary: "Confirm BountyRefunded transaction" },
      },
      "/api/curations": {
        get: { summary: "List public curation lists" },
        post: { summary: "Create curation list" },
      },
      "/api/curations/{id}/entries": {
        post: { summary: "Add project to curation list with verified on-chain stake" },
      },
      "/api/curations/entries/{entryId}/unstake": {
        post: { summary: "Confirm CurationUnstakeRequested or CurationUnstaked" },
      },
      "/api/provenance/scan": {
        post: { summary: "Scan project fingerprints for parasitic clones" },
      },
      "/api/disputes": {
        get: { summary: "List provenance disputes" },
        post: { summary: "Open provenance dispute" },
      },
      "/api/disputes/{id}/resolve": {
        post: { summary: "Moderator resolution of provenance dispute" },
      },
      "/api/telemetry/sessions/start": {
        post: { summary: "Start verified playtime telemetry session" },
      },
      "/api/telemetry/sessions/heartbeat": {
        post: { summary: "Submit anti-sybil playtime heartbeat" },
      },
      "/api/payouts/history": {
        get: { summary: "Get off-chain ledger entries and indexed on-chain payout events" },
      },
      "/api/projects/{slug}/sandbox": {
        get: { summary: "Get playable sandbox build metadata" },
        put: { summary: "Upsert playable sandbox build configuration" },
      },
      "/api/sandbox/{slug}/index.html": {
        get: { summary: "Serve CSP-isolated sandboxed HTML entry with ForkPlay bridge" },
      },
      "/api/sandbox/{slug}/assets/{assetPath}": {
        get: { summary: "Serve sandbox virtual or bundled ZIP asset" },
      },
      "/api/projects/{slug}/media": {
        get: { summary: "List project gallery screenshots, GIFs, and videos" },
        post: { summary: "Add media item to project gallery" },
      },
      "/api/projects/{slug}/media/{mediaId}": {
        delete: { summary: "Delete project gallery media item" },
      },
      "/api/projects/{slug}/fork-diff": {
        get: { summary: "Get AI/deterministic fork diff against parent project" },
      },
      "/api/projects/{slug}/fork-diff/refresh": {
        post: { summary: "Force recomputation of fork diff" },
      },
      "/api/projects/{slug}/fingerprint": {
        get: { summary: "Get Winnowing/SimHash provenance fingerprint for project" },
      },
      "/api/provenance/check-local": {
        post: { summary: "Pre-registration local Winnowing/SimHash provenance check" },
      },
      "/api/projects/{slug}/devlogs": {
        get: { summary: "List project devlogs (PATRON_ONLY gated)" },
        post: { summary: "Publish creator devlog" },
      },
      "/api/projects/{slug}/devlogs/{devlogId}": {
        patch: { summary: "Update creator devlog" },
        delete: { summary: "Delete creator devlog" },
      },
      "/api/projects/{slug}/reviews": {
        get: { summary: "List playtime-verified player reviews and eligibility" },
        post: { summary: "Submit or update playtime-gated player review" },
      },
      "/api/projects/{slug}/leaderboards": {
        get: { summary: "List local and inherited lineage leaderboards" },
        post: { summary: "Create project leaderboard" },
      },
      "/api/projects/{slug}/leaderboards/{boardKey}/scores": {
        get: { summary: "Get paginated leaderboard scores (local or lineage scope)" },
        post: { summary: "Submit personal-best score to leaderboard" },
      },
      "/api/projects/{slug}/achievements": {
        get: { summary: "List local and inherited achievements with unlock status" },
        post: { summary: "Create project achievement" },
      },
      "/api/projects/{slug}/achievements/{code}/unlock": {
        post: { summary: "Unlock achievement for authenticated player" },
      },
      "/api/uploads/direct": {
        post: { summary: "Direct multipart or base64 file upload with SHA-256 and AV scan" },
      },
      "/api/uploads/presign": {
        post: { summary: "Generate presigned upload URL for S3/R2 or local storage" },
      },
      "/api/uploads/files/{key}": {
        get: { summary: "Serve clean uploaded asset safely" },
      },
      "/api/search/visual": {
        post: { summary: "Screenshot-based visual similarity search (pgvector HNSW or fallback)" },
      },
      "/api/projects/{slug}/visual-index": {
        post: { summary: "Compute and store visual embedding for project cover/screenshot" },
      },
    },
  };
}
