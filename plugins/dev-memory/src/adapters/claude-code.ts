// Claude Code transcripts: ~/.claude/projects/<slug>/<session>.jsonl
// `user` and `assistant` lines carry the conversation, and so does one kind of `attachment`: what was typed
// while Claude was still working. Everything else (mode, permission-mode, ai-title, last-prompt, …) is bookkeeping.
import { homedir } from "node:os";
import { join } from "node:path";
import { repoIdFromDir } from "../core/repo-id";
import { type ParseOptions, type Turn, parseJsonLine, turnId } from "./types";

const HOST = "claude-code" as const;

// What the tool writes in the user's name. Only at the start: a message that mentions one of these is still a message.
const NOT_SAID = /^(<command-(name|message|args)>|<local-command-std(out|err)>|<task-notification>|\[Request interrupted|<bash-(input|stdout|stderr)>)/;

export function claudeTranscripts(): string {
  return process.env.DEV_MEMORY_CLAUDE_ROOT ?? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
}

/** Not a regex: one that looks for an end that is not there starts over at every opening tag. */
function withoutReminders(text: string): string {
  const [open, close] = ["<system-reminder>", "</system-reminder>"];
  let kept = "";
  for (let from = 0; ; ) {
    const start = text.indexOf(open, from);
    const end = start === -1 ? -1 : text.indexOf(close, start);
    if (end === -1) return kept + text.slice(from);
    kept += text.slice(from, start);
    from = end + close.length;
  }
}

export interface ClaudeParseOptions extends ParseOptions {
  /** Injected in tests; defaults to reading the git remote of the line's cwd. */
  resolveRepoId?: (cwd: string) => string | null;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  // thinking / image blocks and what tools were given and gave back are dropped, except what answered() and planned() pick out.
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

// The reason typed when turning down a tool or a plan comes back as that tool's error.
const TURNED_DOWN = /^The user doesn't want to proceed with this tool use\.[^]*?the user said:\s*([^]+?)(?:\n\nNote:[^]*)?$/;

/** What the user answered through a tool: the agent's questions with their answers, or why something was turned down. */
function answered({ message, toolUseResult }: Record<string, any>): string {
  // The tool's own record of it: the same words in the output of a command are not an answer.
  const { answers, annotations } = toolUseResult ?? {};
  if (Array.isArray(toolUseResult?.questions) && answers && typeof answers === "object") {
    return Object.entries(answers)
      .map(([question, answer]) => [`問：${question}`, `答：${answer}`, annotations?.[question]?.notes && `註：${annotations[question].notes}`].filter(Boolean).join("\n"))
      .join("\n");
  }
  const refused = Array.isArray(message?.content) && message.content.find((block: any) => block?.type === "tool_result" && block.is_error);
  return (refused && TURNED_DOWN.exec(textFromContent(refused.content))?.[1]) || "";
}

/** A plan shown for approval is in no message, only in what the tool that shows it was given. */
function planned(content: unknown): string {
  const plans = Array.isArray(content) ? content.filter((block) => block?.type === "tool_use" && block.name === "ExitPlanMode") : [];
  return plans.map((block) => block.input?.plan).filter((plan) => typeof plan === "string").join("\n");
}

/** What a line says and who said it, or null for one that is not conversation. */
function spoken(entry: Record<string, any>): { role: Turn["role"]; text: string } | null {
  // Subagents, the tool's own notices, and its recap when a conversation is compacted: the recap quotes the user, whose words are here already.
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) return null;
  if (entry.type === "assistant") {
    const { content } = entry.message ?? {};
    return { role: "agent", text: withoutReminders([textFromContent(content), planned(content)].join("\n")).trim() };
  }

  let content: unknown;
  if (entry.type === "user") content = answered(entry) || entry.message?.content;
  if (entry.type === "attachment") {
    // Finished background tasks and messages from other agents wait in the same queue as what the user types.
    const { type, commandMode = "prompt", isMeta, origin, prompt } = entry.attachment ?? {};
    if (type === "queued_command" && commandMode === "prompt" && !isMeta && (origin?.kind ?? "human") === "human") content = prompt;
  }
  const text = withoutReminders(textFromContent(content)).trim();
  return NOT_SAID.test(text) ? null : { role: "user", text };
}

export function parseClaudeTranscript(content: string, options: ClaudeParseOptions = {}): Turn[] {
  const { startLineNo = 1, resolveRepoId = repoIdFromDir } = options;
  const repoCache = new Map<string, string | null>();
  const turns: Turn[] = [];

  content.split("\n").forEach((line, index) => {
    const lineNo = startLineNo + index;
    const entry = parseJsonLine(line);
    if (!entry) return;
    const said = spoken(entry);
    if (!said?.text) return;

    const cwd = typeof entry.cwd === "string" ? entry.cwd : null;
    if (cwd && !repoCache.has(cwd)) repoCache.set(cwd, resolveRepoId(cwd));

    const sessionId = String(entry.sessionId ?? entry.session_id ?? "unknown");
    turns.push({
      id: turnId(HOST, sessionId, lineNo),
      host: HOST,
      sessionId,
      lineNo,
      ts: typeof entry.timestamp === "string" ? entry.timestamp : null,
      role: said.role,
      text: said.text,
      cwd,
      repoId: cwd ? (repoCache.get(cwd) ?? null) : null,
      branch: typeof entry.gitBranch === "string" && entry.gitBranch ? entry.gitBranch : null,
    });
  });

  return turns;
}
