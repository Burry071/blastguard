---
inclusion: always
---

# BlastGuard Architecture Rules

BlastGuard is an open-source, self-hosted, AWS-serverless PR Blast Radius & Cloud Cost Guard. These rules apply to every change in this repository.

## 1. Code Mode First

Every scan runs this fixed pipeline. The deterministic stages always run before Amazon Bedrock, and Bedrock never replaces them.

1. **Fetch**: PR metadata, changed files, and head-commit sources from GitHub.
2. **AST** (`backend/src/ast/`): deterministic TypeScript import/caller analysis. Builds the reverse import graph, computes the blast radius, and emits breaking-change findings.
3. **Cost** (`backend/src/cost/`): deterministic AWS CDK and Terraform cost and security rules over the PR's changed IaC lines, priced from a static, dated price table.
4. **Confidence gate** (section 3).
5. **Bedrock**: executive summary and 1-click fix text, computed from the gated findings only.
6. **Persist** the scan to DynamoDB and respond.

- The same input must produce the same findings in the same order. `ast/` and `cost/` are pure: no network, AWS SDK, clock, or randomness. Sort every output explicitly.
- The verdict is deterministic: `BLOCK` if any CRITICAL finding, `REVIEW` if any HIGH finding, otherwise `PASS`. Bedrock never decides severity, the verdict, or whether a finding exists.
- If Bedrock fails, times out, or returns output that fails Zod validation, return the deterministic summary and rule fixes. A scan never fails because of Bedrock.

## 2. Structured findings only

- Bedrock receives only Zod-validated structured data: PR reference, KPIs, and gated findings (ID, rule ID, severity, file path, line, rule fix, and at most one flagged source line of 300 characters or fewer).
- Never send raw repository contents, whole files, diffs, or tarballs to Bedrock.
- Validate Bedrock output with Zod. Discard any fix whose finding ID was not in the input; Bedrock cannot add findings.

## 3. Confidence gate

Emit a finding only when all of these hold:

- severity is `HIGH` or `CRITICAL`
- it has a repo-relative file path and a 1-based line number
- it has a concrete fix

Every other candidate is dropped before Bedrock and counted in the `Noise Filtered` KPI. LOW and MEDIUM findings never appear in API responses, PR comments, or the UI.

## 4. Workspace boundaries

| Workspace  | Owns                                | Stack                                              |
| ---------- | ----------------------------------- | -------------------------------------------------- |
| `infra/`   | All AWS resources                   | AWS CDK v2, TypeScript                             |
| `backend/` | Lambda handlers, analysis, contracts | Pure TypeScript + Zod. No Express or any HTTP framework |
| `web/`     | Dashboard                           | Vite + React + TypeScript + Tailwind CSS           |

- **infra/** uses Free Tier-friendly services only: HTTP API (API Gateway v2), Lambda on ARM64, DynamoDB `PAY_PER_REQUEST`, and a private S3 bucket behind CloudFront (Origin Access Control). No VPCs, NAT gateways, provisioned capacity, RDS, or always-on compute. Secrets live in SSM Parameter Store `SecureString`, never in code, env files, or logs.
- **backend/** handlers are plain Lambda functions for the API Gateway HTTP API v2 payload. Validate every input at the trust boundary with Zod. Outbound HTTP goes only to `api.github.com`, `codeload.github.com`, and AWS service endpoints.
- **web/** follows `.kiro/steering/ui-system.md` and calls the backend only through relative `/api/*` paths.
- Cross-workspace imports: `web/` may use `import type` from `@blastguard/backend/contracts`. `infra/` references backend handler files by path for bundling only. No other cross-workspace imports.
- No unrequested refactors, features, or dependencies. Change only what the current task requires.

## 5. Done means

- `npm run typecheck` at the repo root passes with 0 errors.
- Tests for the code you touched pass.
