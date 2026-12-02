/**
 * The four steps every scan runs, in order. While a scan is in flight the server reports nothing until it
 * answers, so the stepper shows the steps and the live elapsed time, and claims no per-step progress it cannot
 * see. When the result arrives, each step shows what the server measured: its time, or why it was skipped, or
 * that Bedrock failed and the deterministic summary was used.
 */
import { useEffect, useState } from "react";
import type { Pipeline } from "@blastguard/backend/contracts";
import { formatDuration } from "../format.ts";
import { PIPELINE_STEPS, stageNote } from "../view.ts";
import { label } from "../ui.ts";
import { Check, Fallback, Minus } from "./Icons.tsx";

function useElapsed(startedAt: number): number {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(performance.now()), 100);
    return () => window.clearInterval(id);
  }, []);
  return Math.max(0, now - startedAt);
}

const stepBox = "rounded-lg border border-hairline bg-canvas px-3 py-2.5";

function StepHead({ index, text }: { index: number; text: string }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="font-mono text-[11px] tabular-nums text-fg-muted">{index + 1}</span>
      <span className="text-[13px] font-medium tracking-[-0.01em] text-fg">{text}</span>
    </div>
  );
}

export function RunningPipeline({ startedAt, target }: { startedAt: number; target: string }) {
  const elapsed = useElapsed(startedAt);
  return (
    <div className="mt-4 border-t border-hairline pt-4" aria-busy="true">
      <p role="status" className="flex flex-wrap items-baseline gap-x-2 text-[13px] text-fg">
        <span className="font-medium">Scanning</span>
        <span className="font-mono text-fg-muted [overflow-wrap:anywhere]">{target}</span>
        <span className="font-mono tabular-nums text-fg">{(elapsed / 1000).toFixed(1)} s</span>
      </p>
      <ol className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {PIPELINE_STEPS.map((step, index) => (
          <li key={step.id} className={`${stepBox} py-2 sm:py-2.5`}>
            <StepHead index={index} text={step.label} />
          </li>
        ))}
      </ol>
      <p className="mt-2 text-[12px] text-fg-muted">All four steps run on the server, which reports each step's time when the scan returns.</p>
    </div>
  );
}

export function FinishedPipeline({ pipeline, note }: { pipeline: Pipeline; note?: string }) {
  const total = pipeline.stages.reduce((sum, stage) => sum + stage.ms, 0);
  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={label}>Pipeline</h2>
        <p className="text-[12px] text-fg-muted">
          {note === undefined ? "" : `${note} · `}
          <span className="font-mono tabular-nums">{formatDuration(total)}</span> on the server
        </p>
      </div>
      <ol className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {PIPELINE_STEPS.map((step, index) => {
          const stage = pipeline.stages.find((s) => s.id === step.id);
          const extra = stage === undefined ? undefined : stageNote(stage);
          return (
            <li key={step.id} className={`${stepBox} py-2 sm:py-2.5`}>
              {/* A phone puts the step and its status on one line; wider screens stack them in a card. */}
              <div className="flex items-baseline justify-between gap-3 sm:block">
                <StepHead index={index} text={step.label} />
                {stage === undefined ? null : (
                  <p className="flex shrink-0 items-center gap-1.5 text-[12px] text-fg-muted sm:mt-1.5">
                    <span className="shrink-0">{stage.status === "done" ? <Check className="text-fg" /> : stage.status === "skipped" ? <Minus /> : <Fallback />}</span>
                    {stage.status === "done" ? <span className="font-mono tabular-nums text-fg">{formatDuration(stage.ms)}</span> : stage.status === "skipped" ? "Skipped" : "Fallback"}
                  </p>
                )}
              </div>
              {extra === undefined ? null : <p className="mt-1 text-[12px] text-fg-muted sm:pl-5">{extra}</p>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
