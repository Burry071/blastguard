/**
 * The dashboard: top bar, command bar, KPI strip, then the three tabs (ui-system.md, top to bottom).
 *
 * App state is one of `idle | scanning | done | error`. A failed scan keeps the previous result on screen under
 * the error, and a scan that is still running is aborted if the page goes away.
 */
import { useEffect, useRef, useState } from "react";
import type { ScanResult } from "@blastguard/backend/contracts";
import { analyzePr, toApiError, type ApiError } from "./api.ts";
import { CommandBar, type Current, type Origin } from "./components/CommandBar.tsx";
import { BlastRadiusPanel } from "./components/BlastRadiusPanel.tsx";
import { CostSecurityPanel } from "./components/CostSecurityPanel.tsx";
import { KpiStrip } from "./components/KpiStrip.tsx";
import type { SampleAction } from "./components/Findings.tsx";
import { RecentScansPanel } from "./components/RecentScansPanel.tsx";
import { TABS, Tabs } from "./components/Tabs.tsx";
import { TopBar } from "./components/TopBar.tsx";
import { checkPrUrl } from "./pr-url.ts";
import { SAMPLES, type Sample } from "./samples.ts";
import { useMediaQuery } from "./use-media-query.ts";
import { blastFindings, costFindings, preferredTab, securityFindings, tabWithCritical, type SeverityFilter, type TabId } from "./view.ts";

type AppState =
  | { readonly status: "idle" }
  | { readonly status: "scanning"; readonly url: string; readonly startedAt: number; readonly previous: Current | null }
  | { readonly status: "done"; readonly current: Current }
  | { readonly status: "error"; readonly error: ApiError; readonly previous: Current | null };

/** A key press meant for a text field, not for a page shortcut. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
}

function currentOf(state: AppState): Current | null {
  if (state.status === "done") return state.current;
  if (state.status === "idle") return null;
  return state.previous;
}

export function App() {
  const [input, setInput] = useState("");
  const [state, setState] = useState<AppState>({ status: "idle" });
  const [tab, setTab] = useState<TabId>("blast");
  const [severity, setSeverity] = useState<SeverityFilter>("ALL");
  /** Bumped after each live scan, so Recent Scans reloads and lists it. */
  const [historyVersion, setHistoryVersion] = useState(0);
  /** Bumped by the Critical Risks card; the effect below moves to the panel once it is shown. */
  const [jump, setJump] = useState(0);

  const scanController = useRef<AbortController | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const current = currentOf(state);
  const result = current?.result ?? null;
  const check = checkPrUrl(input);

  useEffect(() => () => scanController.current?.abort(), []);

  // Page-wide shortcuts: `/` focuses the URL input, `1` `2` `3` open the tabs. Keys typed into a field, or held
  // with a modifier (browser and screen reader shortcuts), are left alone.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || isTyping(event.target)) return;
      if (event.key === "/") {
        event.preventDefault();
        inputRef.current?.focus();
        return;
      }
      const next = TABS.find((t) => t.key === event.key);
      if (next === undefined) return;
      event.preventDefault();
      setTab(next.id);
      // From a focused tab, focus follows the selection, as it does with the arrow keys.
      if (event.target instanceof Element && event.target.getAttribute("role") === "tab") {
        requestAnimationFrame(() => document.getElementById(`tab-${next.id}`)?.focus());
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (jump === 0) return;
    resultsRef.current?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
    document.getElementById(`panel-${tab}`)?.focus({ preventScroll: true });
    // Keyed on the jump alone: switching tabs by hand never moves the page. `tab` is read from the same render,
    // because the card sets the tab and the jump in one batched update.
  }, [jump]);

  const show = (next: ScanResult, origin: Origin, openTab: TabId | null) => {
    setState({ status: "done", current: { result: next, origin } });
    setSeverity("ALL");
    if (openTab !== null) setTab(openTab);
  };

  const scan = () => {
    const url = input.trim();
    if (state.status === "scanning" || checkPrUrl(url) !== "valid") return;
    scanController.current?.abort();
    const controller = new AbortController();
    scanController.current = controller;
    const previous = current;
    setState({ status: "scanning", url, startedAt: performance.now(), previous });
    analyzePr(url, controller.signal).then(
      ({ result: next, cached }) => {
        if (controller.signal.aborted) return;
        show(next, cached ? "cached" : "live", preferredTab(next));
        setHistoryVersion((v) => v + 1);
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setState({ status: "error", error: toApiError(cause), previous });
      },
    );
  };

  const openSample = (sample: Sample) => {
    if (state.status === "scanning") return;
    setInput(sample.url);
    const previous = current;
    sample.load().then(
      (recorded) => show(recorded, "recorded", preferredTab(recorded)),
      (cause: unknown) => setState({ status: "error", error: toApiError(cause), previous }),
    );
  };

  const openHistory = (scan: ScanResult) => {
    if (state.status === "scanning") return;
    setInput(scan.pr.url);
    show(scan, "history", null);
    window.scrollTo({ top: 0, behavior: reducedMotion ? "auto" : "smooth" });
  };

  const showCritical = () => {
    if (result === null) return;
    setSeverity("CRITICAL");
    setTab(tabWithCritical(result));
    setJump((n) => n + 1);
  };

  const counts: Partial<Record<TabId, number>> =
    result === null ? {} : { blast: blastFindings(result).length, cost: costFindings(result).length + securityFindings(result).length };

  /** The empty tabs' two ways in, one per engine, each opening its recorded sample. */
  const sampleActions: SampleAction[] = SAMPLES.map((sample) => ({
    label: sample.action,
    disabled: state.status === "scanning",
    onOpen: () => openSample(sample),
  }));

  const panel = (id: TabId) => ({
    role: "tabpanel" as const,
    id: `panel-${id}`,
    "aria-labelledby": `tab-${id}`,
    tabIndex: 0,
    hidden: tab !== id,
    className: "rounded-lg outline-offset-4",
  });

  return (
    <div className="min-h-dvh">
      <a
        href="#main"
        className="sr-only rounded-lg border border-hairline bg-elevated px-3 text-[13px] font-medium text-fg focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-10 focus:inline-flex focus:min-h-11 focus:items-center"
      >
        Skip to the scanner
      </a>
      <TopBar />
      <main id="main" className="mx-auto max-w-5xl space-y-4 px-4 pb-16 pt-5 sm:space-y-5 sm:px-6 sm:pt-8">
        <CommandBar
          input={input}
          check={check}
          scanning={state.status === "scanning" ? { url: state.url, startedAt: state.startedAt } : null}
          error={state.status === "error" ? state.error : null}
          current={current}
          samples={SAMPLES}
          inputRef={inputRef}
          onInput={setInput}
          onScan={scan}
          onSample={openSample}
        />
        <KpiStrip result={result} onCritical={showCritical} />
        <div ref={resultsRef} className="scroll-mt-4 pt-1">
          <Tabs active={tab} onChange={setTab} counts={counts} />
          <div className="pt-4 sm:pt-5">
            <div {...panel("blast")}>
              <BlastRadiusPanel result={result} severity={severity} onSeverity={setSeverity} samples={sampleActions} />
            </div>
            <div {...panel("cost")}>
              <CostSecurityPanel result={result} severity={severity} onSeverity={setSeverity} samples={sampleActions} />
            </div>
            <div {...panel("recent")}>
              <RecentScansPanel active={tab === "recent"} version={historyVersion} scanning={state.status === "scanning"} currentScanId={result?.scanId} onSelect={openHistory} />
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
