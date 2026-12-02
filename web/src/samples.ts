/**
 * The two sample chips. Each is a real public pull request, scanned by BlastGuard's own pipeline with the
 * deployed limits and time budget (backend/scripts/record-sample.ts) and saved as returned. The dashboard labels
 * the result "Recorded" with the time it was scanned; Scan runs it live against the API.
 *
 * Each file loads on first use, so the samples add nothing to the first page load.
 */
import type { ScanResult } from "@blastguard/backend/contracts";
import { isScanResult } from "./api.ts";

export interface Sample {
  readonly url: string;
  /** What the sample shows, on the chip. */
  readonly kind: string;
  /** The empty state's button for this sample: which engine it shows. */
  readonly action: string;
  readonly load: () => Promise<ScanResult>;
}

async function checked(json: Promise<{ default: unknown }>): Promise<ScanResult> {
  const { default: result } = await json;
  if (!isScanResult(result)) throw new Error("The recorded sample is not a scan result.");
  return result;
}

export const SAMPLES: readonly Sample[] = [
  {
    url: "https://github.com/honojs/hono/pull/5674",
    kind: "TypeScript",
    action: "Try TypeScript Blast Radius",
    load: () => checked(import("./samples/hono-5674.json")),
  },
  {
    url: "https://github.com/DevadarshiniK/DevOps-Assignment/pull/1",
    kind: "Terraform",
    action: "Try Terraform AWS Cost",
    load: () => checked(import("./samples/cost.json")),
  },
];

export function sampleFor(url: string): Sample | undefined {
  const normalized = url.trim().replace(/\/(files|commits)$/, "").replace(/[?#].*$/, "");
  return SAMPLES.find((sample) => sample.url === normalized);
}
