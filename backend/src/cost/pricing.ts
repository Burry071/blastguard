/**
 * Static AWS on-demand list prices for the cost rules. Pure data: nothing here is fetched at run time.
 *
 * Source: the AWS Price List bulk files, one per service, region `us-east-1` (US East (N. Virginia)).
 * Every price below was read from those files on 2026-12-01; the files' own publication dates are in
 * `PRICE_LIST_PUBLISHED`. Each entry returned by this module carries the URL of the file it came from.
 *
 * What is priced, and what is not:
 * - Instances are Linux, shared tenancy, on-demand. Windows, licensed engines, Reserved Instances, Savings
 *   Plans, and Spot cost differently, so these figures are list prices, not a bill.
 * - Only the always-on hourly charge is priced. Data processing (NAT gateway per GB, load balancer LCUs),
 *   storage, I/O, and requests depend on traffic and are left out.
 * - DynamoDB capacity ignores the account-level free allotment (25 RCU and 25 WCU), so a table is never
 *   under-counted.
 * - RDS Multi-AZ is priced as twice single-AZ. AWS lists Multi-AZ within rounding of 2x (for example
 *   db.t4g.small is $0.065 against 2 x $0.032), a difference of under a dollar a month.
 * - MySQL and MariaDB share one price; PostgreSQL costs more on Intel and AMD classes, so it has its own
 *   table; Aurora is priced at the standard-storage on-demand rate.
 *
 * Bump `RULESET_VERSION` in contracts.ts whenever any value in this file changes.
 */

/** The date these prices were read from the AWS price list files. */
export const PRICES_AS_OF = "2026-12-01";
export const PRICE_REGION = "us-east-1";
/** Hours per month used by every monthly figure: 365 days x 24 hours / 12 months. */
export const HOURS_PER_MONTH = 730;

/** Publication date of each AWS price list file at the time the prices were read. */
export const PRICE_LIST_PUBLISHED = {
  AmazonEC2: "2026-12-01T00:46:33Z",
  AmazonRDS: "2026-11-27T00:38:42Z",
  AWSELB: "2026-11-25T18:58:32Z",
  AmazonEKS: "2026-11-11T15:35:57Z",
  AmazonDynamoDB: "2026-11-25T15:02:09Z",
} as const;

export interface Price {
  /** On-demand USD per hour (or per capacity unit per hour). */
  readonly hourlyUsd: number;
  /** The AWS price list file this price comes from. */
  readonly sourceUrl: string;
}

const priceListUrl = (offer: keyof typeof PRICE_LIST_PUBLISHED): string =>
  `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/${offer}/current/us-east-1/index.json`;

/**
 * USD per month, rounded half-up to whole cents. The hourly price is first converted to integer
 * micro-dollars, so the 730-hour product is exact. Plain floating-point arithmetic can land just under a
 * half cent: `0.0045 * 730 * 100` is 328.49999999999994, which rounds to $3.28 where the exact $3.285
 * rounds to $3.29. No price in the table below does this today (a test checks all of them), so the
 * integer path guards against a future price update that would. Every AWS price here has at most
 * 6 decimals, so the conversion is exact.
 */
export function monthlyUsd(hourlyUsd: number, quantity = 1): number {
  const microDollarsPerHour = Math.round(hourlyUsd * 1_000_000);
  const monthlyMicroDollars = microDollarsPerHour * HOURS_PER_MONTH * quantity;
  return Math.round(monthlyMicroDollars / 10_000) / 100;
}

function priced(sourceUrl: string, hourly: Readonly<Record<string, number>>): ReadonlyMap<string, Price> {
  return new Map(Object.entries(hourly).map(([name, hourlyUsd]) => [name, { hourlyUsd, sourceUrl }]));
}

// ---- NAT gateway (price list: AmazonEC2, product family "NAT Gateway", usage type NatGateway-Hours) ----
export const NAT_GATEWAY: Price = { hourlyUsd: 0.045, sourceUrl: priceListUrl("AmazonEC2") };

// ---- Elastic Load Balancing (price list: AWSELB, usage type LoadBalancerUsage) ----
export const LOAD_BALANCER: Readonly<Record<"application" | "network" | "gateway", Price>> = {
  application: { hourlyUsd: 0.0225, sourceUrl: priceListUrl("AWSELB") },
  network: { hourlyUsd: 0.0225, sourceUrl: priceListUrl("AWSELB") },
  gateway: { hourlyUsd: 0.0125, sourceUrl: priceListUrl("AWSELB") },
};

// ---- EKS control plane, standard support (price list: AmazonEKS, usage type perCluster) ----
export const EKS_CONTROL_PLANE: Price = { hourlyUsd: 0.1, sourceUrl: priceListUrl("AmazonEKS") };

// ---- DynamoDB provisioned capacity (price list: AmazonDynamoDB) ----
export const DYNAMODB_READ_CAPACITY_UNIT: Price = { hourlyUsd: 0.00013, sourceUrl: priceListUrl("AmazonDynamoDB") };
export const DYNAMODB_WRITE_CAPACITY_UNIT: Price = { hourlyUsd: 0.00065, sourceUrl: priceListUrl("AmazonDynamoDB") };

// ---- Copied from the price list files named above. To refresh: re-read every value from the current
// ---- files, update PRICES_AS_OF and PRICE_LIST_PUBLISHED, and bump RULESET_VERSION in contracts.ts.
const EC2_HOURLY: Readonly<Record<string, number>> = {
  "t3.nano": 0.0052,
  "t3.micro": 0.0104,
  "t3.small": 0.0208,
  "t3.medium": 0.0416,
  "t3.large": 0.0832,
  "t3.xlarge": 0.1664,
  "t3.2xlarge": 0.3328,
  "t4g.nano": 0.0042,
  "t4g.micro": 0.0084,
  "t4g.small": 0.0168,
  "t4g.medium": 0.0336,
  "t4g.large": 0.0672,
  "t4g.xlarge": 0.1344,
  "t4g.2xlarge": 0.2688,
  "m5.large": 0.096,
  "m5.xlarge": 0.192,
  "m5.2xlarge": 0.384,
  "m5.4xlarge": 0.768,
  "m6i.large": 0.096,
  "m6i.xlarge": 0.192,
  "m6i.2xlarge": 0.384,
  "m6i.4xlarge": 0.768,
  "m6g.large": 0.077,
  "m6g.xlarge": 0.154,
  "m6g.2xlarge": 0.308,
  "m7g.large": 0.0816,
  "m7g.xlarge": 0.1632,
  "m7g.2xlarge": 0.3264,
  "c5.large": 0.085,
  "c5.xlarge": 0.17,
  "c5.2xlarge": 0.34,
  "c5.4xlarge": 0.68,
  "c6i.large": 0.085,
  "c6i.xlarge": 0.17,
  "c6i.2xlarge": 0.34,
  "c6g.large": 0.068,
  "c6g.xlarge": 0.136,
  "c7g.large": 0.0725,
  "c7g.xlarge": 0.145,
  "r5.large": 0.126,
  "r5.xlarge": 0.252,
  "r5.2xlarge": 0.504,
  "r5.4xlarge": 1.008,
  "r6i.large": 0.126,
  "r6i.xlarge": 0.252,
  "r6i.2xlarge": 0.504,
  "r6g.large": 0.1008,
  "r6g.xlarge": 0.2016,
  "r7g.large": 0.1071,
  "r7g.xlarge": 0.2142,
};

const RDS_MYSQL_HOURLY: Readonly<Record<string, number>> = {
  "db.t3.micro": 0.017,
  "db.t3.small": 0.034,
  "db.t3.medium": 0.068,
  "db.t3.large": 0.136,
  "db.t4g.micro": 0.016,
  "db.t4g.small": 0.032,
  "db.t4g.medium": 0.065,
  "db.t4g.large": 0.129,
  "db.m5.large": 0.171,
  "db.m5.xlarge": 0.342,
  "db.m5.2xlarge": 0.684,
  "db.m5.4xlarge": 1.368,
  "db.m6g.large": 0.152,
  "db.m6g.xlarge": 0.304,
  "db.m6i.large": 0.171,
  "db.m6i.xlarge": 0.342,
  "db.m7g.large": 0.168,
  "db.m7g.xlarge": 0.337,
  "db.r5.large": 0.24,
  "db.r5.xlarge": 0.48,
  "db.r5.2xlarge": 0.96,
  "db.r6g.large": 0.215,
  "db.r6g.xlarge": 0.43,
  "db.r6i.large": 0.24,
  "db.r6i.xlarge": 0.48,
  "db.r7g.large": 0.239,
  "db.r7g.xlarge": 0.478,
};

const RDS_POSTGRES_HOURLY: Readonly<Record<string, number>> = {
  "db.t3.micro": 0.018,
  "db.t3.small": 0.036,
  "db.t3.medium": 0.072,
  "db.t3.large": 0.145,
  "db.t4g.micro": 0.016,
  "db.t4g.small": 0.032,
  "db.t4g.medium": 0.065,
  "db.t4g.large": 0.129,
  "db.m5.large": 0.178,
  "db.m5.xlarge": 0.356,
  "db.m5.2xlarge": 0.712,
  "db.m5.4xlarge": 1.424,
  "db.m6g.large": 0.159,
  "db.m6g.xlarge": 0.318,
  "db.m6i.large": 0.178,
  "db.m6i.xlarge": 0.356,
  "db.m7g.large": 0.168,
  "db.m7g.xlarge": 0.337,
  "db.r5.large": 0.25,
  "db.r5.xlarge": 0.5,
  "db.r5.2xlarge": 1,
  "db.r6g.large": 0.225,
  "db.r6g.xlarge": 0.45,
  "db.r6i.large": 0.25,
  "db.r6i.xlarge": 0.5,
  "db.r7g.large": 0.239,
  "db.r7g.xlarge": 0.478,
};

const RDS_AURORA_HOURLY: Readonly<Record<string, number>> = {
  "db.t3.medium": 0.082,
  "db.t3.large": 0.164,
  "db.t4g.medium": 0.073,
  "db.t4g.large": 0.146,
  "db.r5.large": 0.29,
  "db.r5.xlarge": 0.58,
  "db.r5.2xlarge": 1.16,
  "db.r6g.large": 0.26,
  "db.r6g.xlarge": 0.519,
  "db.r6i.large": 0.29,
  "db.r6i.xlarge": 0.58,
  "db.r7g.large": 0.276,
  "db.r7g.xlarge": 0.553,
};

const EC2_PRICES = priced(priceListUrl("AmazonEC2"), EC2_HOURLY);
const RDS_MYSQL_PRICES = priced(priceListUrl("AmazonRDS"), RDS_MYSQL_HOURLY);
const RDS_POSTGRES_PRICES = priced(priceListUrl("AmazonRDS"), RDS_POSTGRES_HOURLY);
const RDS_AURORA_PRICES = priced(priceListUrl("AmazonRDS"), RDS_AURORA_HOURLY);

/** EC2 on-demand price for an instance type such as `t3.medium`, or `undefined` when it is not in the table. */
export function ec2Price(instanceType: string): Price | undefined {
  return EC2_PRICES.get(instanceType);
}

/** Engine families that share a price: MySQL and MariaDB, PostgreSQL, and Aurora (either edition). */
export type RdsEngineFamily = "mysql" | "postgres" | "aurora";

/** Single-AZ RDS price for an instance class such as `db.m5.large`, or `undefined` when it is not in the table. */
export function rdsPrice(engine: RdsEngineFamily, instanceClass: string): Price | undefined {
  const table = engine === "postgres" ? RDS_POSTGRES_PRICES : engine === "aurora" ? RDS_AURORA_PRICES : RDS_MYSQL_PRICES;
  return table.get(instanceClass);
}

/** Every instance type and class the table prices, for tests that check the table against the rules. */
export const PRICED_EC2_TYPES: readonly string[] = [...EC2_PRICES.keys()];
export const PRICED_RDS_CLASSES: readonly string[] = [...RDS_MYSQL_PRICES.keys()];
