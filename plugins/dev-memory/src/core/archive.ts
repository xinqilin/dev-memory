// Incremental transcript archiving. The Stop hook runs this on every turn, so it must be cheap:
// each file is read from the byte offset recorded last time, and only whole lines are consumed.
import type { Database } from "bun:sqlite";
import { Glob } from "bun";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { ADAPTERS } from "../adapters";
import { HOSTS, type Host, type Turn, turnId } from "../adapters/types";
import { databaseTrouble } from "./db";
import { addToIndex } from "./fts";
import { redactSecrets } from "./secrets";

export interface ArchiveResult {
  path: string;
  host: Host;
  inserted: number;
  duplicates: number;
  bytes: number;
}

interface Cursor {
  byteOffset: number;
  lineNo: number;
}

function readCursor(db: Database, path: string): Cursor {
  const row = db.query("select byte_offset, line_no from read_position where path = ?").get(path) as
    | { byte_offset: number; line_no: number }
    | null;
  return row ? { byteOffset: row.byte_offset, lineNo: row.line_no } : { byteOffset: 0, lineNo: 0 };
}

// Another tool's automation, never something the user said: claude-mem runs its observer sessions
// under ~/.claude-mem. On one real index they were 18% of all turns, and showed up in searches.
const BUILTIN_EXCLUDE = [join(homedir(), ".claude-mem")];

const realDirs = new Map<string, string>();

/** The tools record the directory a link leads to, so an exclusion written through one counts for both. */
function realDir(dir: string): string {
  let real = realDirs.get(dir);
  if (real === undefined) {
    try {
      real = realpathSync(dir);
    } catch {
      // Deleted, but still in old transcripts, or not ours to open: what is left of its path can lead through the link.
      const parent = dirname(dir);
      real = parent === dir ? dir : join(realDir(parent), basename(dir));
    }
    realDirs.set(dir, real);
  }
  return real;
}

/** A directory as it was given, and the one it leads to if it is a link. */
function bothNames(dir: string): string[] {
  return isAbsolute(dir) ? [...new Set([dir, realDir(dir)])] : [dir]; // anything else would be looked up from where this happens to run
}

/** Whether a directory is one of `dirs` or somewhere below one, also when either of them is written through a link. */
export function isUnder(cwd: string, dirs: string[]): boolean {
  const names = bothNames(cwd);
  return dirs.flatMap(bothNames).some((dir) => {
    const root = dir.replace(/\/+$/, "");
    return names.some((name) => name === root || name.startsWith(`${root}/`));
  });
}

/** A session run under an excluded directory, a built-in one or one in config.toml [capture], is skipped, never stored. */
export function isExcluded(cwd: string | null, exclude: string[]): boolean {
  if (cwd === null) return false;
  if (BUILTIN_EXCLUDE.flatMap(bothNames).some((dir) => cwd === dir || cwd.startsWith(`${dir}/`))) return true;
  // Only now is `cwd` looked up on disk: for one in ~/Documents macOS asks the user, and everything waits for the answer.
  return exclude.length > 0 && isUnder(cwd, exclude);
}

/** The same moment, give or take what the two lines of one message can differ in its tool's transcript. */
function around({ ts, host }: Turn): [string | null, string | null] {
  const at = Date.parse(ts ?? "");
  const { drift } = ADAPTERS[host];
  return drift === 0 || Number.isNaN(at) ? [ts, ts] : [new Date(at - drift).toISOString(), new Date(at + drift).toISOString()];
}

/** 0.12 kept an edited Codex conversation, <id>_<its own>, under <id>. */
function bothIds({ sessionId }: Turn): [string, string] {
  return [sessionId, sessionId.split("_")[0]];
}

export function storeTurns(db: Database, given: Turn[]): { inserted: number; duplicates: number } {
  // Another conversation counts when it has the very same time. Only a message of the same one can have drifted, and a copy in a
  // fork of it, which costs nothing: should it be another's, the original is still there.
  const forgotten = db.prepare("select 1 from forgotten where host = ? and role = ? and ts between ? and ? and (ts = ? or session_id in (?, ?) or ?)");
  const holder = db.prepare("select id, ts, role from turn where id = ?");
  const known = db.prepare("select id, ts from turn where ts between ? and ? and host = ? and session_id in (?, ?) and role = ? and text = ?");
  const last = db.prepare("select line_no as line, ts from turn where host = ? and session_id = ? order by line_no desc limit 1");
  const setTime = db.prepare("update turn set ts = ? where id = ?");
  const insertTurn = db.prepare(
    `insert into turn (id, host, session_id, line_no, ts, role, text, cwd, repo_id, branch)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  type Stored = { id: string; ts: string | null; role: string };
  const stored = (turn: Turn): Stored | null => {
    const there = holder.get(turn.id) as Stored | null;
    if (there?.role === turn.role && (there.ts === turn.ts || (turn.copiedAt && there.ts === turn.copiedAt))) return there;
    return known.get(...around(turn), turn.host, ...bothIds(turn), turn.role, turn.text) as Stored | null;
  };

  // A token pasted into a prompt would otherwise outlive the transcript it came from.
  const turns = given.map((turn) => ({ ...turn, text: redactSecrets(turn.text) }));
  const added: string[] = [];
  let duplicates = 0;
  db.transaction(() => {
    const wanted = turns.filter((turn) => !forgotten.get(turn.host, turn.role, ...around(turn), turn.ts, ...bothIds(turn), turn.copiedAt ? 1 : 0));
    // The tool cut the file short or wrote it again, or two files have one session id: then other messages have these lines, or
    // later lines have older messages. What is new goes behind what is stored, all of it, or the two would be shuffled together.
    const shifts = new Map<string, number>();
    const fresh = Map.groupBy(wanted.filter((turn) => !stored(turn)), (turn) => turn.sessionId);
    for (const [sessionId, [first, ...more]] of fresh) {
      const end = last.get(first.host, sessionId) as { line: number; ts: string | null } | null;
      if (!end || end.line < first.lineNo) continue;
      const isNewer = first.ts !== null && end.ts !== null && end.ts < first.ts;
      if (isNewer || [first, ...more].some((turn) => holder.get(turn.id))) shifts.set(sessionId, end.line + 1 - first.lineNo);
    }

    for (const turn of wanted) {
      const before = stored(turn);
      if (before) {
        duplicates++; // already archived: never index it twice
        if (turn.ts && before.ts !== turn.ts) setTime.run(turn.ts, before.id); // forgetting goes by the time, so it has to be the one read here
        continue;
      }
      const lineNo = turn.lineNo + (shifts.get(turn.sessionId) ?? 0);
      const id = turnId(turn.host, turn.sessionId, lineNo);
      insertTurn.run(id, turn.host, turn.sessionId, lineNo, turn.ts, turn.role, turn.text, turn.cwd, turn.repoId, turn.branch);
      added.push(id);
    }
    addToIndex(db, "turn", added);
  }).immediate();
  return { inserted: added.length, duplicates };
}

const NEWLINE = 10;

/** Whether `offset` is still where a line ends, which it is in a file that was only added to. */
async function endsLine(file: Bun.BunFile, offset: number): Promise<boolean> {
  return offset === 0 || (offset <= file.size && (await file.slice(offset - 1, offset).bytes())[0] === NEWLINE);
}

/** `exclude` is config.capture.exclude; the caller passes it so this module never reads the real config. */
export async function archiveFile(db: Database, path: string, host: Host, exclude: string[] = []): Promise<ArchiveResult> {
  const file = Bun.file(path);
  const cursor = readCursor(db, path);
  const empty: ArchiveResult = { path, host, inserted: 0, duplicates: 0, bytes: 0 };
  if (file.size === cursor.byteOffset) return empty;

  // Cut short or written over: what is new can be anywhere in it. Lines go on counting, so that it comes after what is stored.
  const from = (await endsLine(file, cursor.byteOffset)) ? cursor.byteOffset : 0;
  const { lineNo } = cursor;

  const chunk = await file.slice(from).bytes();
  const bytes = chunk.lastIndexOf(NEWLINE) + 1; // counted here, because a character written only in half gets longer once decoded
  if (bytes === 0) return empty; // a partial line: wait for the writer to finish it

  const text = new TextDecoder().decode(chunk.subarray(0, bytes));
  const lines = text.split("\n").length - 1;
  const turns = await ADAPTERS[host].turns({ path, text, startLineNo: lineNo + 1, before: () => file.slice(0, from).text() });

  // Excluded lines are still consumed, so they are skipped for good rather than read again later.
  const { inserted, duplicates } = storeTurns(db, turns.filter((turn) => !isExcluded(turn.cwd, exclude)));
  db.run(
    `insert into read_position (path, byte_offset, line_no, updated_at) values (?, ?, ?, datetime('now'))
     on conflict(path) do update set byte_offset = excluded.byte_offset, line_no = excluded.line_no, updated_at = excluded.updated_at`,
    [path, from + bytes, lineNo + lines],
  );

  return { path, host, inserted, duplicates, bytes };
}

export interface SweepOptions {
  exclude?: string[];
  /** Every transcript from its start, for what an earlier version did not know how to read. */
  again?: boolean;
}

export interface Sweep {
  results: ArchiveResult[];
  /** Transcripts that could not be read, and why: what was said in them is not collected. */
  skipped: { path: string; reason: string }[];
}

/** None when the tool is not installed, or has not run yet. */
function transcripts(host: Host): string[] {
  const root = ADAPTERS[host].root();
  return existsSync(root) ? [...new Glob(ADAPTERS[host].files).scanSync({ cwd: root, absolute: true })] : [];
}

/** Scans both tools' transcript directories. Used by SessionStart to catch anything Stop missed. */
export async function sweep(db: Database, options: SweepOptions = {}): Promise<Sweep> {
  const results: ArchiveResult[] = [];
  const skipped: Sweep["skipped"] = [];
  if (options.again) db.run("delete from read_position");

  const skip = (path: string, error: unknown) => skipped.push({ path, reason: error instanceof Error ? error.message : String(error) });

  for (const host of HOSTS) {
    let paths: string[] = [];
    try {
      paths = transcripts(host);
    } catch (error) {
      skip(ADAPTERS[host].root(), error); // a folder in there that cannot be opened
    }
    for (const path of paths) {
      try {
        results.push(await archiveFile(db, path, host, options.exclude));
      } catch (error) {
        const trouble = databaseTrouble(error);
        if (trouble) throw trouble; // none of the others could be stored either
        skip(path, error); // one of them must never stop the sweep or the session
      }
    }
  }
  return { results, skipped };
}

/** One line on what a sweep could not read; null when that is nothing. */
export function skippedNote({ skipped }: Sweep): string | null {
  return skipped.length === 0 ? null : `${skipped.length} 個對話檔或資料夾讀不到，裡面的對話沒有收：${skipped.slice(0, 3).map(({ path, reason }) => `${path}（${reason}）`).join("、")}`;
}

export function totals({ results }: Sweep): { files: number; inserted: number; duplicates: number } {
  return results.reduce(
    (acc, r) => ({ files: acc.files + (r.inserted > 0 ? 1 : 0), inserted: acc.inserted + r.inserted, duplicates: acc.duplicates + r.duplicates }),
    { files: 0, inserted: 0, duplicates: 0 },
  );
}

const FEW = 3; // one or two can really be empty
const NEWEST = 50;

/**
 * The tools whose newest transcripts hold nothing this version can read. The format is nobody's promise, and a line in
 * another one is passed over like any bookkeeping: without this, a tool that changed it would just stop being remembered.
 */
export async function unreadable(): Promise<Host[]> {
  const found: Host[] = [];
  for (const host of HOSTS) {
    let paths: { path: string; at: number }[];
    try {
      paths = transcripts(host).map((path) => ({ path, at: statSync(path).mtimeMs }));
    } catch {
      continue; // not a matter of their form; the sweep says what it is
    }
    let empty = 0;
    for (const { path } of paths.sort((a, b) => b.at - a.at).slice(0, NEWEST)) {
      const text = await Bun.file(path).text().catch(() => null);
      if (text === null) continue;
      if ((await ADAPTERS[host].turns({ path, text, startLineNo: 1, before: async () => "", resolveRepoId: () => null })).length > 0) {
        empty = 0;
        break;
      }
      empty++;
    }
    if (empty >= FEW) found.push(host);
  }
  return found;
}
