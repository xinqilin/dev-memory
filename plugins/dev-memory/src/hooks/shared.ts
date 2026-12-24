// Shared hook plumbing. Kept tool-agnostic: Claude Code and Codex send the same fields,
// and Codex exposes CLAUDE_PLUGIN_ROOT as an alias, so PLUGIN_ROOT is what tells them apart.
import type { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ADAPTERS } from "../adapters";
import { HOSTS, type Host } from "../adapters/types";
import { SESSION_DIRS_ENV, SESSION_ENV, WORKER_ENV, dirsIn, noteProjectEnv } from "../core/ask";
import { type Config, homeDir } from "../core/config";
import { hookErrors } from "../core/hook-log";
import { localDay } from "../core/day";
import { dm } from "../core/shim";
import { SUMMARY_LOG, autoSince, dueSummaries, staleTopics } from "../core/summary";

export async function readHookPayload(): Promise<Record<string, any>> {
  try {
    const raw = await Bun.stdin.text();
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {}; // a hook must not fail because of its input
  }
}

/** True inside the AI call the summarizer makes, which must not archive itself or start another one. */
export function inWorker(): boolean {
  return process.env[WORKER_ENV] !== undefined;
}

const RETRY_MS = 60 * 60 * 1000;

/**
 * Starts the summarizer on its own when something is due, and does not wait for it: there is no
 * timer, so a conversation that went quiet is picked up by the next hook of any session. After a
 * failure (offline, out of quota) it waits an hour rather than failing again on every turn.
 */
export async function summarizeInBackground(db: Database, config: Config, payload: Record<string, any>): Promise<void> {
  const session = typeof payload.session_id === "string" ? payload.session_id : "";
  const here = [payload.cwd, process.env.CLAUDE_PROJECT_DIR].filter((dir): dir is string => typeof dir === "string" && dir !== ""); // and where the session started
  if (session) await noteProjectEnv(db, session, here); // summaries can be turned on in the middle of a session
  if (!config.summary.enabled) return;
  const failure = hookErrors(SUMMARY_LOG).at(-1);
  if (failure && Date.now() - failure.at.getTime() < RETRY_MS) return;
  const quietAt = new Date();
  const { exclude } = config.capture;
  if (dueSummaries(db, { since: autoSince(), exclude, quietAt }).length === 0 && staleTopics(db, exclude, quietAt).length === 0) return;

  const dirs = [...(typeof payload.transcript_path === "string" ? await dirsIn(payload.transcript_path) : []), ...here];
  if (!dirs.every((dir) => existsSync(dir))) return; // what a removed project set cannot be told from the user's own; the next session does it
  spawn(process.execPath, [join(import.meta.dir, "..", "cli.ts"), "summarize", "--background"], {
    cwd: homeDir(), // not the open repo, whose .env and bunfig.toml bun would load
    detached: true,
    stdio: "ignore",
    env: { ...process.env, [WORKER_ENV]: "1", [SESSION_ENV]: session, [SESSION_DIRS_ENV]: JSON.stringify(dirs) },
  }).unref();
}

/** One line for the agent once something has failed for a day, or nobody would know until they look something up. One bad moment is not worth it. */
function failingFor(what: string, log: string): string | null {
  const [first, ...later] = hookErrors(log);
  if (!first || Date.now() - first.at.getTime() < 24 * 60 * 60 * 1000) return null;
  const { message } = later.at(-1) ?? first;
  return `${what} been failing since ${localDay(first.at.toISOString())} (${message.slice(0, 160)}). Tell the user once, and that \`${dm()} setup\` says more.`;
}

export function summaryTrouble(config: Config): string | null {
  return config.summary.enabled ? failingFor("Automatic summaries have", SUMMARY_LOG) : null;
}

/** For a hook that has just failed, wholly or in part. */
export function hookTrouble(hook: string): string | null {
  return failingFor("Collecting conversations has", hook);
}

export function hostFromEnv(): Host {
  return HOSTS.find((host) => ADAPTERS[host].runsHook())!;
}

/** SessionStart output both tools understand: plain JSON with additionalContext. */
export function emitContext(text: string): void {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }));
}
