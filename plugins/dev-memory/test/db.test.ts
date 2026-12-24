import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addRecord } from "../src/core/record";
import { readEntry, search } from "../src/core/search";
import { SCHEMA_VERSION, hasFts5, migrate, openDb, schemaVersion } from "../src/core/db";
import { buildSearchQuery, tokenizeForIndex } from "../src/core/tokenize";
import type { Turn } from "../src/adapters/types";
import { storeTurns } from "../src/core/archive";
import type { Ask } from "../src/core/ask";
import { dueSummaries, runSummaries } from "../src/core/summary";

const dirs: string[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-db-"));
  dirs.push(dir);
  return join(dir, "nested", "memory.db"); // nested: openDb must create the directory
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** As an earlier version of the plugin left it. */
function databaseAt(path: string, version: number): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  migrate(db, version);
  return db;
}

test("openDb creates the file, the directory and every table", () => {
  const db = openDb(tempDb());
  const tables = (db.query("select name from sqlite_master where type in ('table','view') order by name").all() as { name: string }[])
    .map((r) => r.name)
    .filter((n) => !n.startsWith("fts_") && !n.startsWith("sqlite_"));

  expect(tables).toContain("turn");
  expect(tables).toContain("read_position");
  expect(tables).not.toContain("archive_cursor"); // 0.12, still there in the other tool, must not go on moving it past what it cannot read
  expect(tables).toContain("record");
  expect(tables).not.toContain("page");
  expect(tables).toContain("fts");
  expect(tables).toContain("summary");
  expect(tables).toContain("topic");
  expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
  expect(hasFts5(db)).toBe(true);
  db.close();
});

test("migrations are idempotent across reopens", () => {
  const path = tempDb();
  openDb(path).close();
  const db = openDb(path);
  expect(schemaVersion(db)).toBe(SCHEMA_VERSION);
  expect((db.query("select count(*) as n from sqlite_master where name = 'turn'").get() as { n: number }).n).toBe(1);
  db.close();
});

test("turn rows survive a reopen and the id is the primary key", () => {
  const path = tempDb();
  const first = openDb(path);
  const insert = "insert into turn (id, host, session_id, line_no, role, text, cwd, repo_id) values (?, ?, ?, ?, ?, ?, ?, ?)";
  first.run(insert, ["claude-code:s1:1", "claude-code", "s1", 1, "user", "決定改用 bigram", "/repo", "example-org/example-repo"]);
  expect(() => first.run(insert, ["claude-code:s1:1", "claude-code", "s1", 1, "user", "dup", "/repo", null])).toThrow();
  first.close();

  const second = openDb(path);
  expect((second.query("select text from turn where id = ?").get("claude-code:s1:1") as { text: string }).text).toBe("決定改用 bigram");
  second.close();
});

test("the fts table indexes pre-tokenized bodies and finds Chinese", () => {
  const db = openDb(tempDb());
  db.run("insert into fts (body, kind, ref) values (?, ?, ?)", [
    tokenizeForIndex("invoiceStatus 維持 PAYMENT_OVERDUE_SECOND_NOTICE，例外處理要彙總"),
    "turn",
    "claude-code:s1:1",
  ]);

  const hit = db.query("select ref from fts where fts match ?").get(buildSearchQuery("例外處理")!) as { ref: string };
  expect(hit.ref).toBe("claude-code:s1:1");
  expect(db.query("select ref from fts where fts match ?").get(buildSearchQuery("排程")!)).toBeNull();
  db.close();
});

// An index built by the old tokenizer (bigrams only) must be re-tokenized on upgrade, or the
// one-character fix would only apply to turns archived after the upgrade.
test("upgrading to v3 re-tokenizes what is already indexed", () => {
  const path = tempDb();
  const db = databaseAt(path, 2); // rows indexed the old way, bigrams only
  db.run(
    "insert into turn (id, host, session_id, line_no, role, text) values ('t1', 'claude-code', 's', 1, 'user', '搭公車')",
  );
  db.run("insert into record (id, author, host, type, title, body, content_hash, created_at) values ('r1', 'a', 'claude-code', 'decision', '要繳稅', 'b', 'sha256:x', '2026-09-21')");
  db.run("delete from fts");
  db.run("insert into fts (body, kind, ref) values ('搭公 公車', 'turn', 't1')");
  db.run("insert into fts (body, kind, ref) values ('要繳 繳稅 b', 'record', 'r1')");
  db.close();

  const upgraded = openDb(path);
  expect(schemaVersion(upgraded)).toBe(SCHEMA_VERSION);

  const hit = (q: string) =>
    (upgraded.query("select ref from fts where fts match ?").all(`"${q}"`) as { ref: string }[]).map((r) => r.ref);
  expect(hit("車")).toEqual(["t1"]); // the character that ends a run is now its own token
  expect(hit("稅")).toEqual(["r1"]);
  upgraded.close();
});

test("upgrading from 0.12.0 keeps every card and drops the copies of the team's documents", () => {
  const path = tempDb();
  const db = databaseAt(path, 3);
  const cards = [["r1", "local", null], ["r2", "submitted", null], ["r3", "merged", null], ["r4", "local", "r3"]] as const;
  for (const [id, status, supersedes] of cards) {
    db.run("insert into record (id, author, host, type, title, body, content_hash, status, supersedes, entities, created_at) values (?, 'a', 'codex', 'decision', ?, '排程', ?, ?, ?, ?, '2026-09-22')", [id, `卡片${id}`, `sha256:${id}`, status, supersedes, '[{"kind":"table","name":"export_job"}]']);
    db.run("insert into fts (body, kind, ref) values (?, 'record', ?)", [tokenizeForIndex("排程"), id]);
  }
  db.run(`update record set repos = '"acme/billing"', files = '"src/Export.java"', commits = '"a1b2"', entities = '{"kind":"table","name":"export_job"}' where id = 'r2'`); // not lists: 0.12.0 took them as given
  db.run("insert into page (path, title, body) values ('spec/old.md', '舊頁', ?)", ["排程 leftoverword ".repeat(500)]);
  db.run("insert into fts (body, kind, ref) values (?, 'page', 'spec/old.md')", [tokenizeForIndex("排程 leftoverword ".repeat(500))]);
  db.close();

  const upgraded = openDb(path);
  expect((upgraded.query("select kind, ref from fts order by ref").all() as { kind: string; ref: string }[]).map((row) => `${row.kind} ${row.ref}`)).toEqual([
    "record r1", "record r2", "record r3", "record r4",
  ]);
  expect(search(upgraded, "排程").map((hit) => hit.ref).sort()).toEqual(["r1", "r2", "r3", "r4"]);
  expect(search(upgraded, "export_job")).toHaveLength(4); // 0.12.0 stored the names and never indexed them
  expect(readEntry(upgraded, "record", "r2")).toContain("提到：table export_job\n檔案：src/Export.java\ncommit：a1b2");
  expect(readEntry(upgraded, "record", "r2")).toContain("acme/billing");
  const added = addRecord(upgraded, { type: "note", title: "升級之後", body: "還存得進去" }, { cwd: "/" });
  expect(search(upgraded, "升級之後")[0].ref).toBe(added.id);
  upgraded.close();
  expect(readFileSync(path).includes("leftoverword")).toBe(false); // gone from the file, not only from the tables
});

test("processes that upgrade the same database at once all get through", async () => {
  const path = tempDb();
  const old = databaseAt(path, 3);
  const insert = old.prepare("insert into turn (id, host, session_id, line_no, role, text) values (?, 'claude-code', 's', ?, 'user', ?)");
  old.transaction(() => {
    for (let i = 0; i < 20_000; i++) insert.run(`claude-code:s:${i}`, i, "匯出報表改成排程"); // enough that the others open it before the first is done
  })();
  old.run("insert into fts (body, kind, ref) select text, 'turn', id from turn");
  old.close();
  const script = `import { openDb } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "db.ts"))}; openDb(${JSON.stringify(path)}).close();`;
  const codes = await Promise.all(Array.from({ length: 6 }, () => Bun.spawn(["bun", "-e", script], { stderr: "ignore" }).exited));
  expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
});

test("a database from a newer plugin is refused, not written to", () => {
  const path = tempDb();
  const db = openDb(path);
  db.run(`pragma user_version = ${SCHEMA_VERSION + 1}`);
  db.close();
  expect(() => openDb(path)).toThrow("更新 plugin");
});

test("processes that open a brand-new database at the same moment all succeed", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "dev-memory-race-")), "memory.db");
  const open = `import { openDb } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "db.ts"))}; openDb(${JSON.stringify(path)}).close();`;
  const codes = await Promise.all(Array.from({ length: 6 }, () => Bun.spawn(["bun", "-e", open], { stderr: "ignore" }).exited));
  expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
});

/** Another process adds a message, and takes its time over it. */
async function whileAnotherWrites(path: string, work: () => unknown) {
  const script = `import { Database } from "bun:sqlite"; const db = new Database(${JSON.stringify(path)}); db.run("begin immediate"); db.run("insert into turn (id, host, session_id, line_no, role, text) values ('other', 'codex', 'other', 1, 'user', '別的')"); console.log("writing"); await Bun.sleep(400); db.run("commit");`;
  const other = Bun.spawn(["bun", "-e", script], { stdout: "pipe" });
  await other.stdout.getReader().read();
  await work();
  expect(await other.exited).toBe(0);
}

test("what reads before it writes waits as well: a message, and a summary the AI has already answered for", async () => {
  const said = (n: number): Turn => ({ id: `claude-code:s:${n}`, host: "claude-code", sessionId: "s", lineNo: n, ts: `2026-09-02T04:0${n}:00.000Z`, role: "user", text: `第 ${n} 句`, cwd: null, repoId: null, branch: null });
  const path = tempDb();
  const db = openDb(path);
  storeTurns(db, [said(1)]);
  await whileAnotherWrites(path, () => storeTurns(db, [said(1), said(2)]));
  expect((db.query("select count(*) as n from turn").get() as { n: number }).n).toBe(3);
  db.run("delete from turn where id = 'other'");

  const reply = { keep: true, title: "第一件事", did: "", why: [], pitfalls: [], open: "", pointers: [], topic: 0, new_topic: "", now: "", decisions: [] };
  let finished: Promise<void> | undefined;
  const ask = (async () => {
    if (!finished) {
      let started!: () => void;
      const writing = new Promise<void>((resolve) => (started = resolve));
      finished = whileAnotherWrites(path, () => started());
      await writing;
    }
    return { data: reply, tokens: 1 };
  }) as Ask;
  const report = await runSummaries(db, dueSummaries(db, { since: "2026-09-01" }), ask, { model: "m" });
  await finished;
  expect(report).toMatchObject({ summaries: 1, errors: [] });
  db.close();
});

test("a write waits for another process that is writing", async () => {
  const path = tempDb();
  const db = openDb(path);
  const script = `import { Database } from "bun:sqlite"; const db = new Database(${JSON.stringify(path)}); db.run("begin immediate"); console.log("writing"); await Bun.sleep(400); db.run("commit");`;
  const other = Bun.spawn(["bun", "-e", script], { stdout: "pipe" });
  await other.stdout.getReader().read();
  db.run("insert into turn (id, host, session_id, line_no, role, text) values ('t1', 'codex', 's', 1, 'user', '一')");
  expect(await other.exited).toBe(0);
  db.close();
});
