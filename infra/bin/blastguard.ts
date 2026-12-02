#!/usr/bin/env node
import { App } from "aws-cdk-lib";
import { BlastGuardStack, readContext } from "../lib/blastguard-stack";

const app = new App();
new BlastGuardStack(app, "BlastGuard", readContext((key) => app.node.tryGetContext(key)));
