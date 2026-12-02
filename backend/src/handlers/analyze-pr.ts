/**
 * `POST /api/analyze-pr`: scan a public pull request and return the result.
 *
 * Everything is validated before anything leaves the function: a request that is not valid JSON, is over 4 KB,
 * does not match the schema, or names something other than a GitHub PR URL is answered with `400` and makes no
 * outbound call (Requirement 1.2). Private repositories are refused by `runScan`, which is told never to allow them.
 */
import { randomUUID } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { AnalyzePrRequestSchema } from "../contracts.js";
import { isOwnerAllowed } from "../config.js";
import { AppError } from "../errors.js";
import { LIMITS } from "../limits.js";
import { createLogger, type Logger } from "../log.js";
import { runScan, type RunScanOutput } from "../pipeline/run-scan.js";
import { parsePrUrl } from "../pr-url.js";
import { CACHE_HEADER, failureResponse, methodOf, notFound, ok, parseJson, rawBody, requestIdOf, type HttpHandler } from "./common.js";
import { getRuntime, type Runtime } from "./runtime.js";

export interface AnalyzeDeps {
  /** Built on first use, after the request has been validated. */
  readonly getRuntime: () => Runtime;
  /** Epoch milliseconds. */
  readonly now: () => number;
  readonly newId: () => string;
  readonly logger: Logger;
}

/** Stage timings as flat log fields: `{ pull: 120 }` becomes `{ ms_pull: 120 }`. */
function timingFields(timings: RunScanOutput["timings"]): Record<string, number> {
  return Object.fromEntries(Object.entries(timings).map(([stage, ms]) => [`ms_${stage}`, ms]));
}

export function createAnalyzeHandler(deps: AnalyzeDeps): HttpHandler {
  return async (event: APIGatewayProxyEventV2) => {
    const log = deps.logger.child({ requestId: requestIdOf(event), route: "analyze-pr" });
    try {
      if (methodOf(event) !== "POST") return notFound();

      const body = AnalyzePrRequestSchema.safeParse(parseJson(rawBody(event, LIMITS.maxRequestBodyBytes)));
      if (!body.success) throw new AppError("INVALID_REQUEST", 'The body must be a JSON object like {"prUrl": "https://github.com/owner/repo/pull/1"}.');

      const ref = parsePrUrl(body.data.prUrl);
      if (ref === null) throw new AppError("INVALID_PR_URL", "The URL must look like https://github.com/{owner}/{repo}/pull/{number}.");

      const runtime = deps.getRuntime();
      if (!isOwnerAllowed(runtime.config.allowedOwners, ref.owner)) {
        throw new AppError("OWNER_NOT_ALLOWED", "This BlastGuard deployment does not scan pull requests from that owner.");
      }

      const scanLog = log.child({ owner: ref.owner, repo: ref.repo, pr: ref.number });
      const { result, cached, bedrock, timings } = await runScan(
        { ref, source: "api", allowPrivate: false, budgetMs: runtime.config.scanBudgetMs },
        { github: runtime.github, store: runtime.store, summarizer: runtime.summarizer, now: deps.now, newId: deps.newId },
      );
      scanLog.info("scan_done", {
        status: 200,
        cached,
        decision: result.verdict.decision,
        findings: result.findings.length,
        truncated: result.limits.truncated,
        bedrock,
        ...timingFields(timings),
      });
      return ok(result, 200, { [CACHE_HEADER]: cached ? "hit" : "miss" });
    } catch (cause) {
      return failureResponse(cause, log);
    }
  };
}

export const handler: HttpHandler = createAnalyzeHandler({ getRuntime, now: Date.now, newId: randomUUID, logger: createLogger() });
