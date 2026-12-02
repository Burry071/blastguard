/**
 * `GET /api/history`: the 20 most recent public scans, newest first.
 *
 * One DynamoDB `Query` on the sparse `gsi1` index, never a table `Scan` (Requirement 3.2). Private-repository
 * scans are not in that index, so they cannot appear here (Requirement 2.9). The response is never cached.
 */
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { LIMITS } from "../limits.js";
import { createLogger, type Logger } from "../log.js";
import { failureResponse, methodOf, notFound, ok, requestIdOf, type HttpHandler } from "./common.js";
import { getHistoryRuntime, type HistoryRuntime } from "./history-runtime.js";

export interface HistoryDeps {
  readonly getRuntime: () => Pick<HistoryRuntime, "store">;
  readonly logger: Logger;
}

export function createHistoryHandler(deps: HistoryDeps): HttpHandler {
  return async (event: APIGatewayProxyEventV2) => {
    const log = deps.logger.child({ requestId: requestIdOf(event), route: "history" });
    try {
      if (methodOf(event) !== "GET") return notFound();
      const scans = await deps.getRuntime().store.recentPublic(LIMITS.maxHistoryScans);
      log.info("history_read", { status: 200, scans: scans.length });
      return ok({ scans });
    } catch (cause) {
      return failureResponse(cause, log);
    }
  };
}

export const handler: HttpHandler = createHistoryHandler({ getRuntime: getHistoryRuntime, logger: createLogger() });
