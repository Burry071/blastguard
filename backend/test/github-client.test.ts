import { describe, expect, it } from "vitest";
import { ALL_LINES, NO_LINES } from "../src/changed-lines.js";
import { AppError } from "../src/errors.js";
import { createGithubClient, toChangedFile } from "../src/github/client.js";
import { changedLinesFor, parsePatch } from "../src/github/patch.js";
import type { PrCoordinates } from "../src/pr-url.js";
import { ROOT, chunked, file, gzip, tar } from "./helpers/tar.js";

const REF: PrCoordinates = { owner: "acme", repo: "shop", number: 42 };
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

interface Seen {
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly init: RequestInit;
}
type Route = (url: URL, seen: Seen) => Response | Promise<Response>;

/** A fetch that records every request and answers from a routing function. No network is touched. */
function stub(route: Route) {
  const seen: Seen[] = [];
  const fetchStub = (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const entry: Seen = { url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), init: init ?? {} };
    seen.push(entry);
    return route(url, entry);
  }) as typeof fetch;
  return { fetch: fetchStub, seen };
}

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

const pullBody = (over: Record<string, unknown> = {}) => ({
  number: 42,
  title: "Add NAT gateways",
  draft: false,
  user: { login: "octocat" },
  head: { sha: HEAD },
  base: { sha: BASE, repo: { name: "Shop", private: false, owner: { login: "Acme" } } },
  ...over,
});

const fileBody = (over: Record<string, unknown> = {}) => ({ filename: "src/a.ts", status: "modified", changes: 2, patch: "@@ -1 +1 @@\n-a\n+b", ...over });

/** A fetch that never answers; like the real one, it rejects when its signal aborts, including one that already has. */
const hangUntilAborted = (async (_url: URL | string, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted === true) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason));
  })) as typeof fetch;

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (cause) {
    if (cause instanceof AppError) return cause.code;
    throw cause;
  }
  return "no error";
}

describe("changedLinesFor and toChangedFile: pure renames and missing patches", () => {
  it("returns NO_LINES for a pure rename: no patch and changes === 0", () => {
    expect(toChangedFile({ filename: "src/new.ts", previous_filename: "src/old.ts", status: "renamed", changes: 0 })).toEqual({
      path: "src/new.ts",
      previousPath: "src/old.ts",
      status: "renamed",
      changed: NO_LINES,
    });
  });

  it("returns ALL_LINES when GitHub omitted the patch of a file that did change (too large to include)", () => {
    expect(toChangedFile({ filename: "big.ts", status: "modified", changes: 9000 }).changed).toEqual(ALL_LINES);
    expect(toChangedFile({ filename: "moved-and-edited.ts", previous_filename: "old.ts", status: "renamed", changes: 3 }).changed).toEqual(ALL_LINES);
  });

  it("parses the patch whenever there is one, even for a rename that also edited lines", () => {
    const patch = "@@ -1,2 +1,2 @@\n keep\n-old\n+new";
    const changed = toChangedFile({ filename: "b.ts", previous_filename: "a.ts", status: "renamed", changes: 2, patch }).changed;
    expect(changed).toEqual(parsePatch(patch));
    expect(changed).not.toEqual(ALL_LINES);
  });

  it("treats other changes-free files (a mode change, an empty file) as having no changed lines", () => {
    expect(changedLinesFor({ changes: 0 })).toEqual(NO_LINES);
    expect(changedLinesFor({ patch: undefined, changes: 0 })).toEqual(NO_LINES);
    expect(changedLinesFor({ patch: "", changes: 0 })).toEqual(parsePatch(""));
  });

  it("a file the engines see as having no changed lines gets no finding for old risks inside it", async () => {
    const { analyzeCost } = await import("../src/cost/index.js");
    const text = 'resource "aws_s3_bucket" "b" {\n  acl = "public-read"\n}\n';
    const file = (patchless: ReturnType<typeof toChangedFile>) => ({ path: patchless.path, previousPath: patchless.previousPath, status: patchless.status, headText: text, baseText: text, changed: patchless.changed });

    const renamed = toChangedFile({ filename: "new.tf", previous_filename: "old.tf", status: "renamed", changes: 0 });
    expect(analyzeCost({ changedIacFiles: [file(renamed) as never] }).candidates).toEqual([]);

    // The same file with the patch omitted for size is every-line-changed, and the risk is reported.
    const huge = toChangedFile({ filename: "new.tf", previous_filename: "old.tf", status: "renamed", changes: 5000 });
    expect(analyzeCost({ changedIacFiles: [file(huge) as never] }).candidates.map((c) => c.ruleId)).toEqual(["SEC_S3_PUBLIC_ACCESS"]);
  });
});

describe("getPullRequest", () => {
  it("returns the PR reference built from GitHub's own owner and repo names, and sends the documented headers", async () => {
    const { fetch, seen } = stub(() => json(pullBody()));
    const client = createGithubClient({ fetch, getToken: async () => "ghp_secret" });
    const info = await client.getPullRequest(REF);

    expect(info).toEqual({
      pr: {
        owner: "Acme",
        repo: "Shop",
        number: 42,
        url: "https://github.com/Acme/Shop/pull/42",
        title: "Add NAT gateways",
        author: "octocat",
        headSha: HEAD,
        baseSha: BASE,
      },
      draft: false,
      isPrivate: false,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.href).toBe("https://api.github.com/repos/acme/shop/pulls/42");
    expect(seen[0]?.headers).toEqual({
      accept: "application/vnd.github+json",
      "user-agent": "blastguard",
      "x-github-api-version": "2022-11-28",
      authorization: "Bearer ghp_secret",
    });
    expect(seen[0]?.init.redirect).toBe("manual");
  });

  it("reports a private repository and a draft, tolerates a missing author, and bounds the title", async () => {
    const { fetch } = stub(() => json(pullBody({ draft: true, user: null, title: "t".repeat(900), base: { sha: BASE, repo: { name: "shop", private: true, owner: { login: "acme" } } } })));
    const info = await createGithubClient({ fetch }).getPullRequest(REF);
    expect(info).toMatchObject({ draft: true, isPrivate: true });
    expect(info.pr.author).toBeUndefined();
    expect(info.pr.title).toHaveLength(512);
  });

  it("sends no Authorization header when there is no token", async () => {
    const { fetch, seen } = stub(() => json(pullBody()));
    await createGithubClient({ fetch, getToken: async () => undefined }).getPullRequest(REF);
    await createGithubClient({ fetch }).getPullRequest(REF);
    expect(seen.every((s) => !("authorization" in s.headers))).toBe(true);
  });

  it.each([
    ["404 is a missing or private PR", () => new Response("{}", { status: 404 }), "PR_NOT_FOUND"],
    ["410 is gone", () => new Response("{}", { status: 410 }), "PR_NOT_FOUND"],
    ["451 is blocked for legal reasons", () => new Response("{}", { status: 451 }), "PR_NOT_FOUND"],
    ["a plain 403 is treated as not accessible", () => new Response('{"message":"Resource not accessible by integration"}', { status: 403 }), "PR_NOT_FOUND"],
    ["429 is a rate limit", () => new Response("{}", { status: 429 }), "GITHUB_RATE_LIMITED"],
    ["403 with no requests remaining is a rate limit", () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } }), "GITHUB_RATE_LIMITED"],
    ["403 with Retry-After is a rate limit", () => new Response("{}", { status: 403, headers: { "retry-after": "60" } }), "GITHUB_RATE_LIMITED"],
    ["403 naming a secondary rate limit is a rate limit", () => new Response('{"message":"You have exceeded a secondary rate limit."}', { status: 403 }), "GITHUB_RATE_LIMITED"],
    ["401 means the server's token is bad, which is not the caller's fault", () => new Response("{}", { status: 401 }), "GITHUB_UNAVAILABLE"],
    ["500", () => new Response("oops", { status: 500 }), "GITHUB_UNAVAILABLE"],
    ["502", () => new Response("oops", { status: 502 }), "GITHUB_UNAVAILABLE"],
    ["503", () => new Response("oops", { status: 503 }), "GITHUB_UNAVAILABLE"],
    ["a body that is not JSON", () => new Response("<html>", { status: 200 }), "GITHUB_UNAVAILABLE"],
    ["a body with the wrong shape", () => json({ number: "42" }), "GITHUB_UNAVAILABLE"],
    ["a head SHA that is not 40 hex characters", () => json(pullBody({ head: { sha: "abc" } })), "GITHUB_UNAVAILABLE"],
  ] as const)("maps %s", async (_name, respond, code) => {
    const { fetch } = stub(respond);
    expect(await codeOf(createGithubClient({ fetch }).getPullRequest(REF))).toBe(code);
  });

  it("maps a network failure and a timeout to GITHUB_UNAVAILABLE", async () => {
    const down = stub(() => {
      throw new TypeError("fetch failed");
    });
    expect(await codeOf(createGithubClient({ fetch: down.fetch }).getPullRequest(REF))).toBe("GITHUB_UNAVAILABLE");

    // A request that never answers: the client's own deadline must end it.
    const hang = hangUntilAborted;
    const started = Date.now();
    const code = await codeOf(createGithubClient({ fetch: hang, requestTimeoutMs: 30 }).getPullRequest(REF));
    expect(code).toBe("GITHUB_UNAVAILABLE");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("stops when the caller's signal aborts (the scan's time budget)", async () => {
    const hang = hangUntilAborted;
    const controller = new AbortController();
    const pending = codeOf(createGithubClient({ fetch: hang }).getPullRequest(REF, controller.signal));
    controller.abort();
    expect(await pending).toBe("GITHUB_UNAVAILABLE");
  });

  it("never puts the token in an error message", async () => {
    const { fetch } = stub(() => new Response("{}", { status: 500 }));
    const failure = await createGithubClient({ fetch, getToken: async () => "ghp_TOPSECRET" }).getPullRequest(REF).catch((e: unknown) => e);
    expect(String((failure as Error).message)).not.toContain("TOPSECRET");
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain("TOPSECRET");
  });
});

describe("input validation before any request", () => {
  it.each([
    ["owner with a slash", { owner: "a/b", repo: "shop", number: 1 }],
    ["owner with dot-dot", { owner: "..", repo: "shop", number: 1 }],
    ["repo with a slash", { owner: "acme", repo: "a/b", number: 1 }],
    ["repo of dot-dot", { owner: "acme", repo: "..", number: 1 }],
    ["owner with a query", { owner: "acme?x=1", repo: "shop", number: 1 }],
    ["a zero PR number", { owner: "acme", repo: "shop", number: 0 }],
    ["a fractional PR number", { owner: "acme", repo: "shop", number: 1.5 }],
  ])("rejects %s without calling GitHub", async (_name, ref) => {
    const { fetch, seen } = stub(() => json(pullBody()));
    expect(await codeOf(createGithubClient({ fetch }).getPullRequest(ref))).toBe("INTERNAL_ERROR");
    expect(seen).toHaveLength(0);
  });

  it("rejects a SHA that is not 40 lowercase hex characters", async () => {
    const { fetch, seen } = stub(() => new Response(""));
    const client = createGithubClient({ fetch });
    for (const sha of ["", "abc", "A".repeat(40), `${"a".repeat(39)}/`, "../../etc/passwd", `${HEAD}?x`]) {
      expect(await codeOf(client.getFileAtRef(REF, "a.ts", sha)), sha).toBe("INTERNAL_ERROR");
      expect(await codeOf(client.downloadSources(REF, sha, new Set())), sha).toBe("INTERNAL_ERROR");
    }
    expect(seen).toHaveLength(0);
  });
});

describe("listChangedFiles", () => {
  const page = (count: number, start = 0) => Array.from({ length: count }, (_, i) => fileBody({ filename: `src/f${start + i}.ts`, changes: 1 }));

  it("reads GitHub's fields into the engines' changed-file shape", async () => {
    const { fetch } = stub(() =>
      json([
        fileBody({ filename: "src/a.ts", patch: "@@ -1 +1,2 @@\n a\n+b" }),
        fileBody({ filename: "src/new.ts", previous_filename: "src/old.ts", status: "renamed", changes: 0, patch: undefined }),
        fileBody({ filename: "src/huge.ts", status: "modified", changes: 9000, patch: undefined }),
        fileBody({ filename: "src/gone.ts", status: "removed", changes: 4, patch: "@@ -1,2 +0,0 @@\n-a\n-b" }),
      ]),
    );
    const { files, truncated } = await createGithubClient({ fetch }).listChangedFiles(REF);
    expect(truncated).toBe(false);
    expect(files.map((f) => [f.path, f.previousPath, f.status, f.changed.kind])).toEqual([
      ["src/a.ts", undefined, "modified", "lines"],
      ["src/new.ts", "src/old.ts", "renamed", "lines"],
      ["src/huge.ts", undefined, "modified", "all"],
      ["src/gone.ts", undefined, "removed", "lines"],
    ]);
    expect(files[1]?.changed).toEqual(NO_LINES); // the pure rename
    expect(files[2]?.changed).toEqual(ALL_LINES); // the diff GitHub left out because it is too big
    const first = files[0]?.changed;
    expect(first?.kind === "lines" && [...first.added]).toEqual([2]);
  });

  it("pages at 100 files and stops at a short page", async () => {
    const { fetch, seen } = stub((url) => {
      const n = Number(url.searchParams.get("page"));
      return json(n === 1 ? page(100) : n === 2 ? page(100, 100) : page(37, 200));
    });
    const { files, truncated } = await createGithubClient({ fetch }).listChangedFiles(REF);
    expect(files).toHaveLength(237);
    expect(truncated).toBe(false);
    expect(seen.map((s) => s.url.search)).toEqual(["?per_page=100&page=1", "?per_page=100&page=2", "?per_page=100&page=3"]);
    expect(new Set(seen.map((s) => s.url.pathname))).toEqual(new Set(["/repos/acme/shop/pulls/42/files"]));
  });

  it("stops at GitHub's 3,000-file maximum, reports truncation, and asks for no 31st page", async () => {
    const { fetch, seen } = stub((url) => json(page(100, (Number(url.searchParams.get("page")) - 1) * 100)));
    const { files, truncated } = await createGithubClient({ fetch }).listChangedFiles(REF);
    expect(files).toHaveLength(3000);
    expect(truncated).toBe(true);
    expect(seen).toHaveLength(30);
  });

  it("does not report truncation when the last page is short, and handles an empty PR", async () => {
    expect((await createGithubClient({ fetch: stub(() => json([])).fetch }).listChangedFiles(REF))).toEqual({ files: [], truncated: false });
  });

  it("fails on a file entry with the wrong shape instead of guessing", async () => {
    for (const bad of [[{ filename: "a.ts", status: "weird", changes: 1 }], [{ filename: "a.ts", status: "added" }], [{ status: "added", changes: 1 }], { not: "an array" }]) {
      expect(await codeOf(createGithubClient({ fetch: stub(() => json(bad)).fetch }).listChangedFiles(REF))).toBe("GITHUB_UNAVAILABLE");
    }
  });

  it("surfaces a rate limit that hits on a later page", async () => {
    const { fetch } = stub((url) => (url.searchParams.get("page") === "1" ? json(page(100)) : new Response("{}", { status: 429 })));
    expect(await codeOf(createGithubClient({ fetch }).listChangedFiles(REF))).toBe("GITHUB_RATE_LIMITED");
  });
});

describe("getFileAtRef", () => {
  it("asks for the raw file at the SHA, encoding each path segment", async () => {
    const { fetch, seen } = stub(() => new Response("export const a = 1;\n"));
    const text = await createGithubClient({ fetch }).getFileAtRef(REF, "infra/my stack/ünï#1.ts", BASE);
    expect(text).toBe("export const a = 1;\n");
    expect(seen[0]?.url.pathname).toBe("/repos/acme/shop/contents/infra/my%20stack/%C3%BCn%C3%AF%231.ts");
    expect(seen[0]?.url.search).toBe(`?ref=${BASE}`);
    expect(seen[0]?.headers["accept"]).toBe("application/vnd.github.raw");
  });

  it("returns undefined for a file that does not exist at that SHA, and for a path it will not request", async () => {
    const missing = stub(() => new Response("{}", { status: 404 }));
    expect(await createGithubClient({ fetch: missing.fetch }).getFileAtRef(REF, "gone.ts", BASE)).toBeUndefined();

    const { fetch, seen } = stub(() => new Response("x"));
    const client = createGithubClient({ fetch });
    for (const path of ["", "/etc/passwd", "../a.ts", "a/../../b.ts", "a//b.ts", "a\\b.ts", "./a.ts", "a\0b.ts"]) {
      expect(await client.getFileAtRef(REF, path, BASE), JSON.stringify(path)).toBeUndefined();
    }
    expect(seen).toHaveLength(0);
  });

  it("returns undefined for a file over the single-file limit, by Content-Length or by counting bytes", async () => {
    const declared = stub(() => new Response("x", { headers: { "content-length": String(2 * 1024 * 1024) } }));
    expect(await createGithubClient({ fetch: declared.fetch }).getFileAtRef(REF, "big.ts", BASE)).toBeUndefined();

    const streamed = stub(() => new Response("x".repeat(1024 * 1024 + 1)));
    expect(await createGithubClient({ fetch: streamed.fetch }).getFileAtRef(REF, "big.ts", BASE)).toBeUndefined();

    const atLimit = stub(() => new Response("x".repeat(1024 * 1024)));
    expect(await createGithubClient({ fetch: atLimit.fetch }).getFileAtRef(REF, "ok.ts", BASE)).toHaveLength(1024 * 1024);
  });

  it("still maps real failures instead of hiding them as a missing file", async () => {
    expect(await codeOf(createGithubClient({ fetch: stub(() => new Response("{}", { status: 429 })).fetch }).getFileAtRef(REF, "a.ts", BASE))).toBe("GITHUB_RATE_LIMITED");
    expect(await codeOf(createGithubClient({ fetch: stub(() => new Response("{}", { status: 500 })).fetch }).getFileAtRef(REF, "a.ts", BASE))).toBe("GITHUB_UNAVAILABLE");
  });
});

describe("downloadSources", () => {
  const archive = () => gzip(tar(file(`${ROOT}/src/a.ts`, "export const a = 1;\n"), file(`${ROOT}/src/b.ts`, "export const b = 2;\n")));
  const CODELOAD = `https://codeload.github.com/acme/shop/legacy.tar.gz/${HEAD}`;

  it("follows GitHub's redirect to codeload, sends the token only to the API host, and returns the sources", async () => {
    const { fetch, seen } = stub((url) =>
      url.hostname === "api.github.com" ? new Response(null, { status: 302, headers: { location: CODELOAD } }) : new Response(archive()),
    );
    const result = await createGithubClient({ fetch, getToken: async () => "ghp_secret" }).downloadSources(REF, HEAD, new Set(["src/b.ts"]));

    expect(result.files.map((f) => f.path)).toEqual(["src/b.ts", "src/a.ts"]); // the changed file comes first
    expect(result.truncated).toBe(false);
    expect(seen.map((s) => s.url.href)).toEqual([`https://api.github.com/repos/acme/shop/tarball/${HEAD}`, CODELOAD]);
    expect(seen[0]?.headers["authorization"]).toBe("Bearer ghp_secret");
    expect(seen[1]?.headers["authorization"]).toBeUndefined();
  });

  it("reads an archive delivered in small network chunks", async () => {
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for await (const chunk of chunked(archive(), 37)) controller.enqueue(chunk);
        controller.close();
      },
    });
    const { fetch } = stub(() => new Response(body));
    expect((await createGithubClient({ fetch }).downloadSources(REF, HEAD, new Set())).files).toHaveLength(2);
  });

  it.each([
    ["another host", "https://evil.example/archive.tar.gz"],
    ["a lookalike host", "https://codeload.github.com.evil.example/archive.tar.gz"],
    ["a subdomain of the allowed host", "https://x.codeload.github.com/archive.tar.gz"],
    ["plain http", "http://codeload.github.com/archive.tar.gz"],
    ["a non-HTTP scheme", "file:///etc/passwd"],
    ["the cloud metadata address", "http://169.254.169.254/latest/meta-data/"],
    ["userinfo confusion", "https://codeload.github.com@evil.example/a.tar.gz"],
  ])("refuses a redirect to %s and never requests it", async (_name, location) => {
    const { fetch, seen } = stub(() => new Response(null, { status: 302, headers: { location } }));
    expect(await codeOf(createGithubClient({ fetch, getToken: async () => "ghp_secret" }).downloadSources(REF, HEAD, new Set()))).toBe("GITHUB_UNAVAILABLE");
    expect(seen).toHaveLength(1);
    expect(seen.every((s) => s.url.hostname === "api.github.com")).toBe(true);
  });

  it("gives up after three redirects, and on a redirect with no Location", async () => {
    const loop = stub(() => new Response(null, { status: 302, headers: { location: "https://api.github.com/loop" } }));
    expect(await codeOf(createGithubClient({ fetch: loop.fetch }).downloadSources(REF, HEAD, new Set()))).toBe("GITHUB_UNAVAILABLE");
    expect(loop.seen).toHaveLength(4); // the first request plus three redirects
    const none = stub(() => new Response(null, { status: 302 }));
    expect(await codeOf(createGithubClient({ fetch: none.fetch }).downloadSources(REF, HEAD, new Set()))).toBe("GITHUB_UNAVAILABLE");
  });

  it("maps HTTP failures, a missing body, a corrupt archive, and a download that dies halfway", async () => {
    expect(await codeOf(createGithubClient({ fetch: stub(() => new Response("{}", { status: 404 })).fetch }).downloadSources(REF, HEAD, new Set()))).toBe("PR_NOT_FOUND");
    expect(await codeOf(createGithubClient({ fetch: stub(() => new Response("{}", { status: 429 })).fetch }).downloadSources(REF, HEAD, new Set()))).toBe("GITHUB_RATE_LIMITED");
    expect(await codeOf(createGithubClient({ fetch: stub(() => new Response("{}", { status: 500 })).fetch }).downloadSources(REF, HEAD, new Set()))).toBe("GITHUB_UNAVAILABLE");
    expect(await codeOf(createGithubClient({ fetch: stub(() => new Response("not gzip")).fetch }).downloadSources(REF, HEAD, new Set()))).toBe("GITHUB_UNAVAILABLE");

    const half = archive().subarray(0, 40);
    expect(await codeOf(createGithubClient({ fetch: stub(() => new Response(half)).fetch }).downloadSources(REF, HEAD, new Set()))).toBe("GITHUB_UNAVAILABLE");

    const dies = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(archive().subarray(0, 30));
        controller.error(new TypeError("terminated"));
      },
    });
    expect(await codeOf(createGithubClient({ fetch: stub(() => new Response(dies)).fetch }).downloadSources(REF, HEAD, new Set()))).toBe("GITHUB_UNAVAILABLE");
  });

  it("uses a longer deadline for the archive than for an API call", async () => {
    const slow = (async (_url: URL | string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        setTimeout(() => resolve(new Response(archive())), 120);
      })) as typeof fetch;
    const client = createGithubClient({ fetch: slow, requestTimeoutMs: 40, downloadTimeoutMs: 2000 });
    expect(await codeOf(client.getPullRequest(REF))).toBe("GITHUB_UNAVAILABLE"); // 40 ms deadline, 120 ms answer
    expect((await client.downloadSources(REF, HEAD, new Set())).files).toHaveLength(2); // 2000 ms deadline
  });
});

describe("every request goes to an allowed host", () => {
  it("never calls anything but api.github.com and codeload.github.com, over HTTPS", async () => {
    const { fetch, seen } = stub((url) => {
      if (url.pathname.endsWith("/pulls/42")) return json(pullBody());
      if (url.pathname.includes("/pulls/42/files")) return json([]);
      if (url.pathname.includes("/tarball/")) return new Response(null, { status: 302, headers: { location: `https://codeload.github.com/x/${HEAD}` } });
      if (url.hostname === "codeload.github.com") return new Response(gzip(tar(file(`${ROOT}/a.ts`, "// a\n"))));
      return new Response("body");
    });
    const client = createGithubClient({ fetch, getToken: async () => "t" });
    await client.getPullRequest(REF);
    await client.listChangedFiles(REF);
    await client.getFileAtRef(REF, "a.ts", BASE);
    await client.downloadSources(REF, HEAD, new Set());
    expect(seen.length).toBeGreaterThanOrEqual(5);
    for (const s of seen) {
      expect(s.url.protocol).toBe("https:");
      expect(["api.github.com", "codeload.github.com"]).toContain(s.url.hostname);
      expect(s.init.redirect).toBe("manual");
    }
  });
});
