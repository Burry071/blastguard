/**
 * Typed application errors. Every code is a row of the design's error table, with its HTTP status.
 * Handlers turn an `AppError` into the `{ error: { code, message } }` envelope; anything else is an
 * `INTERNAL_ERROR` whose details stay in the logs.
 */

export const ERROR_STATUS = {
  INVALID_REQUEST: 400,
  INVALID_PR_URL: 400,
  INVALID_SIGNATURE: 401,
  OWNER_NOT_ALLOWED: 403,
  PR_NOT_FOUND: 404,
  NOT_FOUND: 404,
  GITHUB_UNAVAILABLE: 502,
  GITHUB_RATE_LIMITED: 503,
  SCAN_TIMEOUT: 504,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class AppError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AppError";
    this.code = code;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
