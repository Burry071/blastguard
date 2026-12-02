/**
 * Monthly cost estimators for the six COST_* rules. An estimator prices a resource only when every
 * input it needs is a literal (or an `aws-cdk-lib` default the CDK documents); otherwise it returns
 * `undefined` and the resource contributes nothing. It never guesses.
 *
 * Only always-on hourly charges are priced (see pricing.ts for what is left out), so every figure is a
 * floor, not a bill.
 */
import { formatUsd } from "../pipeline/verdict.js";
import {
  DYNAMODB_READ_CAPACITY_UNIT,
  DYNAMODB_WRITE_CAPACITY_UNIT,
  EKS_CONTROL_PLANE,
  LOAD_BALANCER,
  NAT_GATEWAY,
  ec2Price,
  monthlyUsd,
  rdsPrice,
  type RdsEngineFamily,
} from "./pricing.js";
import {
  asBoolean,
  asNumber,
  asString,
  memberName,
  objectOf,
  read,
  type IacObject,
  type IacResource,
  type IacValue,
} from "./values.js";

export const COST_RULES = {
  natGateway: "COST_NAT_GATEWAY",
  loadBalancer: "COST_LOAD_BALANCER",
  computeInstance: "COST_COMPUTE_INSTANCE",
  databaseInstance: "COST_DATABASE_INSTANCE",
  dynamodbProvisioned: "COST_DYNAMODB_PROVISIONED",
  eksCluster: "COST_EKS_CLUSTER",
} as const;

export type CostRuleId = (typeof COST_RULES)[keyof typeof COST_RULES];

export interface Estimate {
  readonly ruleId: CostRuleId;
  /** Total for the resource, quantity included, in whole cents. */
  readonly monthlyUsd: number;
  /** What was priced, for the finding title: `2 NAT gateways at $32.85/mo each`. */
  readonly label: string;
  /** The rule's fix, with this resource's numbers in it. */
  readonly advice: string;
}

/** `CDK enum member name -> instance class`, taken from `aws-cdk-lib`'s own `InstanceClass` enum. */
const INSTANCE_CLASS: Readonly<Record<string, string>> = {
  BURSTABLE3: "t3",
  BURSTABLE4_GRAVITON: "t4g",
  C5: "c5",
  C6G: "c6g",
  C6I: "c6i",
  C7G: "c7g",
  COMPUTE5: "c5",
  COMPUTE6_GRAVITON2: "c6g",
  COMPUTE6_INTEL: "c6i",
  COMPUTE7_GRAVITON3: "c7g",
  M5: "m5",
  M6G: "m6g",
  M6I: "m6i",
  M7G: "m7g",
  MEMORY5: "r5",
  MEMORY6_GRAVITON: "r6g",
  MEMORY6_INTEL: "r6i",
  MEMORY7_GRAVITON: "r7g",
  R5: "r5",
  R6G: "r6g",
  R6I: "r6i",
  R7G: "r7g",
  STANDARD5: "m5",
  STANDARD6_GRAVITON: "m6g",
  STANDARD6_INTEL: "m6i",
  STANDARD7_GRAVITON: "m7g",
  T3: "t3",
  T4G: "t4g",
};

/** `CDK enum member name -> instance size`, from `aws-cdk-lib`'s `InstanceSize` enum. */
const INSTANCE_SIZE: Readonly<Record<string, string>> = {
  NANO: "nano",
  MICRO: "micro",
  SMALL: "small",
  MEDIUM: "medium",
  LARGE: "large",
  XLARGE: "xlarge",
  XLARGE2: "2xlarge",
  XLARGE4: "4xlarge",
};

const cents = (usd: number): number => Math.round(usd * 100);
const dollars = (amount: number): string => formatUsd(amount).replace(/^\+/, "");

/** `t3.medium` from `ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MEDIUM)` or `new ec2.InstanceType("t3.medium")`. */
function cdkInstanceType(value: IacValue | undefined): string | undefined {
  if (value?.kind !== "call") return undefined;
  if (value.isNew && value.callee === "ec2.InstanceType") return asString(value.args[0]);
  if (!value.isNew && value.callee === "ec2.InstanceType.of") {
    const [klass, size] = value.args;
    const cls = klass?.kind === "member" && klass.path[1] === "InstanceClass" ? INSTANCE_CLASS[memberName(klass) ?? ""] : undefined;
    const sz = size?.kind === "member" && size.path[1] === "InstanceSize" ? INSTANCE_SIZE[memberName(size) ?? ""] : undefined;
    return cls === undefined || sz === undefined ? undefined : `${cls}.${sz}`;
  }
  return undefined;
}

/** A property that must be a literal: `undefined` if it is unknown, the `fallback` if it is absent. */
function literal<T>(props: IacObject, name: string, pick: (value: IacValue | undefined) => T | undefined, fallback?: T): T | undefined {
  const result = read(props, name);
  if (result.state === "absent") return fallback;
  if (result.state === "unknown") return undefined;
  return pick(result.value);
}

function quantityOf(resource: IacResource): number | undefined {
  return resource.quantity;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** `2 m5.large`: a count of something that is named, not a noun to pluralize. */
function counted(count: number, name: string): string {
  return `${count} ${name}`;
}

// ---- COST_NAT_GATEWAY --------------------------------------------------------------------------

/**
 * NAT gateway count of an `ec2.Vpc`, following aws-cdk-lib's own rule: `min(natGateways, azCount)`, or
 * one per AZ when `natGateways` is omitted and the VPC has a private subnet. An environment-agnostic stack
 * gets exactly 2 AZs, so `maxAzs` defaults to 2 here: the only count that is certain, which keeps the
 * estimate a floor.
 */
function cdkNatGatewayCount(props: IacObject): number | undefined {
  if (props.fields.has("natGatewayProvider")) return undefined; // NAT instances or a regional gateway: priced differently

  let azCount: number | undefined;
  if (props.fields.has("availabilityZones")) {
    const zones = props.fields.get("availabilityZones")?.value;
    azCount = zones?.kind === "list" && zones.complete ? zones.items.length : undefined;
  } else {
    azCount = literal(props, "maxAzs", asNumber, 2);
  }
  if (azCount === undefined) return undefined;

  const natGateways = read(props, "natGateways");
  if (natGateways.state === "unknown") return undefined;
  if (natGateways.state === "value") {
    const requested = asNumber(natGateways.value);
    return requested === undefined ? undefined : Math.min(requested, azCount);
  }

  const config = read(props, "subnetConfiguration");
  if (config.state === "unknown") return undefined;
  if (config.state === "absent") return azCount; // the default layout has a private subnet per AZ
  if (config.value.kind !== "list" || !config.value.complete) return undefined;
  let hasPrivate = false;
  for (const item of config.value.items) {
    const subnet = objectOf(item);
    if (subnet === undefined || subnet.fields.has("reserved")) return undefined;
    const type = memberName(subnet.fields.get("subnetType")?.value);
    if (type === undefined) return undefined;
    if (type === "PRIVATE_WITH_EGRESS" || type === "PRIVATE_WITH_NAT" || type === "PRIVATE") hasPrivate = true;
  }
  return hasPrivate ? azCount : 0;
}

function cdkVpc(resource: IacResource): Estimate | undefined {
  const perVpc = cdkNatGatewayCount(resource.props);
  const quantity = quantityOf(resource);
  return perVpc === undefined || quantity === undefined ? undefined : natEstimate(perVpc * quantity);
}

function natEstimate(count: number | undefined): Estimate | undefined {
  if (count === undefined) return undefined;
  const each = monthlyUsd(NAT_GATEWAY.hourlyUsd);
  return {
    ruleId: COST_RULES.natGateway,
    monthlyUsd: cents(monthlyUsd(NAT_GATEWAY.hourlyUsd, count)) / 100,
    label: `${plural(count, "NAT gateway")} at ${dollars(each)}/mo each`,
    advice:
      `Each NAT gateway costs ${dollars(each)}/mo before data processing. Use one NAT gateway (natGateways: 1) or ` +
      "none for non-production, or add VPC gateway endpoints for S3 and DynamoDB to cut NAT traffic.",
  };
}

// ---- COST_LOAD_BALANCER ------------------------------------------------------------------------

function loadBalancerEstimate(type: "application" | "network" | "gateway" | undefined, count: number | undefined): Estimate | undefined {
  if (type === undefined || count === undefined) return undefined;
  const each = monthlyUsd(LOAD_BALANCER[type].hourlyUsd);
  return {
    ruleId: COST_RULES.loadBalancer,
    monthlyUsd: cents(monthlyUsd(LOAD_BALANCER[type].hourlyUsd, count)) / 100,
    label: `${plural(count, `${type} load balancer`)} at ${dollars(each)}/mo each`,
    advice:
      `Each ${type} load balancer costs ${dollars(each)}/mo before LCU charges. Route several services through one ` +
      "load balancer with listener rules instead of creating one per service.",
  };
}

// ---- COST_COMPUTE_INSTANCE ---------------------------------------------------------------------

function computeEstimate(instanceType: string | undefined, count: number | undefined): Estimate | undefined {
  if (instanceType === undefined || count === undefined) return undefined;
  const price = ec2Price(instanceType);
  if (price === undefined) return undefined;
  const each = monthlyUsd(price.hourlyUsd);
  return {
    ruleId: COST_RULES.computeInstance,
    monthlyUsd: cents(monthlyUsd(price.hourlyUsd, count)) / 100,
    label: `${counted(count, instanceType)} at ${dollars(each)}/mo each`,
    advice:
      `Each ${instanceType} instance costs ${dollars(each)}/mo (Linux on-demand). Right-size it, use a Graviton (g) ` +
      "type, or use Savings Plans or Spot for steady or fault-tolerant work.",
  };
}

// ---- COST_DATABASE_INSTANCE --------------------------------------------------------------------

function databaseEstimate(
  engine: RdsEngineFamily | undefined,
  instanceClass: string | undefined,
  multiAz: boolean | undefined,
  count: number | undefined,
): Estimate | undefined {
  if (engine === undefined || instanceClass === undefined || multiAz === undefined || count === undefined) return undefined;
  const price = rdsPrice(engine, instanceClass);
  if (price === undefined) return undefined;
  const hourly = price.hourlyUsd * (multiAz ? 2 : 1);
  const each = monthlyUsd(hourly);
  return {
    ruleId: COST_RULES.databaseInstance,
    monthlyUsd: cents(monthlyUsd(hourly, count)) / 100,
    label: `${counted(count, instanceClass)}${multiAz ? " Multi-AZ" : ""} at ${dollars(each)}/mo each`,
    advice:
      `Each ${instanceClass} instance${multiAz ? " (Multi-AZ doubles the price)" : ""} costs ${dollars(each)}/mo before storage and I/O. ` +
      "Use a smaller or burstable (t4g) class, single-AZ outside production, or Aurora Serverless v2 for spiky load.",
  };
}

/** `rds.DatabaseInstanceEngine.postgres(...)` or `.POSTGRES` to a price family. */
function engineFamily(value: IacValue | undefined, aurora: boolean): RdsEngineFamily | undefined {
  const raw = value?.kind === "call" ? value.callee : value?.kind === "member" ? value.path.join(".") : undefined;
  if (raw === undefined) return undefined;
  const name = raw.split(".").pop()?.toLowerCase().replace(/_/g, "") ?? "";
  if (aurora) return raw.includes("DatabaseClusterEngine") && name.startsWith("aurora") ? "aurora" : undefined;
  if (!raw.includes("DatabaseInstanceEngine")) return undefined;
  if (name === "postgres") return "postgres";
  return name === "mysql" || name === "mariadb" ? "mysql" : undefined;
}

function cdkDatabaseInstance(resource: IacResource): Estimate | undefined {
  const props = resource.props;
  const engine = engineFamily(props.fields.get("engine")?.value, false);
  const type = read(props, "instanceType");
  const instanceType = type.state === "absent" ? "m5.large" : type.state === "value" ? cdkInstanceType(type.value) : undefined;
  const multiAz = literal(props, "multiAz", asBoolean, false);
  return databaseEstimate(engine, instanceType === undefined ? undefined : `db.${instanceType}`, multiAz, quantityOf(resource));
}

/** An Aurora `rds.DatabaseCluster`: provisioned writer and readers, or the deprecated `instances`. */
function cdkDatabaseCluster(resource: IacResource): Estimate | undefined {
  const props = resource.props;
  const engine = engineFamily(props.fields.get("engine")?.value, true);
  const count = quantityOf(resource);
  if (engine === undefined || count === undefined) return undefined;

  const classes: string[] = [];
  const clusterInstance = (value: IacValue | undefined): boolean => {
    if (value?.kind !== "call" || value.callee !== "rds.ClusterInstance.provisioned") return false;
    const options = objectOf(value.args[1]);
    const type = options === undefined ? ({ state: "absent" } as const) : read(options, "instanceType");
    const instanceType = type.state === "absent" ? "t3.medium" : type.state === "value" ? cdkInstanceType(type.value) : undefined;
    if (instanceType === undefined) return false;
    classes.push(`db.${instanceType}`);
    return true;
  };

  if (props.fields.has("writer")) {
    if (!clusterInstance(props.fields.get("writer")?.value)) return undefined;
    const readers = read(props, "readers");
    if (readers.state === "unknown") return undefined;
    if (readers.state === "value") {
      if (readers.value.kind !== "list" || !readers.value.complete) return undefined;
      for (const reader of readers.value.items) if (!clusterInstance(reader)) return undefined;
    }
  } else if (props.fields.has("instanceProps")) {
    const instanceProps = objectOf(props.fields.get("instanceProps")?.value);
    const instances = literal(props, "instances", asNumber, 2);
    const type = instanceProps === undefined ? undefined : read(instanceProps, "instanceType");
    const instanceType = type?.state === "absent" ? "m5.large" : type?.state === "value" ? cdkInstanceType(type.value) : undefined;
    if (instances === undefined || instanceType === undefined) return undefined;
    for (let i = 0; i < instances; i++) classes.push(`db.${instanceType}`);
  } else {
    return undefined;
  }

  let total = 0;
  for (const instanceClass of classes) {
    const price = rdsPrice(engine, instanceClass);
    if (price === undefined) return undefined;
    total += cents(monthlyUsd(price.hourlyUsd));
  }
  const summary = [...new Set(classes)].join(", ");
  return {
    ruleId: COST_RULES.databaseInstance,
    monthlyUsd: (total * count) / 100,
    label: `${plural(classes.length * count, "Aurora instance")} (${summary})`,
    advice:
      `The cluster's ${plural(classes.length * count, "provisioned instance")} cost ${dollars((total * count) / 100)}/mo before storage and I/O. ` +
      "Use fewer or smaller instances (db.t4g), or Aurora Serverless v2 for spiky load.",
  };
}

// ---- COST_DYNAMODB_PROVISIONED -----------------------------------------------------------------

function dynamodbEstimate(read_: number | undefined, write: number | undefined, count: number | undefined): Estimate | undefined {
  if (read_ === undefined || write === undefined || count === undefined) return undefined;
  const readHourly = DYNAMODB_READ_CAPACITY_UNIT.hourlyUsd * read_;
  const writeHourly = DYNAMODB_WRITE_CAPACITY_UNIT.hourlyUsd * write;
  const total = (cents(monthlyUsd(readHourly)) + cents(monthlyUsd(writeHourly))) * count;
  return {
    ruleId: COST_RULES.dynamodbProvisioned,
    monthlyUsd: total / 100,
    label: `${read_} RCU and ${write} WCU provisioned`,
    advice:
      `Provisioned capacity bills every hour whether used or not (${read_} RCU and ${write} WCU cost ${dollars(total / 100)}/mo). ` +
      "Use on-demand billing (PAY_PER_REQUEST) for unpredictable traffic, or add auto scaling and lower the base capacity.",
  };
}

function cdkTable(resource: IacResource): Estimate | undefined {
  const props = resource.props;
  const count = quantityOf(resource);
  const mode = read(props, "billingMode");
  if (mode.state === "unknown") return undefined;
  if (mode.state === "value") {
    const name = memberName(mode.value);
    if (name === "PAY_PER_REQUEST") return dynamodbEstimate(0, 0, count);
    if (name !== "PROVISIONED") return undefined;
  } else if (props.fields.has("replicationRegions")) {
    return dynamodbEstimate(0, 0, count); // global tables default to on-demand
  }
  // CDK defaults a provisioned table to 5 RCU and 5 WCU.
  return dynamodbEstimate(literal(props, "readCapacity", asNumber, 5), literal(props, "writeCapacity", asNumber, 5), count);
}

/** `Capacity.fixed(n)`, or `Capacity.autoscaled({ minCapacity, maxCapacity })` priced at its floor, `minCapacity` (default 1). */
function capacityUnits(value: IacValue | undefined): number | undefined {
  if (value?.kind !== "call" || value.isNew) return undefined;
  if (value.callee === "dynamodb.Capacity.fixed") return asNumber(value.args[0]);
  if (value.callee === "dynamodb.Capacity.autoscaled") {
    const options = objectOf(value.args[0]);
    return options === undefined ? undefined : literal(options, "minCapacity", asNumber, 1);
  }
  return undefined;
}

function cdkTableV2(resource: IacResource): Estimate | undefined {
  const props = resource.props;
  const count = quantityOf(resource);
  const billing = read(props, "billing");
  if (billing.state === "unknown") return undefined;
  if (billing.state === "absent") return dynamodbEstimate(0, 0, count); // Billing.onDemand() is the default
  const value = billing.value;
  if (value.kind !== "call" || value.isNew) return undefined;
  if (value.callee === "dynamodb.Billing.onDemand") return dynamodbEstimate(0, 0, count);
  if (value.callee !== "dynamodb.Billing.provisioned") return undefined;
  const options = objectOf(value.args[0]);
  if (options === undefined) return undefined;
  return dynamodbEstimate(capacityUnits(options.fields.get("readCapacity")?.value), capacityUnits(options.fields.get("writeCapacity")?.value), count);
}

function terraformTable(resource: IacResource): Estimate | undefined {
  const props = resource.props;
  const count = quantityOf(resource);
  const mode = literal(props, "billing_mode", asString, "PROVISIONED"); // Terraform's default
  if (mode === "PAY_PER_REQUEST") return dynamodbEstimate(0, 0, count);
  if (mode !== "PROVISIONED") return undefined;
  return dynamodbEstimate(literal(props, "read_capacity", asNumber), literal(props, "write_capacity", asNumber), count);
}

// ---- COST_EKS_CLUSTER --------------------------------------------------------------------------

function eksEstimate(nodes: { count: number; instanceType: string } | undefined, clusters: number | undefined): Estimate | undefined {
  if (clusters === undefined) return undefined;
  const control = cents(monthlyUsd(EKS_CONTROL_PLANE.hourlyUsd));
  let nodeCents = 0;
  let nodeLabel = "";
  if (nodes !== undefined && nodes.count > 0) {
    const price = ec2Price(nodes.instanceType);
    if (price === undefined) return undefined;
    nodeCents = cents(monthlyUsd(price.hourlyUsd, nodes.count));
    nodeLabel = ` plus ${counted(nodes.count, nodes.instanceType)} default capacity at ${dollars(nodeCents / 100)}/mo`;
  }
  const total = (control + nodeCents) * clusters;
  return {
    ruleId: COST_RULES.eksCluster,
    monthlyUsd: total / 100,
    label: `${plural(clusters, "EKS cluster")}: ${dollars(control / 100)}/mo control plane${nodeLabel}`,
    advice:
      `An EKS control plane costs ${dollars(control / 100)}/mo per cluster before any nodes. Share an existing cluster with ` +
      "namespaces, or use ECS on Fargate or Lambda if you do not need Kubernetes." +
      (nodeLabel === "" ? "" : " Set defaultCapacity: 0 and size node groups explicitly."),
  };
}

function cdkEksCluster(resource: IacResource): Estimate | undefined {
  const props = resource.props;
  const count = literal(props, "defaultCapacity", asNumber, 2); // CDK creates 2 default nodes
  const type = read(props, "defaultCapacityInstance");
  const instanceType = type.state === "absent" ? "m5.large" : type.state === "value" ? cdkInstanceType(type.value) : undefined;
  if (count === undefined || instanceType === undefined) return undefined;
  return eksEstimate({ count, instanceType }, quantityOf(resource));
}

// ---- Dispatch ----------------------------------------------------------------------------------

function terraformLoadBalancer(resource: IacResource): Estimate | undefined {
  const type = literal(resource.props, "load_balancer_type", asString, "application");
  return type === "application" || type === "network" || type === "gateway" ? loadBalancerEstimate(type, quantityOf(resource)) : undefined;
}

function terraformDatabaseInstance(resource: IacResource): Estimate | undefined {
  const props = resource.props;
  const engine = literal(props, "engine", asString)?.toLowerCase();
  const family: RdsEngineFamily | undefined = engine === "postgres" ? "postgres" : engine === "mysql" || engine === "mariadb" ? "mysql" : undefined;
  return databaseEstimate(family, literal(props, "instance_class", asString), literal(props, "multi_az", asBoolean, false), quantityOf(resource));
}

function terraformClusterInstance(resource: IacResource): Estimate | undefined {
  const props = resource.props;
  const engine = literal(props, "engine", asString)?.toLowerCase();
  const family: RdsEngineFamily | undefined = engine !== undefined && engine.startsWith("aurora") ? "aurora" : undefined;
  return databaseEstimate(family, literal(props, "instance_class", asString), false, quantityOf(resource));
}

const ESTIMATORS: Readonly<Record<string, (resource: IacResource) => Estimate | undefined>> = {
  // CDK
  "ec2.Vpc": cdkVpc,
  "elbv2.ApplicationLoadBalancer": (r) => loadBalancerEstimate("application", quantityOf(r)),
  "elbv2.NetworkLoadBalancer": (r) => loadBalancerEstimate("network", quantityOf(r)),
  "ec2.Instance": (r) => computeEstimate(cdkInstanceType(r.props.fields.get("instanceType")?.value), quantityOf(r)),
  "rds.DatabaseInstance": cdkDatabaseInstance,
  "rds.DatabaseCluster": cdkDatabaseCluster,
  "dynamodb.Table": cdkTable,
  "dynamodb.TableV2": cdkTableV2,
  "eks.Cluster": cdkEksCluster,
  // Terraform
  aws_nat_gateway: (r) => natEstimate(quantityOf(r)),
  aws_lb: terraformLoadBalancer,
  aws_alb: terraformLoadBalancer,
  aws_instance: (r) => computeEstimate(literal(r.props, "instance_type", asString), quantityOf(r)),
  aws_db_instance: terraformDatabaseInstance,
  aws_rds_cluster_instance: terraformClusterInstance,
  aws_dynamodb_table: terraformTable,
  aws_eks_cluster: (r) => eksEstimate(undefined, quantityOf(r)),
};

/** The resource's monthly cost, or `undefined` when it is not a priced kind or any input is not a literal. */
export function estimateCost(resource: IacResource): Estimate | undefined {
  return ESTIMATORS[resource.kind]?.(resource);
}

/** Resource kinds the cost rules know, for tests that check every rule has both languages covered. */
export const COST_KINDS: readonly string[] = Object.keys(ESTIMATORS);
