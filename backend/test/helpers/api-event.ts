/** API Gateway HTTP API (payload format 2.0) events, shaped like the ones Lambda receives. */
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { createLogger, type Logger } from "../../src/log.js";

export interface EventOptions {
  readonly method?: string;
  readonly path?: string;
  readonly body?: string | undefined;
  readonly isBase64Encoded?: boolean;
  readonly headers?: Record<string, string>;
  readonly requestId?: string;
}

export function apiEvent({ method = "POST", path = "/api/analyze-pr", body, isBase64Encoded = false, headers = {}, requestId = "req-1" }: EventOptions = {}): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString: "",
    headers: { "content-type": "application/json", host: "abc123.execute-api.us-east-1.amazonaws.com", "user-agent": "test", "x-forwarded-for": "203.0.113.9", ...headers },
    requestContext: {
      accountId: "123456789012",
      apiId: "abc123",
      domainName: "abc123.execute-api.us-east-1.amazonaws.com",
      domainPrefix: "abc123",
      http: { method, path, protocol: "HTTP/1.1", sourceIp: "203.0.113.9", userAgent: "test" },
      requestId,
      routeKey: `${method} ${path}`,
      stage: "$default",
      time: "01/Dec/2026:10:00:00 +0000",
      timeEpoch: 1_796_119_200_000,
    },
    ...(body === undefined ? {} : { body }),
    isBase64Encoded,
  };
}

/** A POST to /api/analyze-pr with a JSON body. */
export function analyzeEvent(payload: unknown, over: EventOptions = {}): APIGatewayProxyEventV2 {
  return apiEvent({ body: typeof payload === "string" ? payload : JSON.stringify(payload), ...over });
}

/** Everything a handler logged, as parsed JSON lines. */
export interface LogCapture {
  readonly logger: Logger;
  readonly lines: Array<Record<string, unknown>>;
  /** The raw text of every line, for "this string never appears in a log" checks. */
  text(): string;
}

export function captureLogs(): LogCapture {
  const raw: string[] = [];
  return {
    logger: createLogger({}, (line) => raw.push(line)),
    get lines() {
      return raw.map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    text: () => raw.join("\n"),
  };
}

/** Parses a handler response body as JSON. */
export function bodyOf(result: { body?: string | undefined }): unknown {
  return JSON.parse(result.body ?? "null");
}
