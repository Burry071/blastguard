/**
 * The comment worker: invoked asynchronously by the webhook, it scans the pull request, then makes sure the
 * PR has one BlastGuard comment and, when there are one-line fixes on lines it changed, one suggestion review.
 *
 * Lambda retries a failed asynchronous invoke once, so every step is safe to run twice: the scan is served
 * from the head-SHA cache, the comment is edited in place, and the suggestion review is claimed with a
 * conditional write before it is posted and released if the post fails for a reason a retry can fix.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, isAppError } from "../errors.js";
import { GithubHttpError } from "../github/client.js";
import { renderComment, reviewBody, suggestionComments, upsertComment } from "../github/comments.js";
import { createLogger, type Logger } from "../log.js";
import { runScan } from "../pipeline/run-scan.js";
import { isValidOwner, isValidRepo } from "../pr-url.js";
import { getRuntime, type WorkerRuntime } from "./runtime.js";

/** The payload the webhook function sends. It is validated again here: an invoke event is a trust boundary too. */
export const WorkerEventSchema = z.object({
  owner: z.string().refine(isValidOwner),
  repo: z.string().refine(isValidRepo),
  number: z.int().min(1),
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
});
export type WorkerEvent = z.infer<typeof WorkerEventSchema>;

export interface WorkerDeps {
  readonly getRuntime: () => WorkerRuntime;
  readonly now: () => number;
  readonly newId: () => string;
  readonly logger: Logger;
}

export interface WorkerOutcome {
  readonly status: "commented" | "skipped";
  readonly comment?: "created" | "updated";
  readonly review?: "posted" | "none" | "already_posted" | "rejected";
}

/** A failure a retry cannot fix: the review's lines are not in the diff, or the pull request is not reachable. */
function isPermanent(cause: unknown): boolean {
  return cause instanceof GithubHttpError && (cause.httpStatus === 422 || cause.code === "PR_NOT_FOUND");
}

export function createCommentWorkerHandler(deps: WorkerDeps): (event: unknown) => Promise<WorkerOutcome> {
  return async (rawEvent) => {
    const parsed = WorkerEventSchema.safeParse(rawEvent);
    if (!parsed.success) throw new AppError("INVALID_REQUEST", "The worker event is not a pull request reference.");
    const ref = { owner: parsed.data.owner, repo: parsed.data.repo, number: parsed.data.number };
    const log = deps.logger.child({ route: "comment-worker", owner: ref.owner, repo: ref.repo, pr: ref.number });

    const runtime = deps.getRuntime();
    const { github, store, config } = runtime;

    let scan;
    try {
      scan = await runScan(
        { ref, source: "webhook", allowPrivate: true, budgetMs: config.scanBudgetMs },
        { github, store, summarizer: runtime.summarizer, now: deps.now, newId: deps.newId },
      );
    } catch (cause) {
      // A pull request that is gone or unreachable will not come back by trying again.
      if (isAppError(cause) && cause.code === "PR_NOT_FOUND") {
        log.info("worker_skipped", { reason: "pull request not found" });
        return { status: "skipped" };
      }
      throw cause;
    }
    const { result } = scan;

    // The dashboard link is a nicety: a missing parameter must not stop the comment.
    let dashboardUrl: string | undefined;
    try {
      dashboardUrl = (await runtime.secrets.get(config.dashboardUrlParam))?.reveal();
    } catch {
      log.error("dashboard_url_unavailable");
    }

    const comment = await upsertComment(github, ref, renderComment(result, dashboardUrl));

    const review = await postSuggestions({ runtime, ref, result, log });
    log.info("worker_done", { status: 200, cached: scan.cached, decision: result.verdict.decision, findings: result.findings.length, comment: comment.action, review });
    return { status: "commented", comment: comment.action, review };
  };
}

async function postSuggestions({
  runtime,
  ref,
  result,
  log,
}: {
  runtime: WorkerRuntime;
  ref: { owner: string; repo: string; number: number };
  result: Parameters<typeof renderComment>[0];
  log: Logger;
}): Promise<NonNullable<WorkerOutcome["review"]>> {
  const { github, store } = runtime;
  if (!result.findings.some((finding) => finding.fix.replacement !== undefined)) return "none";

  // Only lines this PR added can carry a suggestion, and only the file list says which they are.
  const { files } = await github.listChangedFiles(ref);
  const comments = suggestionComments(result, files);
  if (comments.length === 0) return "none";

  // Claim the review before posting it: of two workers racing on one commit, only one posts.
  const headSha = result.pr.headSha;
  if (!(await store.markReviewPosted(ref, headSha))) return "already_posted";

  try {
    await github.createReview(ref, { commitId: headSha, body: reviewBody(comments.length), comments });
    return "posted";
  } catch (cause) {
    if (isPermanent(cause)) {
      log.error("review_rejected", { code: cause instanceof AppError ? cause.code : undefined, httpStatus: cause instanceof GithubHttpError ? cause.httpStatus : undefined });
      return "rejected"; // the claim stays, so it is not retried forever
    }
    await store.releaseReview(ref, headSha); // a retry can post it
    throw cause;
  }
}

export const handler = createCommentWorkerHandler({ getRuntime, now: Date.now, newId: randomUUID, logger: createLogger() });
