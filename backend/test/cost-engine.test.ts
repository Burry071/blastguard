import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ALL_LINES } from "../src/changed-lines.js";
import { compareFindings } from "../src/compare.js";
import { CandidateFindingSchema, FindingSchema, type CandidateFinding } from "../src/contracts.js";
import { analyzeCost, type ChangedIacFile } from "../src/cost/index.js";
import { isIacPath } from "../src/cost/rules.js";
import { applyGate } from "../src/pipeline/gate.js";
import { lineStarts, lineText } from "../src/text.js";
import { loadScenario, type Scenario } from "./helpers/scenario.js";

const CDK = "infra/lib/platform-stack.ts";
const LEGACY_CDK = "infra/lib/legacy-stack.ts";
const TF = "terraform/main.tf";
const LEGACY_TF = "terraform/legacy.tf";

const scenariosDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "cost", "infra-repo", "scenarios");
const SCENARIOS = readdirSync(scenariosDir)
  .filter((name) => name.endsWith(".diff"))
  .map((name) => name.slice(0, -".diff".length))
  .sort();

/** What the pipeline will pass in: every IaC file of the PR with its head text, base text, and changed lines. */
function toChangedIacFiles(scenario: Scenario): ChangedIacFile[] {
  return scenario.changes
    .filter((change) => isIacPath(change.path) || (change.previousPath !== undefined && isIacPath(change.previousPath)))
    .map((change) => ({
      path: change.path,
      ...(change.previousPath === undefined ? {} : { previousPath: change.previousPath }),
      status: change.status,
      headText: change.status === "removed" ? undefined : scenario.headText.get(change.path),
      baseText: change.status === "added" ? undefined : scenario.baseText.get(change.previousPath ?? change.path),
      changed: change.changed,
    }));
}

function run(name: string) {
  const scenario = loadScenario("cost", "infra-repo", name);
  return { scenario, result: analyzeCost({ changedIacFiles: toChangedIacFiles(scenario) }) };
}

/** `RULE SEVERITY file:line +delta`: the part of a candidate a reviewer reads first. */
const row = (c: CandidateFinding): string =>
  `${c.ruleId} ${c.severity} ${c.file}:${c.line} ${c.monthlyUsdDelta === undefined ? "-" : c.monthlyUsdDelta.toFixed(2)}`;
const rows = (candidates: readonly CandidateFinding[]): string[] => candidates.map(row);

describe("cost engine on real PR diffs: CDK cost rules", () => {
  it("COST_NAT_GATEWAY: 1 NAT gateway to 3 is +$65.70 (HIGH), attributed to the first changed line", () => {
    const { result } = run("cdk-nat-three-azs");
    expect(rows(result.candidates)).toEqual([`COST_NAT_GATEWAY HIGH ${CDK}:15 65.70`]);
    expect(result.estMonthlyDeltaUsd).toBe(65.7);
    const [finding] = result.candidates;
    expect(finding?.title).toBe("Raises cost by $65.70/mo, from $32.85 to $98.55: 3 NAT gateways at $32.85/mo each");
    expect(finding?.evidence).toBe("maxAzs: 3,");
    expect(finding?.fix?.instruction).toContain("Each NAT gateway costs $32.85/mo");
  });

  it("COST_NAT_GATEWAY: a new VPC with no natGateways prop gets one NAT gateway per AZ", () => {
    const { result } = run("cdk-new-vpc-default-nat");
    expect(rows(result.candidates)).toEqual([`COST_NAT_GATEWAY HIGH ${CDK}:52 65.70`]);
    expect(result.candidates[0]?.title).toBe("Adds $65.70/mo: 2 NAT gateways at $32.85/mo each");
    expect(result.estMonthlyDeltaUsd).toBe(65.7);
  });

  it("COST_NAT_GATEWAY: removing NAT gateways lowers the estimate and raises no finding", () => {
    const { result } = run("cdk-vpc-no-nat");
    expect(result.candidates).toEqual([]);
    expect(result.estMonthlyDeltaUsd).toBe(-32.85);
  });

  it("COST_COMPUTE_INSTANCE: t3.small to m5.4xlarge is +$545.46 (CRITICAL)", () => {
    const { result } = run("cdk-instance-resize");
    expect(rows(result.candidates)).toEqual([`COST_COMPUTE_INSTANCE CRITICAL ${CDK}:23 545.46`]);
    expect(result.estMonthlyDeltaUsd).toBe(545.46);
    expect(result.candidates[0]?.title).toContain("1 m5.4xlarge at $560.64/mo each");
  });

  it("COST_DATABASE_INSTANCE: db.t4g.small to Multi-AZ db.m5.xlarge is +$496.40 (CRITICAL)", () => {
    const { result } = run("cdk-database-multiaz");
    expect(rows(result.candidates)).toEqual([`COST_DATABASE_INSTANCE CRITICAL ${CDK}:30 496.40`]);
    expect(result.candidates[0]?.title).toContain("1 db.m5.xlarge Multi-AZ at $519.76/mo each");
    expect(result.estMonthlyDeltaUsd).toBe(496.4);
  });

  it("COST_DYNAMODB_PROVISIONED: on-demand to 1000 RCU and 500 WCU is +$332.15 (CRITICAL)", () => {
    const { result } = run("cdk-dynamodb-provisioned");
    expect(rows(result.candidates)).toEqual([`COST_DYNAMODB_PROVISIONED CRITICAL ${CDK}:36 332.15`]);
    expect(result.candidates[0]?.title).toContain("1000 RCU and 500 WCU provisioned");
  });

  it("COST_LOAD_BALANCER and COST_EKS_CLUSTER: a new ALB is MEDIUM; an EKS cluster counts CDK's 2 default m5.large nodes", () => {
    const { result } = run("cdk-new-alb-and-eks");
    expect(rows(result.candidates)).toEqual([
      `COST_EKS_CLUSTER CRITICAL ${CDK}:55 213.16`,
      `COST_LOAD_BALANCER MEDIUM ${CDK}:53 16.43`,
    ]);
    expect(result.candidates[0]?.title).toBe(
      "Adds $213.16/mo: 1 EKS cluster: $73.00/mo control plane plus 2 m5.large default capacity at $140.16/mo",
    );
    expect(result.estMonthlyDeltaUsd).toBe(229.59);
    // The MEDIUM ALB still counts in the estimate, but the gate drops it.
    expect(applyGate(result.candidates)).toMatchObject({ noiseFiltered: 1, criticalRisks: 1 });
  });

  it("COST_DATABASE_INSTANCE and COST_DYNAMODB_PROVISIONED: Aurora instances and a TableV2 with Capacity.fixed and autoscaled", () => {
    const { result } = run("cdk-aurora-and-tablev2");
    expect(rows(result.candidates)).toEqual([
      `COST_DATABASE_INSTANCE CRITICAL ${CDK}:52 757.74`,
      `COST_DYNAMODB_PROVISIONED HIGH ${CDK}:66 33.22`,
    ]);
    expect(result.candidates[0]?.title).toContain("2 Aurora instances (db.r6g.xlarge)");
    expect(result.estMonthlyDeltaUsd).toBe(790.96);
  });
});

describe("cost engine on real PR diffs: CDK security rules", () => {
  it("reports every SEC rule on newly added lines, with 1-click replacements where one line fixes it", () => {
    const { result, scenario } = run("cdk-security-new-risks");
    expect(rows(result.candidates)).toEqual([
      `SEC_S3_PUBLIC_ACCESS CRITICAL ${CDK}:53 -`,
      `SEC_S3_PUBLIC_ACCESS CRITICAL ${CDK}:57 -`,
      `SEC_OPEN_INGRESS CRITICAL ${CDK}:61 -`,
      `SEC_IAM_WILDCARD CRITICAL ${CDK}:63 -`,
      `SEC_PUBLIC_DATABASE HIGH ${CDK}:73 -`,
      `SEC_UNENCRYPTED_STORAGE HIGH ${CDK}:74 -`,
      `COST_DATABASE_INSTANCE MEDIUM ${CDK}:69 11.68`,
    ]);
    const byLine = new Map(result.candidates.map((c) => [c.line, c]));
    expect(byLine.get(53)?.fix?.replacement).toBe("      publicReadAccess: false,");
    expect(byLine.get(57)?.fix?.replacement).toBe("      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,");
    expect(byLine.get(73)?.fix?.replacement).toBe("      publiclyAccessible: false,");
    // A risk that needs more than one line to fix carries instructions, not a replacement.
    expect(byLine.get(61)?.fix?.replacement).toBeUndefined();
    expect(byLine.get(63)?.fix?.replacement).toBeUndefined();
    expect(byLine.get(74)?.fix?.replacement).toBeUndefined();
    expect(byLine.get(61)?.title).toBe("Ingress from the whole internet to RDP (3389)");
    expect(byLine.get(61)?.evidence).toBe("rdp.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(3389));");
    expect(byLine.get(63)?.title).toBe('IAM statement allows action "*" on resource "*"');
    expect(result.estMonthlyDeltaUsd).toBe(11.68);

    // Every suggestion is the cited line with one edit: the same text apart from the fix.
    for (const c of result.candidates) {
      if (c.fix?.replacement === undefined) continue;
      const text = scenario.headText.get(c.file) ?? "";
      expect(lineText(text, lineStarts(text), c.line)).not.toBe(c.fix.replacement);
    }
  });

  it("reports nothing for the same shapes made safe (443 from anywhere, 3389 from a CIDR, s3:*, Deny, encrypted)", () => {
    const { result } = run("cdk-security-safe-additions");
    // Only the two cheap resources are reported, as MEDIUM cost candidates the gate will drop.
    expect(rows(result.candidates)).toEqual([
      `COST_DATABASE_INSTANCE MEDIUM ${CDK}:72 11.68`,
      `COST_COMPUTE_INSTANCE MEDIUM ${CDK}:80 7.59`,
    ]);
    expect(applyGate(result.candidates).findings).toEqual([]);
    expect(result.estMonthlyDeltaUsd).toBe(19.27);
  });

  it("never guesses: spreads, variables, loops, conditionals, and dynamic types yield no finding and no price", () => {
    const { result } = run("cdk-unresolvable-values");
    expect(result.candidates).toEqual([]);
    expect(result.estMonthlyDeltaUsd).toBe(0);
    // The file's existing resources are priced and unchanged ($0). None of the new unresolvable ones appears.
    expect(result.deltas.every((d) => d.deltaCents === 0)).toBe(true);
    expect(result.deltas.map((d) => d.id).sort()).toEqual(["Network", "Orders", "PublicAlb", "Sessions", "Worker"]);
  });

  it("reports nothing when the PR fixes every risk in a file full of them", () => {
    const { result } = run("cdk-security-fixes");
    expect(result.candidates).toEqual([]);
    expect(result.estMonthlyDeltaUsd).toBe(0);
  });
});

describe("cost engine on real PR diffs: a PR that touches a file full of old risks", () => {
  it("the legacy CDK stack really holds all five SEC rules (so the negatives below are not vacuous)", () => {
    const legacy = loadScenario("cost", "infra-repo", "cdk-legacy-comment-only");
    const result = analyzeCost({
      changedIacFiles: [{ path: LEGACY_CDK, status: "added", headText: legacy.headText.get(LEGACY_CDK), baseText: undefined, changed: ALL_LINES }],
    });
    expect(new Set(result.candidates.map((c) => c.ruleId))).toEqual(
      new Set(["SEC_S3_PUBLIC_ACCESS", "SEC_OPEN_INGRESS", "SEC_IAM_WILDCARD", "SEC_PUBLIC_DATABASE", "SEC_UNENCRYPTED_STORAGE", "COST_NAT_GATEWAY", "COST_DATABASE_INSTANCE"]),
    );
  });

  it("the legacy Terraform really holds all five SEC rules", () => {
    const legacy = loadScenario("cost", "infra-repo", "tf-legacy-comment-only");
    const result = analyzeCost({
      changedIacFiles: [{ path: LEGACY_TF, status: "added", headText: legacy.headText.get(LEGACY_TF), baseText: undefined, changed: ALL_LINES }],
    });
    expect(new Set(result.candidates.map((c) => c.ruleId))).toEqual(
      new Set(["SEC_S3_PUBLIC_ACCESS", "SEC_OPEN_INGRESS", "SEC_IAM_WILDCARD", "SEC_PUBLIC_DATABASE", "SEC_UNENCRYPTED_STORAGE", "COST_NAT_GATEWAY", "COST_DATABASE_INSTANCE"]),
    );
  });

  it.each(["cdk-legacy-comment-only", "cdk-legacy-touch-resources", "tf-legacy-comment-only", "tf-legacy-touch-resources"])(
    "%s: old risks outside the changed lines are not reported and cost does not move",
    (name) => {
      const { result } = run(name);
      expect(result.candidates).toEqual([]);
      expect(result.estMonthlyDeltaUsd).toBe(0);
    },
  );

  it("an edit inside a risky resource is not blamed for a risky property it did not touch", () => {
    // cdk-legacy-touch-resources edits lines 17 and 30, inside the bucket and the database, not lines 16, 33, or 34.
    const { scenario, result } = run("cdk-legacy-touch-resources");
    const change = scenario.changes.find((c) => c.path === LEGACY_CDK);
    expect(change?.changed.kind === "lines" && [...change.changed.added].sort((a, b) => a - b)).toEqual([17, 30]);
    expect(result.candidates).toEqual([]);
  });

  it("a downsize beside old risks lowers the estimate and reports nothing", () => {
    expect(run("cdk-legacy-downsize").result).toMatchObject({ candidates: [], estMonthlyDeltaUsd: -519.76 });
    expect(run("tf-legacy-downsize").result).toMatchObject({ candidates: [], estMonthlyDeltaUsd: -1016.16 });
  });
});

describe("cost engine on real PR diffs: whole-file changes", () => {
  it("a new CDK file: every line counts as changed", () => {
    const { result } = run("cdk-new-file");
    expect(rows(result.candidates)).toEqual([
      "SEC_S3_PUBLIC_ACCESS CRITICAL infra/lib/edge-stack.ts:13 -",
      "COST_NAT_GATEWAY HIGH infra/lib/edge-stack.ts:10 65.70",
    ]);
    expect(result.estMonthlyDeltaUsd).toBe(65.7);
  });

  it("a deleted file only lowers the estimate", () => {
    expect(run("cdk-delete-file").result).toMatchObject({ candidates: [], estMonthlyDeltaUsd: -1138.07 });
    expect(run("tf-delete-file").result).toMatchObject({ candidates: [], estMonthlyDeltaUsd: -1138.07 });
  });

  it("a pure rename changes no line, so it reports nothing and costs nothing", () => {
    for (const name of ["cdk-rename-file", "tf-rename-file"]) {
      const { scenario, result } = run(name);
      expect(scenario.changes[0]).toMatchObject({ status: "renamed" });
      expect(result.candidates).toEqual([]);
      expect(result.estMonthlyDeltaUsd).toBe(0);
      expect(result.deltas.length).toBeGreaterThan(0); // the resources were priced and matched across the rename
    }
  });
});

describe("cost engine on real PR diffs: Terraform", () => {
  it("COST_NAT_GATEWAY: adding count = 3 is +$65.70 (HIGH)", () => {
    const { result } = run("tf-nat-count");
    expect(rows(result.candidates)).toEqual([`COST_NAT_GATEWAY HIGH ${TF}:33 65.70`]);
    expect(result.candidates[0]?.title).toBe("Raises cost by $65.70/mo, from $32.85 to $98.55: 3 NAT gateways at $32.85/mo each");
    expect(result.estMonthlyDeltaUsd).toBe(65.7);
  });

  it("prices every Terraform cost kind: instance, database, DynamoDB, EKS, Aurora, and a network load balancer", () => {
    const { result } = run("tf-new-expensive-resources");
    expect(rows(result.candidates)).toEqual([
      `COST_COMPUTE_INSTANCE CRITICAL ${TF}:113 560.64`,
      `COST_DATABASE_INSTANCE CRITICAL ${TF}:119 1401.60`,
      `COST_DYNAMODB_PROVISIONED CRITICAL ${TF}:128 132.86`,
      `COST_DATABASE_INSTANCE CRITICAL ${TF}:150 189.80`,
      `COST_EKS_CLUSTER HIGH ${TF}:141 73.00`,
      `COST_LOAD_BALANCER MEDIUM ${TF}:106 16.43`,
    ]);
    expect(result.estMonthlyDeltaUsd).toBe(2374.33);
    expect(result.candidates.find((c) => c.line === 119)?.title).toContain("1 db.r5.2xlarge Multi-AZ at $1,401.60/mo each");
    expect(result.candidates.find((c) => c.line === 150)?.title).toContain("1 db.r6g.large at $189.80/mo each");
  });

  it("reports every SEC rule on newly added lines", () => {
    const { result } = run("tf-security-new-risks");
    expect(rows(result.candidates)).toEqual([
      `SEC_S3_PUBLIC_ACCESS CRITICAL ${TF}:108 -`,
      `SEC_S3_PUBLIC_ACCESS CRITICAL ${TF}:113 -`,
      `SEC_OPEN_INGRESS CRITICAL ${TF}:123 -`,
      `SEC_OPEN_INGRESS CRITICAL ${TF}:131 -`,
      `SEC_IAM_WILDCARD CRITICAL ${TF}:145 -`,
      `SEC_IAM_WILDCARD CRITICAL ${TF}:155 -`,
      `SEC_PUBLIC_DATABASE HIGH ${TF}:167 -`,
      `SEC_UNENCRYPTED_STORAGE HIGH ${TF}:168 -`,
      `SEC_UNENCRYPTED_STORAGE HIGH ${TF}:174 -`,
      `COST_DATABASE_INSTANCE MEDIUM ${TF}:162 11.68`,
    ]);
    const byLine = new Map(result.candidates.map((c) => [c.line, c]));
    expect(byLine.get(108)?.fix?.replacement).toBe('  acl    = "private"');
    expect(byLine.get(113)?.fix?.replacement).toBe("  block_public_acls       = true");
    expect(byLine.get(167)?.fix?.replacement).toBe("  publicly_accessible = false");
    expect(byLine.get(123)?.title).toBe("Ingress from the whole internet to RDP (3389)"); // port range 3380-3400
    expect(byLine.get(131)?.title).toBe("Ingress from the whole internet to all traffic"); // IPv6 ::/0, protocol -1
    expect(byLine.get(145)?.evidence).toBe("{");
    expect(byLine.get(155)?.evidence).toBe("statement {");
    expect(byLine.get(174)?.evidence).toBe("encrypted         = false");
    expect(result.estMonthlyDeltaUsd).toBe(11.68);
  });

  it("reports nothing for the same shapes made safe", () => {
    const { result } = run("tf-security-safe-additions");
    expect(result.candidates.every((c) => c.severity === "MEDIUM" && c.category === "cost")).toBe(true);
    expect(applyGate(result.candidates)).toMatchObject({ findings: [], noiseFiltered: 2 });
    expect(result.estMonthlyDeltaUsd).toBe(19.27);
  });

  it("never guesses: variables, for_each, dynamic blocks, and expressions are skipped, literals beside them still count", () => {
    const { result } = run("tf-unresolvable-values");
    // Only the database whose class and engine are literal is priced; its unknown publicly_accessible is not a finding.
    expect(result.candidates.map((c) => [c.ruleId, c.severity])).toEqual([["COST_DATABASE_INSTANCE", "MEDIUM"]]);
    expect(result.deltas.filter((d) => d.deltaCents !== 0).map((d) => [d.kind, d.id, d.deltaCents])).toEqual([["aws_db_instance", "tunable", 1168]]);
    // None of the unresolvable resources (from_var, from_each, configured, dynamic) was priced at all.
    expect(result.deltas.map((d) => d.id)).not.toEqual(expect.arrayContaining(["from_var"]));
    expect(result.deltas.map((d) => d.id).sort()).toEqual(["main", "orders", "sessions", "tunable", "web", "worker"]);
    expect(result.estMonthlyDeltaUsd).toBe(11.68);
  });

  it("reports nothing when the PR fixes every risk in the legacy file", () => {
    const { result } = run("tf-security-fixes");
    expect(result.candidates).toEqual([]);
    expect(result.estMonthlyDeltaUsd).toBe(0);
  });

  it("a new file: every line counts as changed", () => {
    const { result } = run("tf-new-file");
    expect(rows(result.candidates)).toEqual([
      "SEC_S3_PUBLIC_ACCESS CRITICAL terraform/edge.tf:9 -",
      "COST_NAT_GATEWAY HIGH terraform/edge.tf:1 65.70",
    ]);
    expect(result.estMonthlyDeltaUsd).toBe(65.7);
  });
});

describe("resource names on findings", () => {
  it("names a CDK construct with its ID, and a Terraform resource by its address", () => {
    expect(run("cdk-nat-three-azs").result.candidates.map((c) => c.resource)).toEqual(['ec2.Vpc "Network"']);
    expect(run("tf-nat-count").result.candidates.map((c) => c.resource)).toEqual(["aws_nat_gateway.main"]);
    const tf = run("tf-new-expensive-resources").result.candidates.map((c) => c.resource);
    expect(tf).toEqual(["aws_instance.batch", "aws_db_instance.warehouse", "aws_dynamodb_table.events", "aws_rds_cluster_instance.analytics", "aws_eks_cluster.apps", "aws_lb.internal"]);
  });

  it("names the resource of every security finding that sits in one, and none for a CDK method call", () => {
    const tf = run("tf-security-new-risks").result.candidates.filter((c) => c.category === "security");
    expect(tf.map((c) => [c.ruleId, c.resource])).toEqual([
      ["SEC_S3_PUBLIC_ACCESS", "aws_s3_bucket.uploads"],
      ["SEC_S3_PUBLIC_ACCESS", "aws_s3_bucket_public_access_block.uploads"],
      ["SEC_OPEN_INGRESS", "aws_security_group.rdp"],
      ["SEC_OPEN_INGRESS", "aws_security_group_rule.all_in"],
      ["SEC_IAM_WILDCARD", "aws_iam_policy.god"],
      ["SEC_IAM_WILDCARD", "data.aws_iam_policy_document.wide"],
      ["SEC_PUBLIC_DATABASE", "aws_db_instance.scratch"],
      ["SEC_UNENCRYPTED_STORAGE", "aws_db_instance.scratch"],
      ["SEC_UNENCRYPTED_STORAGE", "aws_ebs_volume.scratch"],
    ]);
    const cdk = run("cdk-security-new-risks").result.candidates.filter((c) => c.category === "security");
    // rdp.addIngressRule(...) is a method call on a variable: the security group it belongs to is not known.
    expect(cdk.map((c) => [c.ruleId, c.resource])).toEqual([
      ["SEC_S3_PUBLIC_ACCESS", 's3.Bucket "Uploads"'],
      ["SEC_S3_PUBLIC_ACCESS", 's3.Bucket "Exports"'],
      ["SEC_OPEN_INGRESS", undefined],
      ["SEC_IAM_WILDCARD", "iam.PolicyStatement"],
      ["SEC_PUBLIC_DATABASE", 'rds.DatabaseInstance "Scratch"'],
      ["SEC_UNENCRYPTED_STORAGE", 'rds.DatabaseInstance "Scratch"'],
    ]);
  });

  it("names the resource of every cost finding, in every scenario", () => {
    for (const name of SCENARIOS) {
      for (const c of run(name).result.candidates.filter((x) => x.category === "cost")) expect(c.resource, `${name} ${c.ruleId}`).toMatch(/^(aws_|data\.|[a-z0-9]+\.[A-Z])/);
    }
  });
});

describe("every cost scenario", () => {
  it("covers every rule with at least one positive scenario in each language", () => {
    const cdk = new Set<string>();
    const tf = new Set<string>();
    for (const name of SCENARIOS) {
      const target = name.startsWith("cdk-") ? cdk : tf;
      for (const c of run(name).result.candidates) target.add(c.ruleId);
    }
    const all = [
      "COST_COMPUTE_INSTANCE", "COST_DATABASE_INSTANCE", "COST_DYNAMODB_PROVISIONED", "COST_EKS_CLUSTER", "COST_LOAD_BALANCER", "COST_NAT_GATEWAY",
      "SEC_IAM_WILDCARD", "SEC_OPEN_INGRESS", "SEC_PUBLIC_DATABASE", "SEC_S3_PUBLIC_ACCESS", "SEC_UNENCRYPTED_STORAGE",
    ];
    expect([...cdk].sort()).toEqual(all);
    expect([...tf].sort()).toEqual(all);
  });

  it.each(SCENARIOS)("%s: findings are valid, unique, sorted, point at real lines, and quote them", (name) => {
    const { scenario, result } = run(name);
    const ids = new Set<string>();
    for (const c of result.candidates) {
      expect(CandidateFindingSchema.safeParse(c).success).toBe(true);
      expect(ids.has(c.id)).toBe(false);
      ids.add(c.id);
      expect(c.category).toBe(c.ruleId.startsWith("SEC_") ? "security" : "cost");
      expect(c.fix?.source).toBe("rule");
      expect(c.fix?.instruction.length).toBeGreaterThan(0);
      expect(c.category === "cost" ? c.monthlyUsdDelta !== undefined && c.monthlyUsdDelta > 0 : c.monthlyUsdDelta === undefined).toBe(true);

      const text = scenario.headText.get(c.file);
      expect(text, `${c.file} must exist at head`).toBeDefined();
      const cited = lineText(text ?? "", lineStarts(text ?? ""), c.line);
      expect(cited?.trim().startsWith(c.evidence ?? "\0"), `${c.ruleId} at ${c.file}:${c.line}`).toBe(true);

      // The finding sits on a line the PR changed (or, for a rename or move, in the changed file).
      const change = scenario.changes.find((x) => x.path === c.file);
      expect(change?.changed.kind === "all" || (change?.changed.kind === "lines" && change.changed.added.size + change.changed.deletedAfter.size > 0)).toBe(true);
    }
    for (let i = 1; i < result.candidates.length; i++) {
      expect(compareFindings(result.candidates[i - 1]!, result.candidates[i]!)).toBeLessThan(0);
    }
    for (const f of applyGate(result.candidates).findings) expect(FindingSchema.safeParse(f).success).toBe(true);
    expect(Number.isFinite(result.estMonthlyDeltaUsd)).toBe(true);
  });
});

describe("Property 1: determinism", () => {
  /** One changed file per path, taken from the first scenario that touches it, so the set is one coherent PR. */
  const files: ChangedIacFile[] = (() => {
    const byPath = new Map<string, ChangedIacFile>();
    for (const name of SCENARIOS) {
      for (const file of toChangedIacFiles(loadScenario("cost", "infra-repo", name))) {
        if (!byPath.has(file.path)) byPath.set(file.path, file);
      }
    }
    return [...byPath.values()];
  })();

  it("starts from several files across both languages", () => {
    expect(files.length).toBeGreaterThanOrEqual(6);
    expect(new Set(files.map((f) => f.path.slice(f.path.lastIndexOf("."))))).toEqual(new Set([".ts", ".tf"]));
  });

  it("returns deep-equal output for any order of the changed files", () => {
    const baseline = analyzeCost({ changedIacFiles: files });
    expect(baseline.candidates.length).toBeGreaterThan(0);
    fc.assert(
      fc.property(fc.shuffledSubarray(files, { minLength: files.length, maxLength: files.length }), (shuffled) => {
        const result = analyzeCost({ changedIacFiles: shuffled });
        expect(result).toEqual(baseline);
        expect(JSON.stringify(result)).toBe(JSON.stringify(baseline));
      }),
      { numRuns: 60 },
    );
  });

  it("returns the same output when run twice", () => {
    expect(JSON.stringify(analyzeCost({ changedIacFiles: files }))).toBe(JSON.stringify(analyzeCost({ changedIacFiles: files })));
  });

  it("ignores files that are not CDK or Terraform", () => {
    const readme: ChangedIacFile = { path: "README.md", status: "modified", headText: "# resource", baseText: "", changed: ALL_LINES };
    expect(analyzeCost({ changedIacFiles: [readme, ...files] })).toEqual(analyzeCost({ changedIacFiles: files }));
  });
});
