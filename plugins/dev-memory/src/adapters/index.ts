// What differs between the tools, in one place: a new one does not compile until all of it is said here.
import { claudeTranscripts, parseClaudeTranscript } from "./claude-code";
import { codexTranscripts, codexTurns } from "./codex";
import { HOSTS, type Host, type Turn } from "./types";

export interface Chunk {
  path: string;
  /** Whole lines, the first of them line `startLineNo` of the file. */
  text: string;
  startLineNo: number;
  /** Reads what the file holds before them. */
  before: () => Promise<string>;
  /** Instead of asking git, which opens the directory: for one in ~/Documents macOS asks the user first. */
  resolveRepoId?: (cwd: string) => string | null;
}

export interface Adapter {
  /** As people call the tool. */
  name: string;
  root: () => string;
  /** Its transcripts under that root, as a glob. */
  files: string;
  turns: (chunk: Chunk) => Promise<Turn[]>;
  /** The directory a line says the session is in, if it says. */
  dir: (entry: Record<string, any>) => unknown;
  /** How far apart, in ms, the times of one message can be: Codex writes each in two lines, and 0.12 read the other one. */
  drift: number;
  /** Whether it is the one that started this hook. */
  runsHook: () => boolean;
}

export const ADAPTERS: Record<Host, Adapter> = {
  "claude-code": {
    name: "Claude Code",
    root: claudeTranscripts,
    files: "*/*.jsonl",
    turns: async ({ text, startLineNo, resolveRepoId }) => parseClaudeTranscript(text, { startLineNo, resolveRepoId }),
    dir: (entry) => entry.cwd,
    drift: 0,
    runsHook: () => !process.env.PLUGIN_ROOT,
  },
  codex: {
    name: "Codex",
    root: codexTranscripts,
    files: "*/*/*/rollout-*.jsonl",
    turns: async ({ text, startLineNo, path, before, resolveRepoId }) => codexTurns(text, { startLineNo, path, before: await before(), resolveRepoId }),
    dir: (entry) => entry.payload?.cwd,
    drift: 1000,
    runsHook: () => Boolean(process.env.PLUGIN_ROOT), // it sets CLAUDE_PLUGIN_ROOT too
  },
};

/** The directory a line of either tool's transcript names. */
export function dirIn(entry: Record<string, any>): string | undefined {
  return HOSTS.map((host) => ADAPTERS[host].dir(entry)).find((dir) => typeof dir === "string") as string | undefined;
}
