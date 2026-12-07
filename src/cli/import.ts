import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { parse, type ParseError } from "jsonc-parser";
import { isDeepStrictEqual } from "node:util";
import { decryptSecretPayload, readPassword } from "../core/crypto";
import { persistUserEnv, resolveEnv, userEnvLocation } from "../core/env";
import { defaultConfigPath, managedFilePath, profilesFilePath } from "../core/paths";
import {
  mergeProviderBlocks,
  mergeStateRecords,
  parseTransferArchive,
  transferManifest,
  writeTransferTransaction,
  type TransferArchiveV1,
  type TransferFileChange,
} from "../core/transfer";
import { printJson } from "./prompt";
import type { CliOptions } from "../types";

interface ImportPlan {
  providerChanges: { added: string[]; replaced: string[] };
  managedChanges: { added: string[]; replaced: string[] };
  profileChanges: { added: string[]; replaced: string[] };
  filesToWrite: string[];
  requiredEnvironmentVariables: string[];
  encryptedCredentials: boolean;
  written: false;
}

export async function runImport(opts: CliOptions, archivePath?: string): Promise<number> {
  if (!archivePath) {
    console.error("Usage: nimsync import <file>");
    return 2;
  }

  const resolvedArchivePath = resolve(archivePath);
  const configPath = opts.config ?? defaultConfigPath();
  const managedPath = managedFilePath();
  const profilesPath = profilesFilePath();
  if ([configPath, managedPath, profilesPath].some((path) => resolve(path) === resolvedArchivePath)) {
    throw new Error("The transfer archive cannot also be a destination config or state file.");
  }

  const archive = parseTransferArchive(readFileSync(resolvedArchivePath, "utf8"));
  const configExists = existsSync(configPath);
  const configText = configExists ? readFileSync(configPath, "utf8") : "{}\n";
  const providerMerge = mergeProviderBlocks(configText, archive.providers);

  const managedCurrent = readOptionalState(managedPath);
  const profilesCurrent = readOptionalState(profilesPath);
  const managedMerge = mergeStateRecords(managedCurrent, archive.managed);
  const profilesMerge = mergeStateRecords(profilesCurrent, archive.customProfiles as Record<string, unknown>);

  const changes: TransferFileChange[] = [];
  if (providerMerge.text !== configText) changes.push({ path: configPath, content: providerMerge.text });
  if (managedMerge.added.length > 0 || managedMerge.replaced.length > 0) {
    changes.push({ path: managedPath, content: `${JSON.stringify(managedMerge.value, null, 1)}\n` });
  }
  if (profilesMerge.added.length > 0 || profilesMerge.replaced.length > 0) {
    changes.push({ path: profilesPath, content: `${JSON.stringify(profilesMerge.value, null, 1)}\n` });
  }

  const plan: ImportPlan = {
    providerChanges: { added: providerMerge.added, replaced: providerMerge.replaced },
    managedChanges: { added: managedMerge.added, replaced: managedMerge.replaced },
    profileChanges: { added: profilesMerge.added, replaced: profilesMerge.replaced },
    filesToWrite: changes.map((change) => change.path),
    requiredEnvironmentVariables: archive.requiredEnvironmentVariables,
    encryptedCredentials: Boolean(archive.encryptedCredentials),
    written: false,
  };

  if (opts.json) {
    printJson({
      command: "import",
      providers: plan.providerChanges,
      managed: plan.managedChanges,
      customProfiles: plan.profileChanges,
      filesToWrite: plan.filesToWrite,
      requiredEnvironmentVariables: plan.requiredEnvironmentVariables,
      encryptedCredentials: plan.encryptedCredentials,
      written: false,
    });
    return 0;
  }

  printPlan(plan);
  if (opts.dryRun) {
    console.log("Dry run: no files or environment variables were changed.");
    return 0;
  }
  const noExistingRequiredValues = archive.requiredEnvironmentVariables.filter((name) => !resolveEnv(name));
  if (changes.length === 0 && !archive.encryptedCredentials && noExistingRequiredValues.length === 0) {
    console.log("Nothing to import; destination already matches the archive.");
    return 0;
  }
  if (changes.length === 0 && !archive.encryptedCredentials && noExistingRequiredValues.length > 0) {
    console.log("No files need changes, but these required environment variables are not set:");
    console.log(`  ${noExistingRequiredValues.join(", ")}`);
    return 0;
  }
  if (!(await confirmImport(opts))) return 1;

  let secretValues: Record<string, string> = {};
  if (archive.encryptedCredentials) {
    const password = await readPassword("Archive password: ");
    if (!password) throw new Error("The archive password cannot be empty.");
    secretValues = await decryptSecretPayload(archive.encryptedCredentials, password, transferManifest(archive));
    validateImportedSecrets(archive, secretValues);
  }

  const manualSetup = archive.requiredEnvironmentVariables.filter(
    (name) => !Object.prototype.hasOwnProperty.call(secretValues, name) && !resolveEnv(name)
  );
  const fileChanges = changes.filter((change) => change.path !== managedPath && change.path !== profilesPath);
  const changedManaged = changes.some((change) => change.path === managedPath);
  const changedProfiles = changes.some((change) => change.path === profilesPath);
  const backups = writeTransferTransaction(changes, () => {
    if (fileChanges.some((change) => change.path === configPath)) {
      const written = parseConfigObject(readFileSync(configPath, "utf8"), configPath);
      const expected = parseConfigObject(providerMerge.text, "Merged OpenCode config");
      if (!isDeepStrictEqual(written, expected)) throw new Error("The written OpenCode config did not pass validation.");
    }
    if (changedManaged) {
      const written = readOptionalState(managedPath);
      if (!isDeepStrictEqual(written, managedMerge.value)) throw new Error("The written managed state did not pass validation.");
    }
    if (changedProfiles) {
      const written = readOptionalState(profilesPath);
      if (!isDeepStrictEqual(written, profilesMerge.value)) throw new Error("The written custom profiles did not pass validation.");
    }
    if (Object.keys(secretValues).length > 0) persistUserEnv(secretValues);
  });

  console.log(`Import completed. Backups: ${Object.values(backups.backups).join(", ") || "none needed"}`);
  if (Object.keys(secretValues).length > 0) {
    console.log(`Persistent user environment updated at ${userEnvLocation()} for: ${Object.keys(secretValues).join(", ")}`);
    console.log("Environment variables are not encrypted storage. Restart terminals and applications to load updated values.");
  }
  if (manualSetup.length > 0) {
    console.log(`Configure these required environment variables on this system: ${manualSetup.join(", ")}`);
  }
  return 0;
}

async function confirmImport(opts: CliOptions): Promise<boolean> {
  if (opts.yes) return true;
  if (!stdin.isTTY) {
    console.error("Non-interactive import requires --yes to confirm file changes.");
    return false;
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question('Type "yes" to apply this import: ')).trim().toLowerCase() === "yes";
  } finally {
    rl.close();
  }
}

function printPlan(plan: ImportPlan): void {
  console.log("nimsync import preview");
  console.log(`Providers to add: ${plan.providerChanges.added.join(", ") || "none"}`);
  console.log(`Providers to replace: ${plan.providerChanges.replaced.join(", ") || "none"}`);
  console.log(`Managed records to add/replace: ${plan.managedChanges.added.length}/${plan.managedChanges.replaced.length}`);
  console.log(`Custom profiles to add/replace: ${plan.profileChanges.added.length}/${plan.profileChanges.replaced.length}`);
  console.log(`Files to write: ${plan.filesToWrite.join(", ") || "none"}`);
  console.log(`Required environment variables: ${plan.requiredEnvironmentVariables.join(", ") || "none"}`);
  if (plan.encryptedCredentials) {
    console.log("Encrypted credentials are present; the archive password will be requested after confirmation.");
    console.log("Imported values will replace existing user environment variables with matching names; values are never displayed.");
  } else {
    console.log("No credential values are included; required environment variables must be configured separately.");
  }
}

function validateImportedSecrets(archive: TransferArchiveV1, secrets: Record<string, string>): void {
  const required = new Set(archive.requiredEnvironmentVariables);
  for (const [name, value] of Object.entries(secrets)) {
    if (!required.has(name)) throw new Error(`The encrypted payload contains an unlisted environment variable: ${name}.`);
    if (!value.trim()) throw new Error(`The encrypted payload contains an empty value for ${name}.`);
    if (archive.missingEnvironmentVariables.includes(name)) {
      throw new Error(`The transfer metadata marks ${name} as missing although it is encrypted.`);
    }
  }
  for (const item of archive.redactedCredentials) {
    if (item.includedInEncryptedPayload && !Object.prototype.hasOwnProperty.call(secrets, item.environmentVariable)) {
      throw new Error(`The encrypted payload is missing a credential for ${item.environmentVariable}.`);
    }
  }
}

function parseConfigObject(text: string, sourceName: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isRecord(value)) throw new Error(`Could not parse ${sourceName} as a JSONC object.`);
  return value;
}

function readOptionalState(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(value)) throw new Error("State must be a JSON object.");
    return value;
  } catch {
    throw new Error(`Could not read valid nimsync state from ${path}.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}