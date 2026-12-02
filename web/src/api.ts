/**
 * The dashboard's only way to reach the backend: relative `/api/*` paths on the same origin (CloudFront in
 * production, the Vite proxy in development). Types come from the backend's contracts with `import type`, so
 * no backend code ships to the browser. Every failure becomes an `ApiError` with a code and a message.
 */
import type { HistoryResponse, ScanResult } from "@blastguard/backend/contracts";

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

const NO_API = new ApiError(
  "API_NOT_FOUND",
  "No BlastGuard API answered at /api. Deploy the stack, or run the dashboard with BLASTGUARD_API_URL set.",
  404,
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A light shape check. The backend validated the result with Zod before it was stored; this catches a wrong server. */
export function isScanResult(value: unknown): value is ScanResult {
  return (
    isRecord(value) &&
    typeof value["scanId"] === "string" &&
    isRecord(value["pr"]) &&
    isRecord(value["kpis"]) &&
    isRecord(value["blastRadius"]) &&
    isRecord(value["verdict"]) &&
    Array.isArray(value["findings"])
  );
}

async function send(path: string, init: RequestInit): Promise<{ response: Response; body: unknown }> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: { accept: "application/json", ...init.headers } });
  } catch (cause) {
    if (init.signal?.aborted === true) throw cause;
    throw new ApiError("NETWORK_ERROR", "Could not reach the BlastGuard API. Check the connection and try again.", 0);
  }

  // Anything but JSON is not the BlastGuard API: a static host, or a dev server with no proxy.
  if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
    await response.body?.cancel().catch(() => undefined);
    throw response.status === 429 ? new ApiError("RATE_LIMITED", "Too many requests. Wait a moment and try again.", 429) : NO_API;
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiError("BAD_RESPONSE", "The API sent a response that is not valid JSON.", response.status);
  }

  if (!response.ok) {
    const error = isRecord(body) ? body["error"] : undefined;
    if (isRecord(error) && typeof error["code"] === "string" && typeof error["message"] === "string") {
      throw new ApiError(error["code"], error["message"], response.status);
    }
    throw new ApiError(`HTTP_${response.status}`, `The API answered HTTP ${response.status}.`, response.status);
  }
  return { response, body };
}

export interface ScanResponse {
  readonly result: ScanResult;
  /** The API served a stored scan of this head commit instead of analyzing it again. */
  readonly cached: boolean;
}

export async function analyzePr(prUrl: string, signal?: AbortSignal): Promise<ScanResponse> {
  const { response, body } = await send("/api/analyze-pr", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prUrl }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!isScanResult(body)) throw new ApiError("BAD_RESPONSE", "The API answered with something that is not a scan result.", response.status);
  return { result: body, cached: response.headers.get("x-blastguard-cache") === "hit" };
}

export async function getHistory(signal?: AbortSignal): Promise<ScanResult[]> {
  const { response, body } = await send("/api/history", { method: "GET", ...(signal === undefined ? {} : { signal }) });
  const scans = isRecord(body) ? (body as Partial<HistoryResponse>).scans : undefined;
  if (!Array.isArray(scans) || !scans.every(isScanResult)) {
    throw new ApiError("BAD_RESPONSE", "The API answered with something that is not a scan history.", response.status);
  }
  return scans;
}

/** Any thrown value as the code and message the dashboard shows. */
export function toApiError(cause: unknown): ApiError {
  if (cause instanceof ApiError) return cause;
  return new ApiError("CLIENT_ERROR", cause instanceof Error ? cause.message : "Something went wrong in the dashboard.", 0);
}
