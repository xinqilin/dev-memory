import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION, openDb } from "../src/core/db";
import { addRecord } from "../src/core/record";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const homes: string[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "dev-memory-cli-"));
  homes.push(home);
  return join(home, ".dev-memory"); // must be created by the command
}
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const dm = (home: string, ...args: string[]) => dmIn(process.cwd(), home, ...args);

async function dmIn(cwd: string, home: string, ...args: string[]) {
  const empty = join(home, "..", "no-transcripts");
  mkdirSync(empty, { recursive: true });
  const proc = Bun.spawn(["bun", CLI, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, DEV_MEMORY_HOME: home, DEV_MEMORY_CLAUDE_ROOT: empty, DEV_MEMORY_CODEX_ROOT: empty },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

test("setup creates the home directory, config and database, and keeps an edited config", async () => {
  const home = tempHome();
  const { stdout } = await dm(home, "setup");
  expect(existsSync(join(home, "config.toml"))).toBe(true);
  expect(existsSync(join(home, "memory.db"))).toBe(true);
  expect(stdout).toContain(`schema v${SCHEMA_VERSION}`);

  const edited = '[capture]\nexclude = ["/work/customer"]\n';
  await Bun.write(join(home, "config.toml"), edited);
  await dm(home, "setup");
  expect(await Bun.file(join(home, "config.toml")).text()).toBe(edited);
});

test("help lists every command, and each one explains itself without running", async () => {
  const home = tempHome();
  const all = await dm(home, "help");
  expect(all.code).toBe(0);
  expect((await dm(home)).stdout).toBe(all.stdout);
  const names = [...all.stdout.matchAll(/^ {2}([a-z-]+)/gm)].map((match) => match[1]);
  expect(names.length).toBeGreaterThan(12);

  const helps = await Promise.all(names.map((name) => dm(home, name, "--help")));
  for (const [index, { stdout, code }] of helps.entries()) {
    expect(code).toBe(0);
    expect(stdout).toStartWith(`Usage: dm ${names[index]}`);
  }
  expect(existsSync(home)).toBe(false); // nothing ran
}, 30_000);

test("a mistake is explained in a line, not answered with a stack trace or with nothing", async () => {
  const home = tempHome();
  const mistakes: [string[], string][] = [
    [["nope"], "Unknown command: nope"],
    [["constructor"], "Unknown command: constructor"],
    [["forget", "--sesion", "s1"], "--sesion"],
    [["search", "rollback", "--kind", "card"], "--kind takes topic, record, summary, turn"],
    [["search", "rollback", "--limit", "many"], "--limit takes a whole number above 0"],
    [["get", "card", "01J"], "get takes topic, record, summary, turn"],
    [["search"], "search needs something to look for"],
    [["forget"], "--record for a card"],
  ];
  const results = await Promise.all(mistakes.map(([args]) => dm(home, ...args)));
  for (const [index, { stderr, code }] of results.entries()) {
    expect(code).toBe(2);
    expect(stderr).toContain(mistakes[index][1]);
    expect(stderr).toContain("Usage: dm");
    expect(stderr).not.toContain("cli.ts");
  }
}, 30_000);

test("a card in the wrong shape is refused, since it could not be listed or read again", async () => {
  const home = tempHome();
  const card = { type: "note", title: "發票分欄存", body: "原因…" };
  const wrong: [object, string][] = [
    [{ ...card, body: undefined }, "record needs at least"],
    [{ ...card, body: ["原因"] }, "body has to be text"],
    [{ ...card, files: "src/a.ts" }, "files has to be a list like"],
    [{ ...card, repos: "acme/billing" }, "repos has to be a list like"],
    [{ ...card, repos: [{ name: "acme/billing" }] }, 'repos has to be a list like ["acme/billing"]'],
    [{ ...card, entities: ["export_job"] }, 'entities has to be a list like [{"kind":"table"'], // dm entities would leave it out
    [{ ...card, entities: [null] }, "entities has to be a list like"],
  ];
  for (const [json, message] of wrong) {
    const proc = Bun.spawn(["bun", CLI, "record"], { stdin: new Blob([JSON.stringify(json)]), stderr: "pipe", env: { ...process.env, DEV_MEMORY_HOME: home } });
    expect(await new Response(proc.stderr).text()).toContain(message);
    expect(await proc.exited).toBe(2);
  }
  expect(existsSync(home)).toBe(false); // nothing was stored
}, 30_000);

test("asked for one conversation, summarize does not offer to rewrite something else", async () => {
  const home = tempHome();
  const db = openDb(join(home, "memory.db"));
  db.run("insert into topic (id, title, ts) values ('T', '維護', '2026-09-01T00:00:00.000Z')");
  db.run("insert into summary (id, host, session_id, day, title, body, topic_id, first_line, last_line, ts, model) values ('s', 'claude-code', 's', '2026-09-01', '甲', '', 'T', 1, 1, '2026-09-01T00:00:00.000Z', 'm')");
  db.run("insert into turn (id, host, session_id, line_no, role, text, ts) values ('claude-code:s:1', 'claude-code', 's', 1, 'user', '甲', '2026-09-01T00:00:00.000Z')");
  db.close();
  expect((await dm(home, "summarize", "--since", "2026-10-01")).stdout).toContain("會重寫 1 個主題");
  const { stdout } = await dm(home, "summarize", "--session", "nosuch");
  expect(stdout).toContain("找不到 nosuch");
  expect(stdout).not.toContain("--yes");
});

async function save(home: string, card: object) {
  const env = { ...process.env, DEV_MEMORY_HOME: home };
  const proc = Bun.spawn(["bun", CLI, "record"], { stdin: new TextEncoder().encode(JSON.stringify(card)), stdout: "pipe", stderr: "pipe", env });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  return { stderr, code };
}

test("a card finds its repo however it is typed, and cannot replace a card that is not there", async () => {
  const home = tempHome();
  const card = { type: "decision", title: "發票分批", body: "一批一百筆", repos: ["Acme/Billing"] };
  expect((await save(home, card)).code).toBe(0);
  expect((await dm(home, "records", "--repo", "acme/Billing")).stdout).toContain("發票分批");
  expect((await dm(home, "records", "--type", "decision")).stdout).toContain("發票分批");
  expect((await dm(home, "records", "--type", "decisions")).stdout).toContain("沒有符合的卡片。現有的類型：decision。");

  const wrong = await save(home, { ...card, title: "發票不分批", supersedes: "01JNOTACARD" });
  expect(wrong.code).toBe(2);
  expect(wrong.stderr).toContain("01JNOTACARD");
  const help = (await dm(home, "record", "--help")).stdout;
  for (const field of ["title", "body", "supersedes", "entities"]) expect(help).toContain(field);
});

test("nothing found within some days says so, since the words may be right and the days wrong", async () => {
  const home = tempHome();
  expect((await dm(home, "search", "發票", "--since", "2026-09-01")).stdout).toContain("拿掉 --since");
  expect((await dm(home, "search", "發票", "--kind", "topic", "--until", "2026-09-01")).stdout).toContain("拿掉 --kind、--until");
});

test("sweep --again reads every transcript from the start: what was missed comes in, what was forgotten does not", async () => {
  const home = tempHome();
  const root = join(home, "..", "claude");
  const line = (n: number) =>
    `${JSON.stringify({ type: "user", sessionId: "s1", timestamp: `2026-10-01T06:0${n}:00.000Z`, cwd: null, message: { role: "user", content: `第 ${n} 句` } })}\n`;
  await Bun.write(join(root, "slug", "s1.jsonl"), line(1) + line(2) + line(3));
  const run = async (...args: string[]) => {
    const env = { ...process.env, DEV_MEMORY_HOME: home, DEV_MEMORY_CLAUDE_ROOT: root, DEV_MEMORY_CODEX_ROOT: join(home, "..", "none") };
    return new Response(Bun.spawn(["bun", CLI, ...args], { stdout: "pipe", stderr: "pipe", env }).stdout).text();
  };
  await run("sweep");
  await run("forget", "--turn", "claude-code:s1:2", "--yes");
  const db = openDb(join(home, "memory.db"));
  db.run("delete from turn where line_no = 3"); // as if the version that read it had not known this kind of line
  db.close();
  expect(await run("sweep")).toContain("收進 0 則新訊息");
  expect(await run("sweep", "--again")).toContain("收進 1 則新訊息");
  expect(await run("session", "s1")).not.toContain("第 2 句");
});

test("--cwd takes a directory as it is typed", async () => {
  const home = tempHome();
  const db = openDb(join(home, "memory.db"));
  const sql = "insert into turn (id, host, session_id, line_no, ts, role, text, cwd) values ('codex:s1:1', 'codex', 's1', 1, '2026-10-01T06:00:00.000Z', 'user', '這裡說的', ?)";
  db.run(sql, [process.cwd()]);
  db.close();
  expect((await dm(home, "forget", "--cwd", ".")).stdout).toContain("會刪掉 1 則訊息");
});

test("--here where there is no repo name says so, and does not list every repo's entries", async () => {
  const home = tempHome();
  const db = openDb(join(home, "memory.db"));
  addRecord(db, { type: "note", title: "別的 repo 的卡片", body: "內容", repos: ["acme/billing"], entities: [{ kind: "table", name: "export_job" }] }, { cwd: "/" });
  db.close();

  for (const command of ["records", "topics"]) {
    const { stdout, stderr, code } = await dmIn(join(home, ".."), home, command, "--here");
    expect(stdout).toBe("");
    expect(stderr).toContain("origin");
    expect(stderr).toContain("--repo");
    expect(code).toBe(1);
  }
  expect((await dm(home, "records", "--repo", "acme/billing")).stdout).toContain("別的 repo 的卡片");
  expect((await dm(home, "entities", "--product", "nope")).stdout).toContain("product 是 nope 的卡片裡還沒有提到");
});

test("a list that was cut off says so, and one that was not does not", async () => {
  const home = tempHome();
  await dm(home, "sweep");
  const db = openDb(join(home, "memory.db"));
  for (let i = 0; i < 3; i++) addRecord(db, { type: "note", title: `退款重試 ${i}`, body: "內容", repos: [] }, { cwd: "/" });
  db.close();
  expect((await dm(home, "search", "退款重試", "--limit", "2")).stdout).toContain("--limit");
  expect((await dm(home, "search", "退款重試", "--limit", "3")).stdout).not.toContain("--limit");
});

test("what would be deleted is listed by conversation, and a card is not mixed with messages", async () => {
  const home = tempHome();
  const say = (session: string, day: string, text: string) => `${JSON.stringify({ type: "user", sessionId: session, timestamp: `${day}T04:00:00.000Z`, cwd: "/w", message: { role: "user", content: text } })}\n`;
  const transcripts = join(home, "..", "no-transcripts", "p");
  await Bun.write(join(transcripts, "a.jsonl"), say("a", "2026-10-01", "門禁碼") + say("a", "2026-10-01", "二"));
  await Bun.write(join(transcripts, "b.jsonl"), say("b", "2026-10-02", "三"));
  await dm(home, "sweep");
  const { stdout } = await dm(home, "forget", "--cwd", "/w");
  expect(stdout).toContain("會刪掉 3 則訊息");
  expect(stdout).toMatch(/claude-code:a .*2026-10-01.* 2 則/);
  expect(stdout).toMatch(/claude-code:b .*2026-10-02.* 1 則/);
  expect(stdout).not.toContain("門禁碼");
  expect((await dm(home, "forget", "--record", "X", "--session", "a", "--yes")).code).toBe(2);
});

test("a case file that is not there is a mistake in what was typed", async () => {
  const { code, stderr } = await dm(tempHome(), "eval", "nofile.yaml");
  expect(code).toBe(2);
  expect(stderr).toContain("nofile.yaml");
});

test("what is printed cannot drive the terminal", async () => {
  const home = tempHome();
  await dm(home, "sweep");
  const db = openDb(join(home, "memory.db"));
  const { id } = addRecord(db, { type: "note", title: "退款", body: "一\u001b]0;pwned\u0007二\r三\n四\t五", repos: [] }, { cwd: "/" });
  db.close();
  const { stdout } = await dm(home, "get", "record", id);
  expect(stdout).toContain("一]0;pwned二三\n四\t五");
});

test("without --yes a card stays", async () => {
  const home = tempHome();
  await dm(home, "sweep");
  const db = openDb(join(home, "memory.db"));
  const { id } = addRecord(db, { type: "note", title: "退款", body: "內容", repos: [] }, { cwd: "/" });
  expect((await dm(home, "forget", "--record", id)).stdout).toContain("--yes");
  expect(db.query("select id from record").all()).toEqual([{ id }]);
  await dm(home, "forget", "--record", id, "--yes");
  expect(db.query("select id from record").all()).toEqual([]);
  db.close();
});

test("dm says what to do when the plugin it points at is gone", async () => {
  const home = tempHome();
  await dm(home, "setup");
  const script = join(home, "bin", "dm");
  await Bun.write(script, (await Bun.file(script).text()).replace(join(import.meta.dir, ".."), join(home, "gone")));
  const run = Bun.spawnSync(["sh", script, "topics"]);
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("/hooks");
  expect(run.stderr.toString()).not.toContain("No such file");
});

test("a database that cannot be written is explained too, not answered with a stack trace", async () => {
  const home = tempHome();
  mkdirSync(home, { recursive: true });
  const db = openDb(join(home, "memory.db"));
  const { id } = addRecord(db, { type: "note", title: "留著", body: "不能寫就刪不掉" });
  db.close();
  chmodSync(join(home, "memory.db"), 0o444);
  const { stderr, code } = await dm(home, "forget", "--record", id, "--yes");
  expect(code).toBe(1);
  expect(stderr).toContain("寫不進去");
  expect(stderr).not.toContain("SQLiteError");
});
