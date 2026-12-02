/** Formatting for every number, amount, duration, and time the dashboard shows. All fixed-locale. */
import type { PrRef } from "@blastguard/backend/contracts";

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  signDisplay: "exceptZero",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const count = new Intl.NumberFormat("en-US");

/** `+$65.70`, `-$519.76`, `$0.00`. */
export function formatUsd(amount: number): string {
  return usd.format(Object.is(amount, -0) ? 0 : amount);
}

/** `+$65.70/mo`. */
export function formatUsdMonth(amount: number): string {
  return `${formatUsd(amount)}/mo`;
}

export function formatCount(value: number): string {
  return count.format(value);
}

/** `1 file`, `24 files`. */
export function plural(value: number, noun: string): string {
  return `${formatCount(value)} ${noun}${value === 1 ? "" : "s"}`;
}

/** `840 ms`, `1.24 s`, `12.3 s`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`;
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** `2026-12-01 14:03 UTC`, the same everywhere whatever the reader's locale. */
export function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** `honojs/hono#5674`. */
export function prLabel(pr: Pick<PrRef, "owner" | "repo" | "number">): string {
  return `${pr.owner}/${pr.repo}#${pr.number}`;
}
