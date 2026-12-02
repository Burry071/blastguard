/**
 * The command bar: the PR URL input and Scan (submit on Enter), the two recorded sample chips, then the
 * scanned PR, its verdict, and the executive summary. Scan is disabled only while a scan runs or the URL is not
 * a pull request URL, and the reason is always written under the input.
 */
import type { FormEvent } from "react";
import type { ScanResult } from "@blastguard/backend/contracts";
import type { ApiError } from "../api.ts";
import { formatTimestamp, prLabel, shortSha } from "../format.ts";
import type { UrlCheck } from "../pr-url.ts";
import type { Sample } from "../samples.ts";
import { label, path, primaryButton, secondaryButton } from "../ui.ts";
import { Tag, VerdictBadge } from "./Badges.tsx";
import { Bezel } from "./Bezel.tsx";
import { ExternalLink } from "./Icons.tsx";
import { FinishedPipeline, RunningPipeline } from "./PipelineStepper.tsx";

export type Origin = "live" | "cached" | "recorded" | "history";

export interface Current {
  readonly result: ScanResult;
  readonly origin: Origin;
}

export interface CommandBarProps {
  readonly input: string;
  readonly check: UrlCheck;
  readonly scanning: { readonly url: string; readonly startedAt: number } | null;
  readonly error: ApiError | null;
  readonly current: Current | null;
  readonly samples: readonly Sample[];
  readonly onInput: (value: string) => void;
  readonly onScan: () => void;
  readonly onSample: (sample: Sample) => void;
}

const ORIGIN: Record<Origin, string> = {
  live: "Live scan",
  cached: "Cached scan of this commit",
  recorded: "Recorded scan",
  history: "From recent scans",
};

function hint(check: UrlCheck, scanning: boolean): string {
  if (scanning) return "A scan is running. Scan and the samples are available again when it returns.";
  if (check === "empty") return "Paste a public GitHub pull request URL, or open a recorded sample.";
  if (check === "invalid") return "Not a pull request URL. Expected https://github.com/{owner}/{repo}/pull/{number}.";
  return "Public repositories only. Results are cached for each head commit.";
}

function ScanSummary({ current }: { current: Current }) {
  const { result, origin } = current;
  const { pr, verdict, limits, pipeline } = result;
  const source = verdict.source === "bedrock" ? `Summary by Amazon Bedrock${verdict.modelId === undefined ? "" : ` (${verdict.modelId})`}` : "Deterministic summary";
  return (
    <div className="mt-4 border-t border-hairline pt-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <VerdictBadge decision={verdict.decision} />
        <a href={pr.url} target="_blank" rel="noreferrer" className={`inline-flex items-center gap-1.5 text-[13px] font-medium text-fg hover:underline ${path}`}>
          {prLabel(pr)}
          <ExternalLink className="shrink-0 text-fg-muted" />
        </a>
        <span className={`text-[12px] text-fg-muted ${path}`} title={pr.headSha}>
          @{shortSha(pr.headSha)}
        </span>
        <Tag>{`${ORIGIN[origin]} · ${formatTimestamp(result.createdAt)}`}</Tag>
      </div>
      <p className="mt-2 text-[13px] text-fg-muted [overflow-wrap:anywhere]">
        {pr.title}
        {pr.author === undefined ? "" : ` · ${pr.author}`}
      </p>
      <p className="mt-3 text-sm leading-6 text-fg [overflow-wrap:anywhere]">{verdict.summary}</p>
      <p className="mt-1 text-[12px] text-fg-muted">{source}</p>
      {limits.truncated ? (
        <p className="mt-2 text-[12px] text-fg-muted">
          <span className="font-medium text-warning">Partial scan:</span> {limits.reason ?? "an analysis limit was reached"}
        </p>
      ) : null}
      {pipeline === undefined ? null : (
        <FinishedPipeline pipeline={pipeline} {...(origin === "cached" ? { note: "Times from the original scan" } : origin === "recorded" ? { note: "Times from the recording" } : {})} />
      )}
    </div>
  );
}

export function CommandBar(props: CommandBarProps) {
  const { input, check, scanning, error, current, samples } = props;
  const busy = scanning !== null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy && check === "valid") props.onScan();
  };

  return (
    <Bezel innerClassName="p-4 sm:p-5">
      <form onSubmit={submit} noValidate>
        <label htmlFor="pr-url" className={label}>
          Pull request URL
        </label>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row">
          <input
            id="pr-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={input}
            onChange={(event) => props.onInput(event.target.value)}
            placeholder="https://github.com/owner/repo/pull/123"
            aria-describedby="pr-url-hint"
            aria-invalid={check === "invalid"}
            className="h-9 w-full min-w-0 shrink-0 rounded-lg sm:w-auto sm:flex-1 sm:shrink border border-hairline bg-canvas px-3 font-mono text-[13px] text-fg transition-colors duration-150 placeholder:text-fg-muted hover:border-fg-subtle focus:border-fg-subtle"
          />
          <button type="submit" disabled={busy || check !== "valid"} className={`${primaryButton} sm:w-24`}>
            {busy ? "Scanning" : "Scan"}
          </button>
        </div>
        <p id="pr-url-hint" className="mt-2 text-[12px] text-fg-muted">
          {hint(check, busy)}
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <span className={label}>Recorded samples</span>
          {samples.map((sample) => {
            const [owner = "", rest = ""] = sample.url.replace("https://github.com/", "").replace("/pull/", "#").split("/");
            return (
              <button
                key={sample.url}
                type="button"
                disabled={busy}
                onClick={() => props.onSample(sample)}
                title={`Open the recorded scan of ${owner}/${rest}`}
                className={`${secondaryButton} max-w-full`}
              >
                {/* A phone drops the owner so the chip never truncates; the full name is in the input once opened. */}
                <span className="font-mono">
                  <span className="hidden sm:inline">{owner}/</span>
                  {rest}
                </span>
                <span className="text-fg-muted">{sample.kind}</span>
              </button>
            );
          })}
        </div>
      </form>

      {error === null ? null : (
        <div role="alert" className="mt-4 rounded-lg border border-critical/50 bg-canvas px-3 py-2.5 text-[13px]">
          <span className="font-mono font-medium text-critical">{error.code}</span>
          <span className="text-fg"> {error.message}</span>
          {current === null ? null : <span className="text-fg-muted"> The previous result is still shown.</span>}
        </div>
      )}

      {scanning === null ? null : (
        <>
          <RunningPipeline startedAt={scanning.startedAt} target={scanning.url.replace("https://github.com/", "")} />
          {current === null ? null : (
            <p className="mt-1 text-[12px] text-fg-muted">
              The metrics and tabs below still show <span className={`text-fg ${path}`}>{prLabel(current.result.pr)}</span> until this scan returns.
            </p>
          )}
        </>
      )}
      {scanning === null && current !== null ? <ScanSummary current={current} /> : null}
    </Bezel>
  );
}
