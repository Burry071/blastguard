# Design Document: BlastGuard MVP

## Overview

BlastGuard analyzes a GitHub pull request in a fixed, Code Mode First pipeline (`.kiro/steering/architecture.md`):

1. Fetch PR metadata, changed files, and head-commit sources from GitHub.
2. Run deterministic TypeScript AST analysis (`backend/src/ast/`) to compute the blast radius and breaking-change findings.
3. Run deterministic AWS CDK and Terraform cost and security rules (`backend/src/cost/`) over the PR's changed IaC.
4. Apply the confidence gate: keep only HIGH or CRITICAL findings with file, line, and fix.
5. Send the gated, structured findings to Amazon Bedrock for an executive summary and 1-click fix text.
6. Save the scan to DynamoDB and return it.

The same pipeline (`runScan`) serves `POST /api/analyze-pr` (public PR URL) and the webhook bot. `GET /api/history` reads saved scans. The dashboard in `web/` renders scans as defined in `.kiro/steering/ui-system.md`.

BlastGuard never executes repository code. It only parses text held in memory.

## Architecture

```mermaid
flowchart LR
  user[Browser] -->|HTTPS| cf[CloudFront]
  gh[GitHub webhook] -->|POST /api/webhook| cf
  cf -->|default behavior, OAC| s3[(S3: web/dist)]
  cf -->|/api/*| api[HTTP API Gateway]
  api --> analyze[Lambda analyze-pr]
  api --> history[Lambda history]
  api --> webhook[Lambda webhook]
  webhook -->|async invoke| worker[Lambda comment-worker]
  analyze --> ghapi[GitHub REST API + codeload]
  worker --> ghapi
  analyze --> bedrock[Amazon Bedrock Converse]
  worker --> bedrock
  analyze --> ddb[(DynamoDB scans)]
  worker --> ddb
  history --> ddb
  webhook --> ssm[SSM SecureString]
  analyze --> ssm
  worker --> ssm
```

- CloudFront serves the dashboard and proxies `/api/*` to the HTTP API, so the browser uses one origin and needs no CORS.
- All Lambda functions run on ARM64 with the Node.js 24.x runtime. Each function gets only the permissions its route needs.
- The webhook handler only verifies and enqueues. The comment worker runs the pipeline outside GitHub's 10-second delivery timeout.

### Analyze sequence

```mermaid
sequenceDiagram
  participant C as Client
  participant H as analyze-pr
  participant G as GitHub
  participant D as DynamoDB
  participant B as Bedrock
  C->>H: POST /api/analyze-pr { prUrl }
  H->>H: Zod-validate body, parse PR URL
  H->>G: GET pull request (visibility, head/base SHA)
  H->>D: GetItem(PR, headSha, rulesetVersion)
  alt cached
    D-->>H: stored ScanResult
    H-->>C: 200 ScanResult
  else not cached
    H->>G: list changed files (+ patches)
    H->>G: tarball(headSha), base versions of changed IaC files
    H->>H: analyzeAst + analyzeCost (pure, deterministic)
    H->>H: confidence gate, KPIs, deterministic verdict
    opt at least one gated finding
      H->>B: Converse(structured findings only)
      B-->>H: summary + fixes (Zod-validated, merged)
    end
    H->>D: PutItem (conditional)
    H-->>C: 200 ScanResult
  end
```

### Webhook sequence

```mermaid
sequenceDiagram
  participant GH as GitHub
  participant W as webhook
  participant K as comment-worker
  GH->>W: POST /api/webhook (X-Hub-Signature-256)
  W->>W: HMAC-SHA256 verify (constant time)
  W->>K: Lambda async invoke { owner, repo, number, headSha }
  W-->>GH: 202
  K->>K: runScan(source = "webhook")
  K->>GH: create or update marker comment
  K->>GH: review with suggestion comments (once per head SHA)
```

## Repository layout

```
infra/
  bin/blastguard.ts              CDK app entry
  lib/blastguard-stack.ts        composes every resource
  lib/backend-function.ts        NodejsFunction defaults (ARM64, Node 24, logs, bundling)
  test/                          CDK assertion tests
backend/
  src/contracts.ts               Zod schemas + types (exported as @blastguard/backend/contracts)
  src/limits.ts                  analysis limits and timeouts
  src/http.ts                    JSON and error responses (exists)
  src/pr-url.ts                  PR URL parser
  src/config.ts                  env parsing + cached SSM SecureString loader
  src/github/                    REST client, tarball reader, patch parser, signature, comments
  src/ast/                       parse, resolve, graph, rules, analyzeAst
  src/cost/                      pricing, cdk, terraform, rules, analyzeCost
  src/pipeline/                  gate, verdict, runScan
  src/bedrock/                   summarize (payload, Converse call, merge)
  src/store/                     DynamoDB scan repository
  src/handlers/                  analyze-pr, history, webhook, comment-worker
  test/                          Vitest unit and property tests, fixtures
web/
  src/api.ts, src/format.ts, src/samples.ts
  src/components/                Bezel, TopBar, CommandBar, KpiStrip, Tabs, panels, FindingRow
  src/App.tsx, src/main.tsx, src/index.css
```

## Components and Interfaces

### Contracts (`backend/src/contracts.ts`)

The single source of truth for API shapes. Exposed through `backend/package.json` `exports["./contracts"]`. `web/` imports it with `import type` only, so no backend code ships to the browser. Schemas are named `XSchema` and types `X = z.infer<typeof XSchema>`. `RULESET_VERSION` is bumped whenever a rule or the price table changes, which invalidates cached scans.

### GitHub layer (`backend/src/github/`)

- `client.ts` uses global `fetch` with `AbortSignal.timeout`, the GitHub REST headers (`Accept: application/vnd.github+json`, a pinned `X-GitHub-Api-Version`, `User-Agent: blastguard`), and an optional bearer token from SSM.
  - `getPullRequest(ref)` returns title, author, draft flag, head and base SHA, and `base.repo.private`.
  - `listChangedFiles(ref)` pages through `/pulls/{n}/files` (100 per page, up to GitHub's 3,000-file maximum) and returns `{ path, previousPath?, status, patch? }`.
  - `getFileAtRef(ref, path, sha)` reads one file with `Accept: application/vnd.github.raw`. It is used only for base versions of changed IaC files, capped at 50 files.
  - `downloadSources(ref, headSha, changedPaths)` streams `/tarball/{sha}`.
- `tarball.ts` is a dependency-free reader: `node:zlib` gunzip plus a minimal tar parser (ustar headers, pax `path` records, GNU long names). It strips GitHub's `{owner}-{repo}-{sha}/` prefix and keeps `.ts`, `.tsx`, `.mts`, `.cts`, and `.tf` files, skipping `.d.ts`, `node_modules/`, `dist/`, `build/`, and `cdk.out/`. Changed files are always kept. Other files are kept in archive order until a limit is hit, which sets `limits.truncated`. Entries are held in memory only and never written to disk.
- `patch.ts` turns a unified diff into the set of head-side line numbers that the PR added or modified. A missing patch (GitHub omits very large diffs) means every line of the file counts as changed.
- `signature.ts` provides `verifySignature(rawBody, header, secret)`: HMAC-SHA256, `sha256=` prefix, `crypto.timingSafeEqual` on equal-length buffers.
- `comments.ts` renders and upserts the PR comment and posts suggestion reviews (see Webhook bot).

Errors map to typed results: not found or private gives `PR_NOT_FOUND`, a rate limit gives `GITHUB_RATE_LIMITED`, and other failures or timeouts give `GITHUB_UNAVAILABLE`.

### AST engine (`backend/src/ast/`)

TypeScript 7.0 ships no compiler API, so the AST engine uses the TypeScript 6 API from `@typescript/typescript6`. It is pure JavaScript and bundles into Lambda. Analysis is syntactic only (no `Program`, no type checker), so it is fast and deterministic.

- `parse.ts`
  - `indexImports(path, text)`: `ts.preProcessFile` for every source file, giving import specifiers and lines cheaply.
  - `parseModule(path, text)`: `ts.createSourceFile` only for changed files and their direct importers. It extracts:
    - imports: specifier, line, default/namespace/named bindings, type-only flag
    - exports: name, declaration line range, and for functions the parameter arity `{ min, max }` (`max = Infinity` with a rest parameter, skipped when overloaded); `export *` marks the module as having open exports
    - calls: callee binding (identifier or `ns.member`), line, argument count, spread flag
- `resolve.ts` resolves relative specifiers against the head file set in a fixed probe order: exact path, `.js/.jsx/.mjs/.cjs` swapped to `.ts/.tsx/.mts/.cts`, then `.ts`, `.tsx`, `/index.ts`, `/index.tsx`. Bare package specifiers are ignored in the MVP.
- `graph.ts` builds forward and reverse import edges. `blastRadius(changed)` runs BFS over reverse edges up to depth 3 and returns `{ file, depth, via }` sorted by depth, then path.
- `rules.ts` produces candidate findings:

| Rule ID | Severity | Condition | Line | Rule fix |
| --- | --- | --- | --- | --- |
| `AST_IMPORT_OF_DELETED_MODULE` | CRITICAL | A head file imports a module the PR deletes or renames away | importer import line | Point the import at the new path, or restore the module |
| `AST_MISSING_EXPORT` | CRITICAL | A head file imports a named or default binding that a changed module no longer exports (modules with `export *` are skipped) | importer import line | Restore or re-export the symbol, or update the import |
| `AST_CALL_ARITY_MISMATCH` | CRITICAL | A call to an imported function whose declaration the PR changed passes fewer than `min` or more than `max` arguments (no spread) | call line | Pass the arguments the new signature requires |
| `AST_WIDE_BLAST_RADIUS` | HIGH at 10 or more direct importer files, MEDIUM at 3 to 9 | A changed exported declaration is imported by many files | declaration line | Review and test the listed direct importers before merging |

- `index.ts` exports `analyzeAst({ files, changes }): { blastRadius, candidates }`. It takes no I/O dependencies.

### Cost and security engine (`backend/src/cost/`)

- `pricing.ts` is a static table with `PRICES_AS_OF`, region `us-east-1`, on-demand list prices, and the source URL for each entry. Monthly cost is hourly price times 730. Unknown instance types have no price.
- `cdk.ts` uses the same TypeScript 6 parser on changed `.ts` files that import `aws-cdk-lib`. It finds `new X(scope, id, props)` where `X` resolves through the file's imports to a known construct (for example `ec2.Vpc` from `aws-cdk-lib/aws-ec2`), and reads literal props and known enum-style accesses (`ec2.InstanceClass.T3`, `dynamodb.BillingMode.PROVISIONED`). Non-literal values are unknown.
- `terraform.ts` is a deterministic HCL block scanner. It handles strings, heredocs, and `#`, `//`, and `/* */` comments, and reads `resource "TYPE" "NAME" { ... }` blocks with literal top-level attributes, nested blocks (for example `ingress`), and a literal `count`. Modules, variables, and `for_each` are out of scope for the MVP.
- `rules.ts` evaluates resources from the head and base versions of each changed IaC file and matches them by (resource kind, logical ID). Per-resource delta = head monthly cost minus base monthly cost. A finding's line is the first changed line inside the resource, or its declaration line when the resource is new. Findings outside the PR's changed lines are dropped.

| Rule ID | Targets | Severity |
| --- | --- | --- |
| `COST_NAT_GATEWAY` | `ec2.Vpc` (`natGateways`, or `maxAzs` when omitted, default 2), `aws_nat_gateway` | by delta |
| `COST_LOAD_BALANCER` | `elbv2.ApplicationLoadBalancer`, `elbv2.NetworkLoadBalancer`, `aws_lb`, `aws_alb` | by delta |
| `COST_COMPUTE_INSTANCE` | `ec2.Instance`, `aws_instance` | by delta |
| `COST_DATABASE_INSTANCE` | `rds.DatabaseInstance`, `rds.DatabaseCluster`, `aws_db_instance`, `aws_rds_cluster_instance` (Multi-AZ doubles) | by delta |
| `COST_DYNAMODB_PROVISIONED` | `dynamodb.Table` / `TableV2` with provisioned capacity, `aws_dynamodb_table` with `PROVISIONED` | by delta |
| `COST_EKS_CLUSTER` | `eks.Cluster`, `aws_eks_cluster` | by delta |
| `SEC_S3_PUBLIC_ACCESS` | `publicReadAccess: true`, a `blockPublicAccess` other than `BLOCK_ALL`, `acl = "public-read"`, `block_public_* = false` | CRITICAL |
| `SEC_OPEN_INGRESS` | `Peer.anyIpv4()` / `0.0.0.0/0` to port 22, port 3389, or all traffic | CRITICAL |
| `SEC_IAM_WILDCARD` | `actions: ['*']` with `resources: ['*']`, `Action = "*"` with `Resource = "*"` | CRITICAL |
| `SEC_PUBLIC_DATABASE` | `publiclyAccessible: true`, `publicly_accessible = true` | HIGH |
| `SEC_UNENCRYPTED_STORAGE` | `storageEncrypted: false`, `storage_encrypted = false`, `encrypted = false` | HIGH |

Severity by delta: CRITICAL at $100/month or more, HIGH at $20/month or more, otherwise MEDIUM (filtered by the gate). `Est. AWS Delta` is the sum of all per-resource deltas, including those whose findings the gate drops, and may be negative.

- `index.ts` exports `analyzeCost({ changedIacFiles }): { candidates, estMonthlyDeltaUsd }`.

### Pipeline (`backend/src/pipeline/`)

- `gate.ts`: `applyGate(candidates) -> { findings, noiseFiltered }`. A candidate passes only if severity is HIGH or CRITICAL, `file` is non-empty, `line >= 1`, and `fix.instruction` is non-empty. Output is sorted by severity (CRITICAL first), category, file, line, then rule ID, and capped at 50 findings; the cap sets `limits.truncated`.
- `verdict.ts`: `decide(findings)` returns `BLOCK` for any CRITICAL, `REVIEW` for any HIGH, otherwise `PASS`. `deterministicSummary(kpis, findings)` produces a fixed-template summary.
- `run-scan.ts`: `runScan(input, deps)` composes the stages. `deps` provides `github`, `store`, `summarizer`, `now()`, and `newId()`, so every stage can be tested without AWS. `input.allowPrivate` is true only for the comment worker; analyze-pr always passes false. Bedrock is skipped when no finding passes the gate.

Finding IDs are deterministic: the first 16 hex characters of SHA-256 over `ruleId`, `file`, `line`, and a rule-specific discriminator.

### Bedrock summarizer (`backend/src/bedrock/summarize.ts`)

- `buildPayload(pr, kpis, findings)` takes the PR reference (`owner`, `repo`, `number`, `title`), the KPIs, and per finding the `id`, `ruleId`, `category`, `severity`, `title`, `file`, `line`, `evidence` (at most one source line, 300 characters or fewer), and `fix.instruction`. It reads nothing else, which enforces C2 by construction.
- `ConverseCommand` from `@aws-sdk/client-bedrock-runtime` with `temperature: 0`, a bounded `maxTokens`, and an 8-second timeout. The model ID comes from `BEDROCK_MODEL_ID`, which defaults to the `us.amazon.nova-2-lite-v1:0` inference profile and can be replaced by any Converse-compatible text model.
- The system prompt asks for one JSON object `{ summary, fixes: [{ findingId, instruction, replacement? }] }`. The reply text is parsed and validated with `BedrockReviewSchema`. Structured outputs are not relied on because Nova 2 Lite does not support them.
- `mergeReview(findings, review)` replaces `fix` only for known finding IDs and sets `fix.source = "bedrock"`. It accepts `replacement` only for findings that carry `evidence`. It never adds or removes findings or changes severity, file, line, or the verdict decision.
- Any failure (throttle, timeout, invalid JSON, schema mismatch) returns the deterministic summary with `verdict.source = "deterministic"`.

### Persistence (`backend/src/store/scans.ts`)

A single DynamoDB table (`PAY_PER_REQUEST`) accessed through `@aws-sdk/lib-dynamodb`, behind a small interface so tests can use an in-memory fake.

| Attribute | Value |
| --- | --- |
| `pk` | `PR#{owner}/{repo}#{number}` (lowercased owner and repo) |
| `sk` | `SHA#{headSha}#R{RULESET_VERSION}` |
| `gsi1pk` | `PUBLIC`, set only for public repositories (sparse index) |
| `gsi1sk` | `{createdAt}#{scanId}` |
| `scanId`, `createdAt`, `source`, `visibility` | scalar metadata |
| `result` | `ScanResult` as a JSON string, Zod-parsed on read |
| `reviewHeadSha` | head SHA whose suggestion review was posted (webhook only) |
| `expiresAt` | TTL, `createdAt` + 90 days in epoch seconds |

- `get(ref, headSha)` uses `GetItem`. `put(scan)` uses `PutItem` with `attribute_not_exists(pk)`; on a conditional failure it reads and returns the existing item, so concurrent scans of one SHA converge on one stored result.
- `recentPublic(20)` runs `Query` on `gsi1` with `gsi1pk = PUBLIC`, newest first. Private-repo scans never enter the index, so they never appear in history (Requirement 2.9).

### Handlers (`backend/src/handlers/`)

Plain Lambda handlers for the HTTP API v2 payload, built on `json()` and `errorResponse()` from `backend/src/http.ts`. `config.ts` parses environment variables with Zod and loads SSM SecureString parameters lazily, caching them per container.

| Handler | Route | Memory / timeout | Behavior |
| --- | --- | --- | --- |
| `analyze-pr.ts` | `POST /api/analyze-pr` | 1769 MB / 29 s | Body capped at 4 KB and Zod-validated. Rejects owners outside `ALLOWED_OWNERS` when set (403 `OWNER_NOT_ALLOWED`). Rejects private or missing PRs (404). Runs `runScan(source = "api")`. Returns 200 `ScanResult`. |
| `history.ts` | `GET /api/history` | 256 MB / 5 s | `recentPublic(20)`, `Cache-Control: no-store`. |
| `webhook.ts` | `POST /api/webhook` | 256 MB / 10 s | Decodes the raw body (`isBase64Encoded`), verifies the signature (401 on failure), answers `ping` with 200, async-invokes the worker for `opened`, `synchronize`, `reopened`, and `ready_for_review` on non-draft PRs (202), and answers anything else with 200 `{ status: "ignored" }`. Accepts `application/json` deliveries only. |
| `comment-worker.ts` | async invoke | 1769 MB / 120 s | `runScan(source = "webhook")`, then upserts the comment and posts suggestions. One retry; both GitHub writes are idempotent. |

Unknown routes return 404 `NOT_FOUND`. Unexpected errors return 500 `INTERNAL_ERROR` without stack traces. API Gateway returns 429 when throttling.

### Webhook bot (`backend/src/github/comments.ts`)

- The comment body starts with the hidden marker `<!-- blastguard:summary -->`. It contains the verdict, the 4 KPIs, a findings table (`file:line`, severity, rule, fix), the executive summary, and a link to the dashboard.
- Upsert: page through the PR's issue comments, find the marker, then `PATCH` that comment or `POST` a new one. The PR always has exactly one BlastGuard comment.
- Suggestions: for findings whose line is in the PR's added lines and which carry a `replacement`, post one review (`event: "COMMENT"`, `commit_id: headSha`) with `suggestion` blocks. `reviewHeadSha` on the scan item, written with a conditional update, ensures one review per head SHA.

### Infrastructure (`infra/`)

`BlastGuardStack` creates:

- the scans table: `PAY_PER_REQUEST`, `pk`/`sk`, `gsi1`, TTL on `expiresAt`, `RemovalPolicy.RETAIN`
- 4 `NodejsFunction`s through `backend-function.ts`: `Architecture.ARM_64`, `Runtime.NODEJS_24_X`, esbuild bundling to a single CommonJS file (so the CommonJS TypeScript 6 API needs no shim), a log group with 2-week retention, and the AWS SDK v3 provided by the runtime
- least-privilege IAM:
  - `ssm:GetParameter` on the two parameter ARNs only
  - `bedrock:InvokeModel` on the inference profile ARN and its foundation-model ARNs
  - table read/write for analyze-pr and the worker, `dynamodb:Query` on `gsi1` for history
  - `lambda:InvokeFunction` on the worker for the webhook function
- an HTTP API with the 3 routes and stage throttling (rate 5, burst 10)
- a private S3 bucket (`BlockPublicAccess.BLOCK_ALL`, `enforceSSL`, S3-managed encryption) behind CloudFront with Origin Access Control:
  - default behavior: `CACHING_OPTIMIZED` and the `SECURITY_HEADERS` response headers policy
  - `/api/*` behavior: HTTP API origin, `CACHING_DISABLED`, `ALL_VIEWER_EXCEPT_HOST_HEADER`, all methods
  - no custom error responses, because they would rewrite API error codes
- `BucketDeployment` of `web/dist` with invalidation of `/*`. Synth fails with a clear message if `web/dist` is missing.
- outputs: dashboard URL, webhook URL (`https://{distribution}/api/webhook`), table name

CDK context parameters: `bedrockModelId` (default `us.amazon.nova-2-lite-v1:0`), `githubTokenParam` (default `/blastguard/github-token`), `webhookSecretParam` (default `/blastguard/webhook-secret`), and `allowedOwners` (default empty, meaning any owner). The operator creates both SSM parameters as `SecureString` before deploying, because CloudFormation cannot create SecureString parameters. Standard-tier parameters with the AWS-managed key are free.

### Dashboard (`web/`)

- `api.ts`: `analyzePr(prUrl)` and `getHistory()` against relative `/api/*` paths. Types come from `@blastguard/backend/contracts` via `import type`. Non-2xx responses become `{ code, message }` errors.
- `samples.ts`: the 2 sample PR chips, each a real public PR verified to return results within the analysis limits: one TypeScript blast-radius case and one CDK or Terraform cost case.
- `format.ts`: `Intl.NumberFormat` for USD (`signDisplay: "exceptZero"`, `/mo` suffix) and counts, plus fixed-format timestamps. Every value renders with `tabular-nums`.
- Components follow `ui-system.md`:
  - `TopBar`: wordmark only
  - `CommandBar`: input, `Scan`, sample chips, then the scanned PR, verdict badge, and summary after a scan
  - `KpiStrip`: 4 `Bezel` cards
  - `Tabs`: ARIA tablist with arrow keys
  - `BlastRadiusPanel`: changed files, impacted files with depth, AST findings
  - `CostSecurityPanel`: cost and security findings with monthly delta and `Copy fix`
  - `RecentScansPanel`: loaded on first open; selecting a scan displays it
  - `FindingRow`: severity, `file:line`, fix, `Copy fix` via `navigator.clipboard`
- State in `App.tsx`: `status: idle | scanning | done | error`, `current: ScanResult | null`, `error`, `history`. A failed call keeps `current`.
- KPI colors: `Critical Risks` uses `critical` when above 0 and `safe` at 0. `Est. AWS Delta` uses `warning` when above 0 and `safe` when below 0. Before the first scan every value shows `—` in `fg-subtle`.
- `vite.config.ts` proxies `/api` to `BLASTGUARD_API_URL` during `npm run dev`, so local development can use a deployed backend.

## Data Models

```ts
SeveritySchema        = z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"])
CategorySchema        = z.enum(["blast-radius", "cost", "security"])
FixSchema             = { instruction: string(1..500), replacement?: string(..2000), source: "rule" | "bedrock" }
CandidateFindingSchema = { id, ruleId, category, severity: Severity, title, file: string, line: int,
                          evidence?: string(..300), fix?: Fix, monthlyUsdDelta?: number }
FindingSchema         = CandidateFinding & { severity: "HIGH" | "CRITICAL", file: string(1..), line: int(>= 1), fix: Fix }
PrRefSchema           = { owner, repo, number: int(>= 1), url, title, author?, headSha, baseSha }
KpisSchema            = { blastRadiusFiles: int, estMonthlyDeltaUsd: number, criticalRisks: int, noiseFiltered: int }
BlastRadiusSchema     = { changedFiles: { path, status }[], impacted: { file, depth: 1..3, via }[] (max 200), totalImpacted: int }
VerdictSchema         = { decision: "BLOCK" | "REVIEW" | "PASS", summary: string(..1200), source: "bedrock" | "deterministic", modelId? }
ScanResultSchema      = { scanId: uuid, createdAt: ISO datetime, source: "api" | "webhook", rulesetVersion, pr, kpis,
                          blastRadius, findings: Finding[] (max 50), verdict, limits: { truncated: boolean, reason? } }
AnalyzePrRequestSchema = { prUrl: string(..300) }
HistoryResponseSchema = { scans: ScanResult[] (max 20) }
ApiErrorSchema        = { error: { code: string, message: string } }
BedrockReviewSchema   = { summary: string(1..1200), fixes: { findingId, instruction: string(1..500), replacement?: string(..2000) }[] (max 50) }
```

`blastRadiusFiles` counts the distinct changed TypeScript files plus impacted files. `criticalRisks` counts gated CRITICAL findings before the 50-finding cap.

### Limits (`backend/src/limits.ts`)

| Limit | Value |
| --- | --- |
| Compressed tarball | 100 MiB |
| Source files kept | 20,000 |
| Single file | 1 MiB (larger files skipped) |
| Total source bytes | 80 MiB |
| Base IaC files fetched | 50 |
| Blast radius depth | 3 |
| Impacted files listed | 200 |
| Findings returned | 50 |
| GitHub request timeout | 10 s |
| Bedrock timeout | 8 s |
| Request body | 4 KB |

## Error Handling

| Code | HTTP | Cause |
| --- | --- | --- |
| `INVALID_REQUEST` | 400 | Body missing, not JSON, over 4 KB, or failing Zod |
| `INVALID_PR_URL` | 400 | URL outside `https://github.com/{owner}/{repo}/pull/{number}` |
| `INVALID_SIGNATURE` | 401 | Webhook signature missing or wrong |
| `OWNER_NOT_ALLOWED` | 403 | `ALLOWED_OWNERS` set and owner not in it |
| `PR_NOT_FOUND` | 404 | PR missing, or repository not public (analyze-pr only) |
| `NOT_FOUND` | 404 | Unknown route |
| `GITHUB_UNAVAILABLE` | 502 | GitHub error or timeout |
| `GITHUB_RATE_LIMITED` | 503 | GitHub rate limit |
| `SCAN_TIMEOUT` | 504 | Time budget exhausted before analysis finished |
| `INTERNAL_ERROR` | 500 | Unexpected error; details only in logs |

- Bedrock failures never produce an error response. They fall back to the deterministic summary.
- Logs are structured JSON with the request ID, PR reference, stage timings, and error codes. They never contain tokens, secrets, request signatures, or source contents.

## Security

- Input: every request body, header, environment variable, GitHub response, DynamoDB item, and Bedrock reply is validated with Zod at the boundary.
- SSRF: the PR URL parser yields only `owner`, `repo`, and `number` matching GitHub's name rules. Outbound requests target only `api.github.com` (and its `codeload.github.com` redirect) and AWS endpoints.
- Private data: analyze-pr refuses private repositories even when the token could read them. Private webhook scans stay out of the public history index.
- Secrets: the GitHub token and webhook secret live in SSM SecureString and are read at runtime only.
- Untrusted code: repository files are parsed, never executed, and never written to disk.
- Abuse and cost: API throttling, the head-SHA cache, Bedrock skipped when no finding passes the gate, and the optional `ALLOWED_OWNERS`.

## Correctness Properties

Each property is a fast-check test in `backend/test/`.

1. **Determinism (C4)**: for any generated source snapshot and change set, `analyzeAst` and `analyzeCost` return deep-equal output across runs and across any insertion order of the input files.
2. **Gate soundness (C3)**: for any candidate list, every emitted finding is HIGH or CRITICAL with a non-empty file, `line >= 1`, and a non-empty fix, and `emitted + noiseFiltered + cappedOut = candidates`.
3. **Verdict**: `decide` returns `BLOCK` exactly when a CRITICAL finding exists, `REVIEW` exactly when HIGH findings exist without CRITICAL, and `PASS` otherwise.
4. **Bedrock cannot change facts (C1, C2)**: for any `BedrockReview`, `mergeReview` preserves the finding count, IDs, severities, files, lines, and the verdict decision. `buildPayload` output contains no field beyond the allowed set.
5. **Blast radius**: every impacted file has a depth in [1, 3] equal to its shortest reverse-import path from a changed file, and none is listed twice.
6. **Signature**: `verifySignature(body, sign(body, secret), secret)` is true, and any change to body, signature, or secret makes it false.
7. **PR URL parsing**: generated valid URLs round-trip to `{ owner, repo, number }`, and strings outside the grammar are rejected.
8. **Cost delta**: identical head and base sources give a delta of 0, and the total equals the sum of the per-resource deltas.

## Testing Strategy

- **Backend**: Vitest and fast-check. Every AST and cost rule has fixture tests under `backend/test/fixtures/` with a positive case, a negative case, and a case outside the changed lines. GitHub, DynamoDB, Lambda, and Bedrock are replaced by injected fakes, and no test calls the network.
- **Infra**: CDK assertion tests (`aws-cdk-lib/assertions`) check that the 4 BlastGuard functions are ARM64 on Node.js 24.x (the CDK-managed `BucketDeployment` function is excluded), the table is `PAY_PER_REQUEST`, all 3 routes exist, the bucket blocks public access, CloudFront uses OAC with an `/api/*` behavior, and the template contains no VPC, NAT gateway, EC2 instance, or RDS resource (Free Tier guard).
- **Web**: `tsc -b` and `vite build`. A manual check at 390px and 1440px against the `ui-system.md` layout, plus a source scan for banned classes (`purple`, `violet`, `indigo`, `fuchsia`, `gradient`).
- **Gate for every task**: `npm run typecheck` at the root with 0 errors, and the touched workspace's tests pass.

## Decisions and Trade-offs

- **TypeScript 7 for `tsc`, TypeScript 6 API for parsing.** TypeScript 7.0 is the current compiler but ships no programmatic API. `@typescript/typescript6` is Microsoft's side-by-side package for API consumers, so typechecks stay fast and the parser stays official.
- **Syntactic analysis without a type checker.** It is deterministic and fits the 29-second API budget. The cost is that relative imports are resolved but package aliases and type-level breakage are not. The rules only fire on patterns that are certain from syntax.
- **Tarball instead of per-file API calls.** One request fetches the whole head tree, and it does not consume the rate limit per file.
- **Async worker for webhooks.** GitHub requires a response within 10 seconds, and Lambda async invoke adds retries without a queue service.
- **Same-origin `/api/*` through CloudFront.** No CORS configuration, and the dashboard and webhook share one URL.
- **SSM Parameter Store instead of Secrets Manager.** Standard SecureString parameters are free, and Secrets Manager charges per secret.
- **Result stored as a JSON string.** It round-trips exactly and is validated by the same Zod schema on read.
