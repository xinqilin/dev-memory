import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { claudeTranscripts } from "../src/adapters/claude-code";
import { codexTranscripts } from "../src/adapters/codex";
import { archiveFile, isExcluded, sweep, totals } from "../src/core/archive";
import { openDb } from "../src/core/db";
import { forgetTurns, selectTurns } from "../src/core/forget";
import { search } from "../src/core/search";

const FIXTURES = join(import.meta.dir, "fixtures");
const dirs: string[] = [];

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-archive-"));
  dirs.push(dir);
  return { dir, db: openDb(join(dir, "memory.db")) };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("archives a transcript once and skips it on a second run", async () => {
  const { db } = workspace();
  const path = join(FIXTURES, "claude-code", "session.jsonl");

  const first = await archiveFile(db, path, "claude-code");
  expect(first.inserted).toBe(3);
  expect((db.query("select count(*) as n from turn").get() as { n: number }).n).toBe(3);
  expect((db.query("select count(*) as n from fts where kind = 'turn'").get() as { n: number }).n).toBe(3);

  const second = await archiveFile(db, path, "claude-code");
  expect(second).toMatchObject({ inserted: 0, duplicates: 0, bytes: 0 }); // nothing new to read
  db.close();
});

test("appended lines are picked up and line numbers keep counting", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "session.jsonl");
  const line = (uuid: string, text: string) =>
    JSON.stringify({
      type: "user",
      uuid,
      sessionId: "s1",
      timestamp: "2026-09-18T02:00:00.000Z",
      cwd: null,
      message: { role: "user", content: text },
    });

  await Bun.write(path, line("u1", "第一句") + "\n");
  expect((await archiveFile(db, path, "claude-code")).inserted).toBe(1);

  await Bun.write(path, line("u1", "第一句") + "\n" + line("u2", "第二句，加在後面") + "\n");
  const second = await archiveFile(db, path, "claude-code");
  expect(second.inserted).toBe(1);

  const ids = (db.query("select id from turn order by line_no").all() as { id: string }[]).map((r) => r.id);
  expect(ids).toEqual(["claude-code:s1:1", "claude-code:s1:2"]);
  db.close();
});

test("a half-written last line is left for the next run", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "partial.jsonl");
  const complete = JSON.stringify({ type: "user", sessionId: "s2", cwd: null, message: { role: "user", content: "寫完的一行" } });

  await Bun.write(path, complete + "\n" + '{"type":"user","sessionId":"s2"');
  expect((await archiveFile(db, path, "claude-code")).inserted).toBe(1);

  const partialCursor = db.query("select byte_offset, line_no from read_position where path = ?").get(path) as {
    byte_offset: number;
    line_no: number;
  };
  expect(partialCursor.line_no).toBe(1);
  expect(partialCursor.byte_offset).toBe(Buffer.byteLength(complete + "\n", "utf8"));

  // the writer finishes the line
  await Bun.write(
    path,
    complete + "\n" + JSON.stringify({ type: "user", sessionId: "s2", cwd: null, message: { role: "user", content: "補完的一行" } }) + "\n",
  );
  expect((await archiveFile(db, path, "claude-code")).inserted).toBe(1);
  expect((db.query("select count(*) as n from turn").get() as { n: number }).n).toBe(2);
  db.close();
});

test("a truncated file restarts from the beginning instead of skipping content", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "rotated.jsonl");
  const mk = (id: string, text: string) =>
    JSON.stringify({ type: "user", sessionId: id, cwd: null, message: { role: "user", content: text } }) + "\n";

  await Bun.write(path, mk("s1", "舊的第一句") + mk("s1", "舊的第二句"));
  expect((await archiveFile(db, path, "claude-code")).inserted).toBe(2);

  await Bun.write(path, mk("s2", "重來的一句"));
  expect((await archiveFile(db, path, "claude-code")).inserted).toBe(1);
  expect((db.query("select count(*) as n from turn").get() as { n: number }).n).toBe(3);
  db.close();
});

test("a codex header longer than one read is still found by the next chunk", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "rollout-long.jsonl");
  const line = (type: string, payload: object) => `${JSON.stringify({ timestamp: "2026-10-01T06:00:00.000Z", type, payload })}\n`;
  const said = (message: string) => line("event_msg", { type: "user_message", message });
  const head = line("session_meta", { id: "long", cwd: "/w", base_instructions: { text: "指示".repeat(60_000) } });
  await Bun.write(path, head + said("第一句"));
  await archiveFile(db, path, "codex");
  await Bun.write(path, head + said("第一句") + said("第二句"));
  await archiveFile(db, path, "codex");
  expect((db.query("select id from turn order by line_no").all() as { id: string }[]).map((row) => row.id)).toEqual(["codex:long:2", "codex:long:3"]);
});

test("codex starts a second file under the same id when an earlier message is edited, and both are kept whole", async () => {
  const { dir, db } = workspace();
  const line = (type: string, payload: object) => `${JSON.stringify({ timestamp: "2026-10-01T06:00:00.000Z", type, payload })}\n`;
  const file = (...messages: string[]) => line("session_meta", { id: "s1", session_id: "s1", cwd: "/w" }) + messages.map((message) => line("event_msg", { type: "user_message", message })).join("");
  const first = join(dir, "rollout-2026-10-01T06-00-00-s1.jsonl");
  const edited = join(dir, "rollout-2026-10-01T07-00-00-s1_r2.jsonl");
  await Bun.write(first, file("匯出改成分批", "一批一百筆"));
  await Bun.write(edited, file("匯出改成分批，失敗不中斷"));
  await archiveFile(db, first, "codex");
  await archiveFile(db, edited, "codex");
  await Bun.write(edited, file("匯出改成分批，失敗不中斷", "先這樣"));
  await archiveFile(db, edited, "codex");
  expect((db.query("select id from turn order by id").all() as { id: string }[]).map((row) => row.id)).toEqual(["codex:s1:2", "codex:s1:3", "codex:s1_r2:2", "codex:s1_r2:3"]);
});

test("codex chunks resume with the session context from the first line", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "rollout-resume.jsonl");
  const meta = JSON.stringify({
    type: "session_meta",
    timestamp: "t0",
    payload: { session_id: "sx", cwd: "/repo", git: { branch: "main", repository_url: "https://github.com/example-org/example-repo" } },
  });
  const user = JSON.stringify({ type: "event_msg", timestamp: "t1", payload: { type: "user_message", message: "第一個問題" } });
  const agent = JSON.stringify({ type: "event_msg", timestamp: "t2", payload: { type: "agent_message", message: "第一個回答" } });

  await Bun.write(path, meta + "\n" + user + "\n");
  expect((await archiveFile(db, path, "codex")).inserted).toBe(1);

  await Bun.write(path, meta + "\n" + user + "\n" + agent + "\n");
  expect((await archiveFile(db, path, "codex")).inserted).toBe(1);

  const rows = db.query("select id, repo_id, branch from turn order by line_no").all() as {
    id: string;
    repo_id: string;
    branch: string;
  }[];
  expect(rows.map((r) => r.id)).toEqual(["codex:sx:2", "codex:sx:3"]);
  expect(rows.every((r) => r.repo_id === "example-org/example-repo" && r.branch === "main")).toBe(true);
  db.close();
});

/** Sweeps these two directories, as the environment names them. */
async function sweepOf(db: ReturnType<typeof openDb>, claude: string, codex: string, options = {}) {
  const { DEV_MEMORY_CLAUDE_ROOT, DEV_MEMORY_CODEX_ROOT } = process.env;
  Object.assign(process.env, { DEV_MEMORY_CLAUDE_ROOT: claude, DEV_MEMORY_CODEX_ROOT: codex });
  try {
    return await sweep(db, options);
  } finally {
    Object.assign(process.env, { DEV_MEMORY_CLAUDE_ROOT, DEV_MEMORY_CODEX_ROOT });
  }
}

test("sweep walks both tools' directories", async () => {
  const { dir, db } = workspace();
  const claudeRoot = join(dir, "claude", "projects", "slug");
  const codexRoot = join(dir, "codex", "sessions", "2026", "09", "18");
  mkdirSync(claudeRoot, { recursive: true });
  mkdirSync(codexRoot, { recursive: true });
  await Bun.write(join(claudeRoot, "a.jsonl"), await Bun.file(join(FIXTURES, "claude-code", "session.jsonl")).text());
  await Bun.write(join(codexRoot, "rollout-x.jsonl"), await Bun.file(join(FIXTURES, "codex", "rollout.jsonl")).text());

  const results = await sweepOf(db, join(dir, "claude", "projects"), join(dir, "codex", "sessions"));
  expect(totals(results)).toEqual({ files: 2, inserted: 5, duplicates: 0 });

  const hosts = (db.query("select distinct host from turn order by host").all() as { host: string }[]).map((r) => r.host);
  expect(hosts).toEqual(["claude-code", "codex"]);
  db.close();
});

test("with only one of the two tools installed, the sweep collects from that one", async () => {
  const { dir, db } = workspace();
  const claudeRoot = join(dir, "claude", "projects");
  mkdirSync(join(claudeRoot, "slug"), { recursive: true });
  await Bun.write(join(claudeRoot, "slug", "a.jsonl"), await Bun.file(join(FIXTURES, "claude-code", "session.jsonl")).text());

  expect(totals(await sweepOf(db, claudeRoot, join(dir, "no-codex"))).files).toBe(1);
  expect(await sweepOf(db, join(dir, "no-claude"), join(dir, "no-codex"))).toEqual({ results: [], skipped: [] });
  db.close();
});

const userLine = (uuid: string, cwd: string | null, text: string) =>
  JSON.stringify({ type: "user", uuid, sessionId: "s1", timestamp: "2026-09-26T01:00:00.000Z", cwd, message: { role: "user", content: text } });

test("a session under an excluded directory is skipped for good", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "session.jsonl");
  await Bun.write(
    path,
    [
      userLine("a", "/work/customer-x/api", "客戶的程式，不該被收"),
      userLine("b", "/work/customer-x-2", "名字相近但不在排除的目錄底下"),
      userLine("c", "/work/other", "一般的專案"),
    ].join("\n") + "\n",
  );

  expect((await archiveFile(db, path, "claude-code", ["/work/customer-x/"])).inserted).toBe(2);
  const texts = (db.query("select text from turn order by line_no").all() as { text: string }[]).map((row) => row.text);
  expect(texts).toEqual(["名字相近但不在排除的目錄底下", "一般的專案"]);

  // Dropping the exclusion later does not bring the skipped line back: it was consumed, not deferred.
  expect((await archiveFile(db, path, "claude-code")).inserted).toBe(0);
  db.close();
});

test("a token in a turn is masked before it is stored and indexed", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "session.jsonl");
  await Bun.write(path, userLine("a", null, "用這個 token：ghp_abcdefghijklmnopqrstuvwxyz123456 重跑一次") + "\n");

  await archiveFile(db, path, "claude-code");

  expect((db.query("select text from turn").get() as { text: string }).text).toBe("用這個 token：[REDACTED:GitHub token] 重跑一次");
  expect(search(db, "ghp_abcdefghijklmnopqrstuvwxyz123456")).toEqual([]);
  expect(search(db, "重跑")).toHaveLength(1);
  db.close();
});

test("conversations are found where the tools were told to keep them", () => {
  const { CLAUDE_CONFIG_DIR, CODEX_HOME, DEV_MEMORY_CLAUDE_ROOT, DEV_MEMORY_CODEX_ROOT } = process.env;
  try {
    delete process.env.DEV_MEMORY_CLAUDE_ROOT;
    delete process.env.DEV_MEMORY_CODEX_ROOT;
    Object.assign(process.env, { CLAUDE_CONFIG_DIR: "/w/claude", CODEX_HOME: "/w/codex" });
    expect([claudeTranscripts(), codexTranscripts()]).toEqual(["/w/claude/projects", "/w/codex/sessions"]);
    Object.assign(process.env, { CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" }); // the same as not set
    expect([claudeTranscripts(), codexTranscripts()]).toEqual([join(homedir(), ".claude/projects"), join(homedir(), ".codex/sessions")]);
  } finally {
    for (const [name, value] of Object.entries({ CLAUDE_CONFIG_DIR, CODEX_HOME, DEV_MEMORY_CLAUDE_ROOT, DEV_MEMORY_CODEX_ROOT })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

const at = (n: number) => `2026-10-01T06:0${n}:00.000Z`;
const says = (n: number, text: string) => `${JSON.stringify({ type: "user", sessionId: "s1", timestamp: at(n), cwd: null, message: { role: "user", content: text } })}\n`;
const stored = (db: ReturnType<typeof openDb>) => (db.query("select text from turn order by session_id, line_no").all() as { text: string }[]).map((row) => row.text);
const indexed = (db: ReturnType<typeof openDb>) => (db.query("select count(*) as n from fts").get() as { n: number }).n;

test("a transcript whose beginning was cut off goes on after what is stored, with nothing lost or kept twice", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "s1.jsonl");
  const skipped = `${JSON.stringify({ type: "mode", sessionId: "s1" })}\n`;
  await Bun.write(path, says(1, "一") + skipped + says(3, "三") + says(4, "四"));
  await archiveFile(db, path, "claude-code");
  await Bun.write(path, says(4, "四") + says(5, "五"));
  await archiveFile(db, path, "claude-code");
  await Bun.write(path, says(4, "四") + says(5, "五") + says(6, "六"));
  await archiveFile(db, path, "claude-code");
  expect(stored(db)).toEqual(["一", "三", "四", "五", "六"]);
  expect(indexed(db)).toBe(5);
});

test("two transcripts under one session id are both kept, and reading them again from the start adds nothing", async () => {
  const { dir, db } = workspace();
  const [first, second] = [join(dir, "a.jsonl"), join(dir, "b.jsonl")];
  await Bun.write(first, says(1, "一") + says(2, "二"));
  await Bun.write(second, says(3, "三") + says(4, "四"));
  await archiveFile(db, first, "claude-code");
  await archiveFile(db, second, "claude-code");
  expect(stored(db)).toEqual(["一", "二", "三", "四"]);

  db.run("delete from read_position");
  expect((await archiveFile(db, first, "claude-code")).duplicates).toBe(2);
  expect((await archiveFile(db, second, "claude-code")).duplicates).toBe(2);
  expect(indexed(db)).toBe(4);
});

test("a transcript written over with something longer is read from the start", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "s1.jsonl");
  await Bun.write(path, says(1, "一"));
  await archiveFile(db, path, "claude-code");
  await Bun.write(path, says(2, "這一句比原來的那一句長得多") + says(3, "三"));
  await archiveFile(db, path, "claude-code");
  expect(stored(db)).toEqual(["一", "這一句比原來的那一句長得多", "三"]);
});

test("a character written only in half does not cost the message after it", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "s1.jsonl");
  const cut = Buffer.concat([Buffer.from(says(1, "一")), Buffer.from("二").subarray(0, 1), Buffer.from("\n")]);
  await Bun.write(path, cut);
  await archiveFile(db, path, "claude-code");
  await Bun.write(path, Buffer.concat([cut, Buffer.from(says(3, "三"))]));
  await archiveFile(db, path, "claude-code");
  expect(stored(db)).toEqual(["一", "三"]);
});

test("a codex answer read in two parts keeps the directory the conversation had moved to", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "rollout-x.jsonl");
  const line = (n: number, type: string, payload: object) => `${JSON.stringify({ timestamp: at(n), type, payload })}\n`;
  const agent = (n: number, message: string) => line(n, "event_msg", { type: "agent_message", message });
  const start = line(0, "session_meta", { id: "x", cwd: "/w/open" }) + line(1, "turn_context", { cwd: "/w/open" }) + agent(2, "公開的");
  const moved = start + line(3, "turn_context", { cwd: "/w/customer-x" }) + agent(4, "客戶的前半");
  await Bun.write(path, moved);
  await archiveFile(db, path, "codex", ["/w/customer-x"]);
  await Bun.write(path, moved + agent(5, "客戶的後半"));
  await archiveFile(db, path, "codex", ["/w/customer-x"]);
  expect(stored(db)).toEqual(["公開的"]);
});

/** Codex files as its older format has them: a fork repeats the history, headers included, each line stamped with the time of the fork. */
async function codexForks(dir: string) {
  const day = join(dir, "sessions", "2026", "10", "01");
  const none = join(dir, "no-claude");
  const file = (id: string) => join(day, `rollout-2026-10-01T06-00-00-${id}.jsonl`);
  const line = (ts: string, type: string, payload: object) => `${JSON.stringify({ timestamp: ts, type, payload })}\n`;
  const header = (ts: string, id: string, from?: string) => line(ts, "session_meta", { id, cwd: "/w", ...(from && { forked_from_id: from, history_mode: "legacy" }) });
  const said = (ts: string, message: string, type = "user_message") => line(ts, "event_msg", { type, message });

  const first = header(at(0), "a") + said(at(1), "門禁碼是一二三四") + said(at(2), "記住了", "agent_message");
  const copies = (ts: string) => header(ts, "a") + said(ts, "門禁碼是一二三四") + said(ts, "記住了", "agent_message");
  mkdirSync(day, { recursive: true });
  await Bun.write(file("a"), first);
  return {
    sweep: (db: ReturnType<typeof openDb>, options = {}) => sweepOf(db, none, join(dir, "sessions"), options),
    fork: () => Bun.write(file("b"), header(at(5), "b", "a") + copies(at(5)) + said(at(6), "分岔後的第一句")),
    forkOfFork: () => Bun.write(file("c"), header(at(7), "c", "b") + header(at(7), "b", "a") + copies(at(7)) + said(at(7), "分岔後的第一句") + said(at(8), "再分岔")),
  };
}

test("what a codex fork copied keeps the time it was said, so it goes with the original and is not collected again", async () => {
  const { dir, db } = workspace();
  const codex = await codexForks(dir);
  await codex.fork();
  await codex.sweep(db);
  expect(db.query("select id, ts from turn order by id").all()).toEqual([
    { id: "codex:a:2", ts: at(1) }, { id: "codex:a:3", ts: at(2) },
    { id: "codex:b:3", ts: at(1) }, { id: "codex:b:4", ts: at(2) }, { id: "codex:b:5", ts: at(6) },
  ]);

  expect(selectTurns(db, { session: "codex:a" }).from.filter((part) => part.copies > 0)).toMatchObject([{ session: "codex:b", copies: 2 }]);
  forgetTurns(db, { session: "codex:a" });
  await codex.forkOfFork();
  await codex.sweep(db);
  await codex.sweep(db, { again: true });
  expect(stored(db)).toEqual(["分岔後的第一句", "分岔後的第一句", "再分岔"]); // the last two are the fork of the fork
});

test("copies that an older version stored with the time of the fork get the time they were said, and none is stored twice", async () => {
  const { dir, db } = workspace();
  const codex = await codexForks(dir);
  await codex.fork();
  await codex.sweep(db);
  db.run("update turn set ts = ? where id in ('codex:b:3', 'codex:b:4')", [at(5)]);

  await codex.sweep(db, { again: true });
  expect((db.query("select ts from turn where session_id = 'b' order by line_no").all() as { ts: string }[]).map((row) => row.ts)).toEqual([at(1), at(2), at(6)]);
  expect(indexed(db)).toBe(5);
});

test("an edited codex conversation that an older version stored under the first one's id is not stored twice", async () => {
  const { dir, db } = workspace();
  const day = join(dir, "sessions", "2026", "10", "01");
  mkdirSync(day, { recursive: true });
  const path = join(day, "rollout-2026-10-01T06-00-00-a_e.jsonl");
  const line = (n: number, type: string, payload: object) => `${JSON.stringify({ timestamp: at(n), type, payload })}\n`;
  await Bun.write(path, line(0, "session_meta", { id: "a", cwd: "/w" }) + line(1, "event_msg", { type: "user_message", message: "改寫後的" }) + line(2, "event_msg", { type: "agent_message", message: "漏掉的" }));
  db.run("insert into turn (id, host, session_id, line_no, ts, role, text) values ('codex:a:2', 'codex', 'a', 2, ?, 'user', '改寫後的')", [at(1)]);

  await sweepOf(db, join(dir, "no-claude"), join(dir, "sessions"));
  expect(stored(db).sort()).toEqual(["改寫後的", "漏掉的"].sort());
});

test("a message that codex wrote in two lines is not stored again when the other one is read", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "rollout-x.jsonl");
  const said = (ts: string, type: string, text: string) => `${JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "item_completed", item: { type, content: [{ text }] } } })}\n`;
  await Bun.write(path, `${JSON.stringify({ type: "session_meta", payload: { id: "x", cwd: "/w", history_mode: "paginated" } })}\n`
    + said("2026-10-01T06:00:00.100Z", "UserMessage", "一") + said("2026-10-01T06:00:09.000Z", "AgentMessage", "二") + said("2026-10-01T06:05:00.000Z", "UserMessage", "一"));
  // 0.12 took the response_item line, a moment before or after
  const insert = db.prepare("insert into turn (id, host, session_id, line_no, ts, role, text) values (?, 'codex', 'x', ?, ?, ?, ?)");
  insert.run("codex:x:11", 11, "2026-10-01T06:00:00.103Z", "user", "一");
  insert.run("codex:x:12", 12, "2026-10-01T06:00:08.760Z", "agent", "二");

  expect(await archiveFile(db, path, "codex")).toMatchObject({ inserted: 1, duplicates: 2 }); // the third says it again minutes later
  expect(forgetTurns(db, { turn: "codex:x:11" })).toBe(1);
  db.run("delete from read_position");
  expect(await archiveFile(db, path, "codex")).toMatchObject({ inserted: 0, duplicates: 2 });
});

test("what is forgotten before the other line of it is read stays out too", async () => {
  const { dir, db } = workspace();
  const path = join(dir, "rollout-x.jsonl");
  db.run("insert into forgotten (host, session_id, role, ts) values ('codex', 'x', 'user', '2026-10-01T06:00:00.103Z')");
  await Bun.write(path, `${JSON.stringify({ type: "session_meta", payload: { id: "x" } })}\n${JSON.stringify({ timestamp: "2026-10-01T06:00:00.100Z", type: "event_msg", payload: { type: "user_message", message: "門禁碼" } })}\n`);
  expect((await archiveFile(db, path, "codex")).inserted).toBe(0);
});

test("two files with one session id are not shuffled together", async () => {
  const { dir, db } = workspace();
  const skipped = `${JSON.stringify({ type: "mode", sessionId: "s1" })}\n`;
  const [first, second] = [join(dir, "a.jsonl"), join(dir, "b.jsonl")];
  await Bun.write(first, says(1, "一") + skipped + says(2, "二") + skipped + says(3, "三"));
  await Bun.write(second, says(4, "四") + says(5, "五") + says(6, "六") + says(6, "六"));
  await archiveFile(db, first, "claude-code");
  await archiveFile(db, second, "claude-code");
  expect(stored(db)).toEqual(["一", "二", "三", "四", "五", "六"]);
});

test("a transcript that cannot be read does not stop the others", async () => {
  const { dir, db } = workspace();
  const project = join(dir, "projects", "p");
  mkdirSync(project, { recursive: true });
  const locked = join(project, "a.jsonl");
  await Bun.write(locked, says(2, "二"));
  chmodSync(locked, 0o000);
  symlinkSync(join(dir, "gone"), join(project, "b.jsonl"));
  await Bun.write(join(project, "c.jsonl"), says(1, "一"));
  const { skipped } = await sweepOf(db, join(dir, "projects"), join(dir, "none"));
  expect(stored(db)).toEqual(["一"]);
  expect(skipped.map(({ path }) => path)).toEqual([locked]); // the link has nothing to lose

  chmodSync(locked, 0o600);
  await sweepOf(db, join(dir, "projects"), join(dir, "none"));
  expect(stored(db).sort()).toEqual(["一", "二"]);
});

test("an exclusion written through a link holds after the directory itself is gone", async () => {
  const { dir, db } = workspace();
  const real = realpathSync(dir);
  mkdirSync(join(real, "real"));
  symlinkSync(join(real, "real"), join(real, "link"));
  expect(isExcluded(join(real, "real", "customer", "api"), [join(real, "link", "customer")])).toBe(true);
  expect(isExcluded(join(real, "real", "other"), [join(real, "link", "customer")])).toBe(false);
  db.close();
});

test("forgetting one conversation keeps nothing out of another that was going on in the same second", async () => {
  const { dir, db } = workspace();
  const claude = (session: string, ts: string, text: string) => `${JSON.stringify({ type: "user", sessionId: session, timestamp: ts, cwd: "/w", message: { role: "user", content: text } })}\n`;
  const codex = (session: string, ts: string, text: string) => `${JSON.stringify({ type: "session_meta", payload: { id: session, cwd: "/w" } })}\n${JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "user_message", message: text } })}\n`;
  for (const [host, line] of [["claude-code", claude], ["codex", codex]] as const) {
    const [gone, kept] = [join(dir, `${host}-gone.jsonl`), join(dir, `${host}-kept.jsonl`)];
    await Bun.write(gone, line("gone", "2026-10-01T06:00:00.500Z", "不要的"));
    await Bun.write(kept, line("kept", "2026-10-01T06:00:00.900Z", "要留的"));
    await archiveFile(db, gone, host);
    expect(forgetTurns(db, { session: `${host}:gone` })).toBe(1);
    expect((await archiveFile(db, kept, host)).inserted).toBe(1);
  }
});

test("a second file with one session id is not shuffled in when it is read bit by bit either", async () => {
  const { dir, db } = workspace();
  const skipped = `${JSON.stringify({ type: "mode", sessionId: "s1" })}\n`;
  const [first, second] = [join(dir, "a.jsonl"), join(dir, "b.jsonl")];
  await Bun.write(first, skipped + says(1, "一") + skipped + skipped + says(2, "二") + skipped + says(3, "三"));
  await archiveFile(db, first, "claude-code");
  let written = skipped + skipped;
  for (const [minute, text] of [[4, "四"], [5, "五"], [6, "六"]] as const) {
    await Bun.write(second, (written += says(minute, text) + skipped));
    await archiveFile(db, second, "claude-code");
  }
  expect(stored(db)).toEqual(["一", "二", "三", "四", "五", "六"]);
});

test("two sessions in one file each keep their own order", async () => {
  const { dir, db } = workspace();
  const says2 = (session: string, minute: number, text: string) => says(minute, text).replace('"s1"', `"${session}"`);
  await Bun.write(join(dir, "a.jsonl"), says2("s1", 1, "一") + says2("s2", 1, "甲") + says2("s2", 2, "乙"));
  await Bun.write(join(dir, "b.jsonl"), says2("s1", 3, "二") + says2("s2", 3, "丙") + says2("s2", 4, "丁"));
  await archiveFile(db, join(dir, "a.jsonl"), "claude-code");
  await archiveFile(db, join(dir, "b.jsonl"), "claude-code");
  const of = (session: string) => (db.query("select text from turn where session_id = ? order by line_no").all(session) as { text: string }[]).map((row) => row.text);
  expect([of("s1"), of("s2")]).toEqual([["一", "二"], ["甲", "乙", "丙", "丁"]]);
});

test("what 0.12 stored and was forgotten before it was read again does not come back in a fork", async () => {
  const { dir, db } = workspace();
  const day = join(dir, "sessions", "2026", "10", "01");
  const said = (ts: string, message: string) => JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "user_message", message } });
  const meta = (id: string, more = {}) => JSON.stringify({ type: "session_meta", payload: { id, cwd: "/w", ...more } });
  await Bun.write(join(day, "rollout-1-aaa.jsonl"), `${[meta("aaa"), said("2026-10-01T06:00:00.100Z", "門禁碼")].join("\n")}\n`);
  const fork = join(day, "rollout-2-bbb.jsonl");
  await Bun.write(fork, `${[meta("bbb", { forked_from_id: "aaa", history_mode: "legacy" }), meta("aaa"), said("2026-10-01T09:00:00.000Z", "門禁碼"), said("2026-10-01T09:01:00.000Z", "新的")].join("\n")}\n`);
  db.run("insert into turn (id, host, session_id, line_no, ts, role, text) values ('codex:aaa:9', 'codex', 'aaa', 9, '2026-10-01T06:00:00.103Z', 'user', '門禁碼')");
  forgetTurns(db, { session: "codex:aaa" });
  await archiveFile(db, fork, "codex");
  expect(stored(db)).toEqual(["新的"]);
});

test("a database that cannot be written stops the sweep instead of passing over every transcript", async () => {
  const { dir, db } = workspace();
  await Bun.write(join(dir, "projects", "p", "a.jsonl"), says(1, "一"));
  db.run("pragma query_only = on"); // the same error as a file without write permission
  expect(sweepOf(db, join(dir, "projects"), join(dir, "none"))).rejects.toThrow("寫不進去");
});

test("a conversation started through a link into an excluded directory is left out as well", () => {
  const { dir, db } = workspace();
  const real = realpathSync(dir);
  mkdirSync(join(real, "customer", "api"), { recursive: true });
  symlinkSync(join(real, "customer"), join(real, "shortcut"));
  expect(isExcluded(join(real, "shortcut", "api"), [join(real, "customer")])).toBe(true);
  expect(isExcluded(join(real, "other"), [join(real, "customer")])).toBe(false);
  expect(isExcluded("", [process.cwd()])).toBe(false);
  db.close();
});

test("with nothing excluded by the user, no directory is looked up on disk: for one in ~/Documents macOS asks, and waits for the answer", () => {
  const looks = [spyOn(fs, "existsSync"), spyOn(fs, "realpathSync")];
  try {
    expect(isExcluded("/nowhere/Documents/chat", [])).toBe(false);
    expect(looks.flatMap((look) => look.mock.calls.map(([path]) => String(path))).filter((path) => path.startsWith("/nowhere"))).toEqual([]);
  } finally {
    for (const look of looks) look.mockRestore();
  }
});

test("a directory that may not be opened goes by its name", () => {
  const { dir } = workspace();
  const closed = join(realpathSync(dir), "closed");
  mkdirSync(closed);
  chmodSync(closed, 0o000);
  try {
    expect(isExcluded(closed, [join(dir, "other")])).toBe(false);
    expect(isExcluded(closed, [dir])).toBe(true);
  } finally {
    chmodSync(closed, 0o700);
  }
});
