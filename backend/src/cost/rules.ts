/**
 * Evaluates the COST_* and SEC_* rules for one changed IaC file.
 *
 * Head and base resources are matched by (kind, logical ID); the per-resource delta is the head monthly
 * cost minus the base monthly cost, in whole cents. A finding is kept only if the PR touched the lines it
 * points at. Everything here is a pure function of the two file texts and the changed lines.
 */
import { firstChangedLineIn, isLineChanged, isRangeChanged, type ChangedLines } from "../changed-lines.js";
import { compareStrings } from "../compare.js";
import type { CandidateFinding, FileStatus } from "../contracts.js";
import { findingId, formatUsd } from "../pipeline/verdict.js";
import { evidenceFor, lineStarts, lineText, truncate } from "../text.js";
import { extractCdk } from "./cdk.js";
import { estimateCost } from "./estimate.js";
import { detectSecurity, type SecurityHit } from "./security.js";
import { extractTerraform } from "./terraform.js";
import { EMPTY_EXTRACTION, resourceLabel, type IacExtraction, type IacResource } from "./values.js";

/** Severity thresholds on the per-resource monthly delta (design: "Severity by delta"). */
export const CRITICAL_DELTA_USD = 100;
export const HIGH_DELTA_USD = 20;

export interface ChangedIacFile {
  /** Path at head (the new path for a rename). */
  readonly path: string;
  readonly previousPath?: string;
  readonly status: FileStatus;
  /** The file at the PR head, or `undefined` when the PR removed it. */
  readonly headText: string | undefined;
  /** The file at the PR base, or `undefined` when it is new or was not fetched. */
  readonly baseText: string | undefined;
  readonly changed: ChangedLines;
}

export interface ResourceDelta {
  readonly file: string;
  readonly kind: string;
  readonly id: string | undefined;
  /** Head minus base, in whole cents. */
  readonly deltaCents: number;
}

export interface FileAnalysis {
  readonly candidates: CandidateFinding[];
  readonly deltas: ResourceDelta[];
}

type Language = "cdk" | "terraform";

function languageOf(path: string): Language | undefined {
  if (path.endsWith(".tf")) return "terraform";
  return /\.(?:ts|tsx|mts|cts)$/.test(path) && !/\.d\.(?:ts|mts|cts)$/.test(path) ? "cdk" : undefined;
}

export function isIacPath(path: string): boolean {
  return languageOf(path) !== undefined;
}

function extract(language: Language, path: string, text: string): IacExtraction {
  return language === "terraform" ? extractTerraform(text) : extractCdk(path, text);
}

const cents = (usd: number): number => Math.round(usd * 100);

/** `kind|id|n`: the n-th resource with that kind and ID in file order, so a repeated ID still pairs up. */
function resourceKeys(resources: readonly IacResource[]): Map<string, IacResource> {
  const seen = new Map<string, number>();
  const keyed = new Map<string, IacResource>();
  for (const resource of resources) {
    if (resource.id === undefined) continue; // not matchable
    const base = `${resource.kind}|${resource.id}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    keyed.set(`${base}|${n}`, resource);
  }
  return keyed;
}

/** CRITICAL at $100/month or more, HIGH at $20/month or more, otherwise MEDIUM (which the gate drops). */
export function severityFor(deltaUsd: number): CandidateFinding["severity"] {
  return deltaUsd >= CRITICAL_DELTA_USD ? "CRITICAL" : deltaUsd >= HIGH_DELTA_USD ? "HIGH" : "MEDIUM";
}

function evidenceAt(text: string, starts: readonly number[], line: number): { evidence?: string } {
  const evidence = evidenceFor(text, starts, line);
  return evidence === undefined ? {} : { evidence };
}

/** The suggested replacement line, only when the edit applies to exactly one place on one added line. */
function replacementFor(hit: SecurityHit, text: string, starts: readonly number[], changed: ChangedLines): string | undefined {
  const swap = hit.swap;
  if (swap === undefined || !isLineChanged(changed, swap.line)) return undefined;
  const original = lineText(text, starts, swap.line);
  if (original === undefined || [...original.matchAll(swap.pattern)].length !== 1) return undefined;
  const replacement = original.replace(swap.pattern, swap.to);
  return replacement === original || replacement.length > 2000 ? undefined : replacement;
}

function securityCandidates(file: ChangedIacFile, head: IacExtraction, headText: string): CandidateFinding[] {
  const starts = lineStarts(headText);
  const found: CandidateFinding[] = [];
  for (const hit of detectSecurity(head.resources, head.calls)) {
    const line = firstChangedLineIn(file.changed, hit.startLine, hit.endLine);
    if (line === undefined) continue; // the PR did not touch these lines
    const replacement = replacementFor(hit, headText, starts, file.changed);
    found.push({
      id: findingId({ ruleId: hit.ruleId, file: file.path, line, discriminator: hit.discriminator }),
      ruleId: hit.ruleId,
      category: "security",
      severity: hit.severity,
      title: truncate(hit.title, 200),
      file: file.path,
      line,
      ...evidenceAt(headText, starts, line),
      fix: { instruction: truncate(hit.fix, 500), ...(replacement === undefined ? {} : { replacement }), source: "rule" },
      ...(hit.resource === undefined ? {} : { resource: hit.resource }),
    });
  }
  return found;
}

function costAnalysis(
  file: ChangedIacFile,
  language: Language,
  head: IacExtraction,
  headText: string,
): FileAnalysis {
  const none: FileAnalysis = { candidates: [], deltas: [] };
  const isNewFile = file.status === "added";
  // Without the base version there is nothing to subtract from: leave the file out rather than count it all as new.
  if (!isNewFile && file.baseText === undefined && file.headText !== undefined) return none;

  const basePath = file.previousPath ?? file.path;
  const base = isNewFile || file.baseText === undefined ? EMPTY_EXTRACTION : extract(language, basePath, file.baseText);
  if (!base.ok || !head.ok) return none;

  const baseKeys = resourceKeys(base.resources);
  // Every resource in a new file is new, so it needs no ID to be priced. Otherwise only resources with a
  // literal ID can be matched against their base version.
  const headList = isNewFile
    ? head.resources.map((resource, index) => [`new|${index}`, resource] as const)
    : [...resourceKeys(head.resources)];

  const deltas: ResourceDelta[] = [];
  const candidates: CandidateFinding[] = [];
  const starts = lineStarts(headText);

  const keys = new Set<string>([...headList.map(([key]) => key), ...baseKeys.keys()]);
  const headByKey = new Map(headList);

  for (const key of [...keys].sort(compareStrings)) {
    const headResource = headByKey.get(key);
    const baseResource = baseKeys.get(key);
    const headEstimate = headResource === undefined ? undefined : estimateCost(headResource);
    const baseEstimate = baseResource === undefined ? undefined : estimateCost(baseResource);
    if (headResource !== undefined && headEstimate === undefined) continue; // not priced, or not knowable
    if (baseResource !== undefined && baseEstimate === undefined) continue;
    const estimate = headEstimate ?? baseEstimate;
    const subject = headResource ?? baseResource;
    if (estimate === undefined || subject === undefined) continue;

    const deltaCents = cents(headEstimate?.monthlyUsd ?? 0) - cents(baseEstimate?.monthlyUsd ?? 0);
    deltas.push({ file: file.path, kind: subject.kind, id: subject.id, deltaCents });

    if (headResource === undefined || headEstimate === undefined || deltaCents <= 0) continue;
    const isNewResource = baseResource === undefined;
    const line = isNewResource
      ? isRangeChanged(file.changed, headResource.startLine, headResource.endLine)
        ? headResource.startLine
        : undefined
      : firstChangedLineIn(file.changed, headResource.startLine, headResource.endLine);
    if (line === undefined) continue; // the PR did not touch this resource

    const delta = deltaCents / 100;
    const title = isNewResource
      ? `Adds ${formatUsd(delta).replace(/^\+/, "")}/mo: ${headEstimate.label}`
      : `Raises cost by ${formatUsd(delta).replace(/^\+/, "")}/mo, from ${formatUsd((baseEstimate?.monthlyUsd ?? 0)).replace(/^\+/, "")} to ${formatUsd(headEstimate.monthlyUsd).replace(/^\+/, "")}: ${headEstimate.label}`;
    candidates.push({
      id: findingId({ ruleId: headEstimate.ruleId, file: file.path, line, discriminator: `${headResource.kind}|${headResource.id ?? ""}|${key}` }),
      ruleId: headEstimate.ruleId,
      category: "cost",
      severity: severityFor(delta),
      title: truncate(title, 200),
      file: file.path,
      line,
      ...evidenceAt(headText, starts, line),
      fix: { instruction: truncate(headEstimate.advice, 500), source: "rule" },
      monthlyUsdDelta: delta,
      resource: resourceLabel(headResource),
    });
  }
  return { candidates, deltas };
}

/** Analyzes one changed IaC file. Files that are not IaC, or whose head version does not parse, yield nothing. */
export function analyzeIacFile(file: ChangedIacFile): FileAnalysis {
  const language = languageOf(file.path);
  const empty: FileAnalysis = { candidates: [], deltas: [] };
  if (language === undefined) return empty;

  // A removed file has no head: every base resource is gone, which only ever lowers cost.
  const headText = file.headText ?? "";
  const head = file.headText === undefined ? EMPTY_EXTRACTION : extract(language, file.path, headText);
  if (!head.ok) return empty;

  const cost = costAnalysis(file, language, head, headText);
  return {
    candidates: [...(file.headText === undefined ? [] : securityCandidates(file, head, headText)), ...cost.candidates],
    deltas: cost.deltas,
  };
}
