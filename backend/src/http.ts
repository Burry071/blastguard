import type { APIGatewayProxyStructuredResultV2 } from "aws-lambda";

/** JSON response for an API Gateway HTTP API (payload format 2.0) Lambda handler. */
export function json(
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
    body: JSON.stringify(body),
  };
}

/** Error envelope shared by every endpoint: `{ "error": { "code", "message" } }`. */
export function errorResponse(
  statusCode: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): APIGatewayProxyStructuredResultV2 {
  return json(statusCode, { error: { code, message } }, headers);
}
