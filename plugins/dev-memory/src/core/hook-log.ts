// Hooks swallow every error, because a session must never fail over the memory. A swallowed error
// still has to show up somewhere, or "nothing is being recorded" has no explanation: it is kept
// here, and `dm setup` shows the latest one.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureHomeDir, homeDir } from "./config";

const KEEP_LINES = 200;

export function hookLogPath(): string {
  return join(homeDir(), "hook.log");
}

export function logHookError(hook: string, error: unknown): void {
  console.error(`dev-memory ${hook} hook: ${error}`);
  try {
    const path = hookLogPath();
    ensureHomeDir();
    const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
    lines.push(`${new Date().toISOString()} ${hook}: ${String(error).replace(/\s+/g, " ")}`);
    writeFileSync(path, `${lines.slice(-KEEP_LINES).join("\n")}\n`);
  } catch {
    // nowhere left to report it; stderr above is all there is
  }
}

export interface HookError {
  at: Date;
  message: string; // "<hook>: <what went wrong>"
}

/** What went wrong, oldest first; with `hook`, only for that one. */
export function hookErrors(hook?: string): HookError[] {
  const path = hookLogPath();
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => ({ at: new Date(line.slice(0, line.indexOf(" "))), message: line.slice(line.indexOf(" ") + 1) }))
    .filter(({ at, message }) => !Number.isNaN(at.getTime()) && (!hook || message.startsWith(`${hook}: `)));
}

/** It works again and nothing was lost, so what it reported before is no longer something to act on. */
export function clearHookErrors(hook: string): void {
  const path = hookLogPath();
  if (!existsSync(path)) return;
  const names = [`${hook}: `, `${hook.split(" ").at(-1)}: `]; // 0.12 did not write which tool it ran in
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  const kept = lines.filter((line) => !names.some((name) => line.slice(line.indexOf(" ") + 1).startsWith(name)));
  if (kept.length < lines.length) writeFileSync(path, kept.map((line) => `${line}\n`).join(""));
}
