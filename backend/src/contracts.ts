/**
 * API contracts: the single source of truth for every shape that crosses a trust boundary.
 * Exposed as `@blastguard/backend/contracts`; `web/` may only `import type` from it.
 * Schemas are `XSchema`, types are `X = z.infer<typeof XSchema>`.
 */
import { z } from "zod";
import { LIMITS } from "./limits.js";

/**
 * Bump whenever a rule, a rule fix, or the price table changes. It is part of the scan cache key,
 * so a bump invalidates every cached scan.
 */
export const RULESET_VERSION = 2;

export const SeveritySchema = z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const CategorySchema = z.enum(["blast-radius", "cost", "security"]);
export type Category = z.infer<typeof CategorySchema>;

/** Deterministic finding ID: first 16 hex characters of a SHA-256 digest. */
export const FindingIdSchema = z.string().regex(/^[0-9a-f]{16}$/);

export const FixSchema = z.object({
  instruction: z.string().min(1).max(500),
  replacement: z.string().max(2000).optional(),
  source: z.enum(["rule", "bedrock"]),
});
export type Fix = z.infer<typeof FixSchema>;

/** A finding before the confidence gate. The gate decides whether it is emitted. */
export const CandidateFindingSchema = z.object({
  id: FindingIdSchema,
  ruleId: z.string().min(1).max(64),
  category: CategorySchema,
  severity: SeveritySchema,
  title: z.string().min(1).max(200),
  file: z.string(),
  line: z.int(),
  evidence: z.string().max(300).optional(),
  fix: FixSchema.optional(),
  monthlyUsdDelta: z.number().optional(),
  /** The infrastructure resource a cost or security finding is about: `aws_nat_gateway.main`, `ec2.Vpc "Network"`. */
  resource: z.string().min(1).max(160).optional(),
});
export type CandidateFinding = z.infer<typeof CandidateFindingSchema>;

/** A gated finding: HIGH or CRITICAL, with a repo-relative file, a 1-based line, and a concrete fix. */
export const FindingSchema = CandidateFindingSchema.extend({
  severity: z.enum(["HIGH", "CRITICAL"]),
  file: z.string().min(1),
  line: z.int().min(1),
  fix: FixSchema,
});
export type Finding = z.infer<typeof FindingSchema>;

export const PrRefSchema = z.object({
  owner: z.string().min(1).max(39),
  repo: z.string().min(1).max(100),
  number: z.int().min(1),
  url: z.url(),
  title: z.string().max(512),
  author: z.string().max(100).optional(),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
});
export type PrRef = z.infer<typeof PrRefSchema>;

export const KpisSchema = z.object({
  /** Distinct changed TypeScript files plus impacted files. */
  blastRadiusFiles: z.int().min(0),
  estMonthlyDeltaUsd: z.number().finite(),
  /** Gated CRITICAL findings, counted before the findings cap. */
  criticalRisks: z.int().min(0),
  noiseFiltered: z.int().min(0),
});
export type Kpis = z.infer<typeof KpisSchema>;

/** File statuses reported by the GitHub "list pull request files" endpoint. */
export const FileStatusSchema = z.enum([
  "added",
  "removed",
  "modified",
  "renamed",
  "copied",
  "changed",
  "unchanged",
]);
export type FileStatus = z.infer<typeof FileStatusSchema>;

export const BlastRadiusSchema = z.object({
  /** At most `LIMITS.maxChangedFilesListed`, sorted by path. `totalChangedFiles` is the true count. */
  changedFiles: z.array(z.object({ path: z.string().min(1), status: FileStatusSchema })).max(LIMITS.maxChangedFilesListed),
  /** Changed TypeScript files, including those not listed above. */
  totalChangedFiles: z.int().min(0),
  impacted: z
    .array(
      z.object({
        file: z.string().min(1),
        depth: z.int().min(1).max(LIMITS.maxBlastRadiusDepth),
        /** The file one hop closer to the changed file. */
        via: z.string().min(1),
        /** The line in `file` that imports `via`. */
        line: z.int().min(1).optional(),
      }),
    )
    .max(LIMITS.maxImpactedFilesListed),
  totalImpacted: z.int().min(0),
});
export type BlastRadius = z.infer<typeof BlastRadiusSchema>;

export const VerdictSchema = z.object({
  decision: z.enum(["BLOCK", "REVIEW", "PASS"]),
  summary: z.string().max(1200),
  source: z.enum(["bedrock", "deterministic"]),
  modelId: z.string().max(200).optional(),
});
export type Verdict = z.infer<typeof VerdictSchema>;

/** One step of the scan pipeline, as the server measured it. */
export const PipelineStageSchema = z.object({
  id: z.enum(["fetch", "ast", "cost", "bedrock"]),
  /** `skipped`: the step had nothing to do. `fallback`: Bedrock failed and the deterministic summary was used. */
  status: z.enum(["done", "skipped", "fallback"]),
  ms: z.int().min(0),
  detail: z.string().max(120).optional(),
});
export type PipelineStage = z.infer<typeof PipelineStageSchema>;

export const PipelineSchema = z.object({ stages: z.array(PipelineStageSchema).length(4) });
export type Pipeline = z.infer<typeof PipelineSchema>;

export const ScanLimitsSchema = z.object({
  truncated: z.boolean(),
  reason: z.string().max(500).optional(),
});
export type ScanLimits = z.infer<typeof ScanLimitsSchema>;

export const ScanResultSchema = z.object({
  scanId: z.uuid(),
  createdAt: z.iso.datetime(),
  source: z.enum(["api", "webhook"]),
  rulesetVersion: z.int(),
  pr: PrRefSchema,
  kpis: KpisSchema,
  blastRadius: BlastRadiusSchema,
  findings: z.array(FindingSchema).max(LIMITS.maxFindings),
  verdict: VerdictSchema,
  limits: ScanLimitsSchema,
  /** Absent on scans stored before the pipeline was recorded. */
  pipeline: PipelineSchema.optional(),
});
export type ScanResult = z.infer<typeof ScanResultSchema>;

export const AnalyzePrRequestSchema = z.object({
  prUrl: z.string().max(300),
});
export type AnalyzePrRequest = z.infer<typeof AnalyzePrRequestSchema>;

export const HistoryResponseSchema = z.object({
  scans: z.array(ScanResultSchema).max(LIMITS.maxHistoryScans),
});
export type HistoryResponse = z.infer<typeof HistoryResponseSchema>;

export const ApiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

/**
 * The reply Bedrock must produce. `findingId` is deliberately lenient: an unknown ID is discarded
 * by `mergeReview` instead of invalidating the whole reply.
 */
export const BedrockReviewSchema = z.object({
  summary: z.string().min(1).max(1200),
  fixes: z
    .array(
      z.object({
        findingId: z.string().min(1).max(64),
        instruction: z.string().min(1).max(500),
        replacement: z.string().max(2000).optional(),
      }),
    )
    .max(LIMITS.maxFindings),
});
export type BedrockReview = z.infer<typeof BedrockReviewSchema>;
