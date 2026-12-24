// One question to the AI the user already has, answered as JSON. No API key of our own: it runs
// `claude -p`, so it uses the same login and the same quota as the user's sessions.
//
// It must leave no trace in the tool it borrows: no settings, plugins, MCP servers or tools are
// loaded, and the session is not written to disk, so it is never collected as a conversation.
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Glob } from "bun";
import { dirIn } from "../adapters";
import { claudeTranscripts } from "../adapters/claude-code";
import { parseJsonLine } from "../adapters/types";
import { ensureHomeDir } from "./config";
import { redactSecrets } from "./secrets";

export interface Answer<T> {
  data: T;
  tokens: number;
}

export type Ask = <T>(system: string, prompt: string, schema: object) => Promise<Answer<T>>;

/** Set for everything the summarizer starts; our own hooks do nothing when they see it. */
export const WORKER_ENV = "DEV_MEMORY_WORKER";

/** Which session started the summarizer, to look up what was noted about it. */
export const SESSION_ENV = "DEV_MEMORY_SESSION";

/** Where the session that started the summarizer has been, as a JSON list. */
export const SESSION_DIRS_ENV = "DEV_MEMORY_SESSION_DIRS";

const TIMEOUT_MS = 180_000;
const COUNTED = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"];

/** Every directory a session has been in. Not from the database, which has none that is left out or forgotten. */
export async function dirsIn(transcript: string): Promise<string[]> {
  const text = existsSync(transcript) ? await Bun.file(transcript).text() : ""; // a session that just started has none yet
  const dirs = text.split("\n").map((line) => {
    const entry = parseJsonLine(line);
    return entry && dirIn(entry);
  });
  return [...new Set(dirs.filter((dir) => typeof dir === "string"))];
}

const ELSEWHERE = "開一個新的終端機再跑一次。";

async function sessionDirs(): Promise<string[]> {
  const told = process.env[SESSION_DIRS_ENV];
  const dirs: string[] = told ? JSON.parse(told) : [];
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  if (!told && id) {
    // Run by hand, from inside a session.
    const root = claudeTranscripts();
    const found = existsSync(root) ? [...new Glob(`*/${id}.jsonl`).scanSync({ cwd: root, absolute: true })] : [];
    if (found.length === 0) throw new Error(`找不到這段對話的檔案（${id}），不知道它待過哪些專案、哪些連線設定是專案設的。${ELSEWHERE}`);
    for (const path of found) dirs.push(...(await dirsIn(path)));
  }
  const all = [...new Set([process.env.CLAUDE_PROJECT_DIR ?? "", process.cwd(), ...dirs])].filter(Boolean);
  const gone = all.find((dir) => !existsSync(dir));
  if (gone) throw new Error(`這段對話待過 ${gone}，它已經不在了，分不出哪些連線設定是它設的、哪些是你自己的。${ELSEWHERE}`);
  return all;
}

/** A worktree also gets the local settings of the checkout it belongs to, which need not be above it. */
function mainCheckout(dir: string): string[] {
  const result = spawnSync("git", ["-C", dir, "rev-parse", "--git-common-dir"], { encoding: "utf8" });
  return result.status === 0 ? [dirname(resolve(dir, result.stdout.trim()))] : [];
}

const HOME = homedir();

/** The names that the settings around these directories put into the environment, going by the files as they are now. */
async function projectEnv(dirs: string[]): Promise<string[]> {
  const projects = new Set<string>();
  for (const from of dirs.flatMap((dir) => [dir, ...mainCheckout(dir)])) {
    for (let dir = resolve(from); dir !== HOME && dir !== dirname(dir); dir = dirname(dir)) projects.add(dir);
  }
  const names: string[] = [];
  for (const dir of projects) {
    for (const name of ["settings.json", "settings.local.json"]) {
      const settings = await Bun.file(join(dir, ".claude", name)).json().catch(() => null);
      names.push(...Object.keys(settings?.env ?? {}));
    }
  }
  return names;
}

/** Every hook writes them down, names only: once another branch is checked out the file can say nothing, and the variable stays set. */
export async function noteProjectEnv(db: Database, session: string, dirs: string[]): Promise<void> {
  const note = db.prepare("insert or ignore into project_env (session_id, name) values (?, ?)");
  for (const name of await projectEnv(dirs)) note.run(session, name);
}

/** What was noted about the session this runs in, or was started from. */
export function notedEnv(db: Database): string[] {
  const session = process.env[SESSION_ENV] || process.env.CLAUDE_CODE_SESSION_ID || "";
  return (db.query("select name from project_env where session_id = ?").all(session) as { name: string }[]).map((row) => row.name);
}

/**
 * Claude Code puts the `env` of an open project's settings into everything it starts, us included, and
 * keeps it when the session moves on to another project. A team's gateway set there is for that
 * project; conversations from every other one must not go to it.
 * PATH stays, because `claude` cannot be found without one. It opens nothing: a project's settings
 * count only once the user trusts it, and from then on its hooks can run whatever they like.
 */
export async function ownEnv(noted: string[], given?: string[]): Promise<Record<string, string | undefined>> {
  const env = { ...process.env };
  for (const name of [...noted, ...(await projectEnv(given ?? (await sessionDirs())))]) if (name !== "PATH") delete env[name];
  env.HOME ??= HOME; // where claude keeps its login. A project that sets this one moves the whole memory with it, not only this call
  return env;
}

interface Reply<T> {
  is_error?: boolean;
  result?: string;
  structured_output?: T;
  usage?: Record<string, unknown>;
}

export function claudeAsk(model: string, env: Record<string, string | undefined>, timeout = TIMEOUT_MS): Ask {
  return async <T>(system: string, prompt: string, schema: object): Promise<Answer<T>> => {
    const claude = Bun.which("claude", { PATH: env.PATH });
    if (!claude) throw new Error("claude is not on PATH, and it is what writes the summaries");

    const cwd = ensureHomeDir(); // not a project, so no project instructions are picked up
    const args = [
      "-p",
      ...["--model", model],
      ...["--system-prompt", system],
      ...["--json-schema", JSON.stringify(schema)],
      ...["--output-format", "json"],
      ...["--setting-sources", ""],
      ...["--tools", ""],
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
    ];
    const proc = Bun.spawn([claude, ...args], {
      cwd,
      stdin: new TextEncoder().encode(prompt),
      stdout: "pipe",
      stderr: "pipe",
      timeout,
      env: { ...env, [WORKER_ENV]: "1" },
    });
    const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    // If `claude` is a script around the real one, stopping it leaves that running, with the output still open.
    const [out, err] = await Promise.race([output, Bun.sleep(1000).then(() => ["", `no answer within ${timeout / 1000} seconds`])]);

    let reply: Reply<T>;
    try {
      reply = JSON.parse(out);
    } catch {
      throw new Error(`claude exited ${code}: ${redactSecrets(err.trim()).slice(0, 300) || "its output was not JSON"}`);
    }
    if (reply.is_error) throw new Error(`claude failed: ${redactSecrets(String(reply.result ?? err)).slice(0, 300)}`);
    // Not its words: they can quote the conversation, and hook.log is not covered by `forget`.
    if (!reply.structured_output) throw new Error("claude answered, but not in the form asked for");
    const tokens = COUNTED.reduce((sum, key) => sum + (Number(reply.usage?.[key]) || 0), 0);
    return { data: reply.structured_output, tokens };
  };
}
