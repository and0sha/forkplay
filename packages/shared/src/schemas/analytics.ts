import { z } from "zod";
import { DiscoveryStatusSchema, PaymentRailSchema } from "./api.js";

export const AnalyticsWindowSchema = z.enum(["7d", "30d", "90d", "all"]);
export type AnalyticsWindow = z.infer<typeof AnalyticsWindowSchema>;

export const AnalyticsQuerySchema = z.object({
  window: AnalyticsWindowSchema.default("30d"),
});
export type AnalyticsQuery = z.infer<typeof AnalyticsQuerySchema>;

export const SankeyCategorySchema = z.enum(["direct", "fork_upstream", "curator", "payout"]);
export type SankeyCategory = z.infer<typeof SankeyCategorySchema>;

export const SankeyLinkCategorySchema = z.enum(["direct", "fork_upstream", "curator"]);
export type SankeyLinkCategory = z.infer<typeof SankeyLinkCategorySchema>;

export const SankeyNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  column: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  category: SankeyCategorySchema,
  amountUsdc: z.string(),
  amountMicroUsdc: z.string(),
  projectSlug: z.string().optional(),
  sharePct: z.number().optional(),
});
export type SankeyNode = z.infer<typeof SankeyNodeSchema>;

export const SankeyLinkSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  valueUsdc: z.string(),
  valueMicroUsdc: z.string(),
  category: SankeyLinkCategorySchema,
  sharePct: z.number(),
});
export type SankeyLink = z.infer<typeof SankeyLinkSchema>;

export const SankeyGraphSchema = z.object({
  nodes: z.array(SankeyNodeSchema),
  links: z.array(SankeyLinkSchema),
});
export type SankeyGraph = z.infer<typeof SankeyGraphSchema>;

export const RetentionCurvePointSchema = z.object({
  day: z.number().int().min(0),
  label: z.string(),
  rate: z.number().min(0).max(1).nullable(),
  eligible: z.number().int().min(0),
  retained: z.number().int().min(0),
});
export type RetentionCurvePoint = z.infer<typeof RetentionCurvePointSchema>;

export const RetentionCohortRowSchema = z.object({
  cohortDate: z.string(),
  players: z.number().int().min(0),
  d1Eligible: z.number().int().min(0),
  d1Retained: z.number().int().min(0),
  d1Rate: z.number().min(0).max(1).nullable(),
  d7Eligible: z.number().int().min(0),
  d7Retained: z.number().int().min(0),
  d7Rate: z.number().min(0).max(1).nullable(),
  d30Eligible: z.number().int().min(0),
  d30Retained: z.number().int().min(0),
  d30Rate: z.number().min(0).max(1).nullable(),
});
export type RetentionCohortRow = z.infer<typeof RetentionCohortRowSchema>;

export const RetentionAnalyticsSchema = z.object({
  totalVerifiedPlayers: z.number().int().min(0),
  projectBaseline: z.object({
    d1: z.number().min(0).max(1),
    d7: z.number().min(0).max(1),
    d30: z.number().min(0).max(1),
  }),
  curve: z.array(RetentionCurvePointSchema),
  cohorts: z.array(RetentionCohortRowSchema),
});
export type RetentionAnalytics = z.infer<typeof RetentionAnalyticsSchema>;

export const ForkInflowItemSchema = z.object({
  projectId: z.string().uuid(),
  slug: z.string(),
  title: z.string(),
  depth: z.number().int().min(1),
  amountUsdc: z.string(),
  amountMicroUsdc: z.string(),
  sharePct: z.number(),
  entriesCount: z.number().int().min(0),
});
export type ForkInflowItem = z.infer<typeof ForkInflowItemSchema>;

export const RailBreakdownItemSchema = z.object({
  rail: z.union([PaymentRailSchema, z.string()]),
  amountUsdc: z.string(),
  amountMicroUsdc: z.string(),
  sharePct: z.number(),
  entriesCount: z.number().int().min(0),
});
export type RailBreakdownItem = z.infer<typeof RailBreakdownItemSchema>;

export const AnalyticsSummarySchema = z.object({
  directCreatorUsdc: z.string(),
  forkUpstreamUsdc: z.string(),
  totalCreatorNetUsdc: z.string(),
  curatorFeeUsdc: z.string(),
  curatorReferredGrossUsdc: z.string(),
  totalEntriesCount: z.number().int().min(0),
});
export type AnalyticsSummary = z.infer<typeof AnalyticsSummarySchema>;

export const ProjectAnalyticsResponseSchema = z.object({
  scope: z.literal("project"),
  window: AnalyticsWindowSchema,
  project: z.object({
    id: z.string().uuid(),
    slug: z.string(),
    title: z.string(),
    discoveryStatus: DiscoveryStatusSchema,
  }),
  summary: AnalyticsSummarySchema,
  sankey: SankeyGraphSchema,
  railBreakdown: z.array(RailBreakdownItemSchema),
  forkInflows: z.array(ForkInflowItemSchema),
  retention: RetentionAnalyticsSchema,
});
export type ProjectAnalyticsResponse = z.infer<typeof ProjectAnalyticsResponseSchema>;

export const CreatorProjectBreakdownItemSchema = z.object({
  projectId: z.string().uuid(),
  slug: z.string(),
  title: z.string(),
  directUsdc: z.string(),
  upstreamUsdc: z.string(),
  totalNetUsdc: z.string(),
});
export type CreatorProjectBreakdownItem = z.infer<typeof CreatorProjectBreakdownItemSchema>;

export const CreatorAnalyticsResponseSchema = z.object({
  scope: z.literal("creator"),
  window: AnalyticsWindowSchema,
  creator: z.object({
    id: z.string().uuid(),
    displayName: z.string(),
    githubLogin: z.string().nullable(),
    walletAddress: z.string().nullable(),
  }),
  projectsCount: z.number().int().min(0),
  summary: AnalyticsSummarySchema,
  sankey: SankeyGraphSchema,
  railBreakdown: z.array(RailBreakdownItemSchema),
  forkInflows: z.array(ForkInflowItemSchema),
  projectBreakdown: z.array(CreatorProjectBreakdownItemSchema),
  retention: RetentionAnalyticsSchema,
});
export type CreatorAnalyticsResponse = z.infer<typeof CreatorAnalyticsResponseSchema>;
