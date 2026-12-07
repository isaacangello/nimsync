import { chmodSync, writeFileSync } from "node:fs";
import { stdin } from "node:process";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { defaultConfigPath } from "../core/paths";
import { encryptSecretPayload, readPassword } from "../core/crypto";
import { resolveEnv } from "../core/env";
import { createTransferArchive, readTransferSource, transferManifest, validateTransferArchive } from "../core/transfer";
import type { CliOptions } from "../types";

const RISK_WARNING = `WARNING: This option includes API credentials in an encrypted archive. You are responsible for protecting the archive and password. Use this convenience mode at your own risk; the credentials remain sensitive even when encrypted.`;

export async function runExport(opts: CliOptions, filePath?: string): Promise<number> {
  if (!filePath) {
    console.error("Usage: nimsync export <file> [--include-secrets]");
    return 2;
  }

  let password: string | undefined;
  if (opts.includeSecrets) {
    if (!(await confirmRisk())) return 1;
    password = await readPassword("Encryption password: ");
    if (!password.trim()) throw new Error("The encryption password cannot be empty.");
    const confirmation = await readPassword("Confirm encryption password: ");
    if (password !== confirmation) throw new Error("The passwords do not match; no archive was written.");
  }

  const configPath = opts.config ?? defaultConfigPath();
  const created = createTransferArchive(readTransferSource(configPath), {
    includeSecrets: opts.includeSecrets,
    resolveEnvironment: resolveEnv,
  });
  if (opts.includeSecrets) {
    created.archive.encryptedCredentials = await encryptSecretPayload(
      created.secretValues,
      password!,
      transferManifest(created.archive)
    );
    validateTransferArchive(created.archive);
  }

  const destination = resolve(filePath);
  const serialized = `${JSON.stringify(created.archive, null, 2)}\n`;
  try {
    writeFileSync(destination, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (process.platform !== "win32") chmodSync(destination, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`The destination already exists: ${destination}`);
    }
    throw new Error(`Could not write transfer archive to ${destination}.`);
  }

  console.log(`Transfer archive written to ${destination}`);
  console.log(`Providers: ${Object.keys(created.archive.providers).join(", ") || "none"}`);
  console.log(`Custom profiles: ${Object.keys(created.archive.customProfiles).length}`);
  console.log(`Managed provenance records: ${Object.keys(created.archive.managed).length}`);
  if (created.archive.requiredEnvironmentVariables.length > 0) {
    console.log(`Required environment variables: ${created.archive.requiredEnvironmentVariables.join(", ")}`);
  }
  if (created.archive.redactedCredentials.length > 0) {
    console.log(`Literal credentials replaced with environment references: ${created.archive.redactedCredentials.length}`);
    for (const item of created.archive.redactedCredentials) {
      console.log(`  ${item.providerId} ${item.path} → {env:${item.environmentVariable}}`);
    }
  }
  if (opts.includeSecrets) {
    const included = Object.keys(created.secretValues).length;
    console.log(`Encrypted credentials: ${included}`);
    if (created.archive.missingEnvironmentVariables.length > 0) {
      console.log(`Environment variables without available values: ${created.archive.missingEnvironmentVariables.join(", ")}`);
    }
  } else {
    console.log("Credential values were not included. Configure the listed environment variables on the destination.");
  }
  return 0;
}

async function confirmRisk(): Promise<boolean> {
  if (!stdin.isTTY) throw new Error("--include-secrets requires an interactive terminal.");
  console.error(RISK_WARNING);
  console.error("The exported values can be recovered by anyone who obtains the password and archive.");
  const rl = createInterface({ input: stdin, output: process.stdout });
  try {
    const answer = await rl.question('Type "I ACCEPT THE RISK" to continue: ');
    if (answer.trim() !== "I ACCEPT THE RISK") {
      console.error("Encrypted export canceled; no archive was written.");
      return false;
    }
    return true;
  } finally {
    rl.close();
  }
}