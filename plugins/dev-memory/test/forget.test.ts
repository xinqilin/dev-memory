import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Turn } from "../src/adapters/types";
import { archiveFile, isExcluded, storeTurns } from "../src/core/archive";
import { openDb } from "../src/core/db";
import { forgetRecord, forgetTurns, redactStored, selectTurns, unmasked } from "../src/core/forget";
import { reindex } from "../src/core/fts";
import { addRecord } from "../src/core/record";
import { search } from "../src/core/search";
import { tokenizeForIndex } from "../src/core/tokenize";

const dirs: string[] = [];
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-forget-"));
  dirs.push(dir);
  return openDb(join(dir, "memory.db"));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function turn(session: string, n: number, cwd: string, day: string, text: string): Turn {
  return { id: `claude-code:${session}:${n}`, host: "claude-code", sessionId: session, lineNo: n, ts: `${day}T12:00:00.000Z`, role: "user", text, cwd, repoId: null, branch: null };
}

function ftsRows(db: ReturnType<typeof freshDb>): number {
  return (db.query("select count(*) as n from fts").get() as { n: number }).n;
}

test("a preview changes nothing; forgetting removes the turns and what the index held for them", () => {
  const db = freshDb();
  storeTurns(db, [
    turn("s1", 1, "/work/customer-x", "2026-09-01", "客戶的連線設定"),
    turn("s1", 2, "/work/customer-x/api", "2026-09-02", "客戶的連線設定"),
    turn("s2", 1, "/work/customer-x2", "2026-09-03", "客戶的連線設定"),
  ]);

  const scope = { cwd: "/work/customer-x/" };
  expect(selectTurns(db, scope)).toEqual({ turns: 2, from: [{ session: "claude-code:s1", repo: null, first: "2026-09-01T12:00:00.000Z", last: "2026-09-02T12:00:00.000Z", turns: 2, copies: 0 }] });
  expect(ftsRows(db)).toBe(3); // previewing deleted nothing

  expect(forgetTurns(db, scope)).toBe(2);
  expect(ftsRows(db)).toBe(1);
  expect(search(db, "連線設定").map((hit) => hit.ref)).toEqual(["claude-code:s2:1"]); // the sibling directory stays
  db.close();
});

test("scopes combine, and a session can be named with or without its host", () => {
  const db = freshDb();
  storeTurns(db, [turn("s1", 1, "/a", "2026-09-01", "一"), turn("s1", 2, "/a", "2026-10-01", "二"), turn("s2", 1, "/a", "2026-09-01", "三")]);

  expect(selectTurns(db, { session: "s1", before: "2026-10-01" }).turns).toBe(1);
  expect(selectTurns(db, { session: "claude-code:s1" }).turns).toBe(2);
  expect(selectTurns(db, { session: "claude-code:s1:2" }).turns).toBe(2); // a turn ref means its session
  expect(selectTurns(db, { turn: "claude-code:s2:1" }).turns).toBe(1);
  expect(() => selectTurns(db, {})).toThrow("--turn");
  db.close();
});

test("--excluded takes the built-in directories as well as the configured ones", () => {
  const db = freshDb();
  const observer = join(homedir(), ".claude-mem", "observer-sessions");
  expect(isExcluded(join(homedir(), ".claude-mem", "x"), ["/private"])).toBe(true);
  storeTurns(db, [turn("s1", 1, observer, "2026-09-01", "No output necessary"), turn("s2", 1, "/private/notes", "2026-09-01", "私人"), turn("s3", 1, "/repo", "2026-09-01", "保留")]);

  expect(forgetTurns(db, { excluded: ["/private"] })).toBe(2);
  expect((db.query("select id from turn").all() as { id: string }[]).map((row) => row.id)).toEqual(["claude-code:s3:1"]);
  db.close();
});

test("--commands takes what was stored in the user's name before it was left out, and nothing that only mentions it", () => {
  const db = freshDb();
  storeTurns(db, [
    turn("s1", 1, "/repo", "2026-09-01", "<bash-input>git status</bash-input>"),
    turn("s1", 2, "/repo", "2026-09-01", "<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>"),
    turn("s1", 3, "/repo", "2026-09-01", "剛剛 <bash-stdout> 那段是什麼意思"),
    { ...turn("s1", 4, "/repo", "2026-09-01", "<bash-stdout> 是 Claude Code 包指令輸出的標籤"), role: "agent" },
    turn("s2", 1, "/repo", "2026-09-01", "# AGENTS.md instructions for /repo\n\n<INSTRUCTIONS>寫測試</INSTRUCTIONS>"), // Codex adds these
    turn("s2", 2, "/repo", "2026-09-01", "<user_shell_command>env</user_shell_command>"),
    turn("s2", 3, "/repo", "2026-09-01", "把 AGENTS.md instructions 那段寫短一點"),
    turn("s2", 4, "/repo", "2026-09-01", "<skill>\n<name>deploy</name>\n怎麼部署\n</skill>"),
    turn("s2", 5, "/repo", "2026-09-01", "<subagent_notification>查完了</subagent_notification>"),
    turn("s2", 6, "/repo", "2026-09-01", '<codex_internal_context source="goal">繼續</codex_internal_context>'),
  ]);

  expect(forgetTurns(db, { commands: true })).toBe(7);
  expect((db.query("select id from turn").all() as { id: string }[]).map((row) => row.id)).toEqual(["claude-code:s1:3", "claude-code:s1:4", "claude-code:s2:3"]);
  db.close();
});

test("a card can be forgotten, unless a newer one replaces it", () => {
  const db = freshDb();
  const insert = (id: string, supersedes: string | null = null) => {
    db.run("insert into record (id, author, type, title, body, supersedes, content_hash, created_at) values (?,?,?,?,?,?,?,?)", [
      id, "a", "decision", `卡片${id}`, "存錯的內容", supersedes, `sha256:${id}`, "2026-10-01T12:00:00.000Z",
    ]);
    db.run("insert into fts (body, kind, ref) values (?, 'record', ?)", [tokenizeForIndex(`卡片${id}\n存錯的內容`), id]);
  };
  insert("mine");
  insert("old");
  insert("new", "old");

  expect(forgetRecord(db, "mine", false)).toBe("ok");
  expect(search(db, "存錯", { kinds: ["record"] })).toHaveLength(3); // the dry run kept it
  expect(forgetRecord(db, "mine")).toBe("ok");
  expect(search(db, "存錯", { kinds: ["record"] }).map((hit) => hit.ref)).not.toContain("mine");
  expect(forgetRecord(db, "old")).toEqual({ supersededBy: "new" });
  expect(forgetRecord(db, "nothing")).toBe("missing");
  db.close();
});

test("redact also masks the files and tables an older card names", () => {
  const db = freshDb();
  const { id } = addRecord(db, { type: "note", title: "舊卡片", body: "內容", files: ["a"] }, { cwd: "/" });
  db.run("update record set files = ? where id = ?", ['["config?password=Hunter2024abc"]', id]); // as an earlier version stored it

  expect(redactStored(db)).toBe(1);
  expect(db.query("select files from record").get()).toEqual({ files: '["config?[REDACTED:hard-coded credential]"]' });
  expect(unmasked(db)).toEqual([]);

  db.run("update record set entities = ? where id = ?", ['[{"kind":"external","name":"billing-db","password":"three plain words","authorization":"Basic YTFiMmMzOmQ0ZTVmNg=="}]', id]);
  expect(redactStored(db)).toBe(1); // only the key says what it is
  expect(db.query("select entities from record").get()).toEqual({ entities: '[{"kind":"external","name":"billing-db","password":"[REDACTED:hard-coded credential]","authorization":"[REDACTED:hard-coded credential]"}]' });
  expect(unmasked(db)).toEqual([]);
  db.close();
});

test("redact masks what was stored before masking covered it, and the index forgets the secret", () => {
  const db = freshDb();
  const token = `ghp_${"a".repeat(36)}`;
  // Stored the way a turn was before masking existed: straight into the tables.
  db.run("insert into turn (id, host, session_id, line_no, role, text) values ('claude-code:s1:1', 'claude-code', 's1', 1, 'user', ?)", [`用這個 ${token} 推上去`]);
  db.run("insert into fts (body, kind, ref) values (?, 'turn', 'claude-code:s1:1')", [tokenizeForIndex(`用這個 ${token} 推上去`)]);
  storeTurns(db, [turn("s2", 1, "/repo", "2026-10-01", "沒有機密的對話")]);

  db.run("insert into summary (id, host, session_id, day, title, body, first_line, last_line, ts, model) values ('m1', 'claude-code', 's2', '2026-10-01', '發版', ?, 1, 1, '2026-10-01T12:00:00.000Z', 'x')", [`token 是 ${token}`]);

  expect(unmasked(db)).toEqual([
    { kind: "turn", ref: "claude-code:s1:1", secrets: ["GitHub token"], near: "用這個 [REDACTED:GitHub token] 推上去" },
    { kind: "summary", ref: "m1", secrets: ["GitHub token"], near: "token 是 [REDACTED:GitHub token]" }, // what was written from it has it too
  ]);
  expect(redactStored(db)).toBe(2);
  expect((db.query("select body from summary").get() as { body: string }).body).toBe("token 是 [REDACTED:GitHub token]");
  expect((db.query("select text from turn where id = 'claude-code:s1:1'").get() as { text: string }).text).toBe("用這個 [REDACTED:GitHub token] 推上去");
  expect(search(db, token)).toEqual([]);
  expect(search(db, "推上去").map((hit) => hit.ref)).toEqual(["claude-code:s1:1"]); // still findable by everything else
  expect(unmasked(db)).toEqual([]);
  expect(redactStored(db)).toBe(0);
  db.close();
});

test("a forked session's copy of the same words goes with them", () => {
  const db = freshDb();
  storeTurns(db, [
    turn("s1", 1, "/repo", "2026-09-01", "客戶的連線設定"),
    turn("fork", 1, "/repo", "2026-09-01", "客戶的連線設定"), // same words, same moment: a copy
    turn("fork", 2, "/repo", "2026-09-02", "分岔之後才說的"),
    turn("s3", 1, "/repo", "2026-09-03", "客戶的連線設定"), // said again later: its own message
  ]);

  expect(selectTurns(db, { session: "s1" })).toMatchObject({ turns: 2, from: [{ session: "claude-code:s1", turns: 1, copies: 0 }, { session: "claude-code:fork", turns: 1, copies: 1 }] });
  expect(forgetTurns(db, { session: "s1" })).toBe(2);
  expect((db.query("select id from turn order by id").all() as { id: string }[]).map((row) => row.id)).toEqual(["claude-code:fork:2", "claude-code:s3:1"]);
  db.close();
});

test("an exclusion written through a link covers the directory it leads to", () => {
  const db = freshDb();
  const real = realpathSync(mkdtempSync(join(tmpdir(), "dev-memory-real-")));
  const link = join(dirs[0], "link");
  dirs.push(real);
  symlinkSync(real, link);

  expect(isExcluded(join(real, "api"), [link])).toBe(true);
  storeTurns(db, [turn("s1", 1, join(real, "api"), "2026-09-01", "客戶的連線設定")]);
  expect(forgetTurns(db, { excluded: [link] })).toBe(1);
  db.close();
});

test("what is fine in each part of a card is not flagged for how the parts meet", () => {
  const db = freshDb();
  addRecord(db, { type: "note", title: "ERP 的資料庫密碼", body: "Oracle19c 升級時一起換" });
  expect(unmasked(db)).toEqual([]);
  db.close();
});

test("what was forgotten stays out when its transcript is moved, read again, or copied into a new session", async () => {
  const db = freshDb();
  const dir = dirs.at(-1)!;
  const line = (session: string, n: number) =>
    `${JSON.stringify({ type: "user", sessionId: session, timestamp: `2026-10-01T06:0${n}:00.000Z`, cwd: "/w", message: { role: "user", content: `第 ${n} 句` } })}\n`;
  const [before, after, fork] = ["before", "after", "fork"].map((name) => join(dir, name, "s.jsonl"));
  for (const name of ["before", "after", "fork"]) mkdirSync(join(dir, name));

  await Bun.write(before, line("s1", 1) + line("s1", 2));
  await archiveFile(db, before, "claude-code");
  expect(forgetTurns(db, { turn: "claude-code:s1:2" })).toBe(1);

  renameSync(before, after); // Claude Code does this when the session changes directory or enters a worktree
  await archiveFile(db, after, "claude-code");
  await Bun.write(fork, line("s2", 1) + line("s2", 2) + line("s2", 3));
  await archiveFile(db, fork, "claude-code");
  const ids = (db.query("select id from turn order by id").all() as { id: string }[]).map((row) => row.id);
  expect(ids).toEqual(["claude-code:s1:1", "claude-code:s2:1", "claude-code:s2:3"]);
  expect(JSON.stringify(db.query("select * from forgotten").all())).not.toContain("句"); // when it was said, never what
});

test("a directory given through a link finds what was said in the one it leads to", () => {
  const db = freshDb();
  const dir = realpathSync(dirs.at(-1)!);
  mkdirSync(join(dir, "project"));
  symlinkSync(join(dir, "project"), join(dir, "link"));
  storeTurns(db, [turn("s1", 1, join(dir, "project", "api"), "2026-09-01", "連線設定")]);
  expect(selectTurns(db, { cwd: join(dir, "link") }).turns).toBe(1);

  storeTurns(db, [turn("s2", 1, join(dir, "link", "api"), "2026-09-02", "從連結進去說的")]);
  expect(selectTurns(db, { cwd: join(dir, "project") }).turns).toBe(2);
  expect(selectTurns(db, { excluded: [join(dir, "project")] }).turns).toBe(2);
  expect(selectTurns(db, { cwd: join(dir, "proj") }).turns).toBe(0);
});

test("nothing of what was forgotten or masked can be read in the file, not even what SQLite had moved aside before", () => {
  const word = (n: number) => `${(n * 7919 + 40_000).toString(36)}zebra`;
  const readable = (path: string) => Array.from({ length: 60 }, (_, n) => word(n)).filter((text) => readFileSync(path).includes(text)).length;
  for (const remove of ["forget", "redact"]) {
    const db = freshDb();
    const path = join(dirs.at(-1)!, "memory.db");
    db.run("pragma secure_delete = off"); // as on Linux, where 0.12 did not turn it on
    for (let n = 0; n < 60; n++) {
      storeTurns(db, [turn("s1", n + 1, "/w", "2026-10-01", `第 ${n} 段${"字".repeat((n * 131) % 700)}`), turn("s2", n + 1, "/other", "2026-10-02", `別的 ${n} ${"話".repeat((n * 57) % 900)}`)]);
      // Straight into the tables, as before masking covered it.
      db.run("update turn set text = text || ? where id = ?", [` password = "${word(n)}9"`, `claude-code:s1:${n + 1}`]);
      reindex(db, "turn", [`claude-code:s1:${n + 1}`]);
    }
    if (remove === "forget") expect(forgetTurns(db, { cwd: "/w" })).toBe(60);
    else expect(redactStored(db)).toBe(60);
    db.close();
    expect(readable(path)).toBe(0);
  }
});

test("when another program is reading the database, what is left in the file is said out loud", () => {
  const db = freshDb();
  storeTurns(db, [turn("s1", 1, "/a", "2026-09-01", "門禁碼是一二三四")]);
  const reader = new Database(join(dirs.at(-1)!, "memory.db"));
  reader.run("begin");
  reader.query("select * from turn").all();

  db.run("pragma busy_timeout = 50");
  const said = spyOn(console, "error").mockImplementation(() => {});
  forgetTurns(db, { session: "s1" });
  expect(said.mock.calls.join()).toContain("dm setup");

  reader.run("commit");
  said.mockClear();
  storeTurns(db, [turn("s2", 1, "/a", "2026-09-02", "另一句")]);
  forgetTurns(db, { session: "s2" });
  expect(said).not.toHaveBeenCalled();
  said.mockRestore();
  reader.close();
});

test("a deletion that is cut short did not happen, so it can be run again", () => {
  const db = freshDb();
  storeTurns(db, [turn("s1", 1, "/repo", "2026-09-01", "zqxwvsecretword"), turn("s2", 1, "/repo", "2026-09-02", "留下的")]);
  const run = db.run;
  db.run = function (this: typeof db, sql: string, ...rest: []) {
    if (sql.includes("rebuild")) throw new Error("killed");
    return run.call(this, sql, ...rest);
  } as typeof db.run;
  expect(() => forgetTurns(db, { session: "s1" })).toThrow("killed");
  db.run = run;
  expect(selectTurns(db, { session: "s1" }).turns).toBe(1); // or the word would be in the index with nothing left to delete
  expect(forgetTurns(db, { session: "s1" })).toBe(1);
  db.close();
});
