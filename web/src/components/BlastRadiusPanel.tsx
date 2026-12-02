/**
 * The Blast Radius tab: the breaking-change findings, then the impact inspector.
 *
 * The inspector puts each changed TypeScript file beside the files that import it, directly or through up to two
 * more files, each with the line that does the importing. On a wide screen it is a two-column split: pick a
 * changed file on the left, read its callers on the right. On a phone each changed file is an accordion.
 */
import { useMemo, useState } from "react";
import type { Finding, ScanResult } from "@blastguard/backend/contracts";
import { formatCount, plural } from "../format.ts";
import { ghostButton, label, path, rowButton } from "../ui.ts";
import { useMediaQuery } from "../use-media-query.ts";
import { blastFindings, bySeverity, callersByDepth, defaultChangedFile, inspect, type ChangedFileView, type Inspection, type SeverityFilter } from "../view.ts";
import { SeverityBadge, Tag } from "./Badges.tsx";
import { Bezel } from "./Bezel.tsx";
import { Empty, FindingRow, SampleButton, SectionHead, SeverityFilterControl, type SampleAction } from "./Findings.tsx";
import { Chevron } from "./Icons.tsx";
import { PathText } from "./PathText.tsx";

const STATUS: Record<string, string> = { added: "A", removed: "D", modified: "M", renamed: "R", copied: "C", changed: "M", unchanged: "U" };

function StatusTag({ status }: { status: string }) {
  return (
    <span title={status} className="inline-flex size-5 shrink-0 items-center justify-center rounded border border-hairline font-mono text-[11px] text-fg-muted">
      {STATUS[status] ?? "?"}
      <span className="sr-only"> {status}</span>
    </span>
  );
}

function depthLabel(depth: number): string {
  return depth === 1 ? "Depth 1 · direct importers" : `Depth ${depth} · through ${depth - 1} more ${depth === 2 ? "file" : "files"}`;
}

/** Callers listed per depth before "Show all": enough to read the pattern, short enough to reach the next depth. */
const CALLERS_SHOWN = 10;

/** The callers of one changed file, grouped by depth, each with its import line and any finding in that file. */
function Callers({ view, inspection }: { view: ChangedFileView; inspection: Inspection }) {
  const groups = callersByDepth(view.callers);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  return (
    <div className="space-y-4">
      {view.ownFindings.length === 0 ? null : (
        <ul className="space-y-2">
          {view.ownFindings.map((finding) => (
            <InlineFinding key={finding.id} finding={finding} />
          ))}
        </ul>
      )}
      {groups.length === 0 ? (
        <p className="text-[13px] text-fg-muted">
          No file in the repository imports <span className={path}>{view.file.path}</span> through a relative import.
        </p>
      ) : (
        groups.map(({ depth, items }) => {
          const all = expanded.has(depth) || items.length <= CALLERS_SHOWN;
          // A caller with a finding is always listed, ahead of the rest.
          const ordered = [...items].sort((a, b) => Number(inspection.findingsByFile.has(b.file)) - Number(inspection.findingsByFile.has(a.file)));
          const shown = all ? ordered : ordered.slice(0, CALLERS_SHOWN);
          return (
          <section key={depth} aria-label={depthLabel(depth)}>
            <h4 className={label}>
              {depthLabel(depth)} <span className="font-mono tabular-nums">({formatCount(items.length)})</span>
            </h4>
            <ul className="mt-2 divide-y divide-hairline rounded-lg border border-hairline bg-canvas">
              {shown.map((caller) => {
                const findings = inspection.findingsByFile.get(caller.file) ?? [];
                return (
                  <li key={caller.file} className="px-3 py-2">
                    <p className={`text-[12px] text-fg ${path}`}>
                      <PathText text={caller.file} />
                      {caller.line === undefined ? null : <span className="text-fg-muted">:{caller.line}</span>}
                    </p>
                    {depth > 1 ? <p className={`mt-0.5 text-[12px] text-fg-muted ${path}`}>imports {caller.via}</p> : null}
                    {findings.length === 0 ? null : (
                      <ul className="mt-2 space-y-2">
                        {findings.map((finding) => (
                          <InlineFinding key={finding.id} finding={finding} />
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
            {items.length <= CALLERS_SHOWN ? null : (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <p className="text-[12px] tabular-nums text-fg-muted">
                  Showing {formatCount(shown.length)} of {formatCount(items.length)}
                </p>
                <button
                  type="button"
                  aria-expanded={all}
                  onClick={() => {
                    const next = new Set(expanded);
                    if (all) next.delete(depth);
                    else next.add(depth);
                    setExpanded(next);
                  }}
                  className={ghostButton}
                >
                  {all ? `Show first ${CALLERS_SHOWN}` : `Show all ${formatCount(items.length)}`}
                </button>
              </div>
            )}
          </section>
          );
        })
      )}
    </div>
  );
}

/** A finding shown in place, on the caller or changed file it is in, with its flagged line. */
function InlineFinding({ finding }: { finding: Finding }) {
  return (
    <li className="rounded-lg border border-hairline bg-elevated px-3 py-2">
      <p className="flex flex-wrap items-center gap-2">
        <SeverityBadge severity={finding.severity} />
        <span className="text-[13px] font-medium text-fg [overflow-wrap:anywhere]">{finding.title}</span>
      </p>
      {finding.evidence === undefined ? null : (
        <p className={`mt-1.5 text-[12px] text-fg-muted ${path}`}>
          {finding.line}: <code className="text-fg">{finding.evidence}</code>
        </p>
      )}
    </li>
  );
}

function ChangedRowLabel({ view, inspection }: { view: ChangedFileView; inspection: Inspection }) {
  const findings = view.ownFindings.length + view.callers.reduce((sum, caller) => sum + (inspection.findingsByFile.get(caller.file)?.length ?? 0), 0);
  return (
    <>
      <StatusTag status={view.file.status} />
      <span className={`min-w-0 flex-1 text-[12px] text-fg ${path}`}>
        <PathText text={view.file.path} />
      </span>
      {findings === 0 ? null : (
        <span className="inline-flex h-5 shrink-0 items-center rounded-md border border-warning/60 px-1.5 font-mono text-[11px] tabular-nums text-warning" title={plural(findings, "finding")}>
          {findings}
          <span className="sr-only"> {findings === 1 ? "finding" : "findings"},</span>
        </span>
      )}
      <span className="shrink-0 font-mono text-[11px] leading-5 tabular-nums text-fg-muted" title="Downstream callers">
        {formatCount(view.callers.length)}
        <span className="sr-only"> downstream callers</span>
      </span>
    </>
  );
}

function Inspector({ inspection, wide }: { inspection: Inspection; wide: boolean }) {
  const [selected, setSelected] = useState<string | undefined>(() => defaultChangedFile(inspection));
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(selected === undefined ? [] : [selected]));
  const current = inspection.changed.find((view) => view.file.path === selected) ?? inspection.changed[0];

  if (wide) {
    return (
      <div className="grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] items-start gap-3">
        <Bezel className="sticky top-4" innerClassName="overflow-hidden">
          <h3 className={`${label} border-b border-hairline px-4 py-2.5`}>Changed files</h3>
          <ul aria-label="Changed TypeScript files" className="max-h-[32rem] overflow-y-auto">
            {inspection.changed.map((view) => {
              const active = view.file.path === current?.file.path;
              return (
                <li key={view.file.path} className="border-b border-hairline last:border-b-0">
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelected(view.file.path)}
                    className={`${rowButton} flex items-start gap-2 border-l-2 py-2 pl-3.5 pr-4 ${active ? "border-l-fg bg-surface" : "border-l-transparent"}`}
                  >
                    <ChangedRowLabel view={view} inspection={inspection} />
                  </button>
                </li>
              );
            })}
          </ul>
        </Bezel>
        <Bezel innerClassName="p-4">
          {current === undefined ? null : (
            <>
              <h3 className={label}>Downstream callers</h3>
              <p className={`mt-1 text-[13px] font-medium text-fg ${path}`}>{current.file.path}</p>
              <p className="mt-0.5 text-[12px] text-fg-muted">{plural(current.callers.length, "file")} reach this change</p>
              <div className="mt-4">
                <Callers key={current.file.path} view={current} inspection={inspection} />
              </div>
            </>
          )}
        </Bezel>
      </div>
    );
  }

  const toggle = (file: string) => {
    const next = new Set(open);
    if (next.has(file)) next.delete(file);
    else next.add(file);
    setOpen(next);
  };

  return (
    <Bezel innerClassName="overflow-hidden">
      <ul aria-label="Changed TypeScript files">
        {inspection.changed.map((view) => {
          const expanded = open.has(view.file.path);
          const id = `callers-${view.file.path.replace(/[^A-Za-z0-9]/g, "-")}`;
          return (
            <li key={view.file.path} className="border-b border-hairline last:border-b-0">
              <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => toggle(view.file.path)} className={`${rowButton} flex items-start gap-2 px-3 py-2.5`}>
                <Chevron className={`mt-0.5 shrink-0 text-fg-muted ${expanded ? "rotate-90" : ""}`} />
                <ChangedRowLabel view={view} inspection={inspection} />
              </button>
              {expanded ? (
                <div id={id} className="px-3 pb-3">
                  <Callers view={view} inspection={inspection} />
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Bezel>
  );
}

export function BlastRadiusPanel({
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
  const wide = useMediaQuery("(min-width: 768px)");
  const inspection = useMemo(() => (result === null ? null : inspect(result)), [result]);

  if (result === null || inspection === null) {
    return (
      <Bezel innerClassName="p-0">
        <Empty action={<SampleButton action={sample} />}>Scan a pull request to see which TypeScript files its changes reach, and what they break.</Empty>
      </Bezel>
    );
  }

  const all = blastFindings(result);
  const shown = bySeverity(all, severity);
  const { blastRadius } = result;

  return (
    <div className="space-y-6">
      <section aria-labelledby="blast-findings" className="space-y-3">
        <SectionHead id="blast-findings" title="Breaking changes" meta={all.length === 0 ? "No HIGH or CRITICAL finding" : `${plural(all.length, "finding")} from the AST rules`}>
          {all.length === 0 ? null : <SeverityFilterControl value={severity} onChange={onSeverity} findings={all} />}
        </SectionHead>
        <Bezel innerClassName="p-0">
          {shown.length === 0 ? (
            <Empty>{all.length === 0 ? "No import, export, or call in this pull request breaks a caller." : "No finding at this severity."}</Empty>
          ) : (
            <ul>
              {shown.map((finding) => (
                <FindingRow key={finding.id} finding={finding} />
              ))}
            </ul>
          )}
        </Bezel>
      </section>

      <section aria-labelledby="blast-inspector" className="space-y-3">
        <SectionHead
          id="blast-inspector"
          title="Impact inspector"
          meta={
            <span className="tabular-nums">
              Showing {formatCount(blastRadius.changedFiles.length)} of {formatCount(blastRadius.totalChangedFiles)} changed TypeScript files · {formatCount(blastRadius.impacted.length)} of{" "}
              {formatCount(blastRadius.totalImpacted)} impacted files, up to 3 imports away. Each impacted file is listed once, under the changed file its shortest
              import chain leads to.
            </span>
          }
        >
          <Tag>Relative imports</Tag>
        </SectionHead>
        {inspection.changed.length === 0 ? (
          <Bezel innerClassName="p-0">
            <Empty>This pull request changes no TypeScript files.</Empty>
          </Bezel>
        ) : (
          <Inspector key={result.scanId} inspection={inspection} wide={wide} />
        )}
        {blastRadius.impacted.length < blastRadius.totalImpacted ? (
          <p className="text-[12px] text-fg-muted">
            The deepest {formatCount(blastRadius.totalImpacted - blastRadius.impacted.length)} impacted files are counted but not listed.
          </p>
        ) : null}
      </section>
    </div>
  );
}
