/**
 * Makes a scan result safe to store: every field within its contract limit and the whole result within a
 * byte budget, so a large or hostile PR can never push a DynamoDB item past its 400 KB limit.
 *
 * Why a byte budget and not only the file-list cap: the contract bounds the *number* and *length in
 * characters* of each field, but JSON escapes a control character as 6 bytes. A PR author can put control
 * characters in a source line that becomes a finding's evidence, so a result that passes the schema can still
 * be four times larger than its character counts suggest (measured: ~1 MB). Only measuring the serialized
 * size gives a real guarantee.
 *
 * The budget is 200 KiB, half the item limit, because the history endpoint returns up to 20 results in one
 * Lambda response (6 MB limit) and the item also holds a few hundred bytes of keys and metadata.
 *
 * Pure and deterministic: the same result always trims the same way.
 */
import { ScanResultSchema, type Finding, type ScanResult } from "../contracts.js";
import { LIMITS } from "../limits.js";

export const MAX_RESULT_BYTES = 200 * 1024;

const FIELD_LIMITS = {
  prTitle: 512,
  prAuthor: 100,
  summary: 1200,
  modelId: 200,
  reason: 500,
  findingTitle: 200,
  evidence: 300,
  instruction: 500,
  replacement: 2000,
} as const;

/** Steps of the size ladder, in order, with how many files each keeps. */
const REDUCED_CHANGED_FILES = 100;
const REDUCED_IMPACTED_FILES = 50;

export function serializedBytes(result: ScanResult): number {
  return Buffer.byteLength(JSON.stringify(result), "utf8");
}

/** Cuts `text` to at most `max` UTF-16 units, ending with an ellipsis, without splitting a surrogate pair. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1; // the cut would leave half of a pair
  return `${text.slice(0, end)}\u2026`;
}

function fitFinding(finding: Finding): Finding {
  const { replacement, instruction, ...fix } = finding.fix;
  const { evidence, ...rest } = finding;
  return {
    ...rest,
    title: clip(finding.title, FIELD_LIMITS.findingTitle),
    ...(evidence === undefined ? {} : { evidence: clip(evidence, FIELD_LIMITS.evidence) }),
    // A clipped replacement would be a broken line of code offered as a one-click fix, so it is dropped instead.
    fix: { ...fix, instruction: clip(instruction, FIELD_LIMITS.instruction), ...(replacement === undefined || replacement.length > FIELD_LIMITS.replacement ? {} : { replacement }) },
  };
}

/** Every field within its contract limit, and the lists within their caps. Never drops a finding. */
function enforceFieldLimits(scan: ScanResult): ScanResult {
  const changedFiles = scan.blastRadius.changedFiles.slice(0, LIMITS.maxChangedFilesListed);
  return {
    ...scan,
    pr: {
      ...scan.pr,
      title: clip(scan.pr.title, FIELD_LIMITS.prTitle),
      ...(scan.pr.author === undefined ? {} : { author: clip(scan.pr.author, FIELD_LIMITS.prAuthor) }),
    },
    blastRadius: {
      changedFiles,
      totalChangedFiles: Math.max(scan.blastRadius.totalChangedFiles, scan.blastRadius.changedFiles.length),
      impacted: scan.blastRadius.impacted.slice(0, LIMITS.maxImpactedFilesListed),
      totalImpacted: Math.max(scan.blastRadius.totalImpacted, scan.blastRadius.impacted.length),
    },
    findings: scan.findings.slice(0, LIMITS.maxFindings).map(fitFinding),
    verdict: {
      ...scan.verdict,
      summary: clip(scan.verdict.summary, FIELD_LIMITS.summary),
      ...(scan.verdict.modelId === undefined ? {} : { modelId: clip(scan.verdict.modelId, FIELD_LIMITS.modelId) }),
    },
    limits: { ...scan.limits, ...(scan.limits.reason === undefined ? {} : { reason: clip(scan.limits.reason, FIELD_LIMITS.reason) }) },
  };
}

function withTrim(scan: ScanResult, note: string): ScanResult {
  const reason = scan.limits.reason === undefined ? note : `${scan.limits.reason}; ${note}`;
  return { ...scan, limits: { truncated: true, reason: clip(reason, FIELD_LIMITS.reason) } };
}

/**
 * Returns the result unchanged when it already fits. Otherwise trims in this order until it does, noting
 * each step in `limits.reason` and setting `limits.truncated`:
 * 1. fewer changed files listed, then fewer impacted files listed (the true totals stay);
 * 2. the flagged source line and replacement dropped from every finding;
 * 3. the changed-file and impacted-file lists emptied;
 * 4. findings dropped from the end (they are sorted most severe first), as few as possible.
 * The verdict, KPIs, and totals are never touched, so the stored result still says what the scan decided.
 */
export function fitForStorage(scan: ScanResult, maxBytes: number = MAX_RESULT_BYTES): ScanResult {
  let current = enforceFieldLimits(scan);
  if (serializedBytes(current) <= maxBytes) return validated(current);

  const steps: Array<[string, (s: ScanResult) => ScanResult]> = [
    [
      `file lists shortened to ${REDUCED_CHANGED_FILES} changed and ${REDUCED_IMPACTED_FILES} impacted`,
      (s) => ({
        ...s,
        blastRadius: {
          ...s.blastRadius,
          changedFiles: s.blastRadius.changedFiles.slice(0, REDUCED_CHANGED_FILES),
          impacted: s.blastRadius.impacted.slice(0, REDUCED_IMPACTED_FILES),
        },
      }),
    ],
    [
      "source lines and replacements omitted",
      (s) => ({
        ...s,
        findings: s.findings.map(({ evidence: _evidence, fix: { replacement: _replacement, ...fix }, ...rest }) => ({ ...rest, fix })),
      }),
    ],
    ["file lists omitted", (s) => ({ ...s, blastRadius: { ...s.blastRadius, changedFiles: [], impacted: [] } })],
  ];

  for (const [note, step] of steps) {
    current = withTrim(step(current), note);
    if (serializedBytes(current) <= maxBytes) return validated(current);
  }

  // Last resort: keep the largest prefix of findings that fits. Size grows with the prefix, so bisect.
  // Each candidate is built exactly as it would be returned, note included, so the measured size is the real one.
  const total = current.findings.length;
  const candidate = (count: number): ScanResult => {
    const dropped = total - count;
    const kept: ScanResult = { ...current, findings: current.findings.slice(0, count) };
    return dropped === 0 ? kept : withTrim(kept, `${dropped} lowest-priority finding${dropped === 1 ? "" : "s"} omitted to fit the size limit`);
  };
  let low = 0;
  let high = total;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (serializedBytes(candidate(middle)) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return validated(candidate(low));
}

/** The trimmed result must still satisfy the contract: it is what is stored, returned, and read back. */
function validated(scan: ScanResult): ScanResult {
  return ScanResultSchema.parse(scan);
}
