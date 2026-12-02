/**
 * The four KPIs, in the order ui-system.md sets: Blast Radius, Est. AWS Delta, Critical Risks, Noise Filtered.
 * Before the first scan every value is an em dash. Critical Risks is a button only when there is something to
 * show: it filters the findings to CRITICAL and opens the tab that lists them.
 */
import type { ReactNode } from "react";
import type { ScanResult } from "@blastguard/backend/contracts";
import { formatCount, formatUsd } from "../format.ts";
import { label } from "../ui.ts";
import { bezelInner, bezelOuter } from "./Bezel.tsx";

const press = "transition-all duration-150 active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100";

function Card({ title, value, unit, valueClass, foot }: { title: string; value: string; unit?: string; valueClass: string; foot: ReactNode }) {
  return (
    <div className={`${bezelInner} flex h-full flex-col px-4 py-3.5`}>
      <span className={label}>{title}</span>
      <span className="mt-2 flex items-baseline gap-1">
        <span className={`font-mono text-2xl font-medium tabular-nums tracking-[-0.02em] ${valueClass}`}>{value}</span>
        {unit === undefined ? null : <span className="font-mono text-[12px] text-fg-muted">{unit}</span>}
      </span>
      <span className="mt-1 text-[12px] text-fg-muted">{foot}</span>
    </div>
  );
}

const EMPTY = "text-fg-subtle";

export function KpiStrip({ result, onCritical }: { result: ScanResult | null; onCritical: () => void }) {
  if (result === null) {
    return (
      <section aria-label="Scan metrics" className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {["Blast Radius", "Est. AWS Delta", "Critical Risks", "Noise Filtered"].map((title) => (
          <div key={title} className={bezelOuter}>
            <Card title={title} value="—" valueClass={EMPTY} foot="No scan yet" />
          </div>
        ))}
      </section>
    );
  }

  const { kpis, blastRadius } = result;
  const delta = kpis.estMonthlyDeltaUsd;
  const critical = kpis.criticalRisks;

  return (
    <section aria-label="Scan metrics" className="grid grid-cols-2 gap-3 md:grid-cols-4">
      <div className={bezelOuter}>
        <Card
          title="Blast Radius"
          value={formatCount(kpis.blastRadiusFiles)}
          unit={kpis.blastRadiusFiles === 1 ? "file" : "files"}
          valueClass="text-fg"
          foot={
            <span className="tabular-nums">
              {formatCount(blastRadius.totalChangedFiles)} changed · {formatCount(blastRadius.totalImpacted)} impacted
            </span>
          }
        />
      </div>
      <div className={bezelOuter}>
        <Card
          title="Est. AWS Delta"
          value={formatUsd(delta)}
          unit="/mo"
          valueClass={delta > 0 ? "text-warning" : delta < 0 ? "text-safe" : "text-fg"}
          foot="us-east-1 on-demand list prices"
        />
      </div>
      {critical > 0 ? (
        <button
          type="button"
          onClick={onCritical}
          aria-label={`Critical risks: ${critical}. Show the critical findings.`}
          className={`${bezelOuter} text-left hover:border-critical/50 ${press}`}
        >
          <Card title="Critical Risks" value={formatCount(critical)} valueClass="text-critical" foot={<span className="text-fg">Show critical findings →</span>} />
        </button>
      ) : (
        <div className={bezelOuter}>
          <Card title="Critical Risks" value="0" valueClass="text-safe" foot="No critical findings" />
        </div>
      )}
      <div className={bezelOuter}>
        <Card title="Noise Filtered" value={formatCount(kpis.noiseFiltered)} valueClass="text-fg" foot="Below HIGH, or without a fix" />
      </div>
    </section>
  );
}
