// Shared write confirmation for mutating commands.
//
// Rules:
//   - `--yes`     applies without prompting
//   - `--json`    prints only the plan and never writes
//   - `--dry-run` previews and never writes
//   - TTY         asks for confirmation (`y` accepts)
//   - no TTY      refuses to write unless `--yes` is provided

import { stdin } from "node:process";
import { C } from "../core/context";
import type { CliOptions } from "../types";

/** Returns true when changes may be written. */
export async function confirmWrite(opts: CliOptions, prompt: string): Promise<boolean> {
  if (opts.yes) return true;
  if (!stdin.isTTY) {
    console.error(
      `${C.yellow}Non-interactive mode:${C.reset} rerun with ${C.cyan}--yes${C.reset} to confirm the write.`
    );
    return false;
  }
  const { createInterface } = await import("node:readline/promises");
  const { stdout } = await import("node:process");
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (v: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      rl.once("close", () => finish(false));
      rl.question(prompt).then(
        (a) => finish(/^y/i.test(a.trim())),
        () => finish(false)
      );
    });
  } finally {
    rl.close();
  }
}

/** Print a JSON object without surrounding human-readable text. */
export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}
