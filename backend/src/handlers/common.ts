/**
 * Shared pieces of the Lambda handlers for the API Gateway HTTP API (payload format 2.0): reading a request
 * body safely, building responses, and turning any error into the `{ error: { code, message } }` envelope.
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { AppError, isAppError } from "../errors.js";
import { errorResponse, json } from "../http.js";
import type { Logger } from "../log.js";

export type HttpHandler = (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;

/** The API's responses depend on live data and are never cached by a browser or by CloudFront. */
export const NO_STORE = { "cache-control": "no-store" } as const;

export function requestIdOf(event: APIGatewayProxyEventV2): string {
  return event.requestContext?.requestId ?? "unknown";
}

export function methodOf(event: APIGatewayProxyEventV2): string {
  return (event.requestContext?.http?.method ?? "").toUpperCase();
}

/** The value of a request header, whatever its case. HTTP API lowercases names, but this does not rely on it. */
export function header(event: APIGatewayProxyEventV2, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/**
 * The exact bytes of the request body. HTTP API sends the body as a string, base64-encoded when
 * `isBase64Encoded` is set. A signature must be checked against these bytes, never against re-encoded text.
 * A body whose size exceeds `maxBytes` is rejected before it is decoded.
 */
export function rawBody(event: APIGatewayProxyEventV2, maxBytes: number): Buffer {
  const body = event.body;
  if (body === undefined || body === "") throw new AppError("INVALID_REQUEST", "A request body is required.");

  const encoded = event.isBase64Encoded === true;
  // Base64 is 4 characters per 3 bytes. In UTF-8 every character is at least one byte.
  const decodedLowerBound = encoded ? Math.floor(((body.length - 2) * 3) / 4) : body.length;
  if (decodedLowerBound > maxBytes) throw new AppError("INVALID_REQUEST", `The request body is larger than ${maxBytes} bytes.`);

  const bytes = Buffer.from(body, encoded ? "base64" : "utf8");
  if (bytes.length > maxBytes) throw new AppError("INVALID_REQUEST", `The request body is larger than ${maxBytes} bytes.`);
  return bytes;
}

/** Parses the body as JSON. A parse error is reported without quoting the body, which may hold anything. */
export function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new AppError("INVALID_REQUEST", "The request body must be valid JSON.");
  }
}

/** Whether a scan result came from the head-SHA cache. Read by the dashboard to label the result. */
export const CACHE_HEADER = "x-blastguard-cache";

export function ok(body: unknown, status = 200, headers: Record<string, string> = {}): APIGatewayProxyStructuredResultV2 {
  return json(status, body, { ...NO_STORE, ...headers });
}

const INTERNAL_MESSAGE = "An internal error occurred.";

/**
 * The response for any error. Application errors keep their code and message, except `INTERNAL_ERROR`,
 * which is always generic: its message can name a configuration variable or an SSM parameter, and belongs in
 * the logs only. Anything else is an `INTERNAL_ERROR` with no detail, so no stack trace or library message
 * reaches a caller.
 */
export function failureResponse(cause: unknown, log: Logger): APIGatewayProxyStructuredResultV2 {
  if (isAppError(cause)) {
    const fields = { code: cause.code, status: cause.status };
    if (cause.status >= 500) log.error("request_failed", { ...fields, detail: cause.message });
    else log.info("request_rejected", fields);
    return errorResponse(cause.status, cause.code, cause.code === "INTERNAL_ERROR" ? INTERNAL_MESSAGE : cause.message, NO_STORE);
  }
  const name = cause instanceof Error ? cause.name : typeof cause;
  const detail = cause instanceof Error ? cause.message : undefined;
  log.error("request_crashed", { code: "INTERNAL_ERROR", status: 500, errorName: name, detail });
  return errorResponse(500, "INTERNAL_ERROR", INTERNAL_MESSAGE, NO_STORE);
}

export function notFound(): APIGatewayProxyStructuredResultV2 {
  return errorResponse(404, "NOT_FOUND", "Not found.", NO_STORE);
}
