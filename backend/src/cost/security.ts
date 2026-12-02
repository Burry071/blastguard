/**
 * The five SEC_* rules. Each detector reads literals only: a value that is a variable, a reference, or
 * anything else the extractors report as `unknown` is never treated as risky. A hit names the lines
 * whose change creates the risk, so a PR is only blamed for lines it added or modified.
 *
 * Open ingress also covers IPv6 (`::/0`, `Peer.anyIpv6()`), which exposes a port exactly as `0.0.0.0/0` does.
 */
import { compareStrings } from "../compare.js";
import {
  asBoolean,
  asNumber,
  asString,
  knownStrings,
  memberName,
  objectOf,
  read,
  resourceLabel,
  walkObject,
  type IacCall,
  type IacField,
  type IacObject,
  type IacResource,
  type IacValue,
} from "./values.js";

export const SEC_RULES = {
  s3PublicAccess: "SEC_S3_PUBLIC_ACCESS",
  openIngress: "SEC_OPEN_INGRESS",
  iamWildcard: "SEC_IAM_WILDCARD",
  publicDatabase: "SEC_PUBLIC_DATABASE",
  unencryptedStorage: "SEC_UNENCRYPTED_STORAGE",
} as const;

export type SecRuleId = (typeof SEC_RULES)[keyof typeof SEC_RULES];

/** A one-line edit that removes the risk, offered as a 1-click suggestion. */
export interface Swap {
  /** The single line the edit applies to. */
  readonly line: number;
  /** Matches exactly once on that line for the suggestion to be offered. */
  readonly pattern: RegExp;
  readonly to: string;
}

export interface SecurityHit {
  readonly ruleId: SecRuleId;
  readonly severity: "HIGH" | "CRITICAL";
  readonly title: string;
  /** The lines that make up the risk. The PR owns the finding only if it changed one of them. */
  readonly startLine: number;
  readonly endLine: number;
  readonly fix: string;
  /** Tells apart two hits of one rule inside one resource. */
  readonly discriminator: string;
  readonly swap?: Swap;
  /** The resource the hit is in. Absent for a CDK method call, whose receiver is not known. */
  readonly resource?: string;
}

const SENSITIVE_PORTS = [22, 3389] as const;
const PORT_NAME: Readonly<Record<number, string>> = { 22: "SSH (22)", 3389: "RDP (3389)" };

/** What an ingress rule exposes: `all` traffic, or the named sensitive ports, or nothing worth a finding. */
function exposure(protocol: string | undefined, from: number | undefined, to: number | undefined): string | undefined {
  if (protocol === undefined) return undefined;
  const p = protocol.toLowerCase();
  if (p === "-1" || p === "all") return "all traffic";
  if (p !== "tcp" && p !== "6") return undefined;
  if (from === undefined || to === undefined) return undefined;
  const ports = SENSITIVE_PORTS.filter((port) => from <= port && port <= to);
  if (ports.length === 0) return undefined;
  return ports.map((port) => PORT_NAME[port]).join(" and ");
}

const OPEN_FIX =
  "Restrict the source to a known CIDR or a security group, or remove the rule. Use SSM Session Manager " +
  "instead of opening SSH or RDP to the internet.";

// ---- SEC_OPEN_INGRESS ---------------------------------------------------------------------------

function cdkPeerIsOpen(value: IacValue | undefined): boolean {
  if (value?.kind !== "call" || value.isNew) return false;
  if (value.callee === "ec2.Peer.anyIpv4" || value.callee === "ec2.Peer.anyIpv6") return true;
  if (value.callee === "ec2.Peer.ipv4") return asString(value.args[0]) === "0.0.0.0/0";
  if (value.callee === "ec2.Peer.ipv6") return asString(value.args[0]) === "::/0";
  return false;
}

function cdkPortExposure(value: IacValue | undefined): string | undefined {
  if (value?.kind !== "call" || value.isNew) return undefined;
  switch (value.callee) {
    case "ec2.Port.allTraffic":
      return "all traffic";
    case "ec2.Port.allTcp":
      return "all TCP ports, including SSH (22) and RDP (3389)";
    case "ec2.Port.tcp": {
      const port = asNumber(value.args[0]);
      return exposure("tcp", port, port);
    }
    case "ec2.Port.tcpRange":
      return exposure("tcp", asNumber(value.args[0]), asNumber(value.args[1]));
    default:
      return undefined;
  }
}

function cdkIngress(calls: readonly IacCall[]): SecurityHit[] {
  const hits: SecurityHit[] = [];
  for (const call of calls) {
    let open: boolean;
    let port: IacValue | undefined;
    if (call.method === "allowFromAnyIpv4") {
      open = true;
      port = call.args[0];
    } else {
      open = cdkPeerIsOpen(call.args[0]);
      port = call.args[1];
    }
    const what = open ? cdkPortExposure(port) : undefined;
    if (what === undefined) continue;
    hits.push({
      ruleId: SEC_RULES.openIngress,
      severity: "CRITICAL",
      title: `Ingress from the whole internet to ${what}`,
      startLine: call.line,
      endLine: call.endLine,
      fix: OPEN_FIX,
      discriminator: `${call.method}|${what}`,
    });
  }
  return hits;
}

function tfCidrIsOpen(object: IacObject, v4: string, v6: string): boolean {
  return (
    knownStrings(object.fields.get(v4)?.value).includes("0.0.0.0/0") ||
    knownStrings(object.fields.get(v6)?.value).includes("::/0")
  );
}

function tfRuleHit(resource: IacResource, rule: IacObject, label: string, what: string): SecurityHit {
  return {
    ruleId: SEC_RULES.openIngress,
    severity: "CRITICAL",
    title: `Ingress from the whole internet to ${what}`,
    startLine: rule.startLine,
    endLine: rule.endLine,
    fix: OPEN_FIX,
    discriminator: `${resource.id ?? ""}|${label}|${what}`,
  };
}

function terraformIngress(resource: IacResource): SecurityHit[] {
  const hits: SecurityHit[] = [];
  const props = resource.props;

  if (resource.kind === "aws_security_group") {
    for (const block of props.blocks) {
      if (block.type !== "ingress" || !tfCidrIsOpen(block, "cidr_blocks", "ipv6_cidr_blocks")) continue;
      const what = exposure(asString(block.fields.get("protocol")?.value), asNumber(block.fields.get("from_port")?.value), asNumber(block.fields.get("to_port")?.value));
      if (what !== undefined) hits.push(tfRuleHit(resource, block, "ingress", what));
    }
  } else if (resource.kind === "aws_security_group_rule") {
    if (asString(props.fields.get("type")?.value) === "ingress" && tfCidrIsOpen(props, "cidr_blocks", "ipv6_cidr_blocks")) {
      const what = exposure(asString(props.fields.get("protocol")?.value), asNumber(props.fields.get("from_port")?.value), asNumber(props.fields.get("to_port")?.value));
      if (what !== undefined) hits.push(tfRuleHit(resource, props, "rule", what));
    }
  } else if (resource.kind === "aws_vpc_security_group_ingress_rule") {
    const open =
      asString(props.fields.get("cidr_ipv4")?.value) === "0.0.0.0/0" || asString(props.fields.get("cidr_ipv6")?.value) === "::/0";
    if (open) {
      const what = exposure(asString(props.fields.get("ip_protocol")?.value), asNumber(props.fields.get("from_port")?.value), asNumber(props.fields.get("to_port")?.value));
      if (what !== undefined) hits.push(tfRuleHit(resource, props, "rule", what));
    }
  }
  return hits;
}

// ---- SEC_S3_PUBLIC_ACCESS -----------------------------------------------------------------------

const S3_FIX =
  "Keep every public access block on (blockPublicAccess: BLOCK_ALL, or all four block_public_* settings true), " +
  "do not use a public ACL, and serve public content through CloudFront with Origin Access Control.";

function fieldHit(ruleId: SecRuleId, severity: "HIGH" | "CRITICAL", title: string, field: IacField, fix: string, discriminator: string, swap?: { pattern: RegExp; to: string }): SecurityHit {
  return {
    ruleId,
    severity,
    title,
    startLine: field.line,
    endLine: field.endLine,
    fix,
    discriminator,
    ...(swap !== undefined && field.line === field.endLine ? { swap: { line: field.line, ...swap } } : {}),
  };
}

const s3Hit = (title: string, field: IacField, discriminator: string, swap?: { pattern: RegExp; to: string }): SecurityHit =>
  fieldHit(SEC_RULES.s3PublicAccess, "CRITICAL", title, field, S3_FIX, discriminator, swap);

const BLOCK_FLAGS = ["blockPublicAcls", "blockPublicPolicy", "ignorePublicAcls", "restrictPublicBuckets"] as const;

function cdkS3(resource: IacResource): SecurityHit[] {
  if (resource.kind !== "s3.Bucket") return [];
  const hits: SecurityHit[] = [];
  const publicRead = resource.props.fields.get("publicReadAccess");
  if (publicRead !== undefined && asBoolean(publicRead.value) === true) {
    hits.push(s3Hit("S3 bucket grants public read access to all objects", publicRead, "publicReadAccess", { pattern: /\b(publicReadAccess\s*:\s*)true\b/g, to: "$1false" }));
  }
  const block = resource.props.fields.get("blockPublicAccess");
  if (block !== undefined) {
    const value = block.value;
    if (value.kind === "member" && value.path[1] === "BlockPublicAccess" && memberName(value) !== "BLOCK_ALL") {
      hits.push(s3Hit(`S3 bucket uses ${memberName(value)} instead of BLOCK_ALL`, block, "blockPublicAccess", { pattern: /\bBLOCK_[A-Z_]+\b/g, to: "BLOCK_ALL" }));
    } else if (value.kind === "call" && value.isNew && value.callee === "s3.BlockPublicAccess") {
      const options = objectOf(value.args[0]);
      const off = options === undefined ? undefined : BLOCK_FLAGS.find((flag) => asBoolean(options.fields.get(flag)?.value) === false);
      if (off !== undefined) hits.push(s3Hit(`S3 bucket turns off ${off}`, block, `blockPublicAccess.${off}`));
    }
  }
  return hits;
}

const TF_BLOCK_FLAGS = ["block_public_acls", "block_public_policy", "ignore_public_acls", "restrict_public_buckets"] as const;

function terraformS3(resource: IacResource): SecurityHit[] {
  const hits: SecurityHit[] = [];
  if (resource.kind === "aws_s3_bucket" || resource.kind === "aws_s3_bucket_acl") {
    const acl = resource.props.fields.get("acl");
    const value = asString(acl?.value);
    if (acl !== undefined && (value === "public-read" || value === "public-read-write")) {
      hits.push(s3Hit(`S3 bucket ACL is ${value}`, acl, "acl", { pattern: /\b(acl\s*=\s*)"public-read(?:-write)?"/g, to: '$1"private"' }));
    }
  } else if (resource.kind === "aws_s3_bucket_public_access_block") {
    for (const flag of TF_BLOCK_FLAGS) {
      const field = resource.props.fields.get(flag);
      if (field !== undefined && asBoolean(field.value) === false) {
        hits.push(s3Hit(`S3 bucket turns off ${flag}`, field, flag, { pattern: new RegExp(`\\b(${flag}\\s*=\\s*)false\\b`, "g"), to: "$1true" }));
      }
    }
  }
  return hits;
}

// ---- SEC_IAM_WILDCARD ---------------------------------------------------------------------------

const IAM_FIX =
  "Grant only the actions and resources the workload needs: list the specific actions and scope each resource ARN. " +
  'A statement that allows "*" on "*" is full administrator access.';

function iamHit(startLine: number, endLine: number, discriminator: string): SecurityHit {
  return {
    ruleId: SEC_RULES.iamWildcard,
    severity: "CRITICAL",
    title: 'IAM statement allows action "*" on resource "*"',
    startLine,
    endLine,
    fix: IAM_FIX,
    discriminator,
  };
}

function cdkIam(resource: IacResource): SecurityHit[] {
  if (resource.kind !== "iam.PolicyStatement") return [];
  const props = resource.props;
  const effect = read(props, "effect");
  if (effect.state === "unknown") return [];
  if (effect.state === "value" && memberName(effect.value) !== "ALLOW") return [];
  if (!knownStrings(props.fields.get("actions")?.value).includes("*")) return [];
  if (!knownStrings(props.fields.get("resources")?.value).includes("*")) return [];
  return [iamHit(resource.startLine, resource.endLine, "PolicyStatement")];
}

/** Statements of a Terraform policy value: an object or list built with `jsonencode`. */
function statementObjects(value: IacValue | undefined): IacObject[] {
  if (value?.kind === "object") return [value.object];
  if (value?.kind === "list") return value.items.flatMap((item) => (item.kind === "object" ? [item.object] : []));
  return [];
}

function jsonStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** True for `{ Effect: "Allow", Action: "*", Resource: "*" }` in any of the shapes IAM JSON allows. */
function jsonStatementIsWildcard(statement: unknown): boolean {
  if (typeof statement !== "object" || statement === null) return false;
  const s = statement as Record<string, unknown>;
  return s["Effect"] === "Allow" && jsonStrings(s["Action"]).includes("*") && jsonStrings(s["Resource"]).includes("*");
}

function terraformIam(resource: IacResource): SecurityHit[] {
  const hits: SecurityHit[] = [];
  const props = resource.props;

  if (resource.kind === "data.aws_iam_policy_document") {
    for (const block of props.blocks) {
      if (block.type !== "statement") continue;
      const effect = block.fields.get("effect");
      if (effect !== undefined && asString(effect.value) !== "Allow") continue; // Allow is the default
      if (knownStrings(block.fields.get("actions")?.value).includes("*") && knownStrings(block.fields.get("resources")?.value).includes("*")) {
        hits.push(iamHit(block.startLine, block.endLine, `statement@${block.startLine - resource.startLine}`));
      }
    }
    return hits;
  }

  if (!["aws_iam_policy", "aws_iam_role_policy", "aws_iam_user_policy", "aws_iam_group_policy"].includes(resource.kind)) return hits;
  const policy = props.fields.get("policy");
  if (policy === undefined) return hits;

  if (policy.value.kind === "string") {
    try {
      const parsed: unknown = JSON.parse(policy.value.value);
      const statement = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)["Statement"] : undefined;
      const statements = Array.isArray(statement) ? statement : statement === undefined ? [] : [statement];
      if (statements.some(jsonStatementIsWildcard)) hits.push(iamHit(policy.line, policy.endLine, "policy"));
    } catch {
      // Not valid JSON (it may hold an interpolation): not provable, so no finding.
    }
    return hits;
  }

  const root = objectOf(policy.value);
  for (const statement of statementObjects(root?.fields.get("Statement")?.value)) {
    if (asString(statement.fields.get("Effect")?.value) !== "Allow") continue;
    if (knownStrings(statement.fields.get("Action")?.value).includes("*") && knownStrings(statement.fields.get("Resource")?.value).includes("*")) {
      hits.push(iamHit(statement.startLine, statement.endLine, `Statement@${statement.startLine - resource.startLine}`));
    }
  }
  return hits;
}

// ---- SEC_PUBLIC_DATABASE and SEC_UNENCRYPTED_STORAGE --------------------------------------------

const PUBLIC_DB_FIX =
  "Set publiclyAccessible to false and reach the database from inside the VPC (or through a bastion or SSM " +
  "port forwarding). Place it in private subnets.";
const UNENCRYPTED_FIX =
  "Enable encryption at rest (storage_encrypted/storageEncrypted/encrypted = true, with a KMS key if you need " +
  "one). For an existing database or volume this forces a replacement, so restore from an encrypted snapshot.";

const CDK_DATABASE = /^(?:rds|redshift)\./;
const TF_DATABASES: ReadonlySet<string> = new Set(["aws_db_instance", "aws_rds_cluster_instance", "aws_redshift_cluster"]);
const CDK_ENCRYPTED = /^(?:rds\.|redshift\.|ec2\.Volume$|ec2\.Instance$|efs\.FileSystem$)/;
const TF_ENCRYPTED: ReadonlySet<string> = new Set(["aws_db_instance", "aws_rds_cluster", "aws_ebs_volume", "aws_instance", "aws_efs_file_system", "aws_redshift_cluster"]);

/** Every field named `name` in the resource's props, including nested objects, blocks, and call arguments. */
function fieldsNamed(resource: IacResource, names: readonly string[]): IacField[] {
  const found: IacField[] = [];
  walkObject(resource.props, (object) => {
    for (const name of names) {
      const field = object.fields.get(name);
      if (field !== undefined) found.push(field);
    }
  });
  return found.sort((a, b) => a.line - b.line || a.endLine - b.endLine);
}

function publicDatabase(resource: IacResource): SecurityHit[] {
  const applies = resource.language === "cdk" ? CDK_DATABASE.test(resource.kind) : TF_DATABASES.has(resource.kind);
  if (!applies) return [];
  const name = resource.language === "cdk" ? "publiclyAccessible" : "publicly_accessible";
  return fieldsNamed(resource, [name])
    .filter((field) => asBoolean(field.value) === true)
    .map((field) =>
      fieldHit(SEC_RULES.publicDatabase, "HIGH", "Database is publicly accessible", field, PUBLIC_DB_FIX, `${name}@${field.line - resource.startLine}`, {
        pattern: new RegExp(`\\b(${name}\\s*${resource.language === "cdk" ? ":" : "="}\\s*)true\\b`, "g"),
        to: "$1false",
      }),
    );
}

function unencryptedStorage(resource: IacResource): SecurityHit[] {
  const applies = resource.language === "cdk" ? CDK_ENCRYPTED.test(resource.kind) : TF_ENCRYPTED.has(resource.kind);
  if (!applies) return [];
  const names = resource.language === "cdk" ? ["storageEncrypted", "encrypted"] : ["storage_encrypted", "encrypted"];
  return fieldsNamed(resource, names)
    .filter((field) => asBoolean(field.value) === false)
    .map((field) => fieldHit(SEC_RULES.unencryptedStorage, "HIGH", "Storage is not encrypted at rest", field, UNENCRYPTED_FIX, `encryption@${field.line - resource.startLine}`));
}

// ---- Entry point --------------------------------------------------------------------------------

/** Every security hit in one file's resources and tracked calls, sorted by line then rule. */
export function detectSecurity(resources: readonly IacResource[], calls: readonly IacCall[]): SecurityHit[] {
  const hits: SecurityHit[] = [...cdkIngress(calls)];
  for (const resource of resources) {
    const own =
      resource.language === "cdk"
        ? [...cdkS3(resource), ...cdkIam(resource), ...publicDatabase(resource), ...unencryptedStorage(resource)]
        : [...terraformIngress(resource), ...terraformS3(resource), ...terraformIam(resource), ...publicDatabase(resource), ...unencryptedStorage(resource)];
    const label = resourceLabel(resource);
    hits.push(...own.map((hit) => ({ ...hit, resource: label })));
  }
  return hits.sort((a, b) => a.startLine - b.startLine || compareStrings(a.ruleId, b.ruleId) || compareStrings(a.discriminator, b.discriminator));
}
