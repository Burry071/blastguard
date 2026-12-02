/**
 * The value model shared by the CDK and Terraform extractors. Both languages are reduced to the same
 * shape: a resource of some `kind` with literal properties, where anything the extractor cannot read
 * with certainty is `unknown`. A rule then never has to ask which language it is looking at.
 */

export interface IacField {
  readonly value: IacValue;
  /** First line of the property. */
  readonly line: number;
  /** Last line of the property. */
  readonly endLine: number;
}

/** A CDK props object, a Terraform resource body, or a nested Terraform block. */
export interface IacObject {
  readonly fields: ReadonlyMap<string, IacField>;
  /** Nested blocks in source order (Terraform only). */
  readonly blocks: readonly IacBlock[];
  /**
   * True when every property is listed in `fields`. False after a spread, a computed key, or a parse
   * error: an absent property might then be supplied from somewhere unseen, so it must not be read as
   * "the default applies".
   */
  readonly complete: boolean;
  /** True when every nested block is listed in `blocks`. False after a `dynamic` block. */
  readonly blocksComplete: boolean;
  readonly startLine: number;
  readonly endLine: number;
}

export interface IacBlock extends IacObject {
  /** `ingress`, `root_block_device`, ... */
  readonly type: string;
  readonly labels: readonly string[];
}

export type IacValue =
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "list"; readonly items: readonly IacValue[]; readonly complete: boolean }
  | { readonly kind: "object"; readonly object: IacObject }
  /** `ec2.InstanceClass.T3`: a property path rooted at an `aws-cdk-lib` import, canonicalized to `ec2.…`. */
  | { readonly kind: "member"; readonly path: readonly string[] }
  /** `ec2.InstanceType.of(...)` or `new ec2.InstanceType(...)`, with the callee canonicalized. */
  | { readonly kind: "call"; readonly callee: string; readonly args: readonly IacValue[]; readonly isNew: boolean }
  | { readonly kind: "unknown" };

export const UNKNOWN: IacValue = { kind: "unknown" };

export interface IacResource {
  readonly language: "cdk" | "terraform";
  /** CDK: `ec2.Vpc`. Terraform: `aws_nat_gateway`, or `data.aws_iam_policy_document`. */
  readonly kind: string;
  /** CDK construct ID or Terraform resource name. `undefined` when it is not a literal. */
  readonly id: string | undefined;
  readonly startLine: number;
  readonly endLine: number;
  readonly props: IacObject;
  /**
   * How many instances exist: a Terraform literal `count` (default 1), or 1 for a CDK construct.
   * `undefined` when it cannot be known: a non-literal `count`, `for_each`, or a CDK construct inside
   * a loop, a conditional, or a callback.
   */
  readonly quantity: number | undefined;
}

/** A CDK method call the security rules read, such as `sg.addIngressRule(Peer.anyIpv4(), Port.tcp(22))`. */
export interface IacCall {
  readonly method: string;
  readonly args: readonly IacValue[];
  readonly line: number;
  readonly endLine: number;
}

export interface IacExtraction {
  readonly resources: readonly IacResource[];
  readonly calls: readonly IacCall[];
  /**
   * False when the file did not parse cleanly. A broken file may be missing resources, so the rules
   * must not read its absence of a resource as a deletion, and must not read any of it as proof.
   */
  readonly ok: boolean;
}

export const EMPTY_EXTRACTION: IacExtraction = { resources: [], calls: [], ok: true };

const RESOURCE_LABEL_MAX = 160;

/**
 * How a finding names its resource, in the form each language writes it: a Terraform address
 * (`aws_nat_gateway.main`) or a CDK construct with its ID (`ec2.Vpc "Network"`). The kind alone when the ID
 * is not a literal.
 */
export function resourceLabel(resource: IacResource): string {
  const label =
    resource.id === undefined ? resource.kind : resource.language === "terraform" ? `${resource.kind}.${resource.id}` : `${resource.kind} "${resource.id}"`;
  return label.length <= RESOURCE_LABEL_MAX ? label : `${label.slice(0, RESOURCE_LABEL_MAX - 3)}...`;
}

// ---- Reading properties ----------------------------------------------------------------------

/** Outcome of reading one property: present, known to be absent, or not knowable. */
export type Read =
  | { readonly state: "value"; readonly value: IacValue; readonly field: IacField }
  | { readonly state: "absent" }
  | { readonly state: "unknown" };

export function read(object: IacObject, name: string): Read {
  const field = object.fields.get(name);
  if (field !== undefined) return { state: "value", value: field.value, field };
  return object.complete ? { state: "absent" } : { state: "unknown" };
}

export const asString = (value: IacValue | undefined): string | undefined =>
  value?.kind === "string" ? value.value : undefined;

export const asNumber = (value: IacValue | undefined): number | undefined =>
  value?.kind === "number" ? value.value : undefined;

export const asBoolean = (value: IacValue | undefined): boolean | undefined =>
  value?.kind === "boolean" ? value.value : undefined;

/** The last segment of an enum-style access: `T3` for `ec2.InstanceClass.T3`. */
export function memberName(value: IacValue | undefined): string | undefined {
  return value?.kind === "member" ? value.path[value.path.length - 1] : undefined;
}

/** Every string in a literal list, or `undefined` when the list is not fully literal. */
export function stringList(value: IacValue | undefined): string[] | undefined {
  if (value?.kind === "string") return [value.value];
  if (value?.kind !== "list" || !value.complete) return undefined;
  const out: string[] = [];
  for (const item of value.items) {
    const text = asString(item);
    if (text === undefined) return undefined;
    out.push(text);
  }
  return out;
}

/** Strings that are certainly in the list, ignoring items that are not literal. */
export function knownStrings(value: IacValue | undefined): string[] {
  if (value?.kind === "string") return [value.value];
  if (value?.kind !== "list") return [];
  return value.items.flatMap((item) => (item.kind === "string" ? [item.value] : []));
}

export function objectOf(value: IacValue | undefined): IacObject | undefined {
  return value?.kind === "object" ? value.object : undefined;
}

/** Calls the visitor for every nested object, list item, and call argument below `value`. */
export function walkValue(value: IacValue, visit: (object: IacObject) => void): void {
  switch (value.kind) {
    case "object":
      walkObject(value.object, visit);
      break;
    case "list":
      for (const item of value.items) walkValue(item, visit);
      break;
    case "call":
      for (const arg of value.args) walkValue(arg, visit);
      break;
    default:
      break;
  }
}

/** Visits `object` and everything below it, including nested blocks. */
export function walkObject(object: IacObject, visit: (object: IacObject) => void): void {
  visit(object);
  for (const field of object.fields.values()) walkValue(field.value, visit);
  for (const block of object.blocks) walkObject(block, visit);
}
