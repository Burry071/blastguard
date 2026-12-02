/**
 * A fake `GithubPort` and a controllable clock for the pipeline tests. No network is touched; every call
 * is recorded so a test can assert what the pipeline did and did not ask for.
 */
import type { PrRef } from "../../src/contracts.js";
import type { ChangedFilesResult, GithubPort, PullRequestInfo } from "../../src/github/client.js";
import type { TarballResult } from "../../src/github/tarball.js";
import type { PrCoordinates } from "../../src/pr-url.js";
import type { ChangedFile, SourceFile } from "../../src/snapshot.js";
import type { Scenario } from "./scenario.js";
import { BASE_SHA, HEAD_SHA } from "./scan.js";

export const REF: PrCoordinates = { owner: "acme", repo: "shop", number: 42 };

export const PR: PrRef = {
  owner: "acme",
  repo: "shop",
  number: 42,
  url: "https://github.com/acme/shop/pull/42",
  title: "Add NAT gateways",
  author: "octocat",
  headSha: HEAD_SHA,
  baseSha: BASE_SHA,
};

export interface Clock {
  now(): number;
  advance(ms: number): void;
}

export function clock(start = 1_800_000_000_000): Clock {
  let time = start;
  return { now: () => time, advance: (ms) => void (time += ms) };
}

export interface FakeGithubOptions {
  readonly files: readonly SourceFile[];
  readonly changes: readonly ChangedFile[];
  /** Text of each path at the base commit. */
  readonly base?: ReadonlyMap<string, string>;
  readonly isPrivate?: boolean;
  readonly draft?: boolean;
  readonly listingTruncated?: boolean;
  /** Reasons the archive reader reports; a non-empty list marks the sources truncated. */
  readonly sourceReasons?: readonly string[];
  /** Paths the archive reader could not deliver, as when the archive limits cut them. */
  readonly omitFromArchive?: ReadonlySet<string>;
  /** Called at the start of each method, for tests that move the clock or fail a call. */
  readonly onCall?: (method: string) => void | Promise<void>;
}

export interface FakeGithub extends GithubPort {
  readonly calls: {
    getPullRequest: number;
    listChangedFiles: number;
    downloadSources: number;
    /** `path@sha` for each getFileAtRef. */
    fileRequests: string[];
    /** The changed paths passed to downloadSources. */
    sourcePaths: string[][];
  };
}

export function fakeGithub(options: FakeGithubOptions): FakeGithub {
  const calls: FakeGithub["calls"] = { getPullRequest: 0, listChangedFiles: 0, downloadSources: 0, fileRequests: [], sourcePaths: [] };
  return {
    calls,
    async getPullRequest(): Promise<PullRequestInfo> {
      calls.getPullRequest += 1;
      await options.onCall?.("getPullRequest");
      return { pr: PR, draft: options.draft ?? false, isPrivate: options.isPrivate ?? false };
    },
    async listChangedFiles(): Promise<ChangedFilesResult> {
      calls.listChangedFiles += 1;
      await options.onCall?.("listChangedFiles");
      return { files: [...options.changes], truncated: options.listingTruncated ?? false };
    },
    async getFileAtRef(_ref, path, sha) {
      calls.fileRequests.push(`${path}@${sha}`);
      await options.onCall?.("getFileAtRef");
      return options.base?.get(path);
    },
    async downloadSources(_ref, _headSha, changedPaths): Promise<TarballResult> {
      calls.downloadSources += 1;
      calls.sourcePaths.push([...changedPaths].sort());
      await options.onCall?.("downloadSources");
      const omitted = options.omitFromArchive ?? new Set<string>();
      const reasons = [...(options.sourceReasons ?? [])];
      return { files: options.files.filter((file) => !omitted.has(file.path)), truncated: reasons.length > 0, reasons };
    },
  };
}

/** A fake GitHub that serves a fixture PR: its head files, its changes, and its base files. */
export function githubFromScenario(scenario: Scenario, over: Partial<FakeGithubOptions> = {}): FakeGithub {
  return fakeGithub({ files: scenario.headFiles, changes: scenario.changes, base: scenario.baseText, ...over });
}
