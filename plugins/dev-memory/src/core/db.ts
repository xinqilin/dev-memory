// Nothing in here can be made again: turns outlive the transcripts they came from (Claude Code deletes
// its own after 30 days by default), and cards exist nowhere else.
// Back this file up; deleting it is not a recovery step.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SetupError, dbPath, ensureHomeDir } from "./config";
import { indexRows } from "./fts";

/** A migration step is either SQL, or code for what SQL cannot do (re-tokenizing, for one). */
type Step = string | ((db: Database) => void);

/**
 * Rebuild the keyword index from the original text, which every table keeps. Needed whenever
 * the tokenizer changes: the index holds pre-tokenized text, so old rows would stay tokenized
 * the old way and never match queries built the new way. Purely local and takes seconds.
 * These are the kinds v3 knew: a later version that cuts text up differently has to index the others too.
 */
function rebuildFts(db: Database): void {
  db.run("delete from fts");
  indexRows(db, "turn", "select id as ref, text from turn");
  indexRows(db, "record", "select id as ref, title || char(10) || body as text from record");
}

// One array per schema version; each entry is applied in a transaction. A released version is never
// edited, since databases that ran it would not get the change: add the next one.
const MIGRATIONS: Step[][] = [
  [
    // Raw conversation turns.
    `create table turn (
      id text primary key,                -- <host>:<session_id>:<line_no>
      host text not null,                 -- claude-code | codex
      session_id text not null,
      line_no integer not null,
      ts text,
      role text not null,                 -- user | agent
      text text not null,
      cwd text,
      repo_id text,                       -- owner/repo, null outside git
      branch text,
      created_at text not null default (datetime('now'))
    )`,
    `create index turn_session on turn(host, session_id, line_no)`,
    `create index turn_repo on turn(repo_id, ts)`,

    // How far each transcript file has been archived, so Stop only reads new bytes.
    `create table archive_cursor (
      path text primary key,
      byte_offset integer not null default 0,
      updated_at text not null default (datetime('now'))
    )`,

    // Cards.
    `create table record (
      id text primary key,                -- ULID
      author text not null,
      host text not null,
      product text,
      repos text not null default '[]',
      branch text,
      type text not null,                 -- decision | feature | runbook | ...
      title text not null,
      body text not null,
      entities text not null default '[]',
      files text not null default '[]',
      commits text not null default '[]',
      supersedes text,
      content_hash text not null,
      status text not null default 'local',  -- local | submitted | merged
      created_at text not null
    )`,
    `create index record_status on record(status)`,
    `create index record_product on record(product, created_at)`,

    // Wiki pages, rebuilt from origin/main.
    `create table page (
      path text primary key,
      product text,
      type text,
      title text,
      status text,
      sources text not null default '[]',
      code_refs text not null default '[]',
      updated text,
      body text not null
    )`,

    // Keyword index. Bodies are pre-tokenized by core/tokenize.ts before insert.
    `create virtual table fts using fts5(
      body,
      kind unindexed,
      ref unindexed,
      tokenize = "unicode61 tokenchars '_'"
    )`,

    // Vectors are written only when the embedding provider is not "none".
    `create table vector (
      ref text not null,
      kind text not null,
      model text not null,
      model_digest text,
      dim integer not null,
      content_hash text not null,
      embedding blob not null,
      primary key (ref, kind)
    )`,
    `create table embed_queue (
      ref text not null,
      kind text not null,
      enqueued_at text not null default (datetime('now')),
      primary key (ref, kind)
    )`,
  ],
  [
    // Line numbers must survive a resume, otherwise turn ids shift between chunks.
    `alter table archive_cursor add column line_no integer not null default 0`,
  ],
  [
    // v3: CJK runs now index unigrams as well as bigrams, so a one-character query finds
    // a character at the end of a run. Everything already indexed has to be re-tokenized.
    rebuildFts,
  ],
  [
    // v4: what conversations came to, written by core/summary.ts. Both tables are derived from turns.
    `create table summary (
      id text primary key,                -- <host>:<session_id>:<local day>
      host text not null,
      session_id text not null,
      day text not null,
      repo_id text,
      title text,                         -- null: read, and nothing worth keeping
      body text,
      topic_id text,
      first_line integer not null,        -- the turns it covers, as lines of its conversation; a later one
      last_line integer not null,         --   makes the day due again. last_line is -1 when no try has worked yet
      cwds text not null default '[]',    -- the directories its text comes from
      failures integer not null default 0,  -- tries in a row that failed
      ts text not null,                   -- when that turn was said
      model text not null,
      updated_at text not null default (datetime('now'))
    )`,
    `create index summary_topic on summary(topic_id)`,
    `create index summary_session on summary(host, session_id)`,
    `create table topic (
      id text primary key,                -- ULID
      title text not null,
      body text not null default '',
      repos text not null default '[]',
      ts text not null,                   -- its newest summary's
      stale integer not null default 1,   -- 1: its summaries changed since the body was written
      failures integer not null default 0,  -- tries in a row that failed
      updated_at text not null default (datetime('now'))
    )`,
    `create index turn_ts on turn(ts)`,
    // Never used by a query.
    `drop index turn_repo`,
    // Renamed so that 0.12, when the other tool still has it, fails here instead of moving past lines it cannot read.
    `alter table archive_cursor rename to read_position`,
    // When and where each forgotten turn was said, never what: a transcript that moves or is copied is read again from its start.
    `create table forgotten (
      host text not null,
      ts text not null,
      role text not null,
      session_id text not null,
      primary key (host, ts, role, session_id)
    ) without rowid`,
    // The names, not the values, that projects' settings put into a session's environment: core/ask.ts keeps them from the summarizer.
    `create table project_env (
      session_id text not null,
      name text not null,
      primary key (session_id, name)
    ) without rowid`,
    // Never used: search is by keyword only.
    `drop table vector`,
    `drop table embed_queue`,
    // A card was once kept however it was given; everything that reads these four expects a list.
    ...["repos", "entities", "files", "commits"].map((list) => `update record set ${list} = json_array(json(${list})) where json_type(${list}) <> 'array'`),
    // From when this was shared with a team: copies of its documents, and how far a card had travelled.
    `delete from fts where kind in ('page', 'record')`,
    // Cards are now found by the tables, files and commits they name too.
    (db) =>
      indexRows(
        db,
        "record",
        `select id as ref, title || char(10) || body || char(10) ||
           (select coalesce(group_concat(atom, char(10)), '') from json_tree(json_array(json(entities), json(files), json(commits)))
             where type = 'text' and key not in ('kind', 'access', 'repo')) as text from record`,
      ),
    `drop table page`,
    `drop index record_status`,
    `alter table record drop column status`,
    // Which tool saved a card: a guess, and never read.
    `alter table record drop column host`,
    // Removed text leaves the index's old segments here, in the same transaction, so that an upgrade cut short cannot skip it.
    `insert into fts (fts) values ('rebuild')`,
  ],
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export function schemaVersion(db: Database): number {
  return (db.query("pragma user_version").get() as { user_version: number }).user_version;
}

/** `to` is for tests, which need a database as an earlier version left it. */
export function migrate(db: Database, to = MIGRATIONS.length): number {
  // Claude Code and Codex each have their own copy of the plugin. The older one must not go on
  // writing: it would delete a conversation and leave what a newer version derived from it.
  if (schemaVersion(db) > MIGRATIONS.length) {
    throw new SetupError(`memory.db 是較新版的 dev-memory 建的（schema v${schemaVersion(db)}），這一份只認得 v${MIGRATIONS.length}。更新 plugin 再重開 session。`);
  }
  while (schemaVersion(db) < to) {
    db.transaction(() => {
      const version = schemaVersion(db); // read again under the lock: another process may have upgraded it meanwhile
      if (version >= to) return;
      for (const step of MIGRATIONS[version]) {
        if (typeof step === "string") db.run(step);
        else step(db);
      }
      db.run(`pragma user_version = ${version + 1}`); // pragmas cannot be parameterized
    }).immediate();
  }
  return schemaVersion(db);
}

/** An error that does not pass by itself, with what to do about it; null for any other. */
export function databaseTrouble(error: unknown, path = dbPath()): SetupError | null {
  const code = String((error as { code?: unknown } | null)?.code);
  const stopped = "處理好之前不會收新的對話。";
  if (/^SQLITE_(NOTADB|CORRUPT)/.test(code)) {
    return new SetupError(
      `${path} 壞了，讀不了。${stopped}先關掉 Claude Code 跟 Codex，把同一個目錄裡 memory.db 開頭的檔案都移到旁邊（不要刪），有備份就把備份放回去。沒有備份的話，重開 session 會重新收原始對話檔還在的對話，卡片救不回來。`,
    );
  }
  if (/^SQLITE_(READONLY|CANTOPEN)/.test(code)) return new SetupError(`${path} 打不開或寫不進去。${stopped}看看這個檔案跟它的目錄是誰的、能不能寫（ls -la），用 sudo 跑過的話可能變成 root 的。`);
  if (code === "SQLITE_FULL") return new SetupError(`磁碟滿了，寫不進 ${path}。${stopped}先清出空間。`);
  return null;
}

/** Two processes that open a brand-new file at once both switch it, and for that SQLite does not wait busy_timeout. */
function useWal(db: Database): void {
  for (let tries = 0; ; tries++) {
    try {
      db.run("pragma journal_mode = wal");
      return;
    } catch (error) {
      if (tries >= 100 || databaseTrouble(error)) throw error;
      Bun.sleepSync(20);
    }
  }
}

/** For something that has to be gone: `remove`, and nothing of it stays readable in the index, in space SQLite has not used again, or in the log. */
export function removeForGood(db: Database, remove: () => void): void {
  db.transaction(() => {
    remove();
    db.run("insert into fts (fts) values ('rebuild')"); // with it, or a run that is cut short would leave the words in the index
  }).immediate();
  db.run("vacuum");
  const { busy } = db.query("pragma wal_checkpoint(truncate)").get() as { busy: number };
  if (busy) console.error("另一個程式正在讀資料庫，所以刪掉的內容暫時還留在檔案裡。關掉那個程式，再跑一次 dm setup 就會清掉。");
}

/** Opens (creating if needed) the database and brings it up to the current schema. */
export function openDb(path: string = dbPath()): Database {
  if (path === dbPath()) ensureHomeDir();
  else mkdirSync(dirname(path), { recursive: true });
  try {
    const db = new Database(path, { create: true });
    db.run("pragma busy_timeout = 5000"); // the summarizer writes in the background while hooks do
    useWal(db);
    db.run("pragma secure_delete = on"); // for every write: rows are also moved about long before anyone asks to delete them
    const upgrading = schemaVersion(db) > 0 && schemaVersion(db) < SCHEMA_VERSION;
    migrate(db);
    if (upgrading) db.run("pragma wal_checkpoint(truncate)"); // what it dropped, such as the copies of a team's documents, leaves the log too
    return db;
  } catch (error) {
    throw databaseTrouble(error, path) ?? error;
  }
}

export function sqliteVersion(db: Database): string {
  return (db.query("select sqlite_version() as version").get() as { version: string }).version;
}

/** FTS5 is not optional: without it there is no keyword search at all. */
export function hasFts5(db: Database): boolean {
  return (db.query("pragma compile_options").all() as { compile_options: string }[]).some(
    (row) => row.compile_options === "ENABLE_FTS5",
  );
}
