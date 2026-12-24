// Codex rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
//
// Conversation text appears twice: once as event_msg and once as response_item. Only event_msg is what was said:
// response_item is what the model gets, with AGENTS.md, the environment and `!` commands in the user's name.
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizeRemote, repoIdFromDir } from "../core/repo-id";
import { type ParseOptions, type Turn, parseJsonLine, turnId } from "./types";

const HOST = "codex" as const;
const UNKNOWN = "unknown";

export interface CodexSessionContext {
  sessionId: string;
  cwd: string | null;
  repoId: string | null;
  branch: string | null;
  /** Written by a subagent or by Codex itself: its "user" is another agent, so nothing in it is kept. */
  automated: boolean;
}

export interface CodexParseOptions extends ParseOptions {
  /** Carried over from an earlier chunk when this one starts after session_meta. */
  context?: Partial<CodexSessionContext>;
  /** Injected in tests; defaults to reading the git remote of a directory the conversation moved to. */
  resolveRepoId?: (cwd: string) => string | null;
}

export interface CodexParseResult {
  turns: Turn[];
  context: CodexSessionContext;
}

export function codexTranscripts(): string {
  return process.env.DEV_MEMORY_CODEX_ROOT ?? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
}

/** What someone said, in either form: files whose history_mode is "paginated" have item_completed instead of the other two. */
function spoken(payload: Record<string, any>): { role: Turn["role"]; text: string } | null {
  const { type, message, item } = payload;
  if (type === "user_message" || type === "agent_message") {
    return typeof message === "string" ? { role: type === "user_message" ? "user" : "agent", text: message.trim() } : null;
  }
  if (type !== "item_completed") return null;
  if (item?.type === "Plan" && typeof item.text === "string") return { role: "agent", text: item.text.trim() }; // plan mode: no message has it
  if (!["UserMessage", "AgentMessage"].includes(item?.type) || !Array.isArray(item.content)) return null;
  const texts = item.content.map((part: any) => part?.text).filter((text: unknown) => typeof text === "string");
  return { role: item.type === "UserMessage" ? "user" : "agent", text: texts.join("\n").trim() };
}

export function parseCodexRollout(content: string, options: CodexParseOptions = {}): CodexParseResult {
  const { startLineNo = 1, context: seed = {}, resolveRepoId = repoIdFromDir } = options;
  const lines = content.split("\n").map((line) => parseJsonLine(line));

  const context: CodexSessionContext = {
    sessionId: seed.sessionId ?? UNKNOWN,
    cwd: seed.cwd ?? null,
    repoId: seed.repoId ?? null,
    branch: seed.branch ?? null,
    automated: seed.automated ?? false,
  };

  const turns: Turn[] = [];
  lines.forEach((entry, index) => {
    if (!entry) return;
    const lineNo = startLineNo + index;
    const payload = entry.payload ?? {};
    const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;

    if (entry.type === "session_meta") {
      // `session_id` is that of the main conversation in a subagent's file; `id` is always the file's own.
      const id = String(payload.id ?? payload.session_id ?? context.sessionId);
      if (context.sessionId !== UNKNOWN && id !== context.sessionId) return; // a fork can carry the header of what it was copied from
      context.sessionId = id;
      context.automated = Boolean(payload.source?.subagent ?? payload.source?.internal);
      if (typeof payload.cwd === "string") context.cwd = payload.cwd;
      const url = payload.git?.repository_url;
      context.repoId = typeof url === "string" ? normalizeRemote(url) : null;
      context.branch = typeof payload.git?.branch === "string" ? payload.git.branch : null;
      return;
    }

    if (entry.type === "turn_context") {
      if (typeof payload.cwd !== "string" || payload.cwd === context.cwd) return;
      context.cwd = payload.cwd; // the user changed directory, and only the header says which repo and branch that is
      const repoId = resolveRepoId(payload.cwd);
      if (repoId !== context.repoId) Object.assign(context, { repoId, branch: null });
      return;
    }

    // reasoning, tool calls and their output, web_search*, token_count: dropped.
    const said = entry.type === "event_msg" ? spoken(payload) : null;
    if (!said?.text || context.automated) return;
    turns.push({
      id: turnId(HOST, context.sessionId, lineNo),
      host: HOST,
      sessionId: context.sessionId,
      lineNo,
      ts,
      role: said.role,
      text: said.text,
      cwd: context.cwd,
      repoId: context.repoId,
      branch: context.branch,
    });
  });

  return { turns, context };
}

/**
 * A fork of a conversation in Codex's older format has the whole history again, each line stamped with the time of the
 * fork. Copies are known by when they were said, so this looks that up in the conversation they come from: by line number.
 */
function copiedTimes(content: string, path: string, seen = [path]): Map<number, string> {
  const times = new Map<number, string>();
  const header = parseJsonLine(content.slice(0, content.indexOf("\n")))?.payload;
  const from = header?.forked_from_id;
  if (typeof from !== "string" || !/^[\w-]+$/.test(from) || header.history_mode === "paginated") return times; // that format only points at it

  const [source] = new Glob(`*/*/*/rollout-*-${from}.jsonl`).scanSync({ cwd: resolve(dirname(path), "../../.."), absolute: true });
  if (!source || seen.includes(source)) return times;
  const original = readFileSync(source, "utf8");
  const first = copiedTimes(original, source, [...seen, source]); // it can be a fork itself
  const said = (text: string) => parseCodexRollout(text, { resolveRepoId: () => null }).turns;
  const originals = said(original);
  for (const [index, copy] of said(content).entries()) {
    const turn = originals[index];
    if (turn?.role !== copy.role || turn.text !== copy.text) break;
    const ts = first.get(turn.lineNo) ?? turn.ts;
    if (ts) times.set(copy.lineNo, ts);
  }
  return times;
}

/** The turns in `chunk`, which starts at `startLineNo` of the file at `path`; `before` is what the file holds up to there. */
export function codexTurns(chunk: string, { startLineNo, path, before, resolveRepoId }: { startLineNo: number; path: string; before: string; resolveRepoId?: (cwd: string) => string | null }): Turn[] {
  // Which session it is and where it has moved to is said on lines of its own, and the last one counts.
  const where = before.split("\n").filter((line) => line.includes('"session_meta"') || line.includes('"turn_context"'));
  const parsed = parseCodexRollout(chunk, { startLineNo, resolveRepoId, context: parseCodexRollout(where.join("\n"), { resolveRepoId }).context });
  const times = parsed.turns.length > 0 ? copiedTimes(before + chunk, path) : new Map<number, string>();
  const turns = parsed.turns.map((turn) => (times.has(turn.lineNo) ? { ...turn, ts: times.get(turn.lineNo)!, copiedAt: turn.ts } : turn));

  // Editing an earlier message starts a second file under the same id, rollout-<time>-<id>_<its own>.jsonl.
  // With its own part the two stay two conversations, each in its own order.
  const own = /rollout-[^_/]*(_[^/]+)\.jsonl$/.exec(path)?.[1];
  return own ? turns.map((turn) => ({ ...turn, sessionId: turn.sessionId + own, id: turnId(HOST, turn.sessionId + own, turn.lineNo) })) : turns;
}
