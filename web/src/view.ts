/** Derived views of a scan result. Pure functions of the result: no fetching, no state. */
import type { BlastRadius, Finding, PipelineStage, ScanResult } from "@blastguard/backend/contracts";

export type Impacted = BlastRadius["impacted"][number];
export type ChangedFile = BlastRadius["changedFiles"][number];
export type SeverityFilter = "ALL" | "CRITICAL" | "HIGH";
export type TabId = "blast" | "cost" | "recent";

export function bySeverity(findings: readonly Finding[], filter: SeverityFilter): Finding[] {
  return filter === "ALL" ? [...findings] : findings.filter((f) => f.severity === filter);
}

export function blastFindings(result: ScanResult): Finding[] {
  return result.findings.filter((f) => f.category === "blast-radius");
}

export function costFindings(result: ScanResult): Finding[] {
  return result.findings.filter((f) => f.category === "cost");
}

export function securityFindings(result: ScanResult): Finding[] {
  return result.findings.filter((f) => f.category === "security");
}

/** The first tab, in tab order, that lists a critical finding: where the Critical Risks card takes the reader. */
export function tabWithCritical(result: ScanResult): TabId {
  return blastFindings(result).some((f) => f.severity === "CRITICAL") ? "blast" : "cost";
}

/**
 * The tab a new result opens on: AWS Cost & Security when only the infrastructure rules found something, or when
 * only they found something critical; Blast Radius otherwise.
 */
export function preferredTab(result: ScanResult): TabId {
  const blast = blastFindings(result);
  const infra = [...costFindings(result), ...securityFindings(result)];
  const critical = (findings: readonly Finding[]) => findings.some((f) => f.severity === "CRITICAL");
  if (infra.length > 0 && (blast.length === 0 || (critical(infra) && !critical(blast)))) return "cost";
  return "blast";
}

export interface ChangedFileView {
  readonly file: ChangedFile;
  /** Impacted files that reach the codebase through this file, by depth then path. */
  readonly callers: Impacted[];
  /** Findings located in this changed file (a wide blast radius sits on the declaration). */
  readonly ownFindings: Finding[];
}

export interface Inspection {
  readonly changed: ChangedFileView[];
  /** Findings located in each impacted file, by path. */
  readonly findingsByFile: ReadonlyMap<string, Finding[]>;
  /** Impacted files whose chain ends at a changed file that is not listed (the list is capped). */
  readonly unlisted: number;
}

/**
 * Groups every listed impacted file under the changed file its import chain ends at. Each impacted file has one
 * `via` (the file one hop closer), so following `via` always ends at a changed file, and each file is listed once.
 */
export function inspect(result: ScanResult): Inspection {
  const { changedFiles, impacted } = result.blastRadius;
  const changedPaths = new Set(changedFiles.map((f) => f.path));
  const viaOf = new Map(impacted.map((i) => [i.file, i.via]));

  const rootOf = (file: string): string | undefined => {
    let current = viaOf.get(file);
    for (let hops = 0; current !== undefined && hops < 8; hops++) {
      if (changedPaths.has(current)) return current;
      current = viaOf.get(current);
    }
    return undefined;
  };

  const callers = new Map<string, Impacted[]>(changedFiles.map((f) => [f.path, []]));
  let unlisted = 0;
  for (const item of impacted) {
    const root = rootOf(item.file);
    const list = root === undefined ? undefined : callers.get(root);
    if (list === undefined) unlisted += 1;
    else list.push(item);
  }

  const findingsByFile = new Map<string, Finding[]>();
  for (const finding of blastFindings(result)) {
    const list = findingsByFile.get(finding.file);
    if (list === undefined) findingsByFile.set(finding.file, [finding]);
    else list.push(finding);
  }

  return {
    changed: changedFiles.map((file) => ({ file, callers: callers.get(file.path) ?? [], ownFindings: findingsByFile.get(file.path) ?? [] })),
    findingsByFile,
    unlisted,
  };
}

/** The changed file to open first: one with a finding, else the one with the most callers. */
export function defaultChangedFile(inspection: Inspection): string | undefined {
  const withFinding = inspection.changed.find(
    (view) => view.ownFindings.length > 0 || view.callers.some((caller) => inspection.findingsByFile.has(caller.file)),
  );
  if (withFinding !== undefined) return withFinding.file.path;
  let best: ChangedFileView | undefined;
  for (const view of inspection.changed) if (best === undefined || view.callers.length > best.callers.length) best = view;
  return best?.file.path;
}

export function callersByDepth(callers: readonly Impacted[]): Array<{ depth: number; items: Impacted[] }> {
  const groups = new Map<number, Impacted[]>();
  for (const caller of callers) {
    const list = groups.get(caller.depth);
    if (list === undefined) groups.set(caller.depth, [caller]);
    else list.push(caller);
  }
  return [...groups.entries()].sort(([a], [b]) => a - b).map(([depth, items]) => ({ depth, items }));
}

// ---- The pipeline stepper ------------------------------------------------------------------------------

export const PIPELINE_STEPS: ReadonlyArray<{ id: PipelineStage["id"]; label: string }> = [
  { id: "fetch", label: "Fetching PR Diff" },
  { id: "ast", label: "Parsing TypeScript AST" },
  { id: "cost", label: "Running AWS Pricing Rules" },
  { id: "bedrock", label: "Synthesizing Bedrock Fixes" },
];

const BEDROCK_FAILURE: Readonly<Record<string, string>> = {
  timeout: "Bedrock timed out",
  throttled: "Bedrock throttled the request",
  model_error: "Bedrock unavailable",
  empty: "Bedrock sent an empty reply",
  truncated: "Bedrock reply was cut off",
  invalid_json: "Bedrock reply was not valid JSON",
  schema_mismatch: "Bedrock reply failed validation",
};

/** The words under a finished step: why it was skipped, or which Bedrock failure caused the fallback. */
export function stageNote(stage: PipelineStage): string | undefined {
  if (stage.detail === undefined) return undefined;
  if (stage.status === "fallback") return `${BEDROCK_FAILURE[stage.detail] ?? "Bedrock failed"}: deterministic summary used`;
  return stage.detail.charAt(0).toUpperCase() + stage.detail.slice(1);
}

/** A short label for a rule, for rows where the rule ID alone is not plain enough. */
export const RULE_LABEL: Readonly<Record<string, string>> = {
  AST_IMPORT_OF_DELETED_MODULE: "Import of deleted module",
  AST_MISSING_EXPORT: "Missing export",
  AST_CALL_ARITY_MISMATCH: "Call arity mismatch",
  AST_WIDE_BLAST_RADIUS: "Wide blast radius",
  COST_NAT_GATEWAY: "NAT gateway",
  COST_LOAD_BALANCER: "Load balancer",
  COST_COMPUTE_INSTANCE: "EC2 instance",
  COST_DATABASE_INSTANCE: "Database instance",
  COST_DYNAMODB_PROVISIONED: "DynamoDB capacity",
  COST_EKS_CLUSTER: "EKS cluster",
  SEC_S3_PUBLIC_ACCESS: "Public S3 access",
  SEC_OPEN_INGRESS: "Open ingress",
  SEC_IAM_WILDCARD: "IAM wildcard",
  SEC_PUBLIC_DATABASE: "Public database",
  SEC_UNENCRYPTED_STORAGE: "Unencrypted storage",
};
