/**
 * GitHub REST client. Plain `fetch`, no SDK.
 *
 * Trust boundary rules (architecture.md, section 4):
 * - Requests go only to `api.github.com`, and the tarball redirect only to `codeload.github.com`.
 *   Redirects are followed by hand, over HTTPS, to those two hosts, so no response can send the client elsewhere.
 * - The bearer token is sent to `api.github.com` only, never to `codeload.github.com`.
 * - Every owner, repo, SHA, and path is validated before it is placed in a URL.
 * - Every response body is parsed with Zod. Nothing from GitHub is trusted by shape.
 * - Failures map to `PR_NOT_FOUND`, `GITHUB_RATE_LIMITED`, and `GITHUB_UNAVAILABLE`. Secrets are never logged.
 */
import { z } from "zod";
import type { ChangedFile } from "../snapshot.js";
import { FileStatusSchema, type PrRef } from "../contracts.js";
import { AppError, type ErrorCode } from "../errors.js";
import { LIMITS } from "../limits.js";
import { isValidOwner, isValidRepo, type PrCoordinates } from "../pr-url.js";
import { changedLinesFor } from "./patch.js";
import { readTarball, type TarballResult } from "./tarball.js";

const API_HOST = "api.github.com";
const CODELOAD_HOST = "codeload.github.com";
const API_VERSION = "2022-11-28";
const MAX_REDIRECTS = 3;
const PAGE_SIZE = 100;
const SHA = /^[0-9a-f]{40}$/;

export interface GithubClientOptions {
  /** Resolves the bearer token lazily (it comes from SSM). `undefined` means unauthenticated. */
  readonly getToken?: () => Promise<string | undefined>;
  /** Injected in tests. Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
}

export interface PullRequestInfo {
  readonly pr: PrRef;
  readonly draft: boolean;
  /** Visibility of the base repository. */
  readonly isPrivate: boolean;
}

export interface ChangedFilesResult {
  readonly files: ChangedFile[];
  /** True when GitHub's 3,000-file maximum cut the list. */
  readonly truncated: boolean;
}

/** The slice of the client the scan pipeline uses, so tests can substitute a fake. */
export interface GithubPort {
  getPullRequest(ref: PrCoordinates, signal?: AbortSignal): Promise<PullRequestInfo>;
  listChangedFiles(ref: PrCoordinates, signal?: AbortSignal): Promise<ChangedFilesResult>;
  /** The file's text at `sha`, or `undefined` when it does not exist there or is over the single-file limit. */
  getFileAtRef(ref: PrCoordinates, path: string, sha: string, signal?: AbortSignal): Promise<string | undefined>;
  downloadSources(ref: PrCoordinates, headSha: string, changedPaths: ReadonlySet<string>, signal?: AbortSignal): Promise<TarballResult>;
}

// ---- Response shapes (only the fields BlastGuard reads) ----------------------------------------------

const PullSchema = z.object({
  number: z.int().min(1),
  title: z.string(),
  draft: z.boolean().optional(),
  user: z.object({ login: z.string() }).nullable().optional(),
  head: z.object({ sha: z.string().regex(SHA) }),
  base: z.object({
    sha: z.string().regex(SHA),
    repo: z.object({ name: z.string(), private: z.boolean(), owner: z.object({ login: z.string() }) }),
  }),
});

const FileSchema = z.object({
  filename: z.string().min(1),
  status: FileStatusSchema,
  previous_filename: z.string().min(1).optional(),
  patch: z.string().optional(),
  changes: z.int().min(0),
});
const FilesSchema = z.array(FileSchema);

/**
 * One entry of GitHub's file list as the engines need it. A missing `patch` means "every line" only when
 * the file really changed (`changes > 0`); a pure rename (`changes === 0`) gets `NO_LINES`.
 */
export function toChangedFile(raw: z.infer<typeof FileSchema>): ChangedFile {
  return {
    path: raw.filename,
    ...(raw.previous_filename === undefined ? {} : { previousPath: raw.previous_filename }),
    status: raw.status,
    changed: changedLinesFor({ patch: raw.patch, changes: raw.changes }),
  };
}

// ---- Validation of values that go into a URL --------------------------------------------------------

function requireRef(ref: PrCoordinates): void {
  if (!isValidOwner(ref.owner) || !isValidRepo(ref.repo) || !Number.isSafeInteger(ref.number) || ref.number < 1) {
    throw new AppError("INTERNAL_ERROR", "Rejected an invalid pull request reference before calling GitHub.");
  }
}

function requireSha(sha: string): void {
  if (!SHA.test(sha)) throw new AppError("INTERNAL_ERROR", "Rejected an invalid commit SHA before calling GitHub.");
}

/** Percent-encodes each segment; `undefined` for anything that is not a plain repository-relative path. */
function encodePath(path: string): string | undefined {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return undefined;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return segments.map(encodeURIComponent).join("/");
}

// ---- Error mapping ----------------------------------------------------------------------------------

function error(code: ErrorCode, message: string, cause?: unknown): AppError {
  return new AppError(code, message, cause === undefined ? undefined : { cause });
}

function isRateLimited(response: Response, bodyText: string): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  return (
    response.headers.get("x-ratelimit-remaining") === "0" ||
    response.headers.has("retry-after") ||
    /rate limit/i.test(bodyText)
  );
}

/** The error for a non-success response. GitHub error bodies are read only to recognize a rate limit. */
async function failure(response: Response, what: string): Promise<AppError> {
  const text = await response.text().then((t) => t.slice(0, 2000), () => "");
  if (isRateLimited(response, text)) return error("GITHUB_RATE_LIMITED", "GitHub rate limit reached. Try again later.");
  if (response.status === 404 || response.status === 410 || response.status === 451 || response.status === 403) {
    return error("PR_NOT_FOUND", `${what} was not found, or is not accessible.`);
  }
  return error("GITHUB_UNAVAILABLE", `GitHub returned HTTP ${response.status} for ${what}.`);
}

function isAbort(cause: unknown): boolean {
  return cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError");
}

// ---- Client ---------------------------------------------------------------------------------------------

export function createGithubClient(options: GithubClientOptions = {}): GithubPort {
  const doFetch = options.fetch ?? fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? LIMITS.githubRequestTimeoutMs;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? LIMITS.githubDownloadTimeoutMs;

  /** One request, following up to three redirects by hand and only to the two allowed hosts. */
  async function request(
    start: string,
    accept: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<Response> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const combined = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
    const token = await options.getToken?.();

    let url = new URL(start);
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "https:" || (url.hostname !== API_HOST && url.hostname !== CODELOAD_HOST)) {
        throw error("GITHUB_UNAVAILABLE", "GitHub redirected to a host BlastGuard does not call.");
      }
      const headers: Record<string, string> = { accept, "user-agent": "blastguard", "x-github-api-version": API_VERSION };
      if (token !== undefined && url.hostname === API_HOST) headers["authorization"] = `Bearer ${token}`;

      let response: Response;
      try {
        response = await doFetch(url, { headers, redirect: "manual", signal: combined });
      } catch (cause) {
        const message = isAbort(cause) ? "GitHub did not respond in time." : "Could not reach GitHub.";
        throw error("GITHUB_UNAVAILABLE", message, cause);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (location === null || hop >= MAX_REDIRECTS) throw error("GITHUB_UNAVAILABLE", "GitHub sent an unusable redirect.");
        try {
          url = new URL(location, url);
        } catch (cause) {
          throw error("GITHUB_UNAVAILABLE", "GitHub sent an unusable redirect.", cause);
        }
        continue;
      }
      return response;
    }
  }

  async function json<T>(url: string, schema: z.ZodType<T>, what: string, signal: AbortSignal | undefined): Promise<T> {
    const response = await request(url, "application/vnd.github+json", signal, requestTimeoutMs);
    if (!response.ok) throw await failure(response, what);
    let body: unknown;
    try {
      body = await response.json();
    } catch (cause) {
      throw error("GITHUB_UNAVAILABLE", `GitHub sent an unreadable response for ${what}.`, cause);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw error("GITHUB_UNAVAILABLE", `GitHub sent an unexpected response for ${what}.`);
    return parsed.data;
  }

  const repoBase = (ref: PrCoordinates): string => `https://${API_HOST}/repos/${ref.owner}/${ref.repo}`;

  return {
    async getPullRequest(ref, signal) {
      requireRef(ref);
      const pull = await json(`${repoBase(ref)}/pulls/${ref.number}`, PullSchema, "the pull request", signal);
      const { owner, name } = { owner: pull.base.repo.owner.login, name: pull.base.repo.name };
      const pr: PrRef = {
        owner,
        repo: name,
        number: pull.number,
        url: `https://github.com/${owner}/${name}/pull/${pull.number}`,
        title: pull.title.slice(0, 512),
        ...(pull.user?.login === undefined ? {} : { author: pull.user.login.slice(0, 100) }),
        headSha: pull.head.sha,
        baseSha: pull.base.sha,
      };
      return { pr, draft: pull.draft ?? false, isPrivate: pull.base.repo.private };
    },

    async listChangedFiles(ref, signal) {
      requireRef(ref);
      const files: ChangedFile[] = [];
      const maxPages = Math.ceil(LIMITS.maxChangedFiles / PAGE_SIZE);
      for (let page = 1; page <= maxPages; page++) {
        const raw = await json(
          `${repoBase(ref)}/pulls/${ref.number}/files?per_page=${PAGE_SIZE}&page=${page}`,
          FilesSchema,
          "the pull request files",
          signal,
        );
        files.push(...raw.map(toChangedFile));
        if (raw.length < PAGE_SIZE) return { files, truncated: false };
      }
      return { files, truncated: true };
    },

    async getFileAtRef(ref, path, sha, signal) {
      requireRef(ref);
      requireSha(sha);
      const encoded = encodePath(path);
      if (encoded === undefined) return undefined;

      const response = await request(
        `${repoBase(ref)}/contents/${encoded}?ref=${sha}`,
        "application/vnd.github.raw",
        signal,
        requestTimeoutMs,
      );
      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      if (!response.ok) throw await failure(response, "the file");
      return readCapped(response, LIMITS.maxSingleFileBytes);
    },

    async downloadSources(ref, headSha, changedPaths, signal): Promise<TarballResult> {
      requireRef(ref);
      requireSha(headSha);
      const response = await request(`${repoBase(ref)}/tarball/${headSha}`, "application/vnd.github+json", signal, downloadTimeoutMs);
      if (!response.ok) throw await failure(response, "the repository archive");
      if (response.body === null) throw error("GITHUB_UNAVAILABLE", "GitHub sent an empty repository archive.");
      try {
        return await readTarball(response.body as unknown as AsyncIterable<Uint8Array>, { changedPaths });
      } catch (cause) {
        if (cause instanceof AppError) throw cause;
        const message = isAbort(cause) ? "GitHub did not finish sending the repository archive in time." : "The repository archive could not be read.";
        throw error("GITHUB_UNAVAILABLE", message, cause);
      }
    },
  };
}

/** Reads a response body as UTF-8 text, or `undefined` if it is longer than `maxBytes`. */
async function readCapped(response: Response, maxBytes: number): Promise<string | undefined> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (response.body === null) return "";
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (total > maxBytes) return undefined;
      chunks.push(Buffer.from(chunk));
    }
  } catch (cause) {
    throw error("GITHUB_UNAVAILABLE", "The file could not be read from GitHub.", cause);
  }
  return Buffer.concat(chunks).toString("utf8");
}
