/**
 * `POST /api/webhook`: the GitHub webhook endpoint.
 *
 * It only verifies and enqueues. GitHub gives a delivery 10 seconds, and a scan takes longer, so a qualifying
 * event is handed to the comment worker with an asynchronous invoke and answered `202` at once.
 *
 * Order matters: the signature is checked before anything else is read, using the raw bytes of the body, and a
 * delivery with a missing or wrong signature gets `401` and nothing more happens (Requirements 2.1, 2.2).
 */
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { z } from "zod";
import { isOwnerAllowed } from "../config.js";
import { AppError } from "../errors.js";
import { verifySignature } from "../github/signature.js";
import { createLogger, type Logger } from "../log.js";
import { isValidOwner, isValidRepo } from "../pr-url.js";
import { failureResponse, header, methodOf, notFound, ok, parseJson, requestIdOf, type HttpHandler } from "./common.js";
import { getWebhookRuntime, type WebhookRuntime } from "./webhook-runtime.js";

/** A pull request event is a few tens of KB; this is far above any real one and far below Lambda's payload limit. */
export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/** The `pull_request` actions that start a scan (Requirement 2.4). */
export const SCAN_ACTIONS: ReadonlySet<string> = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

const PullRequestEventSchema = z.object({
  action: z.string(),
  pull_request: z.object({
    number: z.int().min(1),
    state: z.string().optional(),
    draft: z.boolean().optional(),
    head: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }),
    base: z.object({
      repo: z.object({
        name: z.string().refine(isValidRepo),
        owner: z.object({ login: z.string().refine(isValidOwner) }),
      }),
    }),
  }),
});

export interface WebhookDeps {
  readonly getRuntime: () => WebhookRuntime;
  readonly logger: Logger;
}

const ignored = () => ok({ status: "ignored" });

/** The delivery's bytes exactly as sent. A missing body is empty, which no valid signature covers. */
function deliveryBytes(event: APIGatewayProxyEventV2): Buffer {
  return Buffer.from(event.body ?? "", event.isBase64Encoded === true ? "base64" : "utf8");
}

export function createWebhookHandler(deps: WebhookDeps): HttpHandler {
  return async (event) => {
    const log = deps.logger.child({ requestId: requestIdOf(event), route: "webhook", delivery: header(event, "x-github-delivery") });
    try {
      if (methodOf(event) !== "POST") return notFound();

      // 1. Authenticate. Nothing about the payload is looked at until the signature matches.
      const signature = header(event, "x-hub-signature-256");
      if (signature === undefined) throw new AppError("INVALID_SIGNATURE", "The webhook signature is missing or does not match.");

      const runtime = deps.getRuntime();
      const secret = await runtime.secrets.get(runtime.config.webhookSecretParam);
      if (secret === undefined) throw new AppError("INTERNAL_ERROR", "The webhook secret is not configured.");

      const bytes = deliveryBytes(event);
      if (!verifySignature(bytes, signature, secret.reveal())) {
        throw new AppError("INVALID_SIGNATURE", "The webhook signature is missing or does not match.");
      }

      // 2. Only JSON deliveries. This also rejects a form-encoded ping, so a wrong setup shows up at once.
      const contentType = (header(event, "content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/json") {
        throw new AppError("INVALID_REQUEST", "Set the webhook's content type to application/json.");
      }
      if (bytes.length > MAX_WEBHOOK_BODY_BYTES) throw new AppError("INVALID_REQUEST", "The delivery is too large.");

      // 3. Route on the event type.
      const eventName = header(event, "x-github-event");
      log.info("delivery_verified", { githubEvent: eventName });
      if (eventName === "ping") return ok({ status: "pong" });
      if (eventName !== "pull_request") return ignored();

      const payload = PullRequestEventSchema.safeParse(parseJson(bytes));
      if (!payload.success) throw new AppError("INVALID_REQUEST", "The pull_request payload is not in the expected shape.");
      const { action, pull_request: pr } = payload.data;

      if (!SCAN_ACTIONS.has(action) || pr.draft === true || (pr.state !== undefined && pr.state !== "open")) return ignored();

      const owner = pr.base.repo.owner.login;
      const repo = pr.base.repo.name;
      if (!isOwnerAllowed(runtime.config.allowedOwners, owner)) {
        log.info("delivery_ignored", { reason: "owner not allowed", owner });
        return ignored();
      }

      // 4. Hand off. The worker validates this event again.
      await runtime.invokeWorker({ owner, repo, number: pr.number, headSha: pr.head.sha });
      log.info("worker_started", { status: 202, owner, repo, pr: pr.number, action });
      return ok({ status: "accepted" }, 202);
    } catch (cause) {
      return failureResponse(cause, log);
    }
  };
}

export const handler: HttpHandler = createWebhookHandler({ getRuntime: getWebhookRuntime, logger: createLogger() });
