// The CLI as a command: ~/.dev-memory/bin/dm and ~/.dev-memory/bin/dev-memory.
//
// Both tools install the plugin into a versioned cache directory that changes on every update, so a
// fixed path in someone's shell profile goes stale. The session-start hook rewrites these scripts on
// every start instead, always pointing at the copy that is running, for either tool. A plugin bin/
// directory would only reach Claude Code's own shell, not the user's terminal or Codex.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureHomeDir, homeDir } from "./config";

const NAMES = ["dm", "dev-memory"];

export function binDir(): string {
  return join(homeDir(), "bin");
}

// bun reads .env, bunfig.toml and tsconfig.json from the directory it is started in. That is whatever
// repo is open, and any of them can run its code as the user or point our AI calls at another server.
// So everything of ours starts in the plugin's own directory (here, hooks.json, .mcp.json, mcp.json),
// and goes back once its code is loaded.
const STARTED_FROM = "DEV_MEMORY_CWD";

/** Back to the directory the user is in, for relative paths and for finding out which repo it is. */
export function returnToStart(): void {
  const dir = process.env[STARTED_FROM];
  delete process.env[STARTED_FROM];
  if (!dir) return;
  try {
    process.chdir(dir);
  } catch {
    // it was deleted under an open session
  }
}

const GONE = "找不到 dev-memory 的程式：plugin 剛更新過，或已經移除。更新過的話重開一個 session 就好；在 Codex 要先用 /hooks 信任它的 hook。";

export function writeShims(plugin = join(import.meta.dir, "..", "..")): void {
  const quoted = `'${plugin.replace(/'/g, `'\\''`)}/'`;
  const script = `#!/bin/sh\n# Rewritten by dev-memory at every session start, so it follows plugin updates.\nexport ${STARTED_FROM}="$PWD"\ncd ${quoted} 2>/dev/null || { echo "${GONE}" >&2; exit 1; }\nexec bun src/cli.ts "$@"\n`;
  ensureHomeDir();
  mkdirSync(binDir(), { recursive: true });
  for (const name of NAMES) {
    const path = join(binDir(), name);
    if (existsSync(path) && readFileSync(path, "utf8") === script) continue;
    writeFileSync(path, script);
    chmodSync(path, 0o755);
  }
}

export function binDirOnPath(): boolean {
  return (process.env.PATH ?? "").split(":").includes(binDir());
}

/** How to type the command here: what we print as a next step has to work when it is pasted. */
export function dm(): string {
  if (binDirOnPath()) return "dm";
  const path = join(binDir(), "dm");
  return path.startsWith(`${homedir()}/`) ? path.replace(homedir(), "~") : path;
}
