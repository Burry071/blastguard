import { describe, expect, it, vi } from "vitest";
import { SummarizerError, type Summarizer } from "../src/bedrock/summarize.js";
import { Secret, loadConfig } from "../src/config.js";
import { AppError } from "../src/errors.js";
import { GithubHttpError } from "../src/github/client.js";
import { COMMENT_MARKER, REVIEW_MARKER } from "../src/github/comments.js";
import { createCommentWorkerHandler, WorkerEventSchema, type WorkerDeps } from "../src/handlers/comment-worker.js";
import type { WorkerRuntime } from "../src/handlers/runtime.js";
import { createMemoryScanStore } from "../src/store/memory.js";
import { captureLogs } from "./helpers/api-event.js";
import { fakeGithubClient, REF, PR, clock, type FakeWriter } from "./helpers/fake-github.js";
import { scanId } from "./helpers/scan.js";
import { loadScenario } from "./helpers/scenario.js";

const EVENT = { owner: "acme", repo: "shop", number: 42, headSha: PR.headSha };
const DASHBOARD = "https://d111111abcdef8.cloudfront.net";

const modelAnswer: Summarizer = async (payload) => ({
  review: { summary: `Model summary of ${payload.findings.length} findings.`, fixes: [] },
  modelId: "test-model",
});

function rig(scenarioName: string, over: { suite?: "ast" | "cost"; isPrivate?: boolean; summarizer?: Summarizer; dashboard?: string | undefined | "fail"; github?: Parameters<typeof fakeGithubClient>[0] } = {}) {
  const suite = over.suite ?? "cost";
  const scenario = loadScenario(suite, suite === "cost" ? "infra-repo" : "shop-api", scenarioName);
  const { github, writer } = fakeGithubClient(over.github ?? { files: scenario.headFiles, changes: scenario.changes, base: scenario.baseText, ...(over.isPrivate === undefined ? {} : { isPrivate: over.isPrivate }) });
  const store = createMemoryScanStore();
  const logs = captureLogs();
  const time = clock();
  let ids = 0;
  const runtime: WorkerRuntime = {
    config: loadConfig({ TABLE_NAME: "blastguard-scans", SCAN_BUDGET_MS: "110000" }),
    github,
    store,
    summarizer: vi.fn<Summarizer>(over.summarizer ?? modelAnswer),
    secrets: {
      async get() {
        if (over.dashboard === "fail") throw new AppError("INTERNAL_ERROR", "ssm down");
        return "dashboard" in over ? (over.dashboard === undefined ? undefined : new Secret(over.dashboard)) : new Secret(DASHBOARD);
      },
    },
  };
  const deps: WorkerDeps = { getRuntime: () => runtime, now: time.now, newId: () => scanId(++ids), logger: logs.logger };
  return { run: createCommentWorkerHandler(deps), github, writer, store, logs, runtime };
}

const bodies = (writer: FakeWriter) => writer.comments.map((comment) => comment.body);

describe("the comment worker", () => {
  describe("the summary comment (Requirement 2.6)", () => {
    it("scans the PR, then creates one marker comment with the verdict, KPIs, findings, summary, and dashboard link", async () => {
      const t = rig("cdk-nat-three-azs");
      const outcome = await t.run(EVENT);

      expect(outcome).toEqual({ status: "commented", comment: "created", review: "none" });
      expect(t.writer.comments).toHaveLength(1);
      const body = t.writer.comments[0]?.body ?? "";
      expect(body.startsWith(`${COMMENT_MARKER}\n`)).toBe(true);
      expect(body).toContain("## BlastGuard: REVIEW");
      expect(body).toContain("> Model summary of 1 findings.");
      expect(body).toContain("| 1 file | +$65.70/mo | 0 | 0 |");
      expect(body).toContain("| `infra/lib/platform-stack.ts:15` | HIGH | `COST_NAT_GATEWAY` |");
      expect(body).toContain(`[Open the BlastGuard dashboard](${DASHBOARD}/)`);
    });

    it("runs the scan as a webhook scan, stores it, and reuses the cache: the same commit is never analyzed twice (Requirement 2.8)", async () => {
      const t = rig("cdk-nat-three-azs");
      await t.run(EVENT);
      const stored = await t.store.get(REF, PR.headSha);
      expect(stored?.source).toBe("webhook");

      await t.run(EVENT); // the next delivery for the same commit, or Lambda's retry
      expect(t.github.calls.downloadSources).toBe(1);
      expect(t.github.calls.listChangedFiles).toBe(1);
      expect(t.runtime.summarizer).toHaveBeenCalledTimes(1);
      expect(t.store.items()).toHaveLength(1);
    });

    it("edits the same comment on the next push: the PR never has two (Requirement 2.6)", async () => {
      const t = rig("cdk-nat-three-azs");
      t.writer.addForeignComment("Looks good to me");
      expect(await t.run(EVENT)).toMatchObject({ comment: "created" });
      expect(await t.run(EVENT)).toMatchObject({ comment: "updated" });
      expect(await t.run(EVENT)).toMatchObject({ comment: "updated" });
      expect(t.writer.comments.filter((c) => c.body.startsWith(COMMENT_MARKER))).toHaveLength(1);
      expect(t.writer.comments).toHaveLength(2); // the other person's comment is untouched
      expect(t.writer.comments[0]?.body).toBe("Looks good to me");
    });

    it("reports a PASS when nothing was found", async () => {
      const t = rig("tax-body-only", { suite: "ast" });
      await t.run(EVENT);
      expect(bodies(t.writer)[0]).toContain("## BlastGuard: PASS");
      expect(bodies(t.writer)[0]).toContain("No high or critical findings.");
      expect(t.runtime.summarizer).not.toHaveBeenCalled();
    });

    it("still comments, with the deterministic summary, when Bedrock fails (Requirement 1.10)", async () => {
      const failing: Summarizer = async () => {
        throw new SummarizerError("timeout");
      };
      const t = rig("tf-security-new-risks", { summarizer: failing });
      expect(await t.run(EVENT)).toMatchObject({ status: "commented", comment: "created" });
      expect(bodies(t.writer)[0]).toContain("> BLOCK: 9 findings (6 critical, 3 high)");
    });

    it.each([
      ["no dashboard URL is configured", undefined],
      ["the parameter cannot be read", "fail"],
    ] as const)("still comments, without the link, when %s", async (_name, dashboard) => {
      const t = rig("cdk-nat-three-azs", { dashboard });
      expect(await t.run(EVENT)).toMatchObject({ status: "commented" });
      expect(bodies(t.writer)[0]).not.toContain("dashboard](");
    });
  });

  describe("private repositories (Requirement 2.9)", () => {
    it("scans and comments on a private PR, and keeps the scan out of the public history", async () => {
      const t = rig("cdk-nat-three-azs", { isPrivate: true });
      expect(await t.run(EVENT)).toMatchObject({ status: "commented", comment: "created" });
      expect(t.writer.comments).toHaveLength(1);
      expect(await t.store.recentPublic()).toEqual([]);
      expect(t.store.items()).toHaveLength(1);
      expect(t.store.items()[0]).toMatchObject({ visibility: "private" });
    });

    it("a public PR's scan does appear in the history", async () => {
      const t = rig("cdk-nat-three-azs");
      await t.run(EVENT);
      expect(await t.store.recentPublic()).toHaveLength(1);
    });
  });

  describe("one-click suggestions (Requirement 2.7)", () => {
    // cdk-security-new-risks adds public-read buckets and a public database on new lines, each fixable in one line.
    const PATH = "infra/lib/platform-stack.ts";

    it("posts one review with a suggestion block for each fixable finding on a line the PR added", async () => {
      const t = rig("cdk-security-new-risks");
      const outcome = await t.run(EVENT);

      expect(outcome).toMatchObject({ comment: "created", review: "posted" });
      expect(t.writer.reviews).toHaveLength(1);
      const review = t.writer.reviews[0]!;
      expect(review.commitId).toBe(PR.headSha);
      expect(review.body).toContain(REVIEW_MARKER);
      expect(review.comments.map((c) => [c.path, c.line])).toEqual([
        [PATH, 53],
        [PATH, 57],
        [PATH, 73],
      ]);
      expect(review.comments[0]?.body).toContain("```suggestion\n      publicReadAccess: false,\n```");
      expect(review.comments[1]?.body).toContain("```suggestion\n      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,\n```");
      expect(review.comments[2]?.body).toContain("```suggestion\n      publiclyAccessible: false,\n```");
    });

    it("posts the comment before the review, and the review only once per head commit", async () => {
      const t = rig("cdk-security-new-risks");
      await t.run(EVENT);
      expect(t.writer.calls.indexOf("create")).toBeLessThan(t.writer.calls.indexOf("review"));

      expect(await t.run(EVENT)).toMatchObject({ comment: "updated", review: "already_posted" });
      expect(await t.run(EVENT)).toMatchObject({ review: "already_posted" });
      expect(t.writer.reviews).toHaveLength(1);
      expect(t.writer.comments.filter((c) => c.body.startsWith(COMMENT_MARKER))).toHaveLength(1);
    });

    it("lets only one of several concurrent workers post the review", async () => {
      const t = rig("cdk-security-new-risks");
      // Prime the cache so the workers race on the review, not the scan.
      await t.run(EVENT);
      t.writer.reviews.length = 0;
      await t.store.releaseReview(REF, PR.headSha);

      const outcomes = await Promise.all(Array.from({ length: 6 }, () => t.run(EVENT)));
      expect(outcomes.filter((o) => o.review === "posted")).toHaveLength(1);
      expect(outcomes.filter((o) => o.review === "already_posted")).toHaveLength(5);
      expect(t.writer.reviews).toHaveLength(1);
    });

    it("posts no review when no finding has a one-line fix, and does not even list the changed files again", async () => {
      const t = rig("cdk-nat-three-azs");
      expect(await t.run(EVENT)).toMatchObject({ review: "none" });
      expect(t.writer.reviews).toEqual([]);
      expect(t.github.calls.listChangedFiles).toBe(1); // only the scan's own listing
    });

    it("posts a review for a Terraform fix too", async () => {
      const t = rig("tf-security-new-risks");
      await t.run(EVENT);
      const review = t.writer.reviews[0]!;
      expect(review.comments.map((c) => [c.path, c.line])).toEqual([
        ["terraform/main.tf", 108],
        ["terraform/main.tf", 113],
        ["terraform/main.tf", 167],
      ]);
      expect(review.comments[0]?.body).toContain('```suggestion\n  acl    = "private"\n```');
    });

    it("offers no suggestion for a finding on a line the PR did not add, even when it has a fix", async () => {
      // The PR only renames the file: the old risks sit on lines it did not change.
      const t = rig("cdk-rename-file");
      expect(await t.run(EVENT)).toMatchObject({ review: "none" });
      expect(t.writer.reviews).toEqual([]);
    });

    it("never posts a suggestion that GitHub could not show: a file whose diff was left out has no line to comment on", async () => {
      const scenario = loadScenario("cost", "infra-repo", "cdk-security-new-risks");
      const t = rig("cdk-security-new-risks", {
        github: { files: scenario.headFiles, changes: scenario.changes.map((c) => ({ ...c, changed: { kind: "all" as const } })), base: scenario.baseText },
      });
      expect(await t.run(EVENT)).toMatchObject({ comment: "created", review: "none" });
      expect(t.writer.reviews).toEqual([]);
    });

    describe("when posting the review fails", () => {
      it("releases the claim on a transient error, so Lambda's retry posts it, and the comment is not duplicated", async () => {
        const t = rig("cdk-security-new-risks");
        t.writer.reviewFailures.push(new GithubHttpError("GITHUB_UNAVAILABLE", "GitHub returned HTTP 503.", 503));

        await expect(t.run(EVENT)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" }); // Lambda will retry
        expect(t.writer.reviews).toEqual([]);
        expect(t.store.reviewHeadSha(REF, PR.headSha)).toBeUndefined(); // the claim was released

        expect(await t.run(EVENT)).toMatchObject({ comment: "updated", review: "posted" }); // the retry
        expect(t.writer.reviews).toHaveLength(1);
        expect(t.writer.comments.filter((c) => c.body.startsWith(COMMENT_MARKER))).toHaveLength(1);
      });

      it("releases the claim on a rate limit too", async () => {
        const t = rig("cdk-security-new-risks");
        t.writer.reviewFailures.push(new GithubHttpError("GITHUB_RATE_LIMITED", "rate limited", 429));
        await expect(t.run(EVENT)).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED" });
        expect(await t.run(EVENT)).toMatchObject({ review: "posted" });
      });

      it("keeps the claim on a 422, a review that can never succeed, so it is not retried forever, and does not fail the worker", async () => {
        const t = rig("cdk-security-new-risks");
        t.writer.reviewFailures.push(new GithubHttpError("GITHUB_UNAVAILABLE", "Unprocessable: line is not part of the diff", 422));
        expect(await t.run(EVENT)).toMatchObject({ status: "commented", comment: "created", review: "rejected" });
        expect(t.writer.comments).toHaveLength(1); // the summary comment still stands
        expect(t.store.reviewHeadSha(REF, PR.headSha)).toBe(PR.headSha);

        expect(await t.run(EVENT)).toMatchObject({ review: "already_posted" }); // the retry does not try again
        expect(t.writer.reviews).toEqual([]);
        expect(t.logs.lines.some((line) => line["event"] === "review_rejected" && line["httpStatus"] === 422)).toBe(true);
      });
    });
  });

  describe("failures", () => {
    it("skips quietly, without failing, when the pull request is gone", async () => {
      const t = rig("cdk-nat-three-azs", { github: { files: [], changes: [], onCall: async (m) => { if (m === "getPullRequest") throw new AppError("PR_NOT_FOUND", "gone"); } } });
      expect(await t.run(EVENT)).toEqual({ status: "skipped" });
      expect(t.writer.comments).toEqual([]);
      expect(t.logs.lines.some((line) => line["event"] === "worker_skipped")).toBe(true);
    });

    it.each(["GITHUB_RATE_LIMITED", "GITHUB_UNAVAILABLE", "SCAN_TIMEOUT"] as const)("rethrows %s so Lambda retries, and writes nothing", async (code) => {
      const t = rig("cdk-nat-three-azs", { github: { files: [], changes: [], onCall: async (m) => { if (m === "getPullRequest") throw new AppError(code, "x"); } } });
      await expect(t.run(EVENT)).rejects.toMatchObject({ code });
      expect(t.writer.comments).toEqual([]);
      expect(t.store.items()).toEqual([]);
    });

    it("posts no review when the summary comment could not be written", async () => {
      const t = rig("cdk-security-new-risks");
      t.writer.commentFailures.push(new GithubHttpError("GITHUB_UNAVAILABLE", "GitHub returned HTTP 500.", 500));
      await expect(t.run(EVENT)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
      expect(t.writer.reviews).toEqual([]);
      expect(t.store.reviewHeadSha(REF, PR.headSha)).toBeUndefined();
    });

    it("never logs source text, the PR title, or the dashboard URL", async () => {
      const t = rig("cdk-security-new-risks");
      await t.run(EVENT);
      const text = t.logs.text();
      for (const forbidden of ["publicReadAccess", "Add NAT gateways", DASHBOARD, "Model summary"]) expect(text, forbidden).not.toContain(forbidden);
      expect(t.logs.lines.find((line) => line["event"] === "worker_done")).toMatchObject({ owner: "acme", repo: "shop", pr: 42, comment: "created", review: "posted" });
    });
  });

  describe("the worker event", () => {
    it.each([
      ["a missing field", { owner: "acme", repo: "shop", number: 42 }],
      ["an owner with a slash", { ...EVENT, owner: "a/b" }],
      ["a repo of dot-dot", { ...EVENT, repo: ".." }],
      ["a number of zero", { ...EVENT, number: 0 }],
      ["a number that is a string", { ...EVENT, number: "42" }],
      ["a short commit", { ...EVENT, headSha: "abc" }],
      ["null", null],
      ["a string", "owner/repo#42"],
    ])("rejects %s, and calls nothing", async (_name, event) => {
      const t = rig("cdk-nat-three-azs");
      await expect(t.run(event)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      expect(t.github.calls).toMatchObject({ getPullRequest: 0, listChangedFiles: 0 });
      expect(t.writer.calls).toEqual([]);
    });

    it("accepts what the webhook sends, and ignores any extra field", () => {
      expect(WorkerEventSchema.parse({ ...EVENT, token: "ghp_x" })).toEqual(EVENT);
    });
  });
});
