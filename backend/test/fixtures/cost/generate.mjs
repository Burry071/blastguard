// Regenerates backend/test/fixtures/cost/infra-repo/scenarios/*.diff from infra-repo/tree.
// Run from anywhere:  node backend/test/fixtures/cost/generate.mjs
// See ../generate-lib.mjs for how a scenario becomes a real `git diff`.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, move, remove, replace, write } from "../generate-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const CDK = "infra/lib/platform-stack.ts";
const LEGACY_CDK = "infra/lib/legacy-stack.ts";
const TF = "terraform/main.tf";
const LEGACY_TF = "terraform/legacy.tf";

/** Inserts `text` before the closing of the CDK constructor. */
const addToCdkStack = (text) => replace(CDK, "      resources: [\"arn:aws:s3:::assets/*\"],\n    });\n", `      resources: ["arn:aws:s3:::assets/*"],\n    });\n${text}`);

/** Appends `text` to the end of the Terraform main file. */
const appendTf = (text) => replace(TF, '        Resource = ["arn:aws:s3:::blastguard-assets/*"]\n      }\n    ]\n  })\n}\n', `        Resource = ["arn:aws:s3:::blastguard-assets/*"]\n      }\n    ]\n  })\n}\n${text}`);

const SCENARIOS = {
  // ---------------------------------------------------------------- CDK: cost
  // 1 NAT gateway -> 3: $32.85 -> $98.55, delta +$65.70 (HIGH)
  "cdk-nat-three-azs": [replace(CDK, "      maxAzs: 2,\n      natGateways: 1,\n", "      maxAzs: 3,\n      natGateways: 3,\n")],
  // A new VPC with no natGateways prop gets one NAT per AZ (2): +$65.70 (HIGH)
  "cdk-new-vpc-default-nat": [addToCdkStack('\n    new ec2.Vpc(this, "Analytics", { maxAzs: 2 });\n')],
  // 1 NAT gateway -> none: -$32.85, no finding
  "cdk-vpc-no-nat": [replace(CDK, "      natGateways: 1,\n", "      natGateways: 0,\n")],
  // t3.small ($15.18) -> m5.4xlarge ($560.64): +$545.46 (CRITICAL)
  "cdk-instance-resize": [replace(CDK, "ec2.InstanceClass.T3, ec2.InstanceSize.SMALL", "ec2.InstanceClass.M5, ec2.InstanceSize.XLARGE4")],
  // postgres db.t4g.small ($23.36) -> db.m5.xlarge Multi-AZ (2 x $259.88): +$496.40 (CRITICAL)
  "cdk-database-multiaz": [
    replace(
      CDK,
      "      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.SMALL),\n      storageEncrypted: true,\n",
      "      instanceType: ec2.InstanceType.of(ec2.InstanceClass.M5, ec2.InstanceSize.XLARGE),\n      multiAz: true,\n      storageEncrypted: true,\n",
    ),
  ],
  // on-demand -> 1000 RCU + 500 WCU provisioned: $94.90 + $237.25 = +$332.15 (CRITICAL)
  "cdk-dynamodb-provisioned": [
    replace(
      CDK,
      "      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,\n",
      "      billingMode: dynamodb.BillingMode.PROVISIONED,\n      readCapacity: 1000,\n      writeCapacity: 500,\n",
    ),
  ],
  // New ALB (+$16.43, MEDIUM) and an EKS cluster with CDK's default capacity:
  // $73.00 control plane + 2 x m5.large ($70.08) = +$213.16 (CRITICAL). Total +$229.59.
  "cdk-new-alb-and-eks": [
    replace(CDK, 'import * as s3 from "aws-cdk-lib/aws-s3";\n', 'import * as s3 from "aws-cdk-lib/aws-s3";\nimport * as eks from "aws-cdk-lib/aws-eks";\n'),
    addToCdkStack(
      '\n    new elbv2.ApplicationLoadBalancer(this, "InternalAlb", { vpc, internetFacing: false });\n\n    new eks.Cluster(this, "Compute", { vpc, version: eks.KubernetesVersion.V1_31 });\n',
    ),
  ],
  // Aurora writer + reader r6g.xlarge (2 x $378.87) = +$757.74; TableV2 with fixed 100 RCU and autoscaled 50..500 WCU
  // priced at its floor: $9.49 + $23.73 = +$33.22 (HIGH)
  "cdk-aurora-and-tablev2": [
    addToCdkStack(`
    new rds.DatabaseCluster(this, "Warehouse", {
      vpc,
      engine: rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_16_4 }),
      writer: rds.ClusterInstance.provisioned("Writer", {
        instanceType: ec2.InstanceType.of(ec2.InstanceClass.R6G, ec2.InstanceSize.XLARGE),
      }),
      readers: [
        rds.ClusterInstance.provisioned("Reader", {
          instanceType: ec2.InstanceType.of(ec2.InstanceClass.R6G, ec2.InstanceSize.XLARGE),
        }),
      ],
      storageEncrypted: true,
    });

    new dynamodb.TableV2(this, "Events", {
      partitionKey: { name: "id", type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.provisioned({
        readCapacity: dynamodb.Capacity.fixed(100),
        writeCapacity: dynamodb.Capacity.autoscaled({ minCapacity: 50, maxCapacity: 500 }),
      }),
    });
`),
  ],

  // ------------------------------------------------------------ CDK: security
  // Every SEC rule, once, on new lines. The database is a cheap t4g.micro ($11.68, MEDIUM).
  "cdk-security-new-risks": [
    addToCdkStack(`
    new s3.Bucket(this, "Uploads", {
      publicReadAccess: true,
    });

    new s3.Bucket(this, "Exports", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ACLS,
    });

    const rdp = new ec2.SecurityGroup(this, "Rdp", { vpc });
    rdp.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(3389));

    new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["*"],
      resources: ["*"],
    });

    new rds.DatabaseInstance(this, "Scratch", {
      vpc,
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      publiclyAccessible: true,
      storageEncrypted: false,
    });
`),
  ],
  // Same shapes as the risky scenario, made safe: nothing should be reported.
  "cdk-security-safe-additions": [
    addToCdkStack(`
    new s3.Bucket(this, "Uploads", {
      publicReadAccess: false,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });

    const web = new ec2.SecurityGroup(this, "Web", { vpc });
    web.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443));
    web.addIngressRule(ec2.Peer.ipv4("10.0.0.0/16"), ec2.Port.tcp(3389));

    new iam.PolicyStatement({
      actions: ["s3:*"],
      resources: ["*"],
    });

    new iam.PolicyStatement({
      effect: iam.Effect.DENY,
      actions: ["*"],
      resources: ["*"],
    });

    new rds.DatabaseInstance(this, "Scratch", {
      vpc,
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      publiclyAccessible: false,
      storageEncrypted: true,
    });

    new ec2.Instance(this, "Tiny", {
      vpc,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
    });
`),
  ],
  // Values the extractor cannot read: it must not guess a risk or a price.
  "cdk-unresolvable-values": [
    addToCdkStack(`
    const sharedProps = { maxAzs: 3 };
    new ec2.Vpc(this, "FromSpread", { ...sharedProps });
    new ec2.Vpc(this, "FromVariable", { natGateways: Number(process.env.NAT_COUNT) });

    const isProd = this.node.tryGetContext("prod") === true;
    const cidr = String(this.node.tryGetContext("cidr"));
    new s3.Bucket(this, "Dynamic", { publicReadAccess: isProd });
    const dynamic = new ec2.SecurityGroup(this, "Dynamic", { vpc });
    dynamic.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.tcp(22));

    new ec2.Instance(this, "Configured", {
      vpc,
      instanceType: new ec2.InstanceType(String(this.node.tryGetContext("type"))),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
    });

    for (const name of ["a", "b", "c"]) {
      new elbv2.NetworkLoadBalancer(this, \`Nlb\${name}\`, { vpc });
    }
    if (isProd) {
      new ec2.Vpc(this, "ProdOnly", { maxAzs: 3, natGateways: 3 });
    }
`),
  ],
  // The PR fixes every risk in the legacy stack: nothing should be reported.
  "cdk-security-fixes": [
    replace(LEGACY_CDK, "      publicReadAccess: true,\n", "      publicReadAccess: false,\n"),
    replace(LEGACY_CDK, "ec2.Peer.anyIpv4(), ec2.Port.tcp(22)", 'ec2.Peer.ipv4("10.0.0.0/16"), ec2.Port.tcp(22)'),
    replace(LEGACY_CDK, '      actions: ["*"],\n      resources: ["*"],\n', '      actions: ["s3:GetObject"],\n      resources: ["arn:aws:s3:::legacy/*"],\n'),
    replace(LEGACY_CDK, "      publiclyAccessible: true,\n      storageEncrypted: false,\n", "      publiclyAccessible: false,\n      storageEncrypted: true,\n"),
  ],

  // ----------------------------------- CDK: the PR touches a file full of old risks
  // Only the comment changes.
  "cdk-legacy-comment-only": [replace(LEGACY_CDK, "// Owned by the data team. Predates the security review.", "// Owned by the platform team. Predates the security review.")],
  // The PR edits lines inside the risky resources, but not the risky lines themselves.
  "cdk-legacy-touch-resources": [
    replace(LEGACY_CDK, "      removalPolicy: RemovalPolicy.RETAIN,\n    });\n\n    const jump", "      removalPolicy: RemovalPolicy.DESTROY,\n    });\n\n    const jump"),
    replace(LEGACY_CDK, "rds.PostgresEngineVersion.VER_15", "rds.PostgresEngineVersion.VER_16"),
  ],
  // Multi-AZ off on db.m5.2xlarge postgres: $1,039.52 -> $519.76 = -$519.76, and the PR is not blamed for the old risks next to it.
  "cdk-legacy-downsize": [replace(LEGACY_CDK, "      multiAz: true,\n", "      multiAz: false,\n")],

  // ------------------------------------------------------ CDK: whole-file changes
  "cdk-new-file": [
    write(
      "infra/lib/edge-stack.ts",
      `import { Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as s3 from "aws-cdk-lib/aws-s3";
import type { Construct } from "constructs";

export class EdgeStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    new ec2.Vpc(this, "Edge", { maxAzs: 2 });

    new s3.Bucket(this, "Static", {
      publicReadAccess: true,
    });
  }
}
`,
    ),
  ],
  "cdk-delete-file": [remove(LEGACY_CDK)],
  "cdk-rename-file": [move(LEGACY_CDK, "infra/lib/old-stack.ts")],

  // ------------------------------------------------------------ Terraform: cost
  // count 1 -> 3: +$65.70 (HIGH)
  "tf-nat-count": [replace(TF, '  allocation_id = aws_eip.nat.id\n  subnet_id     = aws_subnet.public.id\n}\n\nresource "aws_lb"', '  count         = 3\n  allocation_id = aws_eip.nat.id\n  subnet_id     = aws_subnet.public.id\n}\n\nresource "aws_lb"')],
  // Six new priced resources:
  //   aws_lb network $16.43 (MEDIUM), aws_instance m5.4xlarge $560.64, aws_db_instance mysql db.r5.2xlarge Multi-AZ
  //   2 x $700.80 = $1,401.60, aws_dynamodb_table 400 RCU + 200 WCU $37.96 + $94.90 = $132.86,
  //   aws_eks_cluster $73.00 (HIGH), aws_rds_cluster_instance aurora db.r6g.large $189.80.
  "tf-new-expensive-resources": [
    appendTf(`
resource "aws_lb" "internal" {
  name               = "internal"
  load_balancer_type = "network"
  internal           = true
  subnets            = [aws_subnet.public.id]
}

resource "aws_instance" "batch" {
  ami           = "ami-0123456789abcdef0"
  instance_type = "m5.4xlarge"
  subnet_id     = aws_subnet.public.id
}

resource "aws_db_instance" "warehouse" {
  identifier        = "warehouse"
  engine            = "mysql"
  instance_class    = "db.r5.2xlarge"
  multi_az          = true
  allocated_storage = 100
  storage_encrypted = true
}

resource "aws_dynamodb_table" "events" {
  name           = "events"
  billing_mode   = "PROVISIONED"
  read_capacity  = 400
  write_capacity = 200
  hash_key       = "id"

  attribute {
    name = "id"
    type = "S"
  }
}

resource "aws_eks_cluster" "apps" {
  name     = "apps"
  role_arn = "arn:aws:iam::123456789012:role/eks"

  vpc_config {
    subnet_ids = [aws_subnet.public.id]
  }
}

resource "aws_rds_cluster_instance" "analytics" {
  identifier         = "analytics-1"
  cluster_identifier = "analytics"
  engine             = "aurora-postgresql"
  instance_class     = "db.r6g.large"
}
`),
  ],
  // Every SEC rule, once, in Terraform.
  "tf-security-new-risks": [
    appendTf(`
resource "aws_s3_bucket" "uploads" {
  bucket = "blastguard-uploads"
  acl    = "public-read"
}

resource "aws_s3_bucket_public_access_block" "uploads" {
  bucket                  = aws_s3_bucket.uploads.id
  block_public_acls       = false
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_security_group" "rdp" {
  name   = "rdp"
  vpc_id = aws_vpc.main.id

  ingress {
    from_port   = 3380
    to_port     = 3400
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group_rule" "all_in" {
  type              = "ingress"
  security_group_id = aws_security_group.rdp.id
  from_port         = 0
  to_port           = 0
  protocol          = "-1"
  ipv6_cidr_blocks  = ["::/0"]
}

resource "aws_iam_policy" "god" {
  name = "god"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "*"
        Resource = "*"
      }
    ]
  })
}

data "aws_iam_policy_document" "wide" {
  statement {
    effect    = "Allow"
    actions   = ["*"]
    resources = ["*"]
  }
}

resource "aws_db_instance" "scratch" {
  identifier          = "scratch"
  engine              = "postgres"
  instance_class      = "db.t4g.micro"
  allocated_storage   = 20
  publicly_accessible = true
  storage_encrypted   = false
}

resource "aws_ebs_volume" "scratch" {
  availability_zone = "us-east-1a"
  size              = 50
  encrypted         = false
}
`),
  ],
  "tf-security-safe-additions": [
    appendTf(`
resource "aws_s3_bucket" "uploads" {
  bucket = "blastguard-uploads"
  acl    = "private"
}

resource "aws_s3_bucket_public_access_block" "uploads" {
  bucket                  = aws_s3_bucket.uploads.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_security_group" "web" {
  name   = "web"
  vpc_id = aws_vpc.main.id

  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    from_port   = 3389
    to_port     = 3389
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/16"]
  }
}

resource "aws_iam_policy" "scoped" {
  name = "scoped"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "s3:*", Resource = "*" },
      { Effect = "Deny", Action = "*", Resource = "*" }
    ]
  })
}

resource "aws_db_instance" "scratch" {
  identifier          = "scratch"
  engine              = "postgres"
  instance_class      = "db.t4g.micro"
  allocated_storage   = 20
  publicly_accessible = false
  storage_encrypted   = true
}

resource "aws_instance" "tiny" {
  ami           = "ami-0123456789abcdef0"
  instance_type = "t3.micro"
}
`),
  ],
  // Counts, for_each, variables, and dynamic blocks: nothing the scanner can read as certain.
  "tf-unresolvable-values": [
    appendTf(`
variable "nat_count" {
  type = number
}

variable "instance_type" {
  type = string
}

variable "allowed_cidrs" {
  type = list(string)
}

resource "aws_nat_gateway" "from_var" {
  count         = var.nat_count
  allocation_id = "eipalloc-0123456789abcdef0"
  subnet_id     = "subnet-0123456789abcdef0"
}

resource "aws_nat_gateway" "from_each" {
  for_each      = toset(["a", "b", "c"])
  allocation_id = "eipalloc-0123456789abcdef0"
  subnet_id     = "subnet-0123456789abcdef0"
}

resource "aws_instance" "configured" {
  ami           = "ami-0123456789abcdef0"
  instance_type = var.instance_type
}

resource "aws_security_group" "dynamic" {
  name = "dynamic"

  dynamic "ingress" {
    for_each = [22, 3389]
    content {
      from_port   = ingress.value
      to_port     = ingress.value
      protocol    = "tcp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }

  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = var.allowed_cidrs
  }
}

resource "aws_db_instance" "tunable" {
  identifier          = "tunable"
  engine              = "postgres"
  instance_class      = "db.t4g.micro"
  publicly_accessible = var.environment == "dev"
}
`),
  ],
  // Fixes every risk in the legacy Terraform: nothing should be reported.
  "tf-security-fixes": [
    replace(LEGACY_TF, '  acl    = "public-read"\n', '  acl    = "private"\n'),
    replace(LEGACY_TF, '    cidr_blocks = ["0.0.0.0/0"]\n', '    cidr_blocks = ["10.0.0.0/16"]\n'),
    replace(LEGACY_TF, '{ "Effect": "Allow", "Action": "*", "Resource": "*" }', '{ "Effect": "Allow", "Action": "s3:GetObject", "Resource": "arn:aws:s3:::legacy/*" }'),
    replace(LEGACY_TF, "  publicly_accessible = true\n  storage_encrypted   = false\n", "  publicly_accessible = false\n  storage_encrypted   = true\n"),
  ],

  // -------------------------------------- Terraform: the PR touches a file full of old risks
  "tf-legacy-comment-only": [replace(LEGACY_TF, "# Owned by the data team. Predates the security review.", "# Owned by the platform team. Predates the security review.")],
  "tf-legacy-touch-resources": [
    replace(LEGACY_TF, '    Team = "data"', '    Team = "platform"'),
    replace(LEGACY_TF, '  subnet_id     = "subnet-0123456789abcdef0"', '  subnet_id     = "subnet-0fedcba9876543210"'),
    replace(LEGACY_TF, '  identifier          = "reports"', '  identifier          = "reports-prod"'),
  ],
  // db.m5.2xlarge postgres Multi-AZ ($1,039.52) -> db.t4g.small ($23.36): -$1,016.16; the old risks beside it are not the PR's.
  "tf-legacy-downsize": [replace(LEGACY_TF, '  instance_class      = "db.m5.2xlarge"\n  multi_az            = true\n', '  instance_class      = "db.t4g.small"\n  multi_az            = false\n')],

  // ------------------------------------------------------- Terraform: whole-file changes
  "tf-new-file": [
    write(
      "terraform/edge.tf",
      `resource "aws_nat_gateway" "edge" {
  count         = 2
  allocation_id = "eipalloc-0123456789abcdef0"
  subnet_id     = "subnet-0123456789abcdef0"
}

resource "aws_s3_bucket" "static" {
  bucket = "edge-static"
  acl    = "public-read"
}
`,
    ),
  ],
  "tf-delete-file": [remove(LEGACY_TF)],
  "tf-rename-file": [move(LEGACY_TF, "terraform/old.tf")],
};

generate({
  tree: join(here, "infra-repo", "tree"),
  out: join(here, "infra-repo", "scenarios"),
  scenarios: SCENARIOS,
});
