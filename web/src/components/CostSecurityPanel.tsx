/**
 * The AWS Cost & Security tab: the cost ledger, then the security risks, both from the CDK and Terraform rules.
 *
 * Both are ledgers of the same shape: the resource, where it is declared, what it adds per month (or what it
 * exposes), and its severity. A row opens to the fix and, when the rule wrote a one-line replacement, a red/green
 * diff whose replacement is one click from the clipboard. The ledger total is the sum of the listed rows; the
 * Est. AWS Delta KPI also counts resources below HIGH, and the difference is written under the ledger so the two
 * numbers never disagree silently.
 */
import { useState, type ReactNode } from "react";
import type { Finding, ScanResult } from "@blastguard/backend/contracts";
import { formatUsdMonth, plural } from "../format.ts";
import { label, path, rowButton } from "../ui.ts";
import { bySeverity, costFindings, RULE_LABEL, securityFindings, type SeverityFilter } from "../view.ts";
import { SeverityBadge } from "./Badges.tsx";
import { Bezel } from "./Bezel.tsx";
import { Empty, FindingDetail, SampleButton, SectionHead, SeverityFilterControl, type SampleAction } from "./Findings.tsx";
import { Chevron } from "./Icons.tsx";
import { PathText } from "./PathText.tsx";

/** Mobile: resource and value on one line, location and severity on the next. md+: one row of four columns. */
const columns = "grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_8.5rem_5.5rem] md:items-center";

function deltaClass(amount: number | undefined): string {
  if (amount === undefined || amount === 0) return "text-fg-muted";
  return amount > 0 ? "text-warning" : "text-safe";
}

/** Summed in cents, so a total of rounded amounts is exact. */
function sumUsd(findings: readonly Finding[]): number {
  return findings.reduce((cents, f) => cents + Math.round((f.monthlyUsdDelta ?? 0) * 100), 0) / 100;
}

const ruleLabel = (finding: Finding): string => RULE_LABEL[finding.ruleId] ?? finding.ruleId;

/**
 * One ledger row. On md+ both ledgers are the same four columns. On a phone a short value (a dollar amount)
 * shares the first line with the resource, while a long one (a risk name) moves down beside the severity, so the
 * resource name keeps the full width.
 */
function LedgerRow({ finding, value, shortValue }: { finding: Finding; value: ReactNode; shortValue: boolean }) {
  const [open, setOpen] = useState(false);
  const id = `ledger-${finding.id}`;
  const resource = <span className={`order-1 text-[13px] font-medium text-fg ${path} ${shortValue ? "" : "col-span-2 md:col-span-1"}`}><PathText kind="name" text={finding.resource ?? ruleLabel(finding)} /></span>;
  const location = (
    <span className={`order-3 text-[12px] text-fg-muted md:order-2 ${path} ${shortValue ? "" : "col-span-2 md:col-span-1"}`}>
      <PathText text={`${finding.file}:${finding.line}`} />
    </span>
  );
  const badge = <SeverityBadge severity={finding.severity} />;
  return (
    <li className="border-b border-hairline last:border-b-0">
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} className={`${rowButton} flex items-start gap-3 px-4 py-3 md:items-center`}>
        <Chevron className={`mt-1 shrink-0 text-fg-muted md:mt-0 ${open ? "rotate-90" : ""}`} />
        <span className={`min-w-0 flex-1 ${columns}`}>
          {resource}
          {shortValue ? (
            <>
              <span className="order-2 text-right md:order-3">{value}</span>
              {location}
              <span className="order-4 justify-self-end">{badge}</span>
            </>
          ) : (
            <>
              {location}
              <span className="order-4 col-span-2 mt-0.5 flex items-center gap-2 md:contents">
                <span className="md:order-4 md:justify-self-end">{badge}</span>
                <span className="md:order-3 md:text-right">{value}</span>
              </span>
            </>
          )}
        </span>
      </button>
      {open ? (
        <div id={id} className="space-y-3 px-4 pb-4 pl-11">
          <p className="text-[13px] font-medium text-fg [overflow-wrap:anywhere]">{finding.title}</p>
          <FindingDetail finding={finding} />
        </div>
      ) : null}
    </li>
  );
}

function Ledger({ name, rows, valueHead, value, shortValue }: { name: string; rows: readonly Finding[]; valueHead: string; value: (finding: Finding) => ReactNode; shortValue: boolean }) {
  return (
    <>
      <div aria-hidden="true" className={`hidden border-b border-hairline py-2 pl-11 pr-4 md:grid ${columns}`}>
        <span className={label}>Resource</span>
        <span className={label}>Location</span>
        <span className={`${label} text-right`}>{valueHead}</span>
        <span className={`${label} text-right`}>Severity</span>
      </div>
      <ul aria-label={name}>
        {rows.map((finding) => (
          <LedgerRow key={finding.id} finding={finding} value={value(finding)} shortValue={shortValue} />
        ))}
      </ul>
    </>
  );
}

function CostLedger({ all, severity, kpiDelta }: { all: readonly Finding[]; severity: SeverityFilter; kpiDelta: number }) {
  const listed = sumUsd(all);
  const rest = Math.round((kpiDelta - listed) * 100) / 100;
  const rows = bySeverity(all, severity).sort(
    (a, b) => Math.abs(b.monthlyUsdDelta ?? 0) - Math.abs(a.monthlyUsdDelta ?? 0) || a.file.localeCompare(b.file) || a.line - b.line,
  );

  return (
    <section aria-labelledby="cost-ledger" className="space-y-3">
      <SectionHead id="cost-ledger" title="Cost ledger" meta={all.length === 0 ? "No resource at HIGH or above" : `${plural(all.length, "priced resource")} · us-east-1 on-demand list prices`}>
        {all.length === 0 ? null : (
          <p className="sm:text-right">
            <span className={`block ${label}`}>Listed total</span>
            <span className={`font-mono text-[15px] font-medium tabular-nums ${deltaClass(listed)}`}>{formatUsdMonth(listed)}</span>
          </p>
        )}
      </SectionHead>
      <Bezel innerClassName="overflow-hidden p-0">
        {rows.length === 0 ? (
          <Empty>{all.length === 0 ? "No priced resource in this pull request adds $20/mo or more at list price." : "No cost finding at this severity."}</Empty>
        ) : (
          <Ledger
            name="Priced resources"
            rows={rows}
            shortValue
            valueHead="Monthly delta"
            value={(finding) => (
              <span className={`font-mono text-[13px] font-medium tabular-nums ${deltaClass(finding.monthlyUsdDelta)}`}>
                {finding.monthlyUsdDelta === undefined ? "Unpriced" : formatUsdMonth(finding.monthlyUsdDelta)}
              </span>
            )}
          />
        )}
      </Bezel>
      {rest === 0 ? null : (
        <p className="text-[12px] leading-5 text-fg-muted">
          Est. AWS Delta is <span className="font-mono tabular-nums text-fg">{formatUsdMonth(kpiDelta)}</span>.{" "}
          {all.length === 0 ? "All of it comes" : (
            <>
              <span className="font-mono tabular-nums text-fg">{formatUsdMonth(rest)}</span> of it comes
            </>
          )}{" "}
          from resources below HIGH or removed by this pull request, which are not listed.
        </p>
      )}
    </section>
  );
}

function SecurityLedger({ all, severity }: { all: readonly Finding[]; severity: SeverityFilter }) {
  const rows = bySeverity(all, severity).sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "CRITICAL" ? -1 : 1));
  return (
    <section aria-labelledby="security-risks" className="space-y-3">
      <SectionHead id="security-risks" title="Security risks" meta={all.length === 0 ? "No HIGH or CRITICAL finding" : `${plural(all.length, "finding")} on the resources this pull request adds or changes`} />
      <Bezel innerClassName="overflow-hidden p-0">
        {rows.length === 0 ? (
          <Empty>
            {all.length === 0 ? "No public bucket, open ingress, IAM wildcard, public database, or unencrypted storage in this pull request." : "No security finding at this severity."}
          </Empty>
        ) : (
          <Ledger name="Security findings" rows={rows} valueHead="Risk" shortValue={false} value={(finding) => <span className="text-[12px] text-fg-muted">{ruleLabel(finding)}</span>} />
        )}
      </Bezel>
    </section>
  );
}

export function CostSecurityPanel({
  result,
  severity,
  onSeverity,
  sample,
}: {
  result: ScanResult | null;
  severity: SeverityFilter;
  onSeverity: (value: SeverityFilter) => void;
  sample: SampleAction;
}) {
  if (result === null) {
    return (
      <Bezel innerClassName="p-0">
        <Empty action={<SampleButton action={sample} />}>Scan a pull request to see what its CDK and Terraform changes add to the monthly AWS bill, and what they expose.</Empty>
      </Bezel>
    );
  }

  const cost = costFindings(result);
  const security = securityFindings(result);
  const all = [...cost, ...security];

  return (
    <div className="space-y-6">
      {all.length === 0 ? null : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12px] text-fg-muted">{plural(all.length, "finding")} from the CDK and Terraform rules</p>
          <SeverityFilterControl value={severity} onChange={onSeverity} findings={all} />
        </div>
      )}
      <CostLedger all={cost} severity={severity} kpiDelta={result.kpis.estMonthlyDeltaUsd} />
      <SecurityLedger all={security} severity={severity} />
    </div>
  );
}
