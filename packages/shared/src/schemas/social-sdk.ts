import { z } from "zod";
import { SafeHttpOrLocalUploadUrlSchema } from "./api.js";

// ==============================================================================
// Social Layer (Devlogs, Playtime-Gated Reviews, Leaderboards, Achievements)
// & AI Fork-Diff Schemas
// ==============================================================================

export const DevlogVisibilitySchema = z.enum(["PUBLIC", "PATRON_ONLY"]);
export type DevlogVisibility = z.infer<typeof DevlogVisibilitySchema>;

export const CreateDevlogRequestSchema = z.object({
  title: z.string().trim().min(3).max(160),
  bodyMarkdown: z.string().trim().min(10).max(20_000),
  visibility: DevlogVisibilitySchema.default("PUBLIC"),
  releaseTag: z.string().trim().min(1).max(64).nullable().optional(),
  coverMediaUrl: SafeHttpOrLocalUploadUrlSchema.nullable().optional(),
});
export type CreateDevlogRequest = z.infer<typeof CreateDevlogRequestSchema>;

export const UpdateDevlogRequestSchema = z.object({
  title: z.string().trim().min(3).max(160).optional(),
  bodyMarkdown: z.string().trim().min(10).max(20_000).optional(),
  visibility: DevlogVisibilitySchema.optional(),
  releaseTag: z.string().trim().min(1).max(64).nullable().optional(),
  coverMediaUrl: SafeHttpOrLocalUploadUrlSchema.nullable().optional(),
});
export type UpdateDevlogRequest = z.infer<typeof UpdateDevlogRequestSchema>;

export const DevlogItemSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  authorId: z.string().uuid(),
  authorName: z.string(),
  authorAvatarUrl: z.string().nullable(),
  title: z.string(),
  bodyMarkdown: z.string().nullable(),
  visibility: DevlogVisibilitySchema,
  locked: z.boolean(),
  releaseTag: z.string().nullable(),
  coverMediaUrl: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DevlogItem = z.infer<typeof DevlogItemSchema>;

export const CreateReviewRequestSchema = z.object({
  rating: z.number().int().min(1).max(5),
  title: z.string().trim().min(2).max(120),
  body: z.string().trim().min(10).max(4000),
});
export type CreateReviewRequest = z.infer<typeof CreateReviewRequestSchema>;

export const ReviewItemSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  author: z.object({
    id: z.string().uuid(),
    displayName: z.string(),
    githubLogin: z.string().nullable(),
    avatarUrl: z.string().nullable(),
  }),
  rating: z.number().int().min(1).max(5),
  title: z.string(),
  body: z.string(),
  verifiedPlaytimeSecondsAtPost: z.number().int().nonnegative(),
  helpfulCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReviewItem = z.infer<typeof ReviewItemSchema>;

export const ProjectReviewsResponseSchema = z.object({
  averageRating: z.number(),
  totalReviews: z.number().int().nonnegative(),
  minPlaytimeSeconds: z.number().int().nonnegative(),
  viewerVerifiedPlaytimeSeconds: z.number().int().nonnegative(),
  viewerCanReview: z.boolean(),
  reviews: z.array(ReviewItemSchema),
});
export type ProjectReviewsResponse = z.infer<typeof ProjectReviewsResponseSchema>;

export const LeaderboardSortDirectionSchema = z.enum(["DESC", "ASC"]);
export type LeaderboardSortDirection = z.infer<typeof LeaderboardSortDirectionSchema>;

export const CreateLeaderboardRequestSchema = z.object({
  boardKey: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/, "boardKey must be lowercase alphanumeric and hyphens"),
  title: z.string().trim().min(2).max(120),
  unit: z.string().trim().min(1).max(32).default("pts"),
  sortDirection: LeaderboardSortDirectionSchema.default("DESC"),
});
export type CreateLeaderboardRequest = z.infer<typeof CreateLeaderboardRequestSchema>;

export const SubmitLeaderboardScoreRequestSchema = z.object({
  score: z.number().finite(),
  metadata: z.record(z.unknown()).optional(),
});
export type SubmitLeaderboardScoreRequest = z.infer<typeof SubmitLeaderboardScoreRequestSchema>;

export const LeaderboardEntrySchema = z.object({
  id: z.string().uuid(),
  rank: z.number().int().positive(),
  userId: z.string().uuid(),
  displayName: z.string(),
  githubLogin: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  projectId: z.string().uuid(),
  projectSlug: z.string(),
  projectTitle: z.string(),
  score: z.number(),
  metadataJson: z.record(z.unknown()),
  achievedAt: z.string(),
});
export type LeaderboardEntry = z.infer<typeof LeaderboardEntrySchema>;

export const LeaderboardWithEntriesSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  boardKey: z.string(),
  title: z.string(),
  unit: z.string(),
  sortDirection: LeaderboardSortDirectionSchema,
  scope: z.enum(["LOCAL", "INHERITED"]),
  originProjectSlug: z.string(),
  originProjectTitle: z.string(),
  entries: z.array(LeaderboardEntrySchema),
});
export type LeaderboardWithEntries = z.infer<typeof LeaderboardWithEntriesSchema>;

export const CreateAchievementRequestSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9_-]+$/, "Achievement code must be lowercase alphanumeric, _ or -"),
  title: z.string().trim().min(2).max(120),
  description: z.string().trim().min(4).max(400),
  iconBadge: z.string().trim().min(1).max(32).default("TROPHY"),
  points: z.number().int().min(1).max(500).default(10),
});
export type CreateAchievementRequest = z.infer<typeof CreateAchievementRequestSchema>;

export const AchievementItemSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  code: z.string(),
  title: z.string(),
  description: z.string(),
  iconBadge: z.string(),
  points: z.number().int(),
  scope: z.enum(["LOCAL", "INHERITED"]),
  originProjectSlug: z.string(),
  unlocked: z.boolean(),
  unlockedAt: z.string().nullable(),
});
export type AchievementItem = z.infer<typeof AchievementItemSchema>;

export const ForkDiffFileChangeSchema = z.object({
  path: z.string(),
  status: z.enum(["added", "modified", "removed"]),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  snippet: z.string().optional(),
});
export type ForkDiffFileChange = z.infer<typeof ForkDiffFileChangeSchema>;

export const ForkDiffCommitSchema = z.object({
  sha: z.string(),
  message: z.string(),
  author: z.string(),
  committedAt: z.string(),
});
export type ForkDiffCommit = z.infer<typeof ForkDiffCommitSchema>;

export const ForkDiffResponseSchema = z.object({
  childSlug: z.string(),
  parentSlug: z.string(),
  summaryText: z.string(),
  provider: z.string(),
  changedFiles: z.array(ForkDiffFileChangeSchema),
  commits: z.array(ForkDiffCommitSchema),
  hookChanges: z.object({
    added: z.array(z.string()),
    removed: z.array(z.string()),
    preserved: z.array(z.string()),
  }),
  beforeScreenshotUrl: z.string().nullable(),
  afterScreenshotUrl: z.string().nullable(),
  computedAt: z.string(),
});
export type ForkDiffResponse = z.infer<typeof ForkDiffResponseSchema>;
