import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";
import { isDeepStrictEqual } from "node:util";
import { version as VERSION } from "../../package.json";
import type { EncryptedSecretPayload } from "./crypto";
import { managedFilePath, profilesFilePath } from "./paths";
import { allProfiles, type CustomProfileDef } from "./profile";

export const TRANSFER_FORMAT = "nimsync-config-transfer";
export const TRANSFER_SCHEMA_VERSION = 1;

export interface RedactedCredential {
  providerId: string;
  path: string;
  environmentVariable: string;
  includedInEncryptedPayload: boolean;
}

export interface TransferArchiveV1 {
  format: typeof TRANSFER_FORMAT;
  schemaVersion: typeof TRANSFER_SCHEMA_VERSION;
  createdAt: string;
  sourceVersion: string;
  providers: Record<string, Record<string, unknown>>;
  managed: Record<string, unknown>;
  customProfiles: Record<string, CustomProfileDef>;
  requiredEnvironmentVariables: string[];
  missingEnvironmentVariables: string[];
  redactedCredentials: RedactedCredential[];
  encryptedCredentials?: EncryptedSecretPayload;
}

export interface TransferSource {
  configData: Record<string, unknown>;
  managed: Record<string, unknown>;
  customProfiles: Record<string, CustomProfileDef>;
}

export interface CreateTransferOptions {
  includeSecrets?: boolean;
  sourceVersion?: string;
  resolveEnvironment?: (name: string) => string | undefined;
  createdAt?: string;
}

export interface CreatedTransfer {
  archive: TransferArchiveV1;
  secretValues: Record<string, string>;
}

export interface ProviderMergeResult {
  text: string;
  added: string[];
  replaced: string[];
}

export interface StateMergeResult {
  value: Record<string, unknown>;
  added: string[];
  replaced: string[];
}

export interface TransferFileChange {
  path: string;
  content: string;
}

export interface TransferTransactionResult {
  backups: Record<string, string>;
}

const ENV_REFERENCE = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;
const CREDENTIAL_FIELD = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|password|credential|token|secret)/i;
const JSONC_FORMATTING = { insertSpaces: true, tabSize: 2, eol: "\n" };

export function readTransferSource(configPath: string): TransferSource {
  const configText = readFileSync(configPath, "utf8");
  const configData = parseJsoncObject(configText, configPath);
  const providers = configData.providers;
  if (providers !== undefined && !isRecord(providers)) {
    throw new Error(`The providers field in ${configPath} must be an object.`);
  }

  return {
    configData,
    managed: readOptionalJsonObject(managedFilePath()),
    customProfiles: readCustomProfiles(),
  };
}

export function createTransferArchive(source: TransferSource, options: CreateTransferOptions = {}): CreatedTransfer {
  const sourceProviders = source.configData.providers;
  if (sourceProviders !== undefined && !isRecord(sourceProviders)) {
    throw new Error("The providers field must be an object.");
  }

  const customProfiles = validateCustomProfiles(source.customProfiles);
  const knownProviderIds = new Set([
    ...allProfiles().map((profile) => profile.providerId),
    ...Object.values(customProfiles).map((profile) => profile.providerId),
  ]);
  const selectedProviders = Object.fromEntries(
    Object.entries((sourceProviders as Record<string, unknown> | undefined) ?? {}).filter(([id]) => knownProviderIds.has(id))
  );
  for (const [id, provider] of Object.entries(selectedProviders)) {
    if (!isRecord(provider)) throw new Error(`Provider ${id} must be an object.`);
  }

  const includeSecrets = options.includeSecrets ?? false;
  const resolveEnvironment = options.resolveEnvironment ?? (() => undefined);
  const requiredNames = new Set<string>();
  const secretValues: Record<string, string> = Object.create(null);
  const redactedCredentials: RedactedCredential[] = [];
  const reservedNames = new Set<string>();
  for (const provider of Object.values(selectedProviders)) collectEnvironmentReferences(provider, reservedNames);
  for (const profile of allProfiles()) {
    if (providersForProfile(selectedProviders, profile.providerId)) {
      for (const name of profile.envKeys) reservedNames.add(name);
    }
  }
  for (const profile of Object.values(customProfiles)) {
    for (const name of [...profile.envKeys, profile.initApiKeyEnv]) reservedNames.add(name);
  }

  const providers: Record<string, Record<string, unknown>> = Object.create(null);
  for (const [providerId, provider] of Object.entries(selectedProviders)) {
    providers[providerId] = scrubProvider(provider, providerId, [], {
      includeSecrets,
      resolveEnvironment,
      requiredNames,
      secretValues,
      reservedNames,
      redactedCredentials,
    }) as Record<string, unknown>;
  }

  for (const profile of allProfiles()) {
    if (!providers[profile.providerId]) continue;
    for (const name of profile.envKeys) addEnvironmentRequirement(name, includeSecrets, resolveEnvironment, requiredNames, secretValues);
  }
  for (const profile of Object.values(customProfiles)) {
    for (const name of [...profile.envKeys, profile.initApiKeyEnv]) {
      addEnvironmentRequirement(name, includeSecrets, resolveEnvironment, requiredNames, secretValues);
    }
  }

  const requiredEnvironmentVariables = [...requiredNames].sort();
  const archive: TransferArchiveV1 = {
    format: TRANSFER_FORMAT,
    schemaVersion: TRANSFER_SCHEMA_VERSION,
    createdAt: options.createdAt ?? new Date().toISOString(),
    sourceVersion: options.sourceVersion ?? VERSION,
    providers,
    managed: cloneJsonRecord(source.managed, "managed state"),
    customProfiles,
    requiredEnvironmentVariables,
    missingEnvironmentVariables: requiredEnvironmentVariables.filter((name) => !(name in secretValues)),
    redactedCredentials,
  };

  return { archive: includeSecrets ? archive : validateTransferArchive(archive), secretValues };
}

export function parseTransferArchive(text: string): TransferArchiveV1 {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The transfer file is not valid JSON.");
  }
  return validateTransferArchive(value);
}

export function transferManifest(archive: TransferArchiveV1): string {
  const manifest = { ...archive };
  delete manifest.encryptedCredentials;
  return canonicalJson(manifest);
}

export function mergeProviderBlocks(text: string, imported: Record<string, Record<string, unknown>>): ProviderMergeResult {
  const before = parseJsoncObject(text, "OpenCode config");
  const currentProviders = before.providers === undefined ? {} : before.providers;
  if (!isRecord(currentProviders)) throw new Error("The providers field in the destination config must be an object.");

  const mergedProviders: Record<string, unknown> = { ...currentProviders };
  const added: string[] = [];
  const replaced: string[] = [];
  let outputText = text;
  for (const [providerId, provider] of Object.entries(imported)) {
    if (!Object.prototype.hasOwnProperty.call(currentProviders, providerId)) added.push(providerId);
    else if (!isDeepStrictEqual(currentProviders[providerId], provider)) replaced.push(providerId);
    else continue;
    mergedProviders[providerId] = provider;
    outputText = applyEdits(
      outputText,
      modify(outputText, ["providers", providerId], provider, { formattingOptions: JSONC_FORMATTING })
    );
  }

  const after = parseJsoncObject(outputText, "Merged OpenCode config");
  const expected = { ...before, ...(Object.keys(imported).length > 0 ? { providers: mergedProviders } : {}) };
  if (!isDeepStrictEqual(after, expected)) throw new Error("Merging provider blocks changed unrelated OpenCode config data.");
  for (const [providerId, provider] of Object.entries(imported)) {
    const actual = (after.providers as Record<string, unknown> | undefined)?.[providerId];
    if (!isDeepStrictEqual(actual, provider)) throw new Error(`Could not validate imported provider ${providerId}.`);
  }
  return { text: outputText, added, replaced };
}

export function mergeStateRecords(
  current: Record<string, unknown>,
  imported: Record<string, unknown>
): StateMergeResult {
  const value: Record<string, unknown> = { ...current };
  const added: string[] = [];
  const replaced: string[] = [];
  for (const [key, incoming] of Object.entries(imported)) {
    if (!Object.prototype.hasOwnProperty.call(current, key)) added.push(key);
    else if (!isDeepStrictEqual(current[key], incoming)) replaced.push(key);
    else continue;
    value[key] = incoming;
  }
  return { value, added, replaced };
}

export function writeTransferTransaction(
  changes: TransferFileChange[],
  afterWrite?: () => void
): TransferTransactionResult {
  const backups: Record<string, string> = {};
  const existed = new Map<string, boolean>();
  for (const change of changes) {
    if (existed.has(change.path)) throw new Error(`Duplicate transfer destination: ${change.path}`);
    const exists = existsSync(change.path);
    existed.set(change.path, exists);
    if (exists) backups[change.path] = createTransferBackup(change.path);
  }

  try {
    for (const change of changes) {
      mkdirSync(dirname(change.path), { recursive: true });
      writeFileSync(change.path, change.content, "utf8");
    }
    afterWrite?.();
    return { backups };
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const change of [...changes].reverse()) {
      try {
        const backup = backups[change.path];
        if (backup) copyFileSync(backup, change.path);
        else if (!existed.get(change.path) && existsSync(change.path)) unlinkSync(change.path);
      } catch {
        rollbackErrors.push(change.path);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new Error(`Import failed and rollback could not restore: ${rollbackErrors.join(", ")}.`);
    }
    throw error;
  }
}

function createTransferBackup(path: string): string {
  const baseTime = Date.now();
  let attempt = 0;
  let backup: string;
  do {
    const timestamp = new Date(baseTime + attempt * 1000).toISOString().replace(/[-:T]/g, "").slice(0, 14);
    backup = `${path}.bak-nimsync-${timestamp}`;
    attempt++;
  } while (existsSync(backup));
  copyFileSync(path, backup);
  return backup;
}

export function validateTransferArchive(value: unknown): TransferArchiveV1 {
  if (!isRecord(value) || value.format !== TRANSFER_FORMAT || value.schemaVersion !== TRANSFER_SCHEMA_VERSION) {
    throw new Error("Unsupported or invalid nimsync transfer format.");
  }
  if (
    typeof value.createdAt !== "string" ||
    Number.isNaN(Date.parse(value.createdAt)) ||
    typeof value.sourceVersion !== "string" ||
    !isRecord(value.providers) ||
    !isRecord(value.managed) ||
    !isRecord(value.customProfiles) ||
    !isStringArray(value.requiredEnvironmentVariables) ||
    !isStringArray(value.missingEnvironmentVariables) ||
    !Array.isArray(value.redactedCredentials)
  ) {
    throw new Error("The transfer file is missing required data or has invalid fields.");
  }
  if (Object.values(value.managed).some((entry) => !isManagedEntry(entry))) {
    throw new Error("The transfer file contains invalid managed provenance records.");
  }

  const customProfiles = validateCustomProfiles(value.customProfiles as Record<string, CustomProfileDef>);
  const knownProviderIds = new Set([
    ...allProfiles().map((profile) => profile.providerId),
    ...Object.values(customProfiles).map((profile) => profile.providerId),
  ]);
  for (const [providerId, provider] of Object.entries(value.providers)) {
    if (!knownProviderIds.has(providerId) || !isRecord(provider) || hasLiteralCredential(provider)) {
      throw new Error(`The transfer file contains an invalid or unsafe provider block: ${providerId}.`);
    }
  }

  const referencedVariables = new Set<string>();
  for (const provider of Object.values(value.providers)) {
    if (hasMalformedEnvironmentReference(provider)) throw new Error("The transfer file contains a malformed environment reference.");
    collectEnvironmentReferences(provider, referencedVariables);
  }
  for (const name of referencedVariables) {
    if (!value.requiredEnvironmentVariables.includes(name)) {
      throw new Error(`The transfer file does not list required environment variable ${name}.`);
    }
  }

  for (const name of value.requiredEnvironmentVariables) {
    if (!isEnvironmentName(name)) throw new Error("The transfer file contains an invalid environment variable name.");
  }
  for (const profile of Object.values(customProfiles)) {
    for (const name of [...profile.envKeys, profile.initApiKeyEnv]) {
      if (!value.requiredEnvironmentVariables.includes(name)) {
        throw new Error(`The transfer file does not list required environment variable ${name}.`);
      }
    }
  }
  for (const name of value.missingEnvironmentVariables) {
    if (!isEnvironmentName(name) || !value.requiredEnvironmentVariables.includes(name)) {
      throw new Error("The transfer file contains an invalid missing-environment list.");
    }
  }
  for (const item of value.redactedCredentials) {
    if (
      !isRecord(item) ||
      typeof item.providerId !== "string" ||
      !knownProviderIds.has(item.providerId) ||
      !Object.prototype.hasOwnProperty.call(value.providers, item.providerId) ||
      typeof item.path !== "string" ||
      !isEnvironmentName(item.environmentVariable) ||
      typeof item.includedInEncryptedPayload !== "boolean" ||
      !value.requiredEnvironmentVariables.includes(item.environmentVariable)
    ) {
      throw new Error("The transfer file contains invalid credential-redaction metadata.");
    }
  }

  if (value.encryptedCredentials !== undefined && !isEncryptedSecretPayload(value.encryptedCredentials)) {
    throw new Error("The transfer file contains an invalid encrypted credential payload.");
  }
  if (
    value.redactedCredentials.some(
      (item) => isRecord(item) && item.includedInEncryptedPayload === true
    ) &&
    value.encryptedCredentials === undefined
  ) {
    throw new Error("The transfer file marks credentials as encrypted but contains no encrypted payload.");
  }

  return value as unknown as TransferArchiveV1;
}

function parseJsoncObject(text: string, sourceName: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) throw new Error(`Could not parse ${sourceName} as JSONC.`);
  if (!isRecord(value)) throw new Error(`${sourceName} must contain a JSON object.`);
  return value;
}

function readOptionalJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(value)) throw new Error("expected an object");
    return value;
  } catch {
    throw new Error(`Could not read valid nimsync state from ${path}.`);
  }
}

function readCustomProfiles(): Record<string, CustomProfileDef> {
  const value = readOptionalJsonObject(profilesFilePath());
  return validateCustomProfiles(value as Record<string, CustomProfileDef>);
}

function validateCustomProfiles(value: Record<string, CustomProfileDef>): Record<string, CustomProfileDef> {
  if (!isRecord(value)) throw new Error("Custom profiles must be an object.");
  const output: Record<string, CustomProfileDef> = Object.create(null);
  for (const [id, raw] of Object.entries(value)) {
    if (!isCustomProfile(raw) || id !== raw.providerId) throw new Error(`Custom profile ${id} has an invalid definition.`);
    output[id] = { ...raw, envKeys: [...raw.envKeys] };
  }
  return output;
}

function isCustomProfile(value: unknown): value is CustomProfileDef {
  return Boolean(
    isRecord(value) &&
      typeof value.providerId === "string" &&
      typeof value.label === "string" &&
      typeof value.baseURL === "string" &&
      isStringArray(value.envKeys) &&
      value.envKeys.every(isEnvironmentName) &&
      typeof value.initApiKeyEnv === "string" &&
      isEnvironmentName(value.initApiKeyEnv) &&
      typeof value.keyExample === "string" &&
      typeof value.marker === "string" &&
      (value.tier === "free" || value.tier === "freemium" || value.tier === "paid" || value.tier === "local") &&
      typeof value.createdAt === "string" &&
      typeof value.version === "string" &&
      (value.catalogId === undefined || typeof value.catalogId === "string")
  );
}

function isManagedEntry(value: unknown): boolean {
  return Boolean(
    isRecord(value) &&
      typeof value.name === "string" &&
      typeof value.addedAt === "string" &&
      !Number.isNaN(Date.parse(value.addedAt)) &&
      typeof value.version === "string" &&
      (value.via === "add" || value.via === "migration") &&
      Object.keys(value).every((key) => ["name", "addedAt", "version", "via"].includes(key))
  );
}

function scrubProvider(
  value: unknown,
  providerId: string,
  path: string[],
  context: {
    includeSecrets: boolean;
    resolveEnvironment: (name: string) => string | undefined;
    requiredNames: Set<string>;
    secretValues: Record<string, string>;
    reservedNames: Set<string>;
    redactedCredentials: RedactedCredential[];
  },
  fieldName = ""
): unknown {
  if (typeof value === "string") {
    const reference = value.match(ENV_REFERENCE);
    if (reference) {
      const name = reference[1];
      context.requiredNames.add(name);
      if (context.includeSecrets && CREDENTIAL_FIELD.test(fieldName)) {
        addSecretIfAvailable(name, context.resolveEnvironment, context.secretValues);
      }
      return value;
    }
    if (CREDENTIAL_FIELD.test(fieldName) && value.includes("{env:")) {
      throw new Error(`Unsupported embedded environment reference in provider ${providerId} at ${path.join(".")}.`);
    }
  }

  if (
    CREDENTIAL_FIELD.test(fieldName) &&
    value !== undefined &&
    value !== null &&
    !(typeof value === "string" && value.trim() === "")
  ) {
    const name = createEnvironmentName(providerId, path, context.reservedNames);
    context.requiredNames.add(name);
    const included = context.includeSecrets;
    context.redactedCredentials.push({
      providerId,
      path: `providers.${providerId}.${path.join(".")}`,
      environmentVariable: name,
      includedInEncryptedPayload: included,
    });
    if (included) context.secretValues[name] = typeof value === "string" ? value : JSON.stringify(value);
    return `{env:${name}}`;
  }

  if (Array.isArray(value)) {
    return value.map((item, index) => scrubProvider(item, providerId, [...path, String(index)], context, fieldName));
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = Object.create(null);
    for (const [key, child] of Object.entries(value)) {
      output[key] = scrubProvider(child, providerId, [...path, key], context, key);
    }
    return output;
  }
  if (typeof value !== "string") return value;
  return value;
}

function createEnvironmentName(providerId: string, path: string[], reserved: Set<string>): string {
  const safeProvider = sanitizeEnvironmentPart(providerId).slice(0, 40) || "PROVIDER";
  const digest = createHash("sha256").update(`${providerId}:${path.join(".")}`).digest("hex").slice(0, 8).toUpperCase();
  let name = `NIMSYNC_${safeProvider}_${digest}`;
  let suffix = 1;
  while (reserved.has(name)) name = `NIMSYNC_${safeProvider}_${digest}_${suffix++}`;
  reserved.add(name);
  return name;
}

function sanitizeEnvironmentPart(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function providersForProfile(providers: Record<string, unknown>, providerId: string): boolean {
  return Object.prototype.hasOwnProperty.call(providers, providerId);
}

function collectEnvironmentReferences(value: unknown, names: Set<string>): void {
  if (typeof value === "string") {
    const match = value.match(ENV_REFERENCE);
    if (match) names.add(match[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) collectEnvironmentReferences(item, names);
  } else if (isRecord(value)) {
    for (const child of Object.values(value)) collectEnvironmentReferences(child, names);
  }
}

function hasMalformedEnvironmentReference(value: unknown): boolean {
  if (typeof value === "string") return value.includes("{env:") && !ENV_REFERENCE.test(value);
  if (Array.isArray(value)) return value.some(hasMalformedEnvironmentReference);
  return isRecord(value) && Object.values(value).some(hasMalformedEnvironmentReference);
}

function addEnvironmentRequirement(
  name: string,
  includeSecrets: boolean,
  resolveEnvironment: (name: string) => string | undefined,
  requiredNames: Set<string>,
  secretValues: Record<string, string>
): void {
  requiredNames.add(name);
  if (includeSecrets) addSecretIfAvailable(name, resolveEnvironment, secretValues);
}

function addSecretIfAvailable(
  name: string,
  resolveEnvironment: (name: string) => string | undefined,
  secretValues: Record<string, string>
): void {
  const value = resolveEnvironment(name);
  if (value !== undefined) secretValues[name] = value;
}

function hasLiteralCredential(value: unknown, fieldName = ""): boolean {
  if (CREDENTIAL_FIELD.test(fieldName)) {
    if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return false;
    return typeof value !== "string" || !ENV_REFERENCE.test(value);
  }
  if (typeof value === "string") return false;
  if (Array.isArray(value)) return value.some((item) => hasLiteralCredential(item, fieldName));
  return isRecord(value) && Object.entries(value).some(([key, child]) => hasLiteralCredential(child, key));
}

function isEncryptedSecretPayload(value: unknown): value is EncryptedSecretPayload {
  return Boolean(
    isRecord(value) &&
      value.algorithm === "scrypt-aes-256-gcm" &&
      typeof value.salt === "string" &&
      typeof value.iv === "string" &&
      typeof value.authTag === "string" &&
      typeof value.ciphertext === "string"
  );
}

function cloneJsonRecord(value: Record<string, unknown>, label: string): Record<string, unknown> {
  try {
    const clone: unknown = JSON.parse(JSON.stringify(value));
    if (!isRecord(clone)) throw new Error("expected object");
    return clone;
  } catch {
    throw new Error(`Could not serialize ${label}.`);
  }
}

function isEnvironmentName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function canonicalJson(value: unknown): string {
  const canonicalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonicalize);
    if (!isRecord(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonicalize(item[key])]));
  };
  return JSON.stringify(canonicalize(value));
}