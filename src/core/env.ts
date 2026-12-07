import {
  chmodSync,
  existsSync,
  lstatSync,
  readlinkSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { shellConfigPath } from "./paths";

export interface EnvOptions {
  platform?: NodeJS.Platform;
  home?: string;
  environment?: NodeJS.ProcessEnv;
}

const shellEnvCache = new Map<string, Map<string, string>>();

export function parseShellEnvironment(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*export\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\([\\"$`])/g, "$1");
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    values.set(match[1], value);
  }
  return values;
}

function shellEnvironment(options: EnvOptions = {}): Map<string, string> {
  if ((options.platform ?? process.platform) === "win32") return new Map();
  const path = shellConfigPath(options);
  const cached = shellEnvCache.get(path);
  if (cached) return cached;
  let values = new Map<string, string>();
  try {
    if (existsSync(path)) values = parseShellEnvironment(readFileSync(path, "utf8"));
  } catch {
    // Missing or unreadable shell configuration does not prevent environment lookup.
  }
  shellEnvCache.set(path, values);
  return values;
}

export function userEnvValue(name: string, options: EnvOptions = {}): string | undefined {
  const environment = options.environment ?? process.env;
  const fromProcess = environment[name];
  if (fromProcess?.trim()) return fromProcess;
  const fromShell = shellEnvironment(options).get(name);
  return fromShell ?? fromProcess;
}

export function resolveEnv(name: string, options: EnvOptions = {}): string | undefined {
  const value = userEnvValue(name, options);
  return value?.trim() || undefined;
}

export function userEnvNames(options: EnvOptions = {}): string[] {
  const names = new Set(Object.keys(options.environment ?? process.env));
  for (const name of shellEnvironment(options).keys()) names.add(name);
  return [...names];
}

export function userEnvLocation(options: EnvOptions = {}): string {
  return (options.platform ?? process.platform) === "win32" ? "Windows user environment" : shellConfigPath(options);
}

export function userEnvSetupInstruction(name: string, example: string): string {
  if (process.platform === "win32") {
    return `set ${name} in the Windows user environment (example value: "${example}")`;
  }
  return `add to ${shellConfigPath()}: export ${name}="${escapeDoubleQuoted(example)}"`;
}

export function userEnvReloadInstruction(): string {
  return process.platform === "win32" ? "restart the terminal to reload user environment variables" : "source ~/.zshrc";
}

export function clearEnvCache(): void {
  shellEnvCache.clear();
}

export function persistUserEnv(values: Record<string, string>, options: EnvOptions = {}): string {
  const entries = Object.entries(values);
  if (entries.length === 0) return userEnvLocation(options);
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
    if (/[\0\r\n]/.test(value)) throw new Error(`Environment variable ${name} cannot contain line breaks or null bytes`);
  }

  if ((options.platform ?? process.platform) === "win32") {
    persistWindowsUserEnv(values);
  } else {
    persistShellUserEnv(values, options);
  }
  for (const [name, value] of entries) process.env[name] = value;
  clearEnvCache();
  return userEnvLocation(options);
}

function persistWindowsUserEnv(values: Record<string, string>): void {
  const script = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$values = [Console]::In.ReadToEnd() | ConvertFrom-Json
$ErrorActionPreference = 'Stop'
$path = 'HKCU:\\Environment'
if (-not (Test-Path $path)) { New-Item -Path $path -Force | Out-Null }
$registryKey = Get-Item -Path $path
$previous = @{}
$missing = @()
foreach ($item in $values.PSObject.Properties) {
  try {
    $previous[$item.Name] = @{
      Value = $registryKey.GetValue($item.Name)
      Kind = $registryKey.GetValueKind($item.Name).ToString()
    }
  } catch {
    $missing += $item.Name
  }
}
try {
  foreach ($item in $values.PSObject.Properties) {
    New-ItemProperty -Path $path -Name $item.Name -Value ([string]$item.Value) -PropertyType String -Force -ErrorAction Stop | Out-Null
  }
} catch {
  foreach ($name in $previous.Keys) {
    New-ItemProperty -Path $path -Name $name -Value $previous[$name].Value -PropertyType $previous[$name].Kind -Force -ErrorAction SilentlyContinue | Out-Null
  }
  foreach ($name in $missing) {
    Remove-ItemProperty -Path $path -Name $name -ErrorAction SilentlyContinue
  }
  exit 1
}
try {
  $definition = @'
using System;
using System.Runtime.InteropServices;
namespace Nimsync {
  public static class EnvNotifier {
    [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint message, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);
  }
}
'@
  Add-Type -TypeDefinition $definition
  $result = [IntPtr]::Zero
  [Nimsync.EnvNotifier]::SendMessageTimeout([IntPtr]([int64]0xffff), 0x001A, [IntPtr]::Zero, 'Environment', 0x0002, 5000, [ref]$result) | Out-Null
} catch { }
`;
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
    input: JSON.stringify(values),
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    throw new Error("Could not persist environment variables to the Windows user environment");
  }
}

function persistShellUserEnv(values: Record<string, string>, options: EnvOptions): void {
  const path = shellConfigPath(options);
  let existing = "";
  try {
    if (existsSync(path)) existing = readFileSync(path, "utf8");
  } catch {
    throw new Error(`Could not read ${path}`);
  }

  const names = new Set(Object.keys(values));
  const kept = existing
    .split(/\r?\n/)
    .filter((line) => {
      const match = line.match(/^\s*export\s+([A-Za-z_][A-Za-z0-9_]*)=/);
      return !match || !names.has(match[1]);
    })
    .join("\n")
    .replace(/\n+$/, "");
  const declarations = Object.entries(values).map(([name, value]) => `export ${name}="${escapeDoubleQuoted(value)}"`);
  const section = `# nimsync user environment variables\n${declarations.join("\n")}`;
  const content = `${kept ? `${kept}\n\n` : ""}${section}\n`;
  let destination = path;
  try {
    if (lstatSync(path).isSymbolicLink()) {
      try {
        destination = realpathSync(path);
      } catch {
        destination = resolve(dirname(path), readlinkSync(path));
      }
    }
  } catch {
    // The target may not exist yet; write to the configured path.
  }
  const temporary = `${destination}.nimsync-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, destination);
  } catch {
    try {
      if (existsSync(temporary)) unlinkSync(temporary);
    } catch {
      // Best-effort temporary-file cleanup.
    }
    throw new Error(`Could not write ${path}`);
  }
}

function escapeDoubleQuoted(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`");
}

export function resolvePlaceholder(value: string): string | undefined {
  const match = value.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  if (!match) return value;
  return resolveEnv(match[1]);
}
