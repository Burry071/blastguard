#!/usr/bin/env node
import { App } from "aws-cdk-lib";
import { BlastGuardStack } from "../lib/blastguard-stack";

const app = new App();

new BlastGuardStack(app, "BlastGuard");
