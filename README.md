# BlastGuard

**Serverless Pull Request Analyzer for TypeScript Blast Radius & AWS Cloud Cost Regressions**

[![Live App](https://img.shields.io/badge/Live_Demo-blastguard--pied.vercel.app-10b981?style=flat-square)](https://blastguard-pied.vercel.app)

[![Tests](https://img.shields.io/badge/Tests-851_Passing-2563eb?style=flat-square)](#testing--verification)

[![AWS CDK](https://img.shields.io/badge/Infrastructure-AWS_CDK-f59e0b?style=flat-square)](#architecture)

[![License: MIT](https://img.shields.io/badge/License-MIT-neutral?style=flat-square)](LICENSE)

BlastGuard inspects public GitHub pull requests before merge to catch two regressions that slip past standard CI linters:

1. **Hidden TypeScript Dependency Blast Radius:** Parses the TypeScript AST, following relative imports up to 3 levels deep (listing up to 200 impacted files) to flag wide structural regressions (`AST_WIDE_BLAST_RADIUS`).

2. **AWS Infrastructure Cost & Security Spikes:** Evaluates Terraform and AWS CDK diffs against `us-east-1` on-demand pricing rules to calculate monthly cost deltas (`EST. AWS DELTA`) and surface IAM/security issues with one-click remediation snippets.

**Live Dashboard:** [https://blastguard-pied.vercel.app](https://blastguard-pied.vercel.app)

---

## Architecture

```text
Browser ──► Vercel Edge (/api/* rewrite + security headers)
                  │
                  ▼
         AWS API Gateway ($default)
           ├── POST /api/analyze-pr ──► AnalyzePr Lambda (1769 MB design; 512 MB on this account)
           │                              ├── GitHub Diff Fetch (SSRF-guarded)
           │                              ├── TypeScript AST Blast-Radius Engine (<=3 levels, <=200 files)
           │                              ├── AWS Pricing & IAM Rule Engine
           │                              └── Amazon Bedrock (Nova 2 Lite) when enabled, deterministic fallback otherwise
           ├── GET  /api/history    ──► History Lambda ──► DynamoDB (gsi1)
           └── POST /api/webhook    ──► Webhook Lambda (HMAC-SHA256) ──► PR Comment Worker
                    ▲
GitHub Webhooks ────┘ (direct to API Gateway so raw request bytes remain intact for HMAC verification)
```

## Key Engineering & Security Properties

- **Resilient Summarization:** Uses Amazon Bedrock (`us.amazon.nova-2-lite-v1:0`) when enabled, and falls back to a
  deterministic rule-based summary otherwise. Bedrock only receives structured findings, never file contents or diffs.
- **Commit-SHA Caching:** Scan results are stored in Amazon DynamoDB keyed by pull request and head commit SHA (plus
  the ruleset version), so a repeat scan of the same commit returns the cached analysis immediately. Recent public
  scans are indexed on `gsi1`.
- **Least-Privilege IAM & Secret Hygiene:** Each Lambda runs with its own IAM role that allows only what its route
  needs, on exact ARNs: the DynamoDB table (or, for history, only the `gsi1` index) and only the SSM parameters it
  reads. The two secrets are `SecureString` parameters (`/blastguard/github-token`, `/blastguard/webhook-secret`) and
  never appear in the template or in environment variables.
- **Input & Webhook Hardening:** Only `https://github.com/{owner}/{repo}/pull/{number}` URLs are accepted, so other
  hosts, the `169.254.169.254` metadata address, and malformed PR URLs are rejected with `400` before any outbound
  call (under 5 ms of function time in the live test). Webhook payloads must carry a valid HMAC-SHA256 signature, or
  they are rejected with `401 INVALID_SIGNATURE`.

## Prerequisites & Setup

### Prerequisites

- Node.js 22.12 or later, and npm
- AWS CLI v2 configured for `us-east-1`
- AWS CDK bootstrapped in the target account, once:

  ```bash
  npm install
  npm run cdk -w infra -- bootstrap aws://<ACCOUNT_ID>/us-east-1
  ```

- Amazon Bedrock model access to Amazon Nova 2 Lite, for AI-written summaries. Without it, scans still succeed with
  the deterministic summary.

### 1. GitHub Personal Access Token Scopes

Create a GitHub Personal Access Token used by BlastGuard to read pull requests and post automated review comments:

- **Fine-grained token:** repository permissions **Pull requests: Read and write** and **Contents: Read**
  (**Metadata: Read** is added automatically). If GitHub answers `403` when the bot posts its summary comment, also
  grant **Issues: Read and write**.
- **Classic token:** `public_repo` (or `repo` if commenting on private repositories).

### 2. Create AWS SSM Parameters (SecureString)

Store your GitHub token and webhook secret in AWS Systems Manager Parameter Store (`us-east-1`) before deploying.
Generate the webhook secret with, for example, `openssl rand -hex 32`, and keep it for the webhook setup below.
Reading each value at a prompt keeps it out of your shell history:

```bash
read -rsp "GitHub token: " TOKEN && echo
aws ssm put-parameter \
  --region us-east-1 \
  --name "/blastguard/github-token" \
  --type "SecureString" \
  --value "$TOKEN"

read -rsp "Webhook secret: " SECRET && echo
aws ssm put-parameter \
  --region us-east-1 \
  --name "/blastguard/webhook-secret" \
  --type "SecureString" \
  --value "$SECRET"

unset TOKEN SECRET
```

## Local Development & Deployment

### Install, Typecheck & Test

```bash
npm install
npm run typecheck
npm test
```

### Deploy AWS Serverless Backend (CDK)

Standard deployment (full Lambda memory and CloudFront distribution). The stack uploads the built dashboard, so build
it first:

```bash
npm run build -w web
npm run cdk -w infra -- deploy
```

New-account deployment (bypassing the CloudFront verification hold and capping Lambda memory at 512 MB):

```bash
npm run cdk -w infra -- deploy -c skipCloudFront=true -c maxMemoryMb=512
```

The deploy prints `ApiUrl`, `WebhookUrl`, and `TableName`, plus `DashboardUrl` when CloudFront is deployed. Other
settings, passed the same way as `-c key=value`: `bedrockModelId`, `githubTokenParam`, `webhookSecretParam`, and
`allowedOwners` (a comma-separated list of GitHub owners whose pull requests may be scanned).

### Build & Deploy Frontend (Vercel)

Without CloudFront, the dashboard is hosted on Vercel. `web/vercel.json` rewrites `/api/*` to the API; set its
`destination` to your own `ApiUrl`. Build locally from a full checkout and upload the output:

```bash
cd web
npx vercel build --prod
npx vercel deploy --prebuilt --prod
```

A remote build (`npx vercel --prod` from `web/`) fails: Vercel then uploads only `web/`, and the dashboard imports its
types from the workspace's backend package, which is not published to npm. On Windows, `vercel build` also needs
permission to create symlinks (Developer Mode, or run it in WSL). The live dashboard was deployed as a prebuilt
static build.

## GitHub Webhook Configuration

To receive automated BlastGuard review comments on pull requests, add a webhook in your GitHub repository
(Settings → Webhooks → Add webhook) pointing directly to the API Gateway endpoint. Do not route webhooks through
Vercel, so raw payload bytes stay intact for HMAC-SHA256 verification:

- **Payload URL:** the `WebhookUrl` stack output. For the live deployment, that is
  [https://oryrtwydl4.execute-api.us-east-1.amazonaws.com/api/webhook](https://oryrtwydl4.execute-api.us-east-1.amazonaws.com/api/webhook).
- **Content type:** `application/json`
- **Secret:** the exact value stored in `/blastguard/webhook-secret`
- **Events:** select **Pull requests** only

GitHub sends a `ping` first, which BlastGuard answers with `200`. After that, the bot scans a pull request when it is
opened, reopened, marked ready for review, or receives new commits, and skips drafts and closed pull requests.

## Kiro IDE Spec-Driven Development

This repository includes the full `.kiro/` engineering artifacts used to build and verify BlastGuard:

- **`.kiro/specs/`:** requirements, technical design, and task breakdown driving the 3-package TypeScript monorepo
  (`infra/`, `backend/`, `web/`).
- **`.kiro/steering/architecture.md`:** the fixed scan pipeline, with deterministic AST and cost stages before
  Bedrock, structured findings only for the model, the confidence gate, the deterministic fallback, and Free
  Tier-friendly serverless services only.
- **`.kiro/steering/ui-system.md`:** dark-mode design tokens, tabular metrics, keyboard focus rules, and layouts
  verified at 390px and 1440px.
- **`.kiro/hooks/verify-quality.json`:** runs the typecheck after every TypeScript save, and blocks writes to `.env`
  files so secrets stay in SSM Parameter Store.

## Testing & Verification

- **851 passing tests:** 756 backend tests covering TypeScript AST parsing, AWS pricing and security rules, PR URL
  validation (the SSRF guard), HMAC verification, and the Bedrock fallback; and 95 CDK infrastructure assertion
  tests covering least-privilege IAM, the free-tier guard, and the no-CloudFront and memory-cap settings.
- **Live production smoke test** against real public TypeScript (`honojs/hono#5674`) and Terraform
  (`DevadarshiniK/DevOps-Assignment#1`) pull requests, through both API Gateway and the Vercel proxy.

## License

Released under the [MIT License](LICENSE).
