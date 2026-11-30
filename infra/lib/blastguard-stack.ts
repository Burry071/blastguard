import { Stack, type StackProps } from "aws-cdk-lib";
import type { Construct } from "constructs";

export class BlastGuardStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, {
      description: "BlastGuard: self-hosted PR Blast Radius & Cloud Cost Guard",
      ...props,
    });
  }
}
