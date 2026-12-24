// Both tools produce the same Turn shape; everything downstream only sees this.
export const HOSTS = ["claude-code", "codex"] as const;
export type Host = (typeof HOSTS)[number];

export interface Turn {
  id: string; // <host>:<session_id>:<line_no>
  host: Host;
  sessionId: string;
  lineNo: number; // 1-based line number in the transcript file
  ts: string | null;
  role: "user" | "agent";
  text: string;
  cwd: string | null;
  repoId: string | null; // owner/repo, null outside git
  branch: string | null;
  /** When this line was written, if that is not when it was said: it is a copy, in a fork. */
  copiedAt?: string | null;
}

export interface ParseOptions {
  /** Line number of the first line in `content`, for incremental reads that start mid-file. */
  startLineNo?: number;
}

export function turnId(host: Host, sessionId: string, lineNo: number): string {
  return `${host}:${sessionId}:${lineNo}`;
}

/** A conversation as people and other entries name it: `<host>:<session>`, a turn ref, or a bare session id. */
export function sessionRef(ref: string): { host: Host | null; session: string } {
  const [name, session] = ref.split(":");
  const host = HOSTS.find((known) => known === name);
  return host && session ? { host, session } : { host: null, session: ref };
}

/** Transcript formats are not stable interfaces: a bad line is skipped, never thrown. */
export function parseJsonLine(line: string): Record<string, any> | null {
  if (!line.trim()) return null;
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}
