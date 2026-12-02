/**
 * Finding rows and the one-click fix. A row opens to show the flagged line, the fix, and, when the rule wrote a
 * one-line replacement, a red/green diff whose replacement line is one click from the clipboard.
 */
import { useState, type ReactNode } from "react";
import type { Finding } from "@blastguard/backend/contracts";
import { formatCount } from "../format.ts";
import { control, ghostButton, path, rowButton, secondaryButton } from "../ui.ts";
import type { SeverityFilter } from "../view.ts";
import { RULE_LABEL } from "../view.ts";
import { SeverityBadge, Tag } from "./Badges.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { Chevron } from "./Icons.tsx";
import { PathText } from "./PathText.tsx";

const codeLine = "block whitespace-pre-wrap px-3 py-0.5 [overflow-wrap:anywhere]";

/** The flagged line and its one-line replacement as a diff, with Copy fix copying the replacement exactly. */
export function FixDiff({ finding }: { finding: Finding }) {
  const replacement = finding.fix.replacement;
  return (
    <div className="overflow-hidden rounded-lg border border-hairline bg-canvas">
      <div className="flex items-center justify-between gap-3 border-b border-hairline py-1 pl-3 pr-1">
        <span className={`min-w-0 text-[12px] text-fg-muted ${path}`}>
          <PathText text={`${finding.file}:${finding.line}`} />
        </span>
        {replacement === undefined ? null : <CopyButton text={replacement} />}
      </div>
      <pre className="py-1.5 font-mono text-[12px] leading-5">
        {finding.evidence === undefined ? null : (
          <code className={`${codeLine} ${replacement === undefined ? "text-fg" : "bg-critical/10 text-critical"}`}>
            {replacement === undefined ? null : (
              <>
                <span aria-hidden="true">- </span>
                <span className="sr-only">Removed line: </span>
              </>
            )}
            {finding.evidence}
          </code>
        )}
        {replacement === undefined ? null : (
          <code className={`${codeLine} bg-safe/10 text-safe`}>
            <span aria-hidden="true">+ </span>
            <span className="sr-only">Added line: </span>
            {replacement.trim()}
          </code>
        )}
      </pre>
    </div>
  );
}

/** The opened part of a finding: what to do, and the code. */
export function FindingDetail({ finding }: { finding: Finding }) {
  return (
    <div className="space-y-3">
      <p className="text-[13px] leading-5 text-fg [overflow-wrap:anywhere]">{finding.fix.instruction}</p>
      {finding.evidence === undefined && finding.fix.replacement === undefined ? null : <FixDiff finding={finding} />}
      <div className="flex flex-wrap items-center gap-2">
        {finding.fix.replacement === undefined ? <CopyButton text={finding.fix.instruction} label="Copy fix" /> : null}
        <Tag title={finding.ruleId}>{finding.ruleId}</Tag>
        <Tag>{finding.fix.source === "bedrock" ? "Fix by Bedrock" : "Fix by rule"}</Tag>
      </div>
    </div>
  );
}

export function FindingRow({ finding, defaultOpen = false }: { finding: Finding; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const id = `finding-${finding.id}`;
  return (
    <li className="border-b border-hairline last:border-b-0">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} className={`${rowButton} flex items-start gap-3 px-4 py-3`}>
        <Chevron className={`mt-1 shrink-0 text-fg-muted ${open ? "rotate-90" : ""}`} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <SeverityBadge severity={finding.severity} />
            <span className="text-[13px] font-medium text-fg [overflow-wrap:anywhere]">{finding.title}</span>
          </span>
          <span className={`mt-1 block text-[12px] text-fg-muted ${path}`}>
            <PathText text={`${finding.file}:${finding.line}`} />
            {finding.resource === undefined ? null : (
              <>
                {" · "}
                <PathText kind="name" text={finding.resource} />
              </>
            )}{" "}
            · {RULE_LABEL[finding.ruleId] ?? finding.ruleId}
          </span>
        </span>
      </button>
      {open ? (
        <div id={id} className="px-4 pb-4 pl-11">
          <FindingDetail finding={finding} />
        </div>
      ) : null}
    </li>
  );
}

/** All / Critical / High, with each count. Shared by both finding tabs. */
export function SeverityFilterControl({ value, onChange, findings }: { value: SeverityFilter; onChange: (value: SeverityFilter) => void; findings: readonly Finding[] }) {
  const counts: Record<SeverityFilter, number> = {
    ALL: findings.length,
    CRITICAL: findings.filter((f) => f.severity === "CRITICAL").length,
    HIGH: findings.filter((f) => f.severity === "HIGH").length,
  };
  const options: Array<[SeverityFilter, string]> = [
    ["ALL", "All"],
    ["CRITICAL", "Critical"],
    ["HIGH", "High"],
  ];
  return (
    <div role="group" aria-label="Filter findings by severity" className="flex flex-wrap gap-2">
      {options.map(([option, text]) => (
        // The pressed state is its own class set, not overrides on ghostButton: Tailwind orders same-property
        // utilities by name, so `border-hairline` and `text-fg-muted` would win over `border-fg` and `text-fg`.
        <button key={option} type="button" aria-pressed={value === option} onClick={() => onChange(option)} className={value === option ? `${control} border-fg bg-elevated text-fg` : ghostButton}>
          {text}
          <span className="font-mono text-[11px] tabular-nums">{formatCount(counts[option])}</span>
        </button>
      ))}
    </div>
  );
}

/** A section heading row: the heading, a count, and controls on the right. */
export function SectionHead({ id, title, meta, children }: { id: string; title: string; meta?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h2 id={id} className="text-[15px] font-semibold tracking-[-0.01em] text-fg">
          {title}
        </h2>
        {meta === undefined ? null : <p className="mt-0.5 text-[12px] text-fg-muted">{meta}</p>}
      </div>
      {children}
    </div>
  );
}

/** The one empty-state shape: what is missing, in a sentence. */
export function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-6 text-[13px] text-fg">{children}</p>;
}

/** One way in for a first-time visitor: open a recorded sample that shows one engine. */
export interface SampleAction {
  readonly label: string;
  readonly disabled: boolean;
  readonly onOpen: () => void;
}

/**
 * The empty state of the Blast Radius and AWS Cost & Security tabs: what to do, and one tap into either engine.
 * Side by side from `sm` up, stacked on a phone.
 */
export function GetStarted({ actions }: { actions: readonly SampleAction[] }) {
  return (
    <div className="space-y-3 px-4 py-4 sm:py-5">
      <p className="text-[13px] leading-5 text-fg">No scan yet. Paste a public pull request URL above, or try an engine on a recorded scan of a real pull request.</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {actions.map((action) => (
          <button key={action.label} type="button" disabled={action.disabled} onClick={action.onOpen} className={`${secondaryButton} w-full`}>
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}
