/**
 * Severity and verdict badges. Semantic color carries meaning only: CRITICAL and BLOCK are `critical`, HIGH and
 * REVIEW are `warning`, PASS is `safe`. Severity badges are outlined so their colored text keeps AA contrast;
 * the verdict is a solid badge with dark text, the strongest signal on the screen.
 */
import type { Finding, Verdict } from "@blastguard/backend/contracts";

const SEVERITY: Record<Finding["severity"], string> = {
  CRITICAL: "border-critical/60 text-critical",
  HIGH: "border-warning/60 text-warning",
};

export function SeverityBadge({ severity }: { severity: Finding["severity"] }) {
  return (
    <span className={`inline-flex h-5 shrink-0 items-center rounded-md border px-1.5 font-mono text-[11px] font-medium leading-none tracking-[0.02em] ${SEVERITY[severity]}`}>
      {severity}
    </span>
  );
}

const VERDICT: Record<Verdict["decision"], string> = {
  BLOCK: "bg-critical",
  REVIEW: "bg-warning",
  PASS: "bg-safe",
};

export function VerdictBadge({ decision }: { decision: Verdict["decision"] }) {
  return (
    <span className={`inline-flex h-6 shrink-0 items-center rounded-md px-2 font-mono text-[12px] font-medium leading-none tracking-[0.04em] text-primary-fg ${VERDICT[decision]}`}>
      {decision}
    </span>
  );
}

/** A neutral tag for facts about a result: where it came from, its status, its rule. */
export function Tag({ children, title }: { children: string; title?: string }) {
  return (
    <span title={title} className="inline-flex h-5 shrink-0 items-center rounded-md border border-hairline px-1.5 font-mono text-[11px] leading-none text-fg-muted">
      {children}
    </span>
  );
}
