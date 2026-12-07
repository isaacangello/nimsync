#!/usr/bin/env bun

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const packageData = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
const eventName = process.env.EVENT_NAME;
const inputVersion = process.env.INPUT_VERSION;
const refName = process.env.REF_NAME;
const expectedVersion = eventName === "workflow_dispatch" ? inputVersion : refName?.replace(/^v/, "");

if (!expectedVersion) throw new Error("Could not determine the release version from the workflow event.");
if (packageData.version !== expectedVersion) {
  throw new Error(`Tag version ${expectedVersion} does not match package version ${packageData.version ?? "missing"}.`);
}
console.log(`Release version validated: ${expectedVersion}`);