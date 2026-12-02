/**
 * Structured JSON logging. One line per event, always an object.
 *
 * Field values are limited to numbers, booleans, and short strings, so a request body, a source file, a diff,
 * or a secret cannot be logged by passing an object by mistake. Callers log identifiers, counts, error codes,
 * and timings only (design.md, "Error Handling"): never tokens, signatures, or source text.
 */

export type LogValue = string | number | boolean | undefined;
export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line. */
  child(fields: LogFields): Logger;
}

const MAX_STRING = 300;

function clean(fields: LogFields): Record<string, LogValue> {
  const out: Record<string, LogValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    out[key] = typeof value === "string" && value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}...` : value;
  }
  return out;
}

export function createLogger(base: LogFields = {}, write: (line: string) => void = (line) => console.log(line)): Logger {
  const emit = (level: "info" | "error", event: string, fields: LogFields = {}): void => {
    write(JSON.stringify({ level, event, ...clean(base), ...clean(fields) }));
  };
  return {
    info: (event, fields) => emit("info", event, fields),
    error: (event, fields) => emit("error", event, fields),
    child: (fields) => createLogger({ ...base, ...fields }, write),
  };
}

/** A logger that discards everything, for tests that do not look at logs. */
export const silentLogger: Logger = {
  info: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};
