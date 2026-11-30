# Requirements Document

## Introduction

BlastGuard is an open-source, self-hosted, AWS-serverless PR Blast Radius & Cloud Cost Guard. For a GitHub pull request it reports which TypeScript code the change can break, which AWS cost and security risks its infrastructure-as-code introduces, and an executive verdict with 1-click fixes.

The MVP has 4 deliverables:

1. `POST /api/analyze-pr`: analyze a public GitHub PR URL (AST blast radius, AWS cost rules, Bedrock verdict, DynamoDB save).
2. `POST /api/webhook`: a GitHub PR comment bot behind HMAC signature verification.
3. `GET /api/history`: the last 20 scans.
4. `web/`: the dashboard defined by `.kiro/steering/ui-system.md`.

All deliverables follow `.kiro/steering/architecture.md`. The constraints C1–C6 below apply to every requirement.

## Glossary

- **Scan**: one analysis of one PR at one head commit SHA.
- **Finding**: a structured result from a deterministic rule: rule ID, severity, file path, line, fix.
- **Confidence gate**: the filter that keeps only HIGH or CRITICAL findings with a file path, line number, and fix.
- **Blast radius**: the PR's changed TypeScript files plus every file that imports them, directly or transitively, up to depth 3.
- **Verdict**: `BLOCK` (any CRITICAL), `REVIEW` (any HIGH), or `PASS` (no gated findings), computed deterministically.
- **Noise Filtered**: the number of candidate findings dropped by the confidence gate.
- **Public scan**: a scan of a repository whose GitHub visibility is public.

## Constraints

- **C1 Code Mode First**: AST analysis (`backend/src/ast/`) and cost rules (`backend/src/cost/`) run before Amazon Bedrock. Bedrock never decides severity, verdict, or which findings exist.
- **C2 Structured input only**: Bedrock receives the PR reference, KPIs, and gated findings. It never receives raw repository contents, whole files, diffs, or tarballs.
- **C3 Confidence gate**: only HIGH or CRITICAL findings with a file path, line number, and fix are emitted anywhere.
- **C4 Determinism**: the same PR head commit produces identical findings, ordering, and KPIs. Only `scanId`, `createdAt`, and Bedrock-written text may differ.
- **C5 Free Tier infrastructure**: HTTP API Gateway, Lambda on ARM64, DynamoDB `PAY_PER_REQUEST`, S3 + CloudFront. No always-on resources. Secrets in SSM Parameter Store `SecureString`.
- **C6 Security**: Zod validation at every trust boundary; outbound HTTP only to GitHub and AWS endpoints; no secrets in code or logs; API throttling enabled.

## Requirements

### Requirement 1: Analyze a public PR (`POST /api/analyze-pr`)

**User Story:** As an engineer reviewing a pull request, I want to submit a public GitHub PR URL and get its blast radius, AWS cost and security risks, and a verdict, so that I know what could break and what it will cost before I merge.

#### Acceptance Criteria

1. WHEN a client sends `POST /api/analyze-pr` with the JSON body `{ "prUrl": string }`, THE backend SHALL validate the body with Zod and accept only URLs of the form `https://github.com/{owner}/{repo}/pull/{number}`, ignoring a trailing `/files` or `/commits` segment, query string, or fragment.
2. IF the body is invalid or the URL is not a GitHub PR URL, THEN THE backend SHALL respond `400` with `{ "error": { "code": string, "message": string } }` and make no outbound calls.
3. IF the PR does not exist or its repository is not public, THEN THE backend SHALL respond `404` with error code `PR_NOT_FOUND` and SHALL NOT analyze or store anything.
4. WHEN the PR is valid, THE backend SHALL parse the head commit's TypeScript sources and compute the blast radius from the reverse import graph.
5. WHEN the PR is valid, THE backend SHALL emit AST findings for breaking changes: imports of names the changed module no longer exports, imports of modules the PR deletes, and calls whose argument count no longer matches the changed function.
6. WHEN the PR changes AWS CDK TypeScript or Terraform files, THE backend SHALL evaluate the cost and security rules and attribute findings only to lines the PR adds or modifies.
7. THE backend SHALL estimate the monthly USD delta of each changed CDK or Terraform resource (head configuration minus base configuration) from a static, dated price table and report the sum as `Est. AWS Delta`.
8. THE backend SHALL apply the confidence gate before calling Bedrock and report the number of dropped candidates as `Noise Filtered`.
9. WHEN gated findings are ready, THE backend SHALL send them to Amazon Bedrock and include the returned executive summary and per-finding fixes in the result.
10. IF Bedrock fails, times out, or returns output that fails Zod validation, THEN THE backend SHALL return the deterministic summary and rule fixes with `verdict.source` set to `"deterministic"`.
11. WHEN the analysis completes, THE backend SHALL save the scan to DynamoDB and respond `200` with the scan result: `scanId`, `createdAt`, PR reference, the 4 KPIs, blast radius, gated findings, and verdict.
12. WHEN a scan already exists for the same PR head commit SHA, THE backend SHALL return the stored scan without re-running analysis or calling Bedrock.
13. IF the repository exceeds the analysis limits (archive size, file count, or total source bytes), THEN THE backend SHALL analyze the changed files first and the remaining files in archive order up to the limits, and mark the result `limits.truncated = true` with the reason.

### Requirement 2: GitHub PR comment bot (`POST /api/webhook`)

**User Story:** As a repository owner, I want BlastGuard to comment on my pull requests automatically, so that every PR shows its blast radius, AWS cost delta, and fixes without anyone running a scan by hand.

#### Acceptance Criteria

1. WHEN GitHub sends `POST /api/webhook`, THE backend SHALL verify the `X-Hub-Signature-256` header as HMAC-SHA256 of the raw request body with the webhook secret from SSM Parameter Store, using a constant-time comparison.
2. IF the signature is missing or invalid, THEN THE backend SHALL respond `401` and perform no further processing.
3. WHEN the event is `ping`, THE backend SHALL respond `200`.
4. WHEN the event is `pull_request` with action `opened`, `synchronize`, `reopened`, or `ready_for_review` on a non-draft PR, THE backend SHALL start the analysis asynchronously and respond `202` within GitHub's 10-second delivery timeout.
5. WHEN the event or action is anything else, THE backend SHALL respond `200` with `{ "status": "ignored" }` and start no analysis.
6. WHEN the asynchronous analysis completes, THE bot SHALL create or update exactly one BlastGuard comment on the PR, identified by a hidden marker, containing the verdict, the 4 KPIs, the gated findings with `file:line`, severity, and fix, and the executive summary.
7. WHERE a gated finding lies on a line inside the PR diff and has a replacement for that line, THE bot SHALL post it as a GitHub suggestion in a PR review comment so it can be applied in one click.
8. THE backend SHALL save webhook scans to DynamoDB with `source = "webhook"`, reusing the head-SHA cache from Requirement 1.12.
9. IF the repository is private, THEN THE bot SHALL still comment on the PR, and THE scan SHALL NOT appear in `GET /api/history`.

### Requirement 3: Scan history (`GET /api/history`)

**User Story:** As a dashboard user, I want to see the most recent scans, so that I can reopen a result without scanning the PR again.

#### Acceptance Criteria

1. WHEN a client sends `GET /api/history`, THE backend SHALL return up to the 20 most recent public scans, newest first, as `{ "scans": ScanResult[] }`.
2. THE backend SHALL read history with a single DynamoDB `Query` on an index ordered by creation time and SHALL NOT use a table `Scan`.
3. WHEN no scans exist, THE backend SHALL respond `200` with `{ "scans": [] }`.
4. THE backend SHALL set `Cache-Control: no-store` on history responses.

### Requirement 4: Dashboard (`web/`)

**User Story:** As an engineer, I want a fast, dense dashboard to scan a PR and read its risks, so that I can decide in seconds whether it is safe to merge.

#### Acceptance Criteria

1. THE dashboard SHALL be served from a private S3 bucket through CloudFront and SHALL call the backend only through relative `/api/*` paths on the same origin.
2. THE dashboard SHALL follow `.kiro/steering/ui-system.md`: tokens, typography, double-bezel cards, hard bans, and layout order (top bar, command bar with 2 sample PR chips, 4-card KPI strip, underline tabs).
3. WHEN the user submits a PR URL with Enter or the `Scan` button, THE dashboard SHALL call `POST /api/analyze-pr`, disable `Scan` while the request is in flight, and show that a scan is running.
4. WHEN the user clicks a sample PR chip, THE dashboard SHALL fill the input with that chip's PR URL and start a scan.
5. WHEN a scan succeeds, THE dashboard SHALL show the 4 KPIs (`Blast Radius`, `Est. AWS Delta`, `Critical Risks`, `Noise Filtered`), the verdict, and the executive summary.
6. WHEN the `Blast Radius` tab is active, THE dashboard SHALL list changed files, impacted files with their import depth, and AST findings with `file:line`, severity, and fix.
7. WHEN the `AWS Cost & Security` tab is active, THE dashboard SHALL list cost and security findings with `file:line`, severity, monthly USD delta, and fix, each with a one-click `Copy fix` action.
8. WHEN the `Recent Scans` tab is opened, THE dashboard SHALL load `GET /api/history`, and WHEN the user selects a scan, THE dashboard SHALL display that scan's result.
9. IF an API call fails, THEN THE dashboard SHALL show the error code and message inline and keep the previously displayed result.
10. THE dashboard SHALL render without horizontal scrolling at 390px and 1440px viewport widths, and every control SHALL be keyboard operable with a visible focus ring.
