import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/core/db";
import { addRecord, contentHash, findByContentHash, ulid } from "../src/core/record";
import { unmasked } from "../src/core/forget";
import { readEntry, search } from "../src/core/search";

const dirs: string[] = [];
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-record-"));
  dirs.push(dir);
  return openDb(join(dir, "memory.db"));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const INPUT = {
  type: "decision",
  title: "匯出報表改成單筆失敗不中斷",
  body: "原因：整批 rollback 會讓已完成的匯出重跑\n決定：失敗的列寫進 failedRows\n放棄：維持整批 rollback",
  product: "billing",
};

test("ulid is 26 chars and sorts by time", () => {
  const early = ulid(1_700_000_000_000);
  const late = ulid(1_800_000_000_000);
  expect(early).toHaveLength(26);
  expect(early < late).toBe(true);
  expect(ulid()).not.toBe(ulid());
});

test("addRecord stores the row and indexes title and body", () => {
  const db = freshDb();
  const record = addRecord(db, INPUT, { cwd: "/", now: new Date("2026-09-18T03:00:00.000Z") });

  expect(record).toMatchObject({ product: "billing", createdAt: "2026-09-18T03:00:00.000Z" });
  expect(record.contentHash).toStartWith("sha256:");

  const row = db.query("select repos, author from record where id = ?").get(record.id) as {
    repos: string;
    author: string;
  };
  expect(JSON.parse(row.repos)).toEqual([]); // "/" is not a git repo
  expect(row.author.length).toBeGreaterThan(0);

  expect(search(db, "failedRows").map((h) => h.ref)).toEqual([record.id]);
  expect(search(db, "整批 rollback")[0].kind).toBe("record");
  db.close();
});

test("the same title and body hashes the same, so saving twice is detectable", () => {
  const db = freshDb();
  const record = addRecord(db, INPUT, { cwd: "/" });

  expect(contentHash(INPUT)).toBe(record.contentHash);
  expect(findByContentHash(db, record.contentHash)).toBe(record.id);
  expect(findByContentHash(db, contentHash({ ...INPUT, title: "別的標題" }))).toBeNull();
  db.close();
});

test("a card that only talks about passwords and tokens is stored as it was written", () => {
  const db = freshDb();
  for (const words of ["登入密碼改成 SHA-256", "登入之後的 token 是 uuid-v4", "密碼是 SHA256", "測試機的密碼 qa1234"]) {
    const { id } = addRecord(db, { type: "note", title: words, body: `原因：${words}` }, { cwd: "/" });
    expect(db.query("select title, body from record where id = ?").get(id)).toEqual({ title: words, body: `原因：${words}` });
  }
  expect(unmasked(db)).toEqual([]);
  db.close();
});

test("a secret in a card is masked before it is stored, and saving it again is still noticed", () => {
  const db = freshDb();
  const input = { ...INPUT, body: "原因：DB_PASSWORD=Hunter2024abc 寫死在設定檔\n決定：改讀環境變數", files: [{ repo: "acme/billing", path: "config?password=Hunter2024abc" }] };
  const record = addRecord(db, input, { cwd: "/" });

  expect(JSON.stringify(db.query("select * from record").all())).not.toContain("Hunter2024abc");
  expect(readEntry(db, "record", record.id)).toContain("決定：改讀環境變數");
  expect(unmasked(db)).toEqual([]);
  expect(findByContentHash(db, contentHash(input))).toBe(record.id);
  db.close();
});

test("a card shows, and is found by, the tables, files and commits it names", () => {
  const db = freshDb();
  const { id, author } = addRecord(db, { ...INPUT, entities: [{ kind: "table", name: "export_job", access: "write" }], files: [{ repo: "acme/billing", path: "src/Export.java" }, "docs/export.md"], commits: ["a1b2c3d"] }, { cwd: "/" });
  const text = readEntry(db, "record", id)!;
  expect(text).toContain(`by ${author}`);
  for (const words of ["export_job", "Export.java", "a1b2c3d"]) expect(search(db, words).map((hit) => hit.ref)).toEqual([id]);
  expect(search(db, "table write")).toEqual([]); // every card with a table has these
  expect(text).toEndWith("提到：table export_job write\n檔案：acme/billing src/Export.java、docs/export.md\ncommit：a1b2c3d");
  expect(readEntry(db, "record", addRecord(db, { ...INPUT, title: "沒有檔案" }, { cwd: "/" }).id)).toEndWith("放棄：維持整批 rollback");
  db.close();
});

test("the CLI reads a record from stdin and refuses to save it twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-record-cli-"));
  dirs.push(dir);
  const cli = join(import.meta.dir, "..", "src", "cli.ts");

  const run = async () => {
    const proc = Bun.spawn(["bun", cli, "record"], {
      stdin: new TextEncoder().encode(JSON.stringify(INPUT)),
      stdout: "pipe",
      env: { ...process.env, DEV_MEMORY_HOME: dir },
    });
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { stdout, code };
  };

  const first = await run();
  expect(first.code).toBe(0);
  expect(first.stdout).toContain("存好了：");
  expect(first.stdout).toContain("匯出報表改成單筆失敗不中斷");

  const second = await run();
  expect(second.stdout).toStartWith("已經存過了：");
});

test("the CLI rejects an incomplete record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-record-bad-"));
  dirs.push(dir);
  const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "record"], {
    stdin: new TextEncoder().encode('{"title":"只有標題"}'),
    stderr: "pipe",
    env: { ...process.env, DEV_MEMORY_HOME: dir },
  });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(2);
  expect(stderr).toContain("record needs at least");
});
