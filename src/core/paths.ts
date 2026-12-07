import { homedir } from "node:os";
import { posix, win32 } from "node:path";

export interface PathOptions {
  home?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

function pathContext(options: PathOptions = {}) {
  const platform = options.platform ?? process.platform;
  return {
    home: options.home ?? homedir(),
    env: options.env ?? process.env,
    path: platform === "win32" ? win32 : posix,
  };
}

export function configHome(options: PathOptions = {}): string {
  const { home, env, path } = pathContext(options);
  return env.XDG_CONFIG_HOME || path.join(home, ".config");
}

export function defaultConfigPath(options: PathOptions = {}): string {
  const { path } = pathContext(options);
  return path.join(configHome(options), "opencode", "opencode.jsonc");
}

export function stateHome(options: PathOptions = {}): string {
  const { home, env, path } = pathContext(options);
  return env.XDG_STATE_HOME || path.join(home, ".local", "state");
}

export function nimsyncStateDir(options: PathOptions = {}): string {
  return pathContext(options).path.join(stateHome(options), "nimsync");
}

export function managedFilePath(options: PathOptions = {}): string {
  return pathContext(options).path.join(nimsyncStateDir(options), "managed.json");
}

export function profilesFilePath(options: PathOptions = {}): string {
  return pathContext(options).path.join(nimsyncStateDir(options), "profiles.json");
}

export function cacheHome(options: PathOptions = {}): string {
  const { home, env, path } = pathContext(options);
  return env.XDG_CACHE_HOME || path.join(home, ".cache");
}

export function nimsyncCacheDir(options: PathOptions = {}): string {
  return pathContext(options).path.join(cacheHome(options), "nimsync");
}

export function slugMapFilePath(options: PathOptions = {}): string {
  return pathContext(options).path.join(nimsyncCacheDir(options), "slugmap.json");
}

export function shellConfigPath(options: PathOptions = {}): string {
  return pathContext(options).path.join(options.home ?? homedir(), ".zshrc");
}