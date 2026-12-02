import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ALL_LINES } from "../src/changed-lines.js";
import { extractCdk } from "../src/cost/cdk.js";
import { analyzeCost, type ChangedIacFile } from "../src/cost/index.js";
import {
  HOURS_PER_MONTH,
  PRICED_EC2_TYPES,
  PRICED_RDS_CLASSES,
  PRICES_AS_OF,
  PRICE_LIST_PUBLISHED,
  PRICE_REGION,
  DYNAMODB_READ_CAPACITY_UNIT,
  DYNAMODB_WRITE_CAPACITY_UNIT,
  EKS_CONTROL_PLANE,
  LOAD_BALANCER,
  NAT_GATEWAY,
  ec2Price,
  monthlyUsd,
  rdsPrice,
} from "../src/cost/pricing.js";
import { severityFor } from "../src/cost/rules.js";
import { extractTerraform } from "../src/cost/terraform.js";
import type { IacObject, IacValue } from "../src/cost/values.js";

describe("pricing", () => {
  it("is a dated us-east-1 table with 730 hours per month", () => {
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(PRICE_REGION).toBe("us-east-1");
    expect(HOURS_PER_MONTH).toBe(730);
    for (const published of Object.values(PRICE_LIST_PUBLISHED)) {
      expect(published.slice(0, 10) <= PRICES_AS_OF, `${published} must not be after ${PRICES_AS_OF}`).toBe(true);
    }
  });

  it("gives every entry a positive price and the AWS price list file it came from", () => {
    const singles = [NAT_GATEWAY, ...Object.values(LOAD_BALANCER), EKS_CONTROL_PLANE, DYNAMODB_READ_CAPACITY_UNIT, DYNAMODB_WRITE_CAPACITY_UNIT];
    for (const price of singles) {
      expect(price.hourlyUsd).toBeGreaterThan(0);
      expect(price.sourceUrl).toMatch(/^https:\/\/pricing\.us-east-1\.amazonaws\.com\/offers\/v1\.0\/aws\/\w+\/current\/us-east-1\/index\.json$/);
    }
    expect(PRICED_EC2_TYPES.length).toBeGreaterThan(40);
    expect(PRICED_RDS_CLASSES.length).toBeGreaterThan(20);
    for (const type of PRICED_EC2_TYPES) {
      const price = ec2Price(type);
      expect(price?.hourlyUsd, type).toBeGreaterThan(0);
      expect(price?.sourceUrl).toContain("/AmazonEC2/");
    }
    for (const cls of PRICED_RDS_CLASSES) {
      expect(cls).toMatch(/^db\.[a-z0-9]+\.[0-9a-z]+$/);
      for (const engine of ["mysql", "postgres"] as const) {
        expect(rdsPrice(engine, cls)?.hourlyUsd, `${engine} ${cls}`).toBeGreaterThan(0);
        expect(rdsPrice(engine, cls)?.sourceUrl).toContain("/AmazonRDS/");
      }
    }
  });

  it("matches the AWS list prices read from the price list files (spot checks)", () => {
    expect(NAT_GATEWAY.hourlyUsd).toBe(0.045);
    expect(LOAD_BALANCER.application.hourlyUsd).toBe(0.0225);
    expect(LOAD_BALANCER.network.hourlyUsd).toBe(0.0225);
    expect(EKS_CONTROL_PLANE.hourlyUsd).toBe(0.1);
    expect(DYNAMODB_READ_CAPACITY_UNIT.hourlyUsd).toBe(0.00013);
    expect(DYNAMODB_WRITE_CAPACITY_UNIT.hourlyUsd).toBe(0.00065);
    expect(ec2Price("t3.micro")?.hourlyUsd).toBe(0.0104);
    expect(ec2Price("m5.large")?.hourlyUsd).toBe(0.096);
    expect(ec2Price("m5.4xlarge")?.hourlyUsd).toBe(0.768);
    expect(rdsPrice("mysql", "db.m5.large")?.hourlyUsd).toBe(0.171);
    expect(rdsPrice("postgres", "db.m5.large")?.hourlyUsd).toBe(0.178); // PostgreSQL costs more than MySQL on m5
    expect(rdsPrice("postgres", "db.t4g.small")?.hourlyUsd).toBe(rdsPrice("mysql", "db.t4g.small")?.hourlyUsd); // but not on Graviton
    expect(rdsPrice("aurora", "db.r6g.large")?.hourlyUsd).toBe(0.26);
  });

  it("rounds every price in the table, including Multi-AZ and capacity units, the way exact arithmetic does", () => {
    const hourly: number[] = [NAT_GATEWAY.hourlyUsd, EKS_CONTROL_PLANE.hourlyUsd, ...Object.values(LOAD_BALANCER).map((p) => p.hourlyUsd)];
    for (const type of PRICED_EC2_TYPES) hourly.push(ec2Price(type)?.hourlyUsd ?? 0);
    for (const cls of PRICED_RDS_CLASSES) {
      for (const engine of ["mysql", "postgres", "aurora"] as const) {
        const price = rdsPrice(engine, cls)?.hourlyUsd;
        if (price !== undefined) hourly.push(price, price * 2);
      }
    }
    for (const units of [1, 5, 25, 50, 100, 400, 500, 1000]) {
      hourly.push(DYNAMODB_READ_CAPACITY_UNIT.hourlyUsd * units, DYNAMODB_WRITE_CAPACITY_UNIT.hourlyUsd * units);
    }
    for (const price of hourly) {
      const micro = Math.round(price * 1_000_000);
      // Integer arithmetic: micro-dollars x 730 hours is exact; 1 cent is 10,000 micro-dollars; round half up.
      const exactCents = Math.floor((micro * 730 + 5_000) / 10_000);
      expect(Math.round(monthlyUsd(price) * 100), `hourly ${price}`).toBe(exactCents);
    }
    expect(hourly.length).toBeGreaterThan(200); // the check must cover the whole table, not an empty one
  });

  it("returns undefined for a type that is not in the table", () => {
    expect(ec2Price("p5.48xlarge")).toBeUndefined();
    expect(ec2Price("")).toBeUndefined();
    expect(rdsPrice("mysql", "db.x2iedn.32xlarge")).toBeUndefined();
    expect(rdsPrice("aurora", "db.t3.micro")).toBeUndefined(); // Aurora does not offer it
  });

  it("rounds monthly cost half-up to whole cents without floating-point error", () => {
    // Plain floating point lands just under the half cent here: 0.0045 x 730 x 100 = 328.49999999999994.
    expect(Math.round(0.0045 * 730 * 100) / 100).toBe(3.28);
    expect(monthlyUsd(0.0045)).toBe(3.29); // the exact value is $3.285
    expect(Math.round(0.0215 * 730 * 100) / 100).toBe(15.69);
    expect(monthlyUsd(0.0215)).toBe(15.7); // the exact value is $15.695
    expect(monthlyUsd(0.0225)).toBe(16.43);
    expect(monthlyUsd(0.045)).toBe(32.85);
    expect(monthlyUsd(0.1)).toBe(73);
    expect(monthlyUsd(0.0104)).toBe(7.59);
    expect(monthlyUsd(0.0416)).toBe(30.37);
    expect(monthlyUsd(0.768)).toBe(560.64);
    expect(monthlyUsd(0.045, 3)).toBe(98.55);
    expect(monthlyUsd(0.045, 0)).toBe(0);
    expect(monthlyUsd(0.00013 * 1000)).toBe(94.9);
    expect(monthlyUsd(0.00065 * 50)).toBe(23.73); // 23.725 rounds half up
  });
});

describe("terraform scanner", () => {
  const props = (source: string, index = 0): IacObject => {
    const resource = extractTerraform(source).resources[index];
    if (resource === undefined) throw new Error("no resource");
    return resource.props;
  };
  const field = (object: IacObject, name: string): IacValue | undefined => object.fields.get(name)?.value;

  it("ignores resource-looking text in # // and /* */ comments and in strings", () => {
    const source = [
      '# resource "aws_nat_gateway" "commented" {}', //                1
      '// resource "aws_nat_gateway" "commented2" {}', //              2
      '/* resource "aws_nat_gateway" "commented3" {', //               3
      "   count = 9", //                                               4
      "*/", //                                                         5
      'resource "aws_instance" "a" {', //                              6
      '  instance_type = "t3.micro" # trailing } brace', //            7
      `  user_data     = "echo '#!/bin/bash' // not a comment }"`, //  8
      "}", //                                                          9
    ].join("\n");
    const { resources, ok } = extractTerraform(source);
    expect(ok).toBe(true);
    expect(resources).toHaveLength(1);
    expect(resources[0]).toMatchObject({ kind: "aws_instance", id: "a", startLine: 6, endLine: 9, quantity: 1, language: "terraform" });
    const object = resources[0]?.props as IacObject;
    expect(object.fields.get("instance_type")).toMatchObject({ value: { kind: "string", value: "t3.micro" }, line: 7, endLine: 7 });
    expect(field(object, "user_data")).toEqual({ kind: "string", value: "echo '#!/bin/bash' // not a comment }" });
  });

  it("reads a heredoc as one string, keeps line numbers after it, and does not see blocks inside it", () => {
    const source = [
      'resource "aws_iam_policy" "p" {', //                    1
      "  policy = <<-EOT", //                                   2
      '    { "a": "resource \\"x\\" \\"y\\" {" }', //            3
      "  }", //                                                 4
      "  EOT", //                                               5
      '  name   = "p"', //                                      6
      "}", //                                                   7
      'resource "aws_instance" "after" {', //                   8
      '  instance_type = "t3.small"', //                        9
      "}", //                                                  10
    ].join("\n");
    const { resources, ok } = extractTerraform(source);
    expect(ok).toBe(true);
    expect(resources.map((r) => [r.id, r.startLine, r.endLine])).toEqual([
      ["p", 1, 7],
      ["after", 8, 10],
    ]);
    const policy = resources[0]?.props.fields.get("policy");
    expect(policy).toMatchObject({ line: 2, endLine: 5 });
    expect(policy?.value).toEqual({ kind: "string", value: '  { "a": "resource \\"x\\" \\"y\\" {" }\n}' });
    expect(resources[0]?.props.fields.get("name")).toMatchObject({ line: 6 });
    expect(resources[1]?.props.fields.get("instance_type")).toMatchObject({ line: 9 });
  });

  it("reads count and for_each: a literal count, a default of 1, and an unknown for anything else", () => {
    const quantity = (body: string): number | undefined =>
      extractTerraform(`resource "aws_nat_gateway" "n" {\n${body}\n}`).resources[0]?.quantity;
    expect(quantity("")).toBe(1);
    expect(quantity("  count = 3")).toBe(3);
    expect(quantity("  count = 0")).toBe(0);
    expect(quantity("  count = var.n")).toBeUndefined();
    expect(quantity("  count = local.on ? 1 : 0")).toBeUndefined();
    expect(quantity("  count = 2 + 1")).toBeUndefined();
    expect(quantity("  count = length(var.zones)")).toBeUndefined();
    expect(quantity('  for_each = toset(["a", "b"])')).toBeUndefined();
    expect(quantity("  count = -1")).toBeUndefined();
    expect(quantity("  count = 1.5")).toBeUndefined();
  });

  it("reads a string with an interpolation or directive as unknown, and an escaped one as literal", () => {
    const object = props(
      ['resource "t" "n" {', '  a = "${var.env}-x"', '  b = "a$${b}c"', '  c = "plain"', '  d = "%{ if x }a%{ endif }"', '  e = "line\\nbreak \\"q\\""', "}"].join("\n"),
    );
    expect(field(object, "a")).toEqual({ kind: "unknown" });
    expect(field(object, "b")).toEqual({ kind: "string", value: "a${b}c" });
    expect(field(object, "c")).toEqual({ kind: "string", value: "plain" });
    expect(field(object, "d")).toEqual({ kind: "unknown" });
    expect(field(object, "e")).toEqual({ kind: "string", value: 'line\nbreak "q"' });
  });

  it("reads nested blocks with their lines, and marks dynamic blocks as invisible", () => {
    const source = [
      'resource "aws_security_group" "sg" {', //  1
      '  name = "x"', //                          2
      "  ingress {", //                           3
      "    from_port = 22", //                    4
      "  }", //                                   5
      "  ingress {", //                           6
      "    from_port = 80", //                    7
      "  }", //                                   8
      '  dynamic "egress" {', //                  9
      "    for_each = [1]", //                   10
      "    content {", //                        11
      "      from_port = 0", //                  12
      "    }", //                                13
      "  }", //                                   14
      "}", //                                     15
    ].join("\n");
    const object = props(source);
    expect(object.blocks.map((b) => [b.type, b.startLine, b.endLine])).toEqual([
      ["ingress", 3, 5],
      ["ingress", 6, 8],
    ]);
    expect(object.blocks[0]?.fields.get("from_port")).toMatchObject({ value: { kind: "number", value: 22 }, line: 4 });
    expect(object.complete).toBe(true); // attributes are all known
    expect(object.blocksComplete).toBe(false); // a generated block is invisible
    expect(extractTerraform(source).ok).toBe(true);
  });

  it("reads lists, objects, numbers, booleans, jsonencode, and treats expressions as unknown", () => {
    const source = [
      'resource "aws_x" "y" {',
      '  a = [1, "two", true, ]',
      '  b = { k = "v", "q" = 2 }',
      "  c = -5",
      '  d = jsonencode({ Version = "1" })',
      '  e = lower("A")',
      "  f = null",
      "  g = var.x",
      "  h = aws_vpc.main.id",
      "  i = aws_subnet.all[*].id",
      "  j = [for s in var.list : s]",
      '  k = cond ? "a" : "b"',
      "  l = 1 + 2",
      "  m = (3)",
      "  n = {",
      "    nested = [",
      "      1,",
      "      2",
      "    ]",
      "  }",
      "}",
    ].join("\n");
    const { resources, ok } = extractTerraform(source);
    expect(ok).toBe(true);
    const object = resources[0]?.props as IacObject;
    const a = field(object, "a");
    expect(a).toMatchObject({ kind: "list", complete: true });
    expect(a?.kind === "list" && a.items).toEqual([{ kind: "number", value: 1 }, { kind: "string", value: "two" }, { kind: "boolean", value: true }]);
    const b = field(object, "b");
    expect(b?.kind === "object" && [...b.object.fields.keys()]).toEqual(["k", "q"]);
    expect(field(object, "c")).toEqual({ kind: "number", value: -5 });
    expect(field(object, "d")?.kind).toBe("object");
    for (const name of ["e", "f", "g", "h", "i", "j", "k", "l"]) expect(field(object, name), name).toEqual({ kind: "unknown" });
    expect(field(object, "m")).toEqual({ kind: "number", value: 3 });
    expect(object.fields.get("n")).toMatchObject({ line: 15, endLine: 20 });
    expect(object.fields.size).toBe(14);
  });

  it("skips every other top-level block, keeps IAM policy documents, and reads CRLF files", () => {
    const source = [
      'terraform { required_version = ">= 1.5" }',
      'provider "aws" { region = "us-east-1" }',
      'variable "v" { default = { a = 1 } }',
      'output "o" { value = aws_vpc.main.id }',
      'locals { x = { y = [1, 2] } }',
      'module "m" { source = "./m" }',
      'data "aws_ami" "x" { most_recent = true }',
      'data "aws_iam_policy_document" "doc" {',
      "  statement {",
      '    actions   = ["*"]',
      '    resources = ["*"]',
      "  }",
      "}",
      'resource "aws_instance" "z" { instance_type = "t3.micro" }',
    ].join("\r\n");
    const { resources, ok } = extractTerraform(source);
    expect(ok).toBe(true);
    expect(resources.map((r) => [r.kind, r.id, r.startLine])).toEqual([
      ["data.aws_iam_policy_document", "doc", 8],
      ["aws_instance", "z", 14],
    ]);
    expect(resources[0]?.props.blocks[0]).toMatchObject({ type: "statement", startLine: 9, endLine: 12 });
  });

  it.each([
    ["an unclosed block", 'resource "a" "b" {\n  x = 1\n'],
    ["an unterminated string", 'resource "a" "b" {\n  x = "abc\n}\n'],
    ["a stray closing brace", 'resource "a" "b" {\n}\n}\n'],
    ["a character HCL does not use", 'resource "a" "b" {\n  x = @\n}\n'],
    ["an unclosed block comment", 'resource "a" "b" {\n}\n/* never closed'],
    ["an unclosed heredoc", 'resource "a" "b" {\n  x = <<EOT\n  never closed\n}\n'],
    ["a missing value", 'resource "a" "b" {\n  x =\n}\n'],
  ])("reports the file as not clean for %s", (_name, source) => {
    expect(extractTerraform(source).ok).toBe(false);
  });

  it("returns nothing for an empty file", () => {
    expect(extractTerraform("")).toEqual({ resources: [], calls: [], ok: true });
    expect(extractTerraform("\n\n# only a comment\n")).toEqual({ resources: [], calls: [], ok: true });
  });
});

describe("cdk extractor", () => {
  const first = (source: string) => {
    const extraction = extractCdk("stack.ts", source);
    const resource = extraction.resources[0];
    if (resource === undefined) throw new Error("no resource");
    return resource;
  };
  const fieldOf = (object: IacObject, name: string): IacValue | undefined => object.fields.get(name)?.value;

  it("resolves a construct through each style of aws-cdk-lib import", () => {
    const kinds = (header: string, body: string): string[] => extractCdk("s.ts", `${header}\n${body}`).resources.map((r) => r.kind);
    expect(kinds('import * as ec2 from "aws-cdk-lib/aws-ec2";', 'new ec2.Vpc(this, "V", {});')).toEqual(["ec2.Vpc"]);
    expect(kinds('import { Vpc } from "aws-cdk-lib/aws-ec2";', 'new Vpc(this, "V", {});')).toEqual(["ec2.Vpc"]);
    expect(kinds('import { Vpc as MyVpc } from "aws-cdk-lib/aws-ec2";', 'new MyVpc(this, "V", {});')).toEqual(["ec2.Vpc"]);
    expect(kinds('import { aws_ec2 as ec2 } from "aws-cdk-lib";', 'new ec2.Vpc(this, "V", {});')).toEqual(["ec2.Vpc"]);
    expect(kinds('import * as cdk from "aws-cdk-lib";', 'new cdk.aws_ec2.Vpc(this, "V", {});')).toEqual(["ec2.Vpc"]);
    expect(kinds('import * as elb from "aws-cdk-lib/aws-elasticloadbalancingv2";', 'new elb.ApplicationLoadBalancer(this, "A", {});')).toEqual(["elbv2.ApplicationLoadBalancer"]);
    expect(kinds('import { aws_elasticloadbalancingv2 as elb } from "aws-cdk-lib";', 'new elb.NetworkLoadBalancer(this, "A", {});')).toEqual(["elbv2.NetworkLoadBalancer"]);
    expect(kinds('import ec2 from "aws-cdk-lib/aws-ec2";', 'new ec2.Vpc(this, "V", {});')).toEqual(["ec2.Vpc"]);
  });

  it("ignores core constructs, other libraries, and files that do not use aws-cdk-lib", () => {
    expect(extractCdk("s.ts", 'import * as cdk from "aws-cdk-lib";\nnew cdk.Stack(app, "S");\nnew cdk.CfnOutput(this, "O", {});').resources).toEqual([]);
    expect(extractCdk("s.ts", 'import { Stack } from "aws-cdk-lib";\nnew Stack(app, "S");').resources).toEqual([]);
    expect(extractCdk("s.ts", 'import { Vpc } from "other-lib";\nnew Vpc(this, "V", {});').resources).toEqual([]);
    expect(extractCdk("s.ts", 'import * as ec2 from "not-aws-cdk-lib/aws-ec2";\nnew ec2.Vpc(this, "V", {});').resources).toEqual([]);
    expect(extractCdk("s.ts", 'new Vpc(this, "V", {});')).toEqual({ resources: [], calls: [], ok: true });
    expect(extractCdk("s.ts", '// aws-cdk-lib is mentioned here\nconst x = 1;')).toEqual({ resources: [], calls: [], ok: true });
  });

  it("reads literal props, enum-style accesses, and calls, and everything else as unknown", () => {
    const source = [
      'import * as ec2 from "aws-cdk-lib/aws-ec2";', //                                       1
      "const shared = { maxAzs: 3 };", //                                                      2
      'new ec2.Instance(this, "W", {', //                                                      3
      "  vpc,", //                                                                             4
      "  count: 2 as number,", //                                                              5
      "  neg: -1,", //                                                                         6
      '  flag: true,', //                                                                      7
      '  name: `plain`,', //                                                                   8
      "  type: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.SMALL),", //          9
      "  legacy: new ec2.InstanceType('t3.nano'),", //                                        10
      "  member: ec2.SubnetType.PUBLIC,", //                                                  11
      "  list: [1, 2],", //                                                                   12
      "  spread: [...shared.list],", //                                                       13
      "  fromVar: process.env.X,", //                                                         14
      "  nested: { a: 1 },", //                                                               15
      "  multi: {", //                                                                        16
      "    b: 2,", //                                                                         17
      "  },", //                                                                              18
      "} satisfies ec2.InstanceProps);", //                                                   19
    ].join("\n");
    const resource = first(source);
    const p = resource.props;
    expect(fieldOf(p, "count")).toEqual({ kind: "number", value: 2 });
    expect(fieldOf(p, "neg")).toEqual({ kind: "number", value: -1 });
    expect(fieldOf(p, "flag")).toEqual({ kind: "boolean", value: true });
    expect(fieldOf(p, "name")).toEqual({ kind: "string", value: "plain" });
    expect(fieldOf(p, "type")).toMatchObject({ kind: "call", callee: "ec2.InstanceType.of", isNew: false });
    expect(fieldOf(p, "type")).toMatchObject({
      args: [
        { kind: "member", path: ["ec2", "InstanceClass", "T3"] },
        { kind: "member", path: ["ec2", "InstanceSize", "SMALL"] },
      ],
    });
    expect(fieldOf(p, "legacy")).toMatchObject({ kind: "call", callee: "ec2.InstanceType", isNew: true, args: [{ kind: "string", value: "t3.nano" }] });
    expect(fieldOf(p, "member")).toEqual({ kind: "member", path: ["ec2", "SubnetType", "PUBLIC"] });
    expect(fieldOf(p, "list")).toMatchObject({ kind: "list", complete: true });
    expect(fieldOf(p, "spread")).toMatchObject({ kind: "list", complete: false });
    expect(fieldOf(p, "fromVar")).toEqual({ kind: "unknown" });
    expect(p.fields.get("multi")).toMatchObject({ line: 16, endLine: 18 });
    expect(resource).toMatchObject({ kind: "ec2.Instance", id: "W", startLine: 3, endLine: 19, quantity: 1, language: "cdk" });
  });

  it("marks a props object incomplete after a spread or a computed key, so an absent prop is not a default", () => {
    const complete = (props: string): boolean => first(`import * as ec2 from "aws-cdk-lib/aws-ec2";\nnew ec2.Vpc(this, "V", ${props});`).props.complete;
    expect(complete("{ maxAzs: 2 }")).toBe(true);
    expect(complete("{}")).toBe(true);
    expect(complete("{ ...shared }")).toBe(false);
    expect(complete("{ maxAzs: 2, ...shared }")).toBe(false);
    expect(complete("{ [key]: 2 }")).toBe(false);
    expect(complete("props")).toBe(false); // props passed as a variable
    expect(first('import * as ec2 from "aws-cdk-lib/aws-ec2";\nnew ec2.Vpc(this, "V");').props.complete).toBe(true); // no props argument at all
  });

  it("gives an unknown quantity to a construct inside a loop, a branch, a short-circuit, or a callback", () => {
    const quantities = (body: string): Array<number | undefined> =>
      extractCdk("s.ts", `import * as ec2 from "aws-cdk-lib/aws-ec2";\n${body}`).resources.map((r) => r.quantity);
    const make = 'new ec2.Vpc(this, "V", {});';
    expect(quantities(make)).toEqual([1]);
    expect(quantities(`for (const n of names) { ${make} }`)).toEqual([undefined]);
    expect(quantities(`for (let i = 0; i < 3; i++) ${make}`)).toEqual([undefined]);
    expect(quantities(`while (go()) { ${make} }`)).toEqual([undefined]);
    expect(quantities(`if (isProd) { ${make} }`)).toEqual([undefined]);
    expect(quantities(`if (isProd) {} else { ${make} }`)).toEqual([undefined]);
    expect(quantities(`isProd && ${make}`)).toEqual([undefined]);
    expect(quantities(`isProd ? ${make} : undefined`)).toEqual([undefined]);
    expect(quantities(`names.forEach((n) => { ${make} });`)).toEqual([undefined]);
    expect(quantities(`switch (x) { case 1: ${make} }`)).toEqual([undefined]);
    expect(quantities(`const f = () => { ${make} };`)).toEqual([1]); // a function body that is only declared
    expect(quantities(`const cond = isProd; ${make}`)).toEqual([1]);
  });

  it("takes the ID only when it is a literal, and the last argument as the props", () => {
    const resource = first('import * as ec2 from "aws-cdk-lib/aws-ec2";\nnew ec2.Vpc(this, `V${n}`, { maxAzs: 2 });');
    expect(resource.id).toBeUndefined();
    expect(fieldOf(resource.props, "maxAzs")).toEqual({ kind: "number", value: 2 });
    expect(first('import * as ec2 from "aws-cdk-lib/aws-ec2";\nnew ec2.Vpc(this, "Static", {});').id).toBe("Static");
  });

  it("records the ingress calls the security rules read", () => {
    const { calls } = extractCdk(
      "s.ts",
      ['import * as ec2 from "aws-cdk-lib/aws-ec2";', "sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(22));", "sg.connections.allowFromAnyIpv4(ec2.Port.tcp(443));", "sg.other(1);"].join("\n"),
    );
    expect(calls.map((c) => [c.method, c.line])).toEqual([["addIngressRule", 2], ["allowFromAnyIpv4", 3]]);
    expect(calls[0]?.args[0]).toMatchObject({ kind: "call", callee: "ec2.Peer.anyIpv4" });
    expect(calls[0]?.args[1]).toMatchObject({ kind: "call", callee: "ec2.Port.tcp", args: [{ kind: "number", value: 22 }] });
  });

  it("reports a file with a syntax error as not clean", () => {
    expect(extractCdk("s.ts", 'import * as ec2 from "aws-cdk-lib/aws-ec2";\nnew ec2.Vpc(this, "V", {').ok).toBe(false);
    expect(extractCdk("s.ts", 'import * as ec2 from "aws-cdk-lib/aws-ec2";\nnew ec2.Vpc(this, "V", {});').ok).toBe(true);
  });
});

describe("severity by monthly delta", () => {
  it.each([
    [100, "CRITICAL"],
    [100.01, "CRITICAL"],
    [545.46, "CRITICAL"],
    [99.99, "HIGH"],
    [20, "HIGH"],
    [20.01, "HIGH"],
    [19.99, "MEDIUM"],
    [0.01, "MEDIUM"],
  ])("a delta of $%d is %s", (delta, expected) => {
    expect(severityFor(delta)).toBe(expected);
  });

  it("is applied to a real resource at the boundary: 1 NAT gateway is $32.85, and 3 NAT gateways is $98.55", () => {
    const file = (count: number): ChangedIacFile => ({
      path: "n.tf",
      status: "added",
      headText: `resource "aws_nat_gateway" "n" {\n  count = ${count}\n}\n`,
      baseText: undefined,
      changed: ALL_LINES,
    });
    expect(analyzeCost({ changedIacFiles: [file(1)] }).candidates[0]?.severity).toBe("HIGH"); // $32.85
    expect(analyzeCost({ changedIacFiles: [file(3)] }).candidates[0]?.severity).toBe("HIGH"); // $98.55
    expect(analyzeCost({ changedIacFiles: [file(4)] }).candidates[0]?.severity).toBe("CRITICAL"); // $131.40
    expect(analyzeCost({ changedIacFiles: [file(0)] }).candidates).toEqual([]); // no cost, no finding
  });
});

describe("Property 8: cost delta", () => {
  /** A small Terraform resource the oracle below can price by hand. Prices are whole cents from the AWS list. */
  type Spec =
    | { readonly t: "nat"; readonly count: number }
    | { readonly t: "ec2"; readonly type: "t3.micro" | "t3.medium" | "m5.large" | "m5.xlarge" }
    | { readonly t: "alb" }
    | { readonly t: "eks" };

  const cents: Record<string, number> = {
    "t3.micro": 759, // 0.0104 x 730 = 7.592
    "t3.medium": 3037, // 0.0416 x 730 = 30.368
    "m5.large": 7008, // 0.096 x 730
    "m5.xlarge": 14016, // 0.192 x 730
  };
  const oracle = (spec: Spec): number =>
    spec.t === "nat" ? 3285 * spec.count : spec.t === "ec2" ? (cents[spec.type] as number) : spec.t === "alb" ? 1643 : 7300;

  const render = (id: string, spec: Spec): string => {
    switch (spec.t) {
      case "nat":
        return `resource "aws_nat_gateway" "${id}" {\n  count         = ${spec.count}\n  subnet_id     = "s"\n}\n`;
      case "ec2":
        return `resource "aws_instance" "${id}" {\n  ami           = "ami-1"\n  instance_type = "${spec.type}"\n}\n`;
      case "alb":
        return `resource "aws_lb" "${id}" {\n  name = "x"\n}\n`;
      case "eks":
        return `resource "aws_eks_cluster" "${id}" {\n  name = "x"\n}\n`;
    }
  };

  const specArb: fc.Arbitrary<Spec> = fc.oneof(
    fc.record({ t: fc.constant("nat" as const), count: fc.integer({ min: 0, max: 6 }) }),
    fc.record({ t: fc.constant("ec2" as const), type: fc.constantFrom("t3.micro" as const, "t3.medium" as const, "m5.large" as const, "m5.xlarge" as const) }),
    fc.constant({ t: "alb" as const }),
    fc.constant({ t: "eks" as const }),
  );
  /** Resources keyed by a unique logical ID, so head and base can share, drop, and add IDs. */
  const fileArb = fc.uniqueArray(fc.tuple(fc.constantFrom("a", "b", "c", "d", "e", "f"), specArb), { selector: ([id]) => id, maxLength: 6 });

  const textOf = (resources: ReadonlyArray<readonly [string, Spec]>): string => resources.map(([id, spec]) => render(id, spec)).join("\n");
  const fileOf = (headText: string, baseText: string): ChangedIacFile => ({ path: "main.tf", status: "modified", headText, baseText, changed: ALL_LINES });

  it("is zero, with no cost finding, when head and base are identical", () => {
    fc.assert(
      fc.property(fileArb, (resources) => {
        const text = textOf(resources);
        const result = analyzeCost({ changedIacFiles: [fileOf(text, text)] });
        expect(result.estMonthlyDeltaUsd).toBe(0);
        expect(result.deltas.every((d) => d.deltaCents === 0)).toBe(true);
        expect(result.candidates.filter((c) => c.category === "cost")).toEqual([]);
      }),
    );
  });

  it("totals the per-resource deltas, and equals head price minus base price for any pair of files", () => {
    fc.assert(
      fc.property(fileArb, fileArb, (head, base) => {
        const result = analyzeCost({ changedIacFiles: [fileOf(textOf(head), textOf(base))] });
        const sum = result.deltas.reduce((total, d) => total + d.deltaCents, 0);
        const expectedCents = head.reduce((total, [, s]) => total + oracle(s), 0) - base.reduce((total, [, s]) => total + oracle(s), 0);
        expect(result.estMonthlyDeltaUsd).toBe(sum / 100);
        expect(sum).toBe(expectedCents);
      }),
      { numRuns: 300 },
    );
  });

  it("totals across several files, whatever their order", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fileArb, fileArb), { minLength: 1, maxLength: 4 }), (pairs) => {
        const files = pairs.map(([head, base], i): ChangedIacFile => ({ ...fileOf(textOf(head), textOf(base)), path: `f${i}.tf` }));
        const total = analyzeCost({ changedIacFiles: files }).estMonthlyDeltaUsd;
        const expected = pairs.reduce(
          (sum, [head, base]) => sum + head.reduce((t, [, s]) => t + oracle(s), 0) - base.reduce((t, [, s]) => t + oracle(s), 0),
          0,
        );
        expect(total).toBe(expected / 100);
        expect(analyzeCost({ changedIacFiles: [...files].reverse() }).estMonthlyDeltaUsd).toBe(total);
      }),
      { numRuns: 100 },
    );
  });

  it("matches resources by kind and logical ID, so a changed price of one resource is one delta", () => {
    const base = 'resource "aws_instance" "a" {\n  instance_type = "t3.micro"\n}\n';
    const head = 'resource "aws_instance" "a" {\n  instance_type = "m5.xlarge"\n}\n';
    const result = analyzeCost({ changedIacFiles: [fileOf(head, base)] });
    expect(result.deltas).toEqual([{ file: "main.tf", kind: "aws_instance", id: "a", deltaCents: 14016 - 759 }]);
  });

  it("leaves a file out when its base version was not fetched, instead of counting all of it as new", () => {
    const head = textOf([["a", { t: "nat", count: 3 }]]);
    const missingBase: ChangedIacFile = { path: "main.tf", status: "modified", headText: head, baseText: undefined, changed: ALL_LINES };
    expect(analyzeCost({ changedIacFiles: [missingBase] })).toMatchObject({ candidates: [], estMonthlyDeltaUsd: 0, deltas: [] });
  });

  it("leaves a file out when either version does not parse, instead of reading missing resources as a deletion", () => {
    const good = textOf([["a", { t: "nat", count: 3 }]]);
    const broken = `${good}\nresource "aws_instance" "b" {\n`;
    expect(analyzeCost({ changedIacFiles: [fileOf(broken, good)] })).toMatchObject({ deltas: [], estMonthlyDeltaUsd: 0 });
    expect(analyzeCost({ changedIacFiles: [fileOf(good, broken)] })).toMatchObject({ deltas: [], estMonthlyDeltaUsd: 0 });
  });
});
