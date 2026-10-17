// Taking things back out of the index. An exclusion only stops what is collected next, and masking
// only covers turns stored after it shipped; this is the other half, for what is already in.
//
// There is no backup to restore from, so the CLI previews first and only changes anything with
// --yes. What is removed is overwritten on disk (secure_delete), and the keyword index is merged so
// the tokenized text does not linger in its old segments either.
import type { Database } from "bun:sqlite";
import { excludedDirs } from "./archive";
import { dayStart } from "./search";
import { SECRET_PATTERNS, redactSecrets } from "./secrets";
import { tokenizeForIndex } from "./tokenize";

export interface TurnScope {
  turn?: string;
  /** `<host>:<session>`, a turn ref, or a bare session id. */
  session?: string;
  /** This directory and everything under it. */
  cwd?: string;
  /** Local day, YYYY-MM-DD: turns from the days before it. */
  before?: string;
  /** config.capture.exclude; the built-in exclusions are added to it. */
  excluded?: string[];
  /** Shell commands run with `!` and their output, stored before they were left out. */
  commands?: boolean;
}

export interface TurnSelection {
  turns: number;
  sessions: number;
  first: string | null;
  last: string | null;
}

/** Every scope given must hold. With none, nothing is selected rather than everything. */
function turnFilter(scope: TurnScope): { where: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  const under = (dir: string) => {
    const root = dir.replace(/\/+$/, "");
    params.push(root, `${root}/`, `${root}0`); // "0" sorts right after "/", so this range is everything under root/
    return "(cwd = ? or (cwd >= ? and cwd < ?))";
  };

  if (scope.turn) {
    clauses.push("id = ?");
    params.push(scope.turn);
  }
  if (scope.session) {
    const [, host, session] = /^(claude-code|codex):([^:]+)/.exec(scope.session) ?? [];
    clauses.push(host ? "host = ? and session_id = ?" : "session_id = ?");
    params.push(...(host ? [host, session] : [scope.session]));
  }
  if (scope.cwd) clauses.push(under(scope.cwd));
  if (scope.before) {
    clauses.push("ts < ?");
    params.push(dayStart(scope.before));
  }
  if (scope.excluded) clauses.push(`(${excludedDirs(scope.excluded).map(under).join(" or ")})`);
  if (scope.commands) {
    clauses.push("(role = 'user' and (text like '<bash-input>%' or text like '<bash-stdout>%' or text like '<bash-stderr>%'))");
  }

  if (clauses.length === 0) throw new Error("say which turns: --turn, --session, --cwd, --before, --excluded or --commands");
  return { where: clauses.join(" and "), params };
}

export function selectTurns(db: Database, scope: TurnScope): TurnSelection {
  const { where, params } = turnFilter(scope);
  return db
    .query(
      `select count(*) as turns, count(distinct host || ':' || session_id) as sessions, min(ts) as first, max(ts) as last
         from turn where ${where}`,
    )
    .get(...params) as TurnSelection;
}

/** Merges the index so removed text leaves its old segments, then writes the log back so it leaves that too. */
function purge(db: Database): void {
  db.run("insert into fts (fts) values ('optimize')");
  db.run("pragma wal_checkpoint(truncate)");
}

/** Deletes the turns in scope and their index rows. Returns how many turns went. */
export function forgetTurns(db: Database, scope: TurnScope): number {
  const { where, params } = turnFilter(scope);
  db.run("pragma secure_delete = on");
  let removed = 0;
  db.transaction(() => {
    db.run("create temp table gone (id text primary key)");
    db.run(`insert into gone select id from turn where ${where}`, params);
    removed = (db.query("select count(*) as n from gone").get() as { n: number }).n;
    db.run("delete from fts where rowid in (select f.rowid from fts f join gone g on f.kind = 'turn' and f.ref = g.id)");
    db.run("delete from vector where kind = 'turn' and ref in (select id from gone)");
    db.run("delete from embed_queue where kind = 'turn' and ref in (select id from gone)");
    db.run("delete from turn where id in (select id from gone)");
    db.run("drop table gone");
  })();
  // The transcript cursors stay where they are, so a forgotten turn is not collected again.
  purge(db);
  return removed;
}

export type ForgetRecordResult = "ok" | "missing" | "shared" | { supersededBy: string };

/**
 * Only a card that never left this machine. One already submitted is in the team repo, where
 * records are append-only: a changed decision gets a new card that supersedes it.
 * With apply false it only says whether the card could go.
 */
export function forgetRecord(db: Database, id: string, apply = true): ForgetRecordResult {
  const row = db.query("select status from record where id = ?").get(id) as { status: string } | null;
  if (!row) return "missing";
  if (row.status !== "local") return "shared";
  const newer = db.query("select id from record where supersedes = ?").get(id) as { id: string } | null;
  if (newer) return { supersededBy: newer.id }; // deleting it would leave that card pointing at nothing
  if (!apply) return "ok";

  db.run("pragma secure_delete = on");
  db.transaction(() => {
    db.run("delete from fts where rowid in (select rowid from fts where kind = 'record' and ref = ?)", [id]);
    db.run("delete from record where id = ?", [id]);
  })();
  purge(db);
  return "ok";
}

/** Stored turns that hold something masking would hide today, with what it looks like. */
export function unmaskedTurns(db: Database): { id: string; kinds: string[] }[] {
  const found: { id: string; kinds: string[] }[] = [];
  const page = db.query("select rowid, id, text from turn where rowid > ? order by rowid limit 1000");
  for (let after = 0; ; ) {
    const rows = page.all(after) as { rowid: number; id: string; text: string }[];
    if (rows.length === 0) return found;
    for (const row of rows) {
      const kinds = SECRET_PATTERNS.filter(([pattern]) => pattern.test(row.text)).map(([, what]) => what);
      if (kinds.length > 0) found.push({ id: row.id, kinds });
    }
    after = rows.at(-1)!.rowid;
  }
}

/** Masks the turns stored before masking covered them, and re-indexes them. Returns how many changed. */
export function redactStored(db: Database): number {
  const ids = unmaskedTurns(db).map((turn) => turn.id);
  if (ids.length === 0) return 0;

  db.run("pragma secure_delete = on");
  const read = db.query("select text from turn where id = ?");
  const update = db.prepare("update turn set text = ? where id = ?");
  const index = db.prepare("insert into fts (body, kind, ref) values (?, 'turn', ?)");
  db.transaction(() => {
    db.run("create temp table masked (id text primary key)");
    const mark = db.prepare("insert into masked (id) values (?)");
    for (const id of ids) mark.run(id);
    db.run("delete from fts where rowid in (select f.rowid from fts f join masked m on f.kind = 'turn' and f.ref = m.id)");
    for (const id of ids) {
      const text = redactSecrets((read.get(id) as { text: string }).text);
      update.run(text, id);
      index.run(tokenizeForIndex(text), id);
    }
    db.run("drop table masked");
  })();
  purge(db);
  return ids.length;
}
