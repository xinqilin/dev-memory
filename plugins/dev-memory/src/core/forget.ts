// Taking things back out of the index. An exclusion only stops what is collected next, and masking
// only covers turns stored after it shipped; this is the other half, for what is already in.
//
// There is no backup to restore from, so the CLI previews first and only changes anything with
// --yes. What is removed is gone from the file as well, not only from the tables: see removeForGood().
import type { Database } from "bun:sqlite";
import { sessionRef } from "../adapters/types";
import { isExcluded, isUnder } from "./archive";
import { dayStart } from "./day";
import { removeForGood } from "./db";
import { type Kind, dropFromIndex, reindex } from "./fts";
import { redactJson, redactSecrets, secretsIn } from "./secrets";
import { forgetSummaries } from "./summary";

const NOT_SAID = [
  "<bash-input>",
  "<bash-stdout>",
  "<bash-stderr>",
  "<user_shell_command>",
  "<environment_context>",
  "<user_instructions>",
  "<turn_aborted>",
  "<skill>",
  "<subagent_notification>",
  "<codex_internal_context",
  "# AGENTS.md instructions",
];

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
  /** Stored in the user's name before they were left out: `!` commands with their output, and what Codex adds to a conversation. */
  commands?: boolean;
}

export interface TurnSelection {
  turns: number;
  from: {
    session: string;
    repo: string | null;
    first: string | null;
    last: string | null;
    turns: number;
    /** How many of them are outside the scope: the conversation was forked or resumed from the other, or the other way round, and has the same words. */
    copies: number;
  }[];
}

/** Every scope given must hold. With none, nothing is selected rather than everything. */
function turnFilter(db: Database, scope: TurnScope): { where: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  const saidIn = (chosen: (cwd: string) => boolean) => {
    const cwds = (db.query("select distinct cwd from turn where cwd is not null").all() as { cwd: string }[]).map((row) => row.cwd);
    params.push(JSON.stringify(cwds.filter(chosen)));
    clauses.push("cwd in (select value from json_each(?))");
  };

  if (scope.turn) {
    clauses.push("id = ?");
    params.push(scope.turn);
  }
  if (scope.session) {
    const { host, session } = sessionRef(scope.session);
    clauses.push(host ? "host = ? and session_id = ?" : "session_id = ?");
    params.push(...(host ? [host, session] : [session]));
  }
  const { cwd: dir, excluded } = scope;
  if (dir) saidIn((cwd) => isUnder(cwd, [dir]));
  if (scope.before) {
    clauses.push("ts < ?");
    params.push(dayStart(scope.before));
  }
  if (excluded) saidIn((cwd) => isExcluded(cwd, excluded));
  if (scope.commands) {
    clauses.push(`(role = 'user' and (${NOT_SAID.map((start) => `substr(text, 1, ${start.length}) = '${start}'`).join(" or ")}))`);
  }

  if (clauses.length === 0) throw new Error("say what to delete: --turn, --session, --cwd, --before, --excluded or --commands for messages, --record for a card");
  return { where: clauses.join(" and "), params };
}

/** A forked or resumed session starts with a copy of the one it came from: forgetting one means both. */
function withCopies(where: string): string {
  return `id in (select c.id from (select * from turn where ${where}) t
                   join turn c on c.ts is t.ts and c.host = t.host and c.role = t.role and c.text = t.text)`;
}

export function selectTurns(db: Database, scope: TurnScope): TurnSelection {
  const { where, params } = turnFilter(db, scope);
  const from = db
    .query(
      `select host || ':' || session_id as session, max(repo_id) as repo, min(ts) as first, max(ts) as last, count(*) as turns, sum(not (${where})) as copies
         from turn where ${withCopies(where)} group by 1 order by copies > 0, first, 1`,
    )
    .all(...params, ...params) as TurnSelection["from"];
  return { turns: from.reduce((sum, part) => sum + part.turns, 0), from };
}

/** Deletes the turns in scope, their index rows and what was summarized from them. Returns how many turns went. */
export function forgetTurns(db: Database, scope: TurnScope): number {
  const { where, params } = turnFilter(db, scope);
  let removed = 0;
  removeForGood(db, () => {
    db.run("create temp table gone (id text primary key)");
    db.run(`insert into gone select id from turn where ${withCopies(where)}`, params);
    removed = (db.query("select count(*) as n from gone").get() as { n: number }).n;
    dropFromIndex(db, "turn", (db.query("select id from gone").all() as { id: string }[]).map((row) => row.id));
    const summaries = db
      .query(
        `select distinct s.id from gone g join turn t on t.id = g.id
           join summary s on s.host = t.host and s.session_id = t.session_id and t.line_no between s.first_line and max(s.first_line, s.last_line)`,
      )
      .all() as { id: string }[];
    forgetSummaries(db, summaries.map((summary) => summary.id));
    // Its transcript is still the tool's, and is read again from the start when it moves: storeTurns keeps these out.
    db.run("insert or ignore into forgotten select host, ts, role, session_id from turn where ts is not null and id in (select id from gone)");
    db.run("delete from turn where id in (select id from gone)");
    db.run("drop table gone");
  });
  return removed;
}

export type ForgetRecordResult = "ok" | "missing" | { supersededBy: string };

/** With apply false it only says whether the card could go. */
export function forgetRecord(db: Database, id: string, apply = true): ForgetRecordResult {
  if (!db.query("select 1 from record where id = ?").get(id)) return "missing";
  const newer = db.query("select id from record where supersedes = ?").get(id) as { id: string } | null;
  if (newer) return { supersededBy: newer.id }; // deleting it would leave that card pointing at nothing
  if (!apply) return "ok";

  removeForGood(db, () => {
    dropFromIndex(db, "record", [id]);
    db.run("delete from record where id = ?", [id]);
  });
  return "ok";
}

/** Where a secret that was said can have ended up. */
const MASKED: Record<Kind, string[]> = {
  turn: ["text"],
  record: ["title", "body", "entities", "files", "commits"],
  summary: ["title", "body"],
  topic: ["title", "body"],
};

const JSON_COLUMNS = ["entities", "files", "commits"];

export interface Unmasked {
  kind: Kind;
  ref: string;
  /** What it looks like: "GitHub token". */
  secrets: string[];
  /** The words around the first one, with it masked. */
  near: string;
}

function redactColumn(column: string, text: string): string {
  return JSON_COLUMNS.includes(column) ? redactJson(text) : redactSecrets(text);
}

/** Stored entries that masking would change today: each column is read exactly as redactStored writes it. */
export function unmasked(db: Database): Unmasked[] {
  const found: Unmasked[] = [];
  for (const [kind, columns] of Object.entries(MASKED) as [Kind, string[]][]) {
    const page = db.query(`select rowid, id, ${columns.join(", ")} from ${kind} where rowid > ? order by rowid limit 1000`);
    for (let after = 0; ; ) {
      const rows = page.all(after) as ({ rowid: number; id: string } & Record<string, string | null>)[];
      if (rows.length === 0) break;
      for (const row of rows) {
        const secrets: string[] = [];
        let near = "";
        for (const column of columns) {
          const text = JSON_COLUMNS.includes(column) && row[column] ? JSON.stringify(JSON.parse(row[column])) : (row[column] ?? "");
          const masked = redactColumn(column, text);
          if (masked === text) continue;
          const kinds = secretsIn(text);
          secrets.push(...(kinds.length > 0 ? kinds : ["hard-coded credential"]));
          near ||= around(text, masked);
        }
        if (secrets.length > 0) found.push({ kind, ref: row.id, secrets, near });
      }
      after = rows.at(-1)!.rowid;
    }
  }
  return found;
}

/** The words around the first thing masked, for telling a secret from a false hit without showing it. */
function around(text: string, masked: string): string {
  let at = 0;
  while (text[at] === masked[at]) at++;
  return masked.slice(Math.max(0, at - 24), at + 60).replace(/\s+/g, " ").trim();
}

/** Masks what was stored before masking covered it, and indexes it again. Returns how many entries changed. */
export function redactStored(db: Database): number {
  const found = unmasked(db);
  if (found.length === 0) return 0;

  removeForGood(db, () => {
    for (const [kind, columns] of Object.entries(MASKED) as [Kind, string[]][]) {
      const refs = found.filter((entry) => entry.kind === kind).map((entry) => entry.ref);
      if (refs.length === 0) continue;
      const read = db.query(`select ${columns.join(", ")} from ${kind} where id = ?`);
      const update = db.prepare(`update ${kind} set ${columns.map((column) => `${column} = ?`).join(", ")} where id = ?`);
      for (const ref of refs) {
        const row = read.get(ref) as Record<string, string | null>;
        update.run(...columns.map((column) => row[column] && redactColumn(column, row[column])), ref);
      }
      reindex(db, kind, refs);
    }
  });
  return found.length;
}
