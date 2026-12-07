// Diagnóstico e correção de chaves (`doctor --fix-keys`).
//
// A config permite sobrescrever a chave do provider por modelo
// (`settings.apiKey: "{env:NVIDIA_KEY_X}"`). Quando a env não existe — nem em
// process.env nem no ~/.zshrc — o doctor reporta "sem chave". Este módulo:
//
//   envNameOf / keyState / keyResolves → estado de cada chave referenciada
//   keyEntries                         → chaves do provider + overrides por modelo
//   planEmptyKeys / declareEmptyKeys   → `export NOME=""` no ~/.zshrc (modo empty)
//   formatKeyReport                    → mostra os NOMES das chaves (valor mascarado)
//
// Regra de ouro: nenhum valor de chave é impresso — só o nome.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { clearZshrcCache, resolvePlaceholder, zshrcExportNames, zshrcValue } from "./env";
import { allCustomProfiles } from "./managed";
import { allProfiles } from "./profile";
import { C } from "./context";

/** Estado de uma env referenciada pela config. */
export type KeyState = "resolvida" | "vazia" | "ausente";

export interface KeyEntry {
  /** "provider" = chave do bloco providers.<id> · "model" = override por modelo */
  scope: "provider" | "model";
  /** id do modelo (vazio quando scope === "provider") */
  id: string;
  /** expressão crua da config: "{env:NOME}" ou literal */
  raw: string;
  /** nome da env quando raw é placeholder (undefined = literal) */
  name?: string;
  /** undefined = literal: o valor já está na config, não depende de env */
  state?: KeyState;
}

/** Formato de provider aceito pelos diagnósticos (só o que é lido). */
export interface ProviderShape {
  settings?: Record<string, unknown>;
  models?: Record<string, { settings?: Record<string, string> }>;
}

/** "{env:NOME}" → "NOME"; qualquer outra expressão → undefined (literal). */
export function envNameOf(raw: string): string | undefined {
  const m = raw.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  return m ? m[1] : undefined;
}

/**
 * Estado da env: "resolvida" (valor em process.env ou ~/.zshrc), "vazia"
 * (declarada, mas sem valor) ou "ausente" (nome nem existe).
 */
export function keyState(name: string): KeyState {
  const fromProcess = process.env[name];
  if (fromProcess !== undefined && fromProcess.trim()) return "resolvida";
  const declared = zshrcValue(name);
  if (declared !== undefined && declared.trim()) return "resolvida";
  if (declared !== undefined || fromProcess !== undefined) return "vazia";
  return "ausente";
}

/** true = a expressão entrega uma chave utilizável (literal não-vazio ou env resolvida). */
export function keyResolves(raw: string): boolean {
  const name = envNameOf(raw);
  if (!name) return raw.trim().length > 0;
  return keyState(name) === "resolvida";
}

function entryOf(scope: KeyEntry["scope"], id: string, raw: string): KeyEntry {
  const name = envNameOf(raw);
  return { scope, id, raw, name, state: name ? keyState(name) : undefined };
}

/** Chaves referenciadas pelo provider: a do bloco + os overrides por modelo. */
export function keyEntries(provider: ProviderShape | undefined, providerId: string): KeyEntry[] {
  const out: KeyEntry[] = [];
  const providerRaw = typeof provider?.settings?.apiKey === "string" ? provider.settings.apiKey : "";
  out.push(entryOf("provider", providerId, providerRaw));
  for (const [id, def] of Object.entries(provider?.models ?? {})) {
    if (!def?.settings?.apiKey) continue; // sem override: herda a do provider
    out.push(entryOf("model", id, def.settings.apiKey));
  }
  return out;
}

/** Valor resolvido de uma entrada (undefined quando não resolve). */
export function resolvedValue(entry: KeyEntry): string | undefined {
  if (!entry.raw.trim()) return undefined;
  return resolvePlaceholder(entry.raw);
}

/** nvapi-abc…wxyz — nunca mostra a chave inteira. */
export function maskSecret(value: string): string {
  if (value.length <= 8) return "·".repeat(value.length);
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/** Caminho do ~/.zshrc (onde o usuário mantém as exports). */
export function zshrcPath(): string {
  return `${homedir()}/.zshrc`;
}

/**
 * Nomes de chave declarados no ~/.zshrc que o nimsync conhece (envs dos perfis
 * built-in/custom e os prefixos dedicados <PERFIL>_KEY_*), mais os nomes
 * referenciados pela config. Valores NUNCA são incluídos.
 */
export function zshrcKeyNames(extra: string[] = []): string[] {
  const profiles = [...allProfiles(), ...allCustomProfiles()];
  const known = new Set(profiles.flatMap((p) => p.envKeys));
  const prefixes = profiles.map((p) => p.dedicatedKeyPrefix);
  const names = new Set(zshrcExportNames().filter((n) => known.has(n) || prefixes.some((p) => n.startsWith(p))));
  for (const n of extra) names.add(n);
  return [...names].sort();
}

export interface EmptyKeyPlan {
  name: string;
  action: "declarar" | "ja-vazia" | "ja-definida";
}

/** Plano do modo `--fix-keys empty`: o que aconteceria com cada nome. */
export function planEmptyKeys(names: string[]): EmptyKeyPlan[] {
  return names.map((name) => {
    const state = keyState(name);
    return { name, action: state === "ausente" ? "declarar" : state === "vazia" ? "ja-vazia" : "ja-definida" };
  });
}

export interface ZshrcDeclareResult {
  path: string;
  added: string[];
  skipped: string[];
}

/**
 * Declara `export NOME=""` no ~/.zshrc para cada nome ausente (modo empty).
 * Idempotente: nome já declarado (vazio ou com valor) não é reescrito, e o
 * arquivo é criado se não existir. Nenhum valor é inventado — só o nome.
 */
export function declareEmptyKeys(names: string[]): ZshrcDeclareResult {
  const path = zshrcPath();
  const plan = planEmptyKeys(names);
  const added = plan.filter((p) => p.action === "declarar").map((p) => p.name);
  const skipped = plan.filter((p) => p.action !== "declarar").map((p) => p.name);
  if (added.length === 0) return { path, added, skipped };

  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const stamp = new Date().toISOString().slice(0, 10);
  const header = `# nimsync: chaves declaradas — preencha os valores (${stamp})`;
  const lines = added.map((n) => `export ${n}=""`).join("\n");
  const lead = existing === "" ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  appendFileSync(path, `${lead}${header}\n${lines}\n`);
  clearZshrcCache(); // o diagnóstico seguinte precisa ver as exports novas
  return { path, added, skipped };
}

const STATE_LABEL: Record<KeyState, string> = {
  resolvida: "resolvida",
  vazia: "vazia",
  ausente: "ausente",
};

const STATE_COLOR: Record<KeyState, string> = {
  resolvida: C.green,
  vazia: C.yellow,
  ausente: C.red,
};

const MARK: Record<KeyState, string> = { resolvida: "✓", vazia: "~", ausente: "✗" };

/**
 * Relatório das chaves: as referenciadas pela config (com estado) e os nomes
 * conhecidos declarados no ~/.zshrc — o usuário precisa saber QUAIS são.
 */
export function formatKeyReport(entries: KeyEntry[], zshrcNames: string[]): string[] {
  const out: string[] = [];
  const rows = entries.map((e) => ({
    label: e.scope === "provider" ? `provider (${e.id})` : e.id,
    raw: e.raw || "(sem settings.apiKey)",
    name: e.name,
    state: e.state,
  }));
  const width = Math.max(...rows.map((r) => r.label.length), 8);
  out.push(`${C.bold}chaves${C.reset} (estado · nome · valor mascarado)`);
  for (const r of rows) {
    if (r.state) {
      const state = r.state!;
      const value = state === "resolvida" ? ` ${C.dim}${maskSecret(resolvePlaceholder(r.raw) ?? "")}${C.reset}` : "";
      out.push(
        `  ${r.label.padEnd(width)}  ${STATE_COLOR[state]}${MARK[state]} ${STATE_LABEL[state].padEnd(9)}${C.reset} ${C.cyan}${r.name}${C.reset}${value}`
      );
    } else {
      // literal: o valor está na config; não depende de env
      out.push(`  ${r.label.padEnd(width)}  ${C.dim}· literal na config${C.reset}`);
    }
  }
  if (zshrcNames.length > 0) {
    out.push(`${C.dim}  nomes no ${zshrcPath()}:${C.reset}`);
    for (const n of zshrcNames) out.push(`    ${C.dim}· ${n}${C.reset}`);
  } else {
    out.push(`  ${C.dim}nenhum nome de chave conhecido no ${zshrcPath()}${C.reset}`);
  }
  return out;
}