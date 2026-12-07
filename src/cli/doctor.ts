// nimsync doctor — testa cada modelo configurado com uma request mínima real.
// Diagnóstico de chaves ({env:...} resolvidas), latência e rotas mortas.
// Faz N chamadas de API reais (baratinhas: max_tokens baixo).
//
// --fix-keys <nvidia|empty> corrige os modelos com chave pendente:
//   nvidia → remove o override settings.apiKey: o modelo passa a usar a chave
//            padrão do provider (ex.: {env:NVIDIA_API_KEY})
//   empty  → declara `export NOME=""` no ~/.zshrc para cada chave ausente
//            (você preenche o valor depois)
// Nos dois modos os NOMES das chaves são exibidos, para você saber quais existem.
//
// exit 0 = tudo OK | 1 = há modelos com problema | 2 = erro de uso

import { applyApiKeyStrip, defaultConfigPath, readConfig } from "../core/config";
import { resolvePlaceholder } from "../core/env";
import { stdout } from "node:process";
import {
  declareEmptyKeys,
  envNameOf,
  formatKeyReport,
  keyEntries,
  keyResolves,
  keyState,
  planEmptyKeys,
  zshrcKeyNames,
  type KeyEntry,
} from "../core/keys";
import { C } from "../core/context";
import { confirmWrite } from "./prompt";
import type { CliOptions } from "../types";

type Status = "OK" | "timeout" | "erro" | "sem chave" | "vazia";

interface Row {
  id: string;
  status: Status;
  ms: number;
  detail: string;
}

/** Provider/modelos como o doctor os enxerga (só o que é lido). */
interface ProviderShape {
  settings?: Record<string, unknown>;
  models?: Record<string, { modelID?: string; settings?: Record<string, string> }>;
}

export async function runDoctor(opts: CliOptions): Promise<number> {
  const configPath = opts.config ?? defaultConfigPath();
  let cfg = readConfig(configPath, opts.provider, opts.profile);
  const timeoutMs = opts.timeoutMs ?? 60_000;

  // ---- correção de chaves (antes das sondagens: a sondagem usa a chave nova)
  if (opts.fixKeys) {
    const outcome = await runKeyFix(opts, cfg);
    if (outcome === "planned" || outcome === "cancelled") return outcome === "cancelled" ? 1 : 0;
    if (outcome === "applied") cfg = readConfig(configPath, opts.provider, opts.profile);
  }

  const provider = (cfg.data.providers as Record<string, ProviderShape>)[cfg.providerId];
  const models = provider?.models ?? {};
  const ids = Object.keys(models).sort();

  console.log(`${C.bold}nimsync doctor${C.reset} — ${ids.length} modelo(s) em ${cfg.providerId} (timeout ${timeoutMs / 1000}s cada)`);

  // A linha de cada modelo sai NO MOMENTO em que ele responde: com a fila do
  // trial, uma request pode levar o timeout inteiro, e um relatório que só
  // aparecesse no final daria a impressão de terminal travado.
  const rows: Row[] = [];
  const width = Math.max(...ids.map((id) => id.length), 10);
  for (const [i, id] of ids.entries()) {
    const def = models[id] ?? {};
    const providerKey = provider?.settings?.apiKey;
    const override = def.settings?.apiKey; // string | undefined (undefined = herda o provider)
    const rawKey = override ?? (typeof providerKey === "string" ? providerKey : "");
    const apiKey = resolvePlaceholder(rawKey) ?? "";

    if (!apiKey) {
      const row = keyProblemRow(id, rawKey, override);
      rows.push(row);
      printRow(row, width);
      continue;
    }

    const baseURL =
      resolvePlaceholder(def.settings?.baseURL ?? String(provider?.settings?.baseURL ?? "")) ??
      cfg.profile.baseURL;
    const upstreamId = def.modelID ?? id;

    progress(i + 1, ids.length, id);
    const start = performance.now();
    const row = await probeModel(id, upstreamId, baseURL, apiKey, timeoutMs, start);
    rows.push(row);
    printRow(row, width);
  }
  clearProgress();

  const ok = rows.filter((r) => r.status === "OK").length;
  const bad = rows.length - ok;
  console.log(
    `\n${C.green}${ok} OK${C.reset} / ${bad > 0 ? C.red : C.green}${bad} com problema${C.reset}`
  );

  // ---- chaves: nomes, estado e o que falta (pergunte "quais são as chaves?")
  const keyProblems = rows.filter((r) => r.status === "sem chave" || r.status === "vazia");
  if (keyProblems.length > 0) {
    const entries = keyEntries(provider, cfg.providerId);
    console.log("");
    for (const line of formatKeyReport(entries, zshrcKeyNames(entryNames(entries)))) console.log(line);
    if (!opts.fixKeys) {
      const label = defaultKeyLabel(entries);
      console.log(`\n  ${keyProblems.length} modelo(s) sem chave — corrija com:`);
      console.log(`    ${C.cyan}nimsync doctor --fix-keys nvidia${C.reset}  usa a chave padrão do provider${label ? ` (${label})` : ""}`);
      console.log(`    ${C.cyan}nimsync doctor --fix-keys empty${C.reset}   declara as chaves (vazias) no ~/.zshrc — você preenche`);
    }
  }
  return bad > 0 ? 1 : 0;
}

/** Request mínima para um modelo — devolve a linha do relatório. */
async function probeModel(
  id: string,
  upstreamId: string,
  baseURL: string,
  apiKey: string,
  timeoutMs: number,
  start: number
): Promise<Row> {
  try {
    const res = await fetch(`${baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: upstreamId,
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        max_tokens: 64,
        temperature: 0.6,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Math.round(performance.now() - start);
    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as { model?: string };
      const alias = body.model && body.model !== upstreamId ? ` · serve ${body.model}` : "";
      return { id, status: "OK", ms, detail: `HTTP 200${alias}` };
    }
    const body = (await res.text()).slice(0, 120).replace(/\s+/g, " ");
    return { id, status: "erro", ms, detail: `HTTP ${res.status} — ${body}` };
  } catch (err) {
    const ms = Math.round(performance.now() - start);
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    return {
      id,
      status: isTimeout ? "timeout" : "erro",
      ms,
      detail: isTimeout
        ? `sem resposta em ${timeoutMs / 1000}s (fila do trial ou rota morta; use --timeout-ms para mudar)`
        : String(err).slice(0, 120),
    };
  }
}

/** Imprime uma linha do resultado (o relatório é incremental). */
function printRow(row: Row, width: number): void {
  clearProgress();
  const color =
    row.status === "OK"
      ? C.green
      : row.status === "timeout" || row.status === "vazia"
        ? C.yellow
        : row.status === "sem chave"
          ? C.dim
          : C.red;
  const ms = row.ms > 0 ? `${(row.ms / 1000).toFixed(1)}s` : "  - ";
  console.log(
    `  ${row.id.padEnd(width)}  ${color}${row.status.padEnd(9)}${C.reset} ${ms.padStart(7)}  ${C.dim}${row.detail}${C.reset}`
  );
}

/** Mostra qual modelo está sendo testado (TTY: linha única; pipe: uma linha). */
function progress(current: number, total: number, id: string): void {
  if (stdout.isTTY) {
    stdout.write(`  ${C.dim}⟳ ${current}/${total} testando ${id}…${C.reset}\x1b[K`);
  } else {
    console.log(`  ${C.dim}⟳ ${current}/${total} testando ${id}…${C.reset}`);
  }
}

/** Apaga a linha de progresso (só existe em TTY). */
function clearProgress(): void {
  if (stdout.isTTY) stdout.write("\r\x1b[K");
}
/** Linha do relatório para um modelo cuja chave não resolve. */
function keyProblemRow(id: string, rawKey: string, override: string | undefined): Row {
  if (!rawKey.trim()) {
    const where =
      override !== undefined
        ? "settings.apiKey do modelo está vazio na config"
        : "sem settings.apiKey no modelo nem no provider";
    return { id, status: "sem chave", ms: 0, detail: where };
  }
  const name = envNameOf(rawKey);
  if (!name) {
    return { id, status: "sem chave", ms: 0, detail: "settings.apiKey está vazio na config" };
  }
  const state = keyState(name);
  if (state === "vazia") {
    return { id, status: "vazia", ms: 0, detail: `{env:${name}} declarada no ~/.zshrc, mas sem valor — preencha` };
  }
  return { id, status: "sem chave", ms: 0, detail: `{env:${name}} ausente no ambiente e no ~/.zshrc` };
}

function entryNames(entries: KeyEntry[]): string[] {
  return entries.map((e) => e.name).filter((n): n is string => Boolean(n));
}

/** Nome da env da chave do provider (ex.: "NVIDIA_API_KEY"); "" quando não há nome. */
function defaultKeyLabel(entries: KeyEntry[]): string {
  return entries.find((e) => e.scope === "provider")?.name ?? "";
}

// ---------- --fix-keys ----------

type FixOutcome = "applied" | "planned" | "none" | "cancelled";

/**
 * Corrige os modelos com chave pendente. `nvidia` aponta o modelo para a chave
 * do provider (mexe na config, com backup); `empty` declara os nomes ausentes
 * no ~/.zshrc (vazios, para você preencher). Os dois explicam o plano antes.
 */
async function runKeyFix(opts: CliOptions, cfg: ReturnType<typeof readConfig>): Promise<FixOutcome> {
  const provider = (cfg.data.providers as Record<string, ProviderShape>)[cfg.providerId];
  const models = provider?.models ?? {};
  const providerRaw = typeof provider?.settings?.apiKey === "string" ? provider.settings.apiKey : "";
  const ids = Object.keys(models).sort();

  // pendentes = chave efetiva (override do modelo ou a do provider) não resolve
  const pending = ids.filter((id) => !keyResolves(models[id]?.settings?.apiKey ?? providerRaw ?? ""));
  if (pending.length === 0) {
    console.log(`${C.green}✓ nenhum modelo sem chave${C.reset} — nada a corrigir`);
    return "none";
  }

  const mode = opts.fixKeys!;
  const plan =
    mode === "nvidia"
      ? planDefaultKey(pending, models, providerRaw, cfg.providerId)
      : planEmptyDeclarations(pending, models, providerRaw);

  console.log(`${C.bold}nimsync doctor — correção de chaves${C.reset} (--fix-keys ${mode})`);
  console.log(`  ${C.yellow}${pending.length} modelo(s) sem chave${C.reset} em ${cfg.providerId}`);
  for (const line of plan.lines) console.log(`  ${line}`);

  if (plan.actions.length === 0) {
    console.log(`\n${C.yellow}nada a fazer automaticamente.${C.reset} ${plan.blocked}`);
    printKeys(provider, cfg.providerId);
    return "none";
  }

  if (opts.dryRun) {
    console.log(`\n${C.dim}--- dry-run: nada foi escrito (nem na config, nem no ~/.zshrc) ---${C.reset}`);
    return "planned";
  }
  const question =
    mode === "nvidia"
      ? `Aplicar em ${plan.actions.length} modelo(s)? (s/n) `
      : `Declarar ${plan.actions.length} chave(s) no ~/.zshrc? (s/n) `;
  if (!(await confirmWrite(opts, question))) {
    console.log(`${C.dim}cancelado — nada foi escrito.${C.reset}`);
    return "cancelled";
  }

  if (mode === "nvidia") {
    const result = applyApiKeyStrip(cfg.path, cfg, plan.actions);
    const label = defaultKeyLabel(keyEntries(provider, cfg.providerId));
    console.log(
      `${C.green}✓ ${result?.stripped.length ?? 0} modelo(s) agora usam a chave do provider${label ? ` (${label})` : ""}${C.reset} — backup: ${C.dim}${result?.backup}${C.reset}`
    );
    console.log(
      `  ${C.dim}atenção: vários modelos passam a dividir a mesma chave — timeout agora costuma ser fila do trial, não chave quebrada${C.reset}`
    );
  } else {
    const result = declareEmptyKeys(plan.actions);
    if (result.added.length === 0) {
      console.log(`${C.dim}todas as chaves já estavam declaradas em ${result.path}${C.reset}`);
    } else {
      console.log(`${C.green}✓ ${result.added.length} chave(s) declarada(s) vazia(s) em ${result.path}${C.reset}`);
      for (const name of result.added) console.log(`  ${C.cyan}export ${name}=""${C.reset}`);
    }
    if (result.skipped.length > 0) {
      console.log(`  ${C.dim}já declaradas (não reescritas): ${result.skipped.join(", ")}${C.reset}`);
    }
    console.log(`  ${C.dim}preencha os valores e recarregue: source ~/.zshrc${C.reset}`);
  }
  console.log(`\n${C.dim}próximo passo: ${C.reset}opencode service restart${C.dim} — o daemon resolve {env:...} na inicialização${C.reset}`);
  // relê a config: os overrides removidos não devem mais aparecer no relatório
  const fresh = readConfig(cfg.path, cfg.providerId, cfg.profile.name);
  printKeys((fresh.data.providers as Record<string, ProviderShape>)[fresh.providerId], fresh.providerId);
  return "applied";
}

interface FixPlan {
  /** modelos a corrigir (nvidia) ou nomes de chave a declarar (empty) */
  actions: string[];
  /** linhas explicativas do plano */
  lines: string[];
  /** motivo quando nada pode ser corrigido sozinho */
  blocked: string;
}

/** Modo nvidia: aponta o modelo para a chave do provider removendo o override. */
function planDefaultKey(
  pending: string[],
  models: ProviderShape["models"],
  providerRaw: string,
  providerId: string
): FixPlan {
  const lines: string[] = [];
  const actions: string[] = [];
  const providerOk = keyResolves(providerRaw ?? "");
  const providerName = envNameOf(providerRaw ?? "");
  const width = Math.max(...pending.map((id) => id.length), 8);
  // motivos de bloqueio agregados (a lista poderia repetir o mesmo texto N vezes)
  const blocked = new Map<string, number>();

  for (const id of pending) {
    const raw = models?.[id]?.settings?.apiKey ?? "";
    if (!providerOk) {
      // sem chave boa no provider, tirar o override não adianta
      const reason = `a chave do provider (${providerId}) ${providerName ? `{env:${providerName}} ` : ""}também não resolve — tirar o override não adianta; use ${C.cyan}--fix-keys empty${C.reset}`;
      blocked.set(reason, (blocked.get(reason) ?? 0) + 1);
      continue;
    }
    // com a chave do provider resolvendo, qualquer override pendente só atrapalha
    const name = envNameOf(raw);
    const from = name ? `remove {env:${name}}` : "remove settings.apiKey vazio";
    actions.push(id);
    lines.push(
      `  ${C.yellow}-${C.reset} ${id.padEnd(width)} ${C.dim}${from} →${C.reset} chave do provider ${C.cyan}${providerName ?? "(definida na config)"}${C.reset}`
    );
  }
  const blockedNote = [...blocked.entries()]
    .map(([reason, n]) => `${n} modelo(s): ${reason}`)
    .join("\n  ");
  return { actions, lines, blocked: blockedNote };
}

/** Modo empty: declara `export NOME=""` no ~/.zshrc para cada nome ausente. */
function planEmptyDeclarations(
  pending: string[],
  models: ProviderShape["models"],
  providerRaw: string
): FixPlan {
  const names = new Set<string>();
  for (const id of pending) {
    const name = envNameOf(models?.[id]?.settings?.apiKey ?? "");
    if (name) names.add(name);
  }
  const providerName = envNameOf(providerRaw ?? "");
  if (providerName && !keyResolves(providerRaw ?? "")) names.add(providerName);

  const planned = planEmptyKeys([...names]);
  const lines = planned.map((p) => {
    const label = p.name === providerName ? `${p.name} ${C.dim}(provider)${C.reset}` : p.name;
    const what =
      p.action === "declarar"
        ? `${C.cyan}export ${p.name}=""${C.reset}`
        : p.action === "ja-vazia"
          ? `${C.dim}já declarada vazia — só falta você preencher${C.reset}`
          : `${C.dim}já tem valor${C.reset}`;
    return `  ${C.yellow}~${C.reset} ${label} ${C.dim}→${C.reset} ${what}`;
  });
  const actions = planned.filter((p) => p.action === "declarar").map((p) => p.name);

  // modelos sem nome de env nenhum: nada a declarar — o conserto é o outro modo
  const noName = pending.filter((id) => !envNameOf(models?.[id]?.settings?.apiKey ?? ""));
  const noNameNote = noName.length
    ? `${noName.length} modelo(s) sem nome de chave para declarar (${noName.join(", ")}) — use ${C.cyan}--fix-keys nvidia${C.reset}`
    : "";
  const blocked =
    actions.length === 0
      ? `todas as chave(s) já estão declaradas no ~/.zshrc — preencha os valores${noNameNote ? `\n  ${noNameNote}` : ""}`
      : noNameNote;
  return { actions, lines, blocked };
}

/** Mostra os nomes das chaves (estado + o que existe no ~/.zshrc). */
function printKeys(provider: ProviderShape | undefined, providerId: string): void {
  const entries = keyEntries(provider, providerId);
  console.log("");
  for (const line of formatKeyReport(entries, zshrcKeyNames(entryNames(entries)))) console.log(line);
}