/**
 * The Recent Scans tab: the latest scans of public pull requests on this deployment, newest first, from
 * `GET /api/history`. The list loads the first time the tab opens and again on Refresh, or after a new scan.
 * Selecting a scan shows it in the command bar, the KPIs, and the other tabs.
 */
import { useEffect, useState } from "react";
import type { ScanResult } from "@blastguard/backend/contracts";
import { getHistory, toApiError, type ApiError } from "../api.ts";
import { formatCount, formatTimestamp, formatUsdMonth, prLabel, shortSha } from "../format.ts";
import { ghostButton, path, rowButton } from "../ui.ts";
import { VerdictBadge } from "./Badges.tsx";
import { Bezel } from "./Bezel.tsx";
import { Empty, SectionHead } from "./Findings.tsx";

type Load = { state: "idle" } | { state: "loading" } | { state: "done"; scans: ScanResult[] } | { state: "error"; error: ApiError };

export interface RecentScansProps {
  /** The tab is open. The list loads the first time this is true. */
  readonly active: boolean;
  /** Changes after each new live scan, so the next open shows it. */
  readonly version: number;
  /** A scan is running: rows cannot be selected until it returns, and the panel says so. */
  readonly scanning: boolean;
  readonly currentScanId: string | undefined;
  readonly onSelect: (result: ScanResult) => void;
}

function ScanRow({ scan, current, disabled, onSelect }: { scan: ScanResult; current: boolean; disabled: boolean; onSelect: () => void }) {
  const { pr, kpis, verdict } = scan;
  return (
    <li className="border-b border-hairline last:border-b-0">
      <button type="button" aria-current={current ? "true" : undefined} disabled={disabled} onClick={onSelect} className={`${rowButton} border-l-2 py-3 pl-3.5 pr-4 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:active:scale-100 ${current ? "border-l-fg bg-surface" : "border-l-transparent"}`}>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <VerdictBadge decision={verdict.decision} />
          <span className={`text-[13px] font-medium text-fg ${path}`}>{prLabel(pr)}</span>
          <span className={`text-[12px] text-fg-muted ${path}`}>@{shortSha(pr.headSha)}</span>
          {current ? <span className="text-[12px] text-fg">· Shown above</span> : null}
        </span>
        <span className="mt-1 block truncate text-[13px] text-fg-muted">{pr.title}</span>
        <span className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[12px] tabular-nums text-fg-muted">
          <span>
            <span className="text-fg">{formatCount(kpis.blastRadiusFiles)}</span> files
          </span>
          <span className={kpis.estMonthlyDeltaUsd > 0 ? "text-warning" : kpis.estMonthlyDeltaUsd < 0 ? "text-safe" : "text-fg"}>{formatUsdMonth(kpis.estMonthlyDeltaUsd)}</span>
          <span>
            <span className={kpis.criticalRisks > 0 ? "text-critical" : "text-fg"}>{formatCount(kpis.criticalRisks)}</span> critical
          </span>
          <span>{formatTimestamp(scan.createdAt)}</span>
        </span>
      </button>
    </li>
  );
}

export function RecentScansPanel({ active, version, scanning, currentScanId, onSelect }: RecentScansProps) {
  const [load, setLoad] = useState<Load>({ state: "idle" });
  const [opened, setOpened] = useState(active);
  const [refreshes, setRefreshes] = useState(0);
  if (active && !opened) setOpened(true);

  // One request per (first open, new scan, Refresh). A newer request or leaving the page aborts the older one.
  useEffect(() => {
    if (!opened) return;
    const controller = new AbortController();
    setLoad({ state: "loading" });
    getHistory(controller.signal).then(
      (scans) => {
        if (!controller.signal.aborted) setLoad({ state: "done", scans });
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setLoad({ state: "error", error: toApiError(cause) });
      },
    );
    return () => controller.abort();
  }, [opened, version, refreshes]);

  const refresh = () => setRefreshes((n) => n + 1);
  const busy = load.state === "loading";
  const meta = scanning
    ? "A scan is running. Select a scan when it returns."
    : load.state === "done"
      ? `${formatCount(load.scans.length)} most recent ${load.scans.length === 1 ? "scan" : "scans"} of public pull requests`
      : "The latest scans of public pull requests";

  return (
    <section aria-labelledby="recent-scans" aria-busy={busy} className="space-y-3">
      <SectionHead id="recent-scans" title="Recent scans" meta={meta}>
        <button type="button" onClick={refresh} disabled={busy} className={ghostButton}>
          {busy ? "Loading" : "Refresh"}
        </button>
      </SectionHead>
      <Bezel innerClassName="overflow-hidden p-0">
        {load.state === "idle" || load.state === "loading" ? (
          <p role="status" className="px-4 py-6 text-[13px] text-fg-muted">
            Loading recent scans from /api/history.
          </p>
        ) : load.state === "error" ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 text-[13px]">
            <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className="font-mono font-medium text-critical">{load.error.code}</span>
              <span className="text-fg"> {load.error.message}</span>
            </p>
            <button type="button" onClick={refresh} className={ghostButton}>
              Retry
            </button>
          </div>
        ) : load.scans.length === 0 ? (
          <Empty>No public pull request has been scanned on this deployment yet. Scans of private repositories are never listed.</Empty>
        ) : (
          <ul aria-label="Recent scans">
            {load.scans.map((scan) => (
              <ScanRow key={scan.scanId} scan={scan} current={scan.scanId === currentScanId} disabled={scanning} onSelect={() => onSelect(scan)} />
            ))}
          </ul>
        )}
      </Bezel>
    </section>
  );
}
