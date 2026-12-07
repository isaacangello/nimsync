// nimsync init — add a provider to opencode.jsonc without changing others.
//
// Modes:
//   init --profile <name>                    → create a built-in profile
//   init --profile custom --provider <id> \
//        --base-url <url> --key-env <VAR>    → register an OpenAI-compatible gateway
//   init (no flags, no configured providers) → free-first onboarding wizard
//
// Uses surgical JSONC edits, backups, and rollback validation like update.

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { readFileSync } from "node:fs";
import { parse } from "jsonc-parser";
import { defaultConfigPath, initProvider, previewProviderInit } from "../core/config";
import { allProfiles, customProfileFromDef, type CustomProfileDef, type ProviderProfile } from "../core/profile";
import { resolveProfile } from "../core/resolve";
import { allCustomProfiles, saveCustomProfile } from "../core/managed";
import { resolveEnv, userEnvReloadInstruction, userEnvSetupInstruction } from "../core/env";
import { C } from "../core/context";
import { version as VERSION } from "../../package.json";
import type { CliOptions } from "../types";

export async function runInit(opts: CliOptions): Promise<number> {
  // ---- custom profile: require its definition arguments
  if (opts.profile === "custom") {
    if (!opts.provider || !opts.baseUrl || !opts.keyEnv) {
      console.error("init --profile custom requires --provider <id>, --base-url <url>, and --key-env <VAR>");
      return 2;
    }
    return initCustom(opts);
  }

  // ---- explicit profile (or infer from --provider)
  if (opts.profile || opts.provider) {
    const profile = resolveProfile(opts.provider, opts.profile);
    return initExplicit(opts, profile, opts.provider ?? profile.providerId);
  }

  // ---- no flags: wizard when nothing is configured, otherwise show a hint
  return runWizard(opts);
}

async function initExplicit(opts: CliOptions, profile: ProviderProfile, providerId: string): Promise<number> {
  const path = opts.config ?? defaultConfigPath();
  const preview = previewProviderInit(path, profile, providerId);

  if (preview === null) {
    if (opts.json) console.log(JSON.stringify({ provider: providerId, created: false }, null, 2));
    else console.log(`Provider "${providerId}" already exists in ${path}; nothing to do.`);
    return 0;
  }
  if (opts.dryRun) {
    if (opts.json) console.log(JSON.stringify({ provider: providerId, created: false, dryRun: true, preview }, null, 2));
    else {
      console.log(`${C.dim}--- init preview (dry run; nothing was written) ---${C.reset}`);
      console.log(preview);
    }
    return 0;
  }

  const result = initProvider(path, profile, providerId);
  if (opts.json) {
    console.log(JSON.stringify({ provider: providerId, created: Boolean(result), backup: result?.backup ?? "" }, null, 2));
  } else if (result) {
    console.log(`${C.green}✓ Created ${profile.label} provider${C.reset} (${providerId}) — backup: ${C.dim}${result.backup}${C.reset}`);
    console.log(`  ${C.dim}Next step: nimsync check --provider ${providerId} --refresh${C.reset}`);
  }
  return 0;
}

async function initCustom(opts: CliOptions): Promise<number> {
  const path = opts.config ?? defaultConfigPath();
  const providerId = opts.provider!;
  const marker = opts.marker ?? ` ·${providerId.split("-")[0].toUpperCase().slice(0, 4)}`;
  const def: CustomProfileDef = {
    providerId,
    label: providerId,
    baseURL: opts.baseUrl!,
    envKeys: [opts.keyEnv!],
    initApiKeyEnv: opts.keyEnv!,
    keyExample: "sk-... (OpenAI-compatible)",
    marker,
    tier: "paid",
    createdAt: new Date().toISOString(),
    version: VERSION,
  };
  const profile = customProfileFromDef(def);
  const preview = previewProviderInit(path, profile, providerId);
  if (preview === null) {
    console.log(`Provider "${providerId}" already exists in ${path}; nothing to do.`);
    return 0;
  }
  if (opts.dryRun) {
    console.log(`${C.dim}--- custom init preview (dry run) ---${C.reset}`);
    console.log(preview);
    return 0;
  }
  const result = initProvider(path, profile, providerId);
  if (result) {
    saveCustomProfile(def); // Register for multi-provider check/update/providers.
    console.log(`${C.green}✓ Created custom provider${C.reset} (${providerId} → ${def.baseURL}) — backup: ${C.dim}${result.backup}${C.reset}`);
    console.log(`  ${C.dim}Tier: paid (opt-in) · marker "${marker}" · key: ${"$"}{env:${def.initApiKeyEnv}}${C.reset}`);
    console.log(`  ${C.dim}Next step: nimsync check --provider ${providerId} --refresh${C.reset}`);
  }
  return 0;
}

// ---------- onboarding wizard ----------

function configHasAnyManagedProvider(path: string): boolean {
  try {
    const data = parse(readFileSync(path, "utf8")) as { providers?: Record<string, unknown> };
    const providers = data?.providers ?? {};
    const builtIn = allProfiles().some((p) => Boolean(providers[p.providerId]));
    const custom = allCustomProfiles().some((p) => Boolean(providers[p.providerId]));
    return builtIn || custom;
  } catch {
    return false;
  }
}

async function runWizard(opts: CliOptions): Promise<number> {
  const path = opts.config ?? defaultConfigPath();
  if (configHasAnyManagedProvider(path)) {
    console.log(`${C.bold}nimsync init${C.reset} — choose a profile: ${C.dim}nimsync init --profile nvidia|google|groq|openrouter|aihubmix${C.reset}`);
    console.log(`${C.dim}  (or register a custom gateway: init --profile custom --provider <id> --base-url <url> --key-env <VAR>)${C.reset}`);
    return 0;
  }

  console.log(`${C.bold}nimsync — onboarding${C.reset}`);
  console.log(`${C.dim}No provider is configured yet. Free first; paid routes are always opt-in.${C.reset}\n`);

  const candidates = allProfiles();
  candidates.forEach((p, i) => {
    const hasKey = p.envKeys.some((k) => resolveEnv(k));
    const key = hasKey ? `${C.green}key detected ✓${C.reset}` : `${C.yellow}no key${C.reset}`;
    console.log(`  ${i + 1}. ${C.bold}${p.label}${C.reset} ${C.dim}[${p.tier}]${C.reset} — ${key} ${C.dim}${p.tierLabel}${C.reset}`);
  });

  const pick = await ask(`\nWhich provider should be enabled? (1-${candidates.length}, blank = exit) `);
  if (pick.eof) {
    console.log(`${C.dim}Exiting; run nimsync init again whenever you are ready.${C.reset}`);
    return 0;
  }
  const idx = Number(pick.text);
  if (!Number.isInteger(idx) || idx < 1 || idx > candidates.length) {
    console.log(`${C.dim}Exiting; run nimsync init again whenever you are ready.${C.reset}`);
    return 0;
  }
  const profile = candidates[idx - 1];

  // Ensure the key is available before writing the provider block.
  for (;;) {
    if (profile.envKeys.some((k) => resolveEnv(k))) break;
    console.log(`\n${C.yellow}${profile.label} key not found.${C.reset}`);
    if (profile.getKeyUrl) console.log(`  1. Create a free key at: ${C.cyan}${profile.getKeyUrl}${C.reset}`);
    console.log(`  2. ${userEnvSetupInstruction(profile.initApiKeyEnv, profile.keyExample)}`);
    console.log(`  3. ${userEnvReloadInstruction()}`);
    const again = await ask(`\nPress Enter after setting the key in your environment, or type q to quit: `);
    if (again.eof || /^q/i.test(again.text)) {
      // Closed stdin exits gracefully instead of leaving the wizard in a loop.
      console.log(`${C.dim}Exiting.${C.reset}`);
      return 0;
    }
  }

  return initExplicit({ ...opts, profile: profile.name }, profile, profile.providerId);
}

/** User response; `eof=true` means stdin was closed. */
interface Answer {
  text: string;
  eof: boolean;
}

/** Once stdin ends, subsequent prompts resolve as EOF. */
let stdinClosed = false;

/** Prompt in the terminal; resolve as EOF when stdin closes instead of hanging. */
async function ask(prompt: string): Promise<Answer> {
  if (stdinClosed || stdin.readableEnded || stdin.destroyed) {
    stdinClosed = true;
    return { text: "", eof: true };
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return await new Promise<Answer>((resolve) => {
      let settled = false;
      const finish = (text: string, eof: boolean): void => {
        if (settled) return;
        settled = true;
        if (eof) stdinClosed = true;
        resolve({ text: text.trim(), eof });
      };
      // Readline may close without invoking the question callback at EOF.
      rl.once("close", () => finish("", true));
      rl.question(prompt).then(
        (answer) => finish(answer, false),
        () => finish("", true)
      );
    });
  } finally {
    rl.close();
  }
}
