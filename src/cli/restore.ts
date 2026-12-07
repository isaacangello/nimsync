// nimsync restore (alias: reset) — restore the config from a previous backup.
//
// Backups use `opencode.jsonc.bak-nimsync-<timestamp>` and are created before
// every write. This command lists them and restores the selected backup.
//
// Safety: create a backup of the current config before restoring, so the
// restore operation can itself be undone.
//
// Provenance (managed.json) is not changed; models absent from the config are ignored.
//
// exit 0 = restored/listed | 1 = usage error | 2 = error

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, basename, join } from "node:path";
import { parse } from "jsonc-parser";
import { defaultConfigPath, restoreBackup } from "../core/config";
import { C } from "../core/context";
import { confirmWrite, printJson } from "./prompt";
import type { CliOptions } from "../types";

export interface BackupInfo {
  path: string;
  id: string;
  size: number;
  mtime: string;
  providers: number;
  models: number;
}

export async function runRestore(opts: CliOptions): Promise<number> {
  const configPath = opts.config ?? defaultConfigPath();
  if (!existsSync(configPath)) {
    console.error(`Config not found: ${configPath}`);
    return 2;
  }
  const backups = listBackups(configPath);

  // ---- list backups only
  if (opts.listOnly) {
    if (opts.json) {
      printJson({ command: "restore", config: configPath, backups, written: false });
      return 0;
    }
    printBackups(backups, configPath);
    return 0;
  }

  if (backups.length === 0) {
    console.error(`No backups found for ${configPath}`);
    console.error(`${C.dim}Expected: ${basename(configPath)}.bak-nimsync-<timestamp>${C.reset}`);
    return 2;
  }

  // ---- choose the backup
  let chosen: BackupInfo | undefined;
  if (opts.backup) {
    const wanted = opts.backup.trim();
    chosen = backups.find((b) => b.id === wanted || b.path === wanted || basename(b.path) === wanted);
    if (!chosen && existsSync(wanted)) {
      // Accept an existing absolute or partial path.
      chosen = {
        path: wanted,
        id: basename(wanted).replace(/^.*\.bak-nimsync-/, ""),
        size: statSync(wanted).size,
        mtime: new Date(statSync(wanted).mtimeMs).toISOString(),
        providers: 0,
        models: 0,
      };
    }
    if (!chosen) {
      console.error(`${C.red}Backup not found:${C.reset} ${wanted}`);
      printBackups(backups, configPath);
      return 1;
    }
  } else if (opts.latest) {
    chosen = backups[0]; // Already sorted newest first.
  } else {
    printBackups(backups, configPath);
    console.error(`\n${C.dim}Choose one: nimsync restore --backup <id> | --latest | --list${C.reset}`);
    return 1;
  }

  const current = summarize(configPath);

  // ---- --json mode: print the plan without writing
  if (opts.json) {
    printJson({
      command: "restore",
      config: configPath,
      restoreFrom: chosen.path,
      current,
      backup: { providers: chosen.providers, models: chosen.models },
      written: false,
    });
    return 0;
  }

  console.log(`${C.bold}nimsync restore${C.reset} — ${configPath}`);
  console.log(`  ${C.dim}Current:${C.reset} ${current.providers} provider(s), ${current.models} model(s)`);
  console.log(`  ${C.dim}Backup:${C.reset} ${chosen.path} ${C.dim}(${chosen.providers} provider(s), ${chosen.models} model(s))${C.reset}`);

  if (opts.dryRun) {
    console.log(`\n${C.dim}--- dry run: nothing was written ---${C.reset}`);
    return 0;
  }

  if (!(await confirmWrite(opts, `Restore this backup? (y/n) `))) {
    console.log(`${C.dim}Canceled; nothing was written.${C.reset}`);
    return 1;
  }

  const result = restoreBackup(configPath, chosen.path);
  const after = summarize(configPath);
  console.log(`${C.green}✓ Config restored${C.reset} — ${after.providers} provider(s), ${after.models} model(s)`);
  console.log(`  ${C.dim}Safety backup of the previous config: ${result.safetyBackup}${C.reset}`);
  console.log(`  ${C.dim}Provenance (managed.json) was not changed.${C.reset}`);
  console.log(`\n${C.dim}Next step: restart the OpenCode service.${C.reset}`);
  return 0;
}

/** Return config backups from newest to oldest. */
export function listBackups(configPath: string): BackupInfo[] {
  const dir = dirname(configPath);
  const base = basename(configPath);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: BackupInfo[] = [];
  for (const name of names) {
    // Match current nimsync backups and legacy .bak-nvidia backups.
    const m = name.match(/^.*\.bak-(?:nimsync|nvidia)-([0-9]{8,14})\.?$/);
    if (!m) continue;
    const path = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    const s = summarize(path);
    out.push({
      path,
      id: m[1],
      size: st.size,
      mtime: new Date(st.mtimeMs).toISOString(),
      providers: s.providers,
      models: s.models,
    });
  }
  out.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  return out;
}

function printBackups(backups: BackupInfo[], configPath: string): void {
  const current = summarize(configPath);
  console.log(`${C.bold}nimsync restore${C.reset} — backups for ${configPath}`);
  console.log(`  ${C.dim}Current: ${current.providers} provider(s), ${current.models} model(s)${C.reset}\n`);
  if (backups.length === 0) {
    console.log(`  ${C.dim}No backups found.${C.reset}`);
    return;
  }
  for (const b of backups) {
    const when = b.mtime.slice(0, 16).replace("T", " ");
    const diff =
      b.models === current.models ? "" : ` ${C.yellow}(≠ current: ${current.models})${C.reset}`;
    console.log(
      `  ${C.bold}${b.id}${C.reset} ${C.dim}${when}${C.reset} ${C.dim}${b.providers} provider(s) · ${b.models} model(s)${C.reset}${diff}`
    );
    console.log(`      ${C.dim}${b.path}${C.reset}`);
  }
  console.log(`\n${C.dim}nimsync restore --backup <id> | --latest | --list${C.reset}`);
}

/** Count providers and models in a config file; tolerate malformed input. */
function summarize(path: string): { providers: number; models: number } {
  try {
    const data = parse(readFileSync(path, "utf8")) as {
      providers?: Record<string, { models?: Record<string, unknown> }>;
    } | undefined;
    const providers = data?.providers ?? {};
    let models = 0;
    for (const p of Object.values(providers)) models += Object.keys(p?.models ?? {}).length;
    return { providers: Object.keys(providers).length, models };
  } catch {
    return { providers: 0, models: 0 };
  }
}
