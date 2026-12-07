// nimsync TUI — review and apply the report with checkboxes.
// Keys: ↑/↓ move · space toggle · a all new · r all unavailable
//       p include paid routes (opt-in, reload) · c key choice · enter preview · q quit
//
// Safety:
//   - Nothing is preselected: neither additions nor removals.
//   - Enter only opens a summary; applying requires an explicit y/n response.
//   - Paid routes are opt-in and hidden until 'p' is toggled.

import React, { useState } from "react";
import { render, Box, Text, useInput, useApp } from "ink";
import { applyConfigEdits, readConfig, defaultConfigPath, type AddSpec } from "../core/config";
import { envNameForModel } from "../core/normalize";
import { effortValues } from "../core/diff";
import { loadContext } from "../core/context";
import { addableRows, removableRows, deprecatingConfigured } from "../types";
import type { CliOptions, ModelRow } from "../types";
import type { SyncContext as Ctx } from "../core/context";

const MAX_LIST = 25;

interface Props {
  ctx: Ctx;
  opts: CliOptions;
  reload: (opts: CliOptions) => Promise<Ctx>;
  onDone: (code: number) => void;
}

function TuiApp({ ctx: initialCtx, opts, reload, onDone }: Props) {
  const { exit } = useApp();
  const [ctx, setCtx] = useState<Ctx>(initialCtx);
  const [includePaid, setIncludePaid] = useState<Boolean>(opts.includePaid ?? false);
  const [loading, setLoading] = useState(false);
  const news = addableRows(ctx.report);              // New models confirmed active by probing.
  const deads = removableRows(ctx.report);           // Configured models confirmed unavailable.
  const deprec = deprecatingConfigured(ctx.report);  // Configured models being deprecated.
  const [cursor, setCursor] = useState(0);
  // Nothing is preselected; users explicitly choose changes.
  const [selectedNew, setSelectedNew] = useState<Set<string>>(new Set());
  const [removeDead, setRemoveDead] = useState(false);
  const [confirming, setConfirming] = useState(false); // Enter -> summary -> explicit y/n.
  const [dedicated, setDedicated] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pendingAdds = news.filter((r) => selectedNew.has(r.id));
  const pendingRemoves = removeDead ? deads.map((d) => d.id) : [];

  useInput(
    (
      input: string,
      key: { upArrow?: boolean; downArrow?: boolean; return?: boolean; escape?: boolean }
    ) => {
      if (result || error) {
        exit();
        onDone(result ? 0 : 1);
        return;
      }
      if (confirming) {
        if (input === "y" || input === "Y") {
          try {
            const cfg = readConfig(opts.config ?? defaultConfigPath(), opts.provider, opts.profile);
            const adds: AddSpec[] = pendingAdds.map((e) => toSpec(e, dedicated, ctx.profile));
            if (adds.length === 0 && pendingRemoves.length === 0) {
              setConfirming(false);
              setError("Nothing is selected.");
              return;
            }
            const res = applyConfigEdits(cfg.path, cfg, adds, pendingRemoves);
            setResult(
              `Config updated (+${res.added.length} / -${res.removed.length})\nBackup: ${res.backup}\n` +
                `Next: opencode service restart`
            );
          } catch (err) {
            setError(String(err instanceof Error ? err.message : err));
          }
          setConfirming(false);
        } else if (input === "n" || input === "N" || key.escape) {
          setConfirming(false);
        }
        return;
      }
      if (input === "q" || key.escape) {
        exit();
        onDone(0);
      } else if (key.upArrow) {
        setCursor((c) => Math.max(0, c - 1));
      } else if (key.downArrow) {
        setCursor((c) => Math.min(Math.max(news.length - 1, 0), c + 1));
      } else if (input === " ") {
        if (news[cursor]) {
          const id = news[cursor].id;
          setSelectedNew((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
          });
        }
      } else if (input === "a") {
        setSelectedNew((prev) => (prev.size === news.length ? new Set() : new Set(news.map((e) => e.id))));
      } else if (input === "r") {
        setRemoveDead((v) => !v);
      } else if (input === "c") {
        setDedicated((v) => !v);
      } else if (input === "p") {
        // Paid routes are opt-in; reload the report when toggled.
        if (loading) return;
        setLoading(true);
        setError(null);
        const next = !includePaid;
        reload({ ...opts, provider: ctx.providerId, profile: ctx.profile.name, includePaid: next })
          .then((c) => {
            setCtx(c);
            setIncludePaid(next);
            setSelectedNew(new Set());
            setCursor(0);
          })
          .catch((err) => setError(String(err instanceof Error ? err.message : err)))
          .finally(() => setLoading(false));
      } else if (key.return) {
        if (pendingAdds.length === 0 && pendingRemoves.length === 0) {
          setError("Nothing is selected. Use space (or a/r) before applying changes.");
          return;
        }
        setConfirming(true);
      }
    }
  );

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold color="cyan">
        nimsync — {ctx.profile.label} × {ctx.configPath}
      </Text>
      <Text dimColor>
        account: {ctx.report.stats.accountCount} · models.dev: {ctx.report.stats.metaCount} · site:{" "}
        {ctx.report.stats.siteCount} cards · probes: {ctx.report.stats.probes}
      </Text>

      <Text bold color="green">
        {"\n"}NEW and ready ({selectedNew.size}/{news.length} selected):
      </Text>
      {news.length === 0 && <Text dimColor> none{!includePaid && ctx.profile.freeFilter ? " (paid routes hidden; press 'p' to include)" : ""}</Text>}
      {news.slice(0, MAX_LIST).map((r, i) => (
        <Text key={r.id} color={i === cursor ? "cyan" : undefined}>
          {i === cursor ? "❯" : " "} [{selectedNew.has(r.id) ? "x" : " "}] {r.paidModel ? <Text color="magenta">[$] </Text> : null}
          {r.id}
          <Text dimColor> [{effortValues(r.meta, ctx.profile).join("/") || "no effort value"}]</Text>
        </Text>
      ))}
      {news.length > MAX_LIST && (
        <Text dimColor> +{news.length - MAX_LIST} more — use CLI: nimsync update --all</Text>
      )}

      <Text bold color="red">
        {"\n"}UNAVAILABLE — confirmed by probes ({deads.length}):
      </Text>
      {deads.length === 0 && <Text dimColor> none</Text>}
      {deads.map((d) => (
        <Text key={d.id} color="red">
          {" "}  [{removeDead ? "x" : " "}] {d.id} <Text dimColor>— {d.note}</Text>
        </Text>
      ))}

      <Text bold color="yellow">
        {"\n"}DEPRECATION WARNINGS:
      </Text>
      {deprec.length === 0 && <Text dimColor> none</Text>}
      {deprec.map((d) => (
        <Text key={d.id} color="yellow">
          {" "}  ~ {d.id}
          <Text dimColor>
            {" "}
            — {d.deprecationDays != null ? `Deprecation in ${d.deprecationDays}d (${d.deprecationSource})` : d.note}
          </Text>
        </Text>
      ))}

      <Box marginTop={1}>
        <Text>
          Key for new models: {dedicated
            ? `dedicated (${ctx.profile.dedicatedKeyPrefix}<model>)`
            : `provider (${ctx.profile.envKeys.join("/")})`}
        </Text>
      </Box>

      {confirming && (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
          <Text bold color="yellow">
            CONFIRM APPLY?
          </Text>
          <Text>  Add: {pendingAdds.length ? pendingAdds.map((r) => r.id).join(", ") : "none"}</Text>
          <Text>  Remove: {pendingRemoves.length ? pendingRemoves.join(", ") : "none"}</Text>
          <Text dimColor>  (y) apply · (n) cancel</Text>
        </Box>
      )}

      {error && (
        <Text color="red">{"\n"}Error: {error}</Text>
      )}
      {result && (
        <Text color="green">{"\n"}✓ {result}</Text>
      )}

      <Box marginTop={1}>
        <Text dimColor>
          ↑/↓ move · space toggle · a all new · r all unavailable · p paid {includePaid ? "ON" : "off"} · c key choice · enter preview · q quit
        </Text>
      </Box>
    </Box>
  );
}

function toSpec(
  r: ModelRow,
  dedicated: boolean,
  profile: import("../core/profile").ProviderProfile
): AddSpec {
  return {
    id: r.apiId ?? r.id,
    name: r.name,
    context: r.meta?.limit?.context,
    output: r.meta?.limit?.output,
    variants: effortValues(r.meta, profile),
    credEnv: dedicated ? envNameForModel(r.id, profile.dedicatedKeyPrefix) : undefined,
  };
}

export async function runTui(opts: CliOptions): Promise<number> {
  const ctx = await loadContext(opts);
  const reload = async (o: CliOptions): Promise<Ctx> => loadContext(o);
  return await new Promise<number>((resolve) => {
    const instance = render(<TuiApp ctx={ctx} opts={opts} reload={reload} onDone={resolve} />);
    void instance.waitUntilExit();
  });
}
