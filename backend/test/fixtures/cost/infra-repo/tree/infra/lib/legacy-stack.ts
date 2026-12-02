import { Stack, type StackProps, RemovalPolicy } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as rds from "aws-cdk-lib/aws-rds";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";

// Owned by the data team. Predates the security review.
export class LegacyStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, "LegacyNetwork", { maxAzs: 3 });

    new s3.Bucket(this, "PublicDownloads", {
      publicReadAccess: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const jump = new ec2.SecurityGroup(this, "Jump", { vpc });
    jump.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(22));

    new iam.PolicyStatement({
      actions: ["*"],
      resources: ["*"],
    });

    new rds.DatabaseInstance(this, "Reports", {
      vpc,
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_15 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.M5, ec2.InstanceSize.XLARGE2),
      multiAz: true,
      publiclyAccessible: true,
      storageEncrypted: false,
    });
  }
}
