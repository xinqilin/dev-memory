import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeTurns } from "../src/core/archive";
import { openDb } from "../src/core/db";
import { reindex } from "../src/core/fts";
import { addRecord } from "../src/core/record";
import { hitMeta, readEntry, readSession, search } from "../src/core/search";
import { buildSearchQuery, tokenizeForIndex } from "../src/core/tokenize";
import type { Turn } from "../src/adapters/types";

const dirs: string[] = [];
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-search-"));
  dirs.push(dir);
  return openDb(join(dir, "memory.db"));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function turn(n: number, text: string, repoId: string | null = "example-org/example-repo"): Turn {
  return {
    id: `claude-code:s1:${n}`,
    host: "claude-code",
    sessionId: "s1",
    lineNo: n,
    ts: "2026-09-18T01:00:00.000Z",
    role: n % 2 === 0 ? "agent" : "user",
    text,
    cwd: "/repo",
    repoId,
    branch: "main",
  };
}

test("finds Chinese and identifiers in archived turns", () => {
  const db = freshDb();
  storeTurns(db, [
    turn(1, "匯出報表失敗時不要整批中斷"),
    turn(2, "決定：單筆失敗寫進 failedRows，整批照跑"),
    turn(3, "順便把 retry 次數設成 3"),
  ]);

  // Loose matching also returns the turn that only shares "整批", but the exact phrase ranks first.
  expect(search(db, "整批中斷")[0].ref).toBe("claude-code:s1:1");
  expect(search(db, "failedRows").map((h) => h.ref)).toEqual(["claude-code:s1:2"]);
  expect(search(db, "沒有這種東西")).toEqual([]);
  db.close();
});

test("a card outranks a raw turn", () => {
  const db = freshDb();
  const body = "匯出報表的 retry 策略";
  storeTurns(db, [turn(1, body)]);
  db.run("insert into record (id, author, type, title, body, content_hash, created_at) values (?,?,?,?,?,?,?)", [
    "rec1",
    "demo.user",
    "decision",
    "匯出報表的 retry 策略",
    body,
    "sha256:x",
    "2026-09-18",
  ]);
  db.run("insert into fts (body, kind, ref) values (?, 'record', 'rec1')", [tokenizeForIndex(body)]);

  expect(search(db, "retry 策略").map((h) => h.kind)).toEqual(["record", "turn"]);
  db.close();
});

test("hits from the current repo come first without hiding the rest", () => {
  const db = freshDb();
  storeTurns(db, [turn(1, "排程失敗要重試", "example-org/other-repo"), turn(2, "排程失敗要重試", "example-org/example-repo")]);

  const hits = search(db, "排程失敗", { repoId: "example-org/example-repo" });
  expect(hits.map((h) => h.repoId)).toEqual(["example-org/example-repo", "example-org/other-repo"]);
  db.close();
});

test("a repo's old name counts as, and shows, the name it has now", () => {
  const db = freshDb();
  storeTurns(db, [turn(1, "排程失敗要重試", "example-org/other-repo"), turn(2, "排程失敗要重試", "example-org/old-name")]);
  const renamed = { "example-org/old-name": "example-org/example-repo" };

  const hits = search(db, "排程失敗", { repoId: "example-org/example-repo", renamed });
  expect(hits.map((h) => h.repoId)).toEqual(["example-org/example-repo", "example-org/other-repo"]);
  // A clone still on the old remote asks with the old name and gets the same answer.
  expect(search(db, "排程失敗", { repoId: "example-org/old-name", renamed })[0].ref).toBe("claude-code:s1:2");
  db.close();
});

test("kind filter and limit are honoured", () => {
  const db = freshDb();
  storeTurns(db, [turn(1, "第一句 排程"), turn(2, "第二句 排程"), turn(3, "第三句 排程")]);

  expect(search(db, "排程", { limit: 2 })).toHaveLength(2);
  expect(search(db, "排程", { kinds: ["record"] })).toEqual([]);
  expect(readEntry(db, "turn", "missing")).toBeNull();
  db.close();
});

test("the snippet marks the matched part", () => {
  const db = freshDb();
  storeTurns(db, [turn(1, "決定改用 bigram 斷詞，放棄原本的 unicode61")]);
  const [hit] = search(db, "bigram");
  expect(hit.snippet).toContain("[bigram]");
  expect(hit.title).toStartWith("使用者: ");
  db.close();
});

test("the snippet shows the matching place when the words are not there as they were typed", () => {
  const db = freshDb();
  const filler = "先看一下排程的設定跟紀錄。".repeat(20);
  storeTurns(db, [turn(1, `${filler}夜間批次在對帳時卡住，原因是鎖等待逾時，要改 invoiceStatus。${filler}`)]);

  for (const query of ["對帳逾時", "夜間對帳為什麼會卡住", "請問 對帳逾時 的原因"]) {
    const [hit] = search(db, query);
    expect(hit.snippet).toContain("[對帳]時");
    expect(hit.snippet.length).toBeLessThan(250);
  }
  expect(search(db, "對帳逾時")[0].snippet).toContain("等待[逾時]"); // every match in sight is marked
  expect(search(db, "鎖等待")[0].snippet).toContain("[鎖等待]"); // and a longer one as one
  expect(search(db, "status")[0].snippet).toContain("invoice[Status]");
  db.close();
});

test("a card found by a file or a table it names shows that name", () => {
  const db = freshDb();
  const card = { type: "decision", title: "匯出改成排程", body: "即時匯出太慢。", files: ["src/ExportRunner.java"], entities: [{ kind: "table", name: "export_job", access: "write" }] };
  addRecord(db, card, { cwd: "/" });

  expect(search(db, "ExportRunner.java")[0].snippet).toContain("檔案：src/[ExportRunner].[java]");
  expect(search(db, "export_job")[0].snippet).toContain("[export_job]");
  expect(search(db, "即時匯出")[0].snippet).toStartWith("[即時匯出]太慢");
  db.close();
});

test("the snippet comes from the original text, not the tokenized body", () => {
  const db = freshDb();
  storeTurns(db, [turn(1, "先確認 stack trace：因為佔位符而拋例外，要找出為什麼那個欄位是空的")]);

  const [hit] = search(db, "例外");
  expect(hit.snippet).toContain("拋[例外]，要找出");
  expect(hit.snippet).not.toContain("拋例 例外"); // bigrams must never reach the reader
  db.close();
});

test("a long body is trimmed around the match", () => {
  const db = freshDb();
  storeTurns(db, [turn(1, "前面".repeat(80) + "關鍵字在中間" + "後面".repeat(80))]);

  const [hit] = search(db, "關鍵字");
  expect(hit.snippet).toStartWith("… ");
  expect(hit.snippet).toEndWith(" …");
  expect(hit.snippet).toContain("[關鍵字]");
  expect(hit.snippet.length).toBeLessThan(200);
  db.close();
});

// Midday UTC is the same calendar day in UTC (CI) and in Taipei (the author), so local days are stable.
function at(day: string, n: number, role: Turn["role"], text: string, session = "s1"): Turn {
  return { ...turn(n, text), id: `claude-code:${session}:${n}`, sessionId: session, role, ts: `${day}T12:00:00.000Z` };
}

function saveRecord(db: ReturnType<typeof freshDb>, id: string, title: string, createdAt: string, supersedes: string | null = null) {
  db.run(
    "insert into record (id, author, repos, type, title, body, supersedes, content_hash, created_at) values (?,?,?,?,?,?,?,?,?)",
    [id, "a", '["example-org/example-repo"]', "decision", title, `${title}的原因與決定`, supersedes, `sha256:${id}`, createdAt],
  );
  db.run("insert into fts (body, kind, ref) values (?, 'record', ?)", [tokenizeForIndex(`${title}\n${title}的原因與決定`), id]);
}

test("a hit says when and where it is from, and which record replaced it", () => {
  const db = freshDb();
  saveRecord(db, "old", "匯出改成整批重跑", "2026-09-01T12:00:00.000Z");
  saveRecord(db, "new", "匯出改成單筆重跑", "2026-10-01T12:00:00.000Z", "old");

  const hits = search(db, "匯出", { kinds: ["record"] });
  const old = hits.find((hit) => hit.ref === "old")!;
  expect(old.supersededBy).toBe("new");
  expect(hitMeta(old)).toBe("2026-09-01 · example-org/example-repo · superseded by new");
  expect(hitMeta(hits.find((hit) => hit.ref === "new")!)).toBe("2026-10-01 · example-org/example-repo");
  db.close();
});

test("since and until keep the days asked for, ends included", () => {
  const db = freshDb();
  storeTurns(db, [at("2026-09-30", 1, "user", "排程重跑的問題"), at("2026-10-01", 2, "user", "排程重跑的問題"), at("2026-10-02", 3, "user", "排程重跑的問題")]);
  saveRecord(db, "rec", "排程重跑", "2026-10-02T12:00:00.000Z");

  const refs = (since?: string, until?: string) => search(db, "排程重跑", { since, until }).map((hit) => hit.ref).sort();
  expect(refs("2026-10-01", "2026-10-01")).toEqual(["claude-code:s1:2"]);
  expect(refs("2026-10-02")).toEqual(["claude-code:s1:3", "rec"]);
  expect(refs(undefined, "2026-09-30")).toEqual(["claude-code:s1:1"]);
  expect(refs()).toHaveLength(4);
  expect(() => search(db, "排程", { since: "10/01" })).toThrow("2026-10-01");
  db.close();
});

test("reading a turn gives the whole exchange: the prompt, every reply turn, the hit in full", () => {
  const db = freshDb();
  storeTurns(db, [
    at("2026-10-01", 1, "user", "上一個問題"),
    at("2026-10-01", 2, "agent", "上一個回答"),
    at("2026-10-01", 3, "user", "匯出失敗要怎麼處理？"),
    at("2026-10-01", 5, "agent", "先看一下 Runner"),
    at("2026-10-01", 7, "agent", "決定：單筆失敗寫進 failedRows"),
    at("2026-10-01", 9, "agent", "細節".repeat(1000)),
    at("2026-10-01", 11, "user", "下一個問題"),
  ]);

  const text = readEntry(db, "turn", "claude-code:s1:5")!;
  expect(text).toStartWith("claude-code session s1 · 2026-10-01 · example-org/example-repo · branch main");
  expect(text).toContain("匯出失敗要怎麼處理？");
  expect(text).toContain("決定：單筆失敗寫進 failedRows");
  expect(text).toMatch(/\[AI \d\d:\d\d ← 命中\]\n先看一下 Runner/);
  expect(text).not.toContain("上一個");
  expect(text).not.toContain("下一個問題");
  expect(text).toContain("… 還有 500 字（get turn claude-code:s1:9 看全文）"); // 2000 characters, cut at 1500

  // Asked for directly, the long turn comes back whole.
  expect(readEntry(db, "turn", "claude-code:s1:9")).toContain("細節".repeat(1000));
  expect(readEntry(db, "turn", "missing")).toBeNull();
  db.close();
});

test("a long run keeps the prompt, the hit with its neighbours and how the reply ended", () => {
  const db = freshDb();
  const replies = Array.from({ length: 20 }, (_, i) => at("2026-10-01", i + 2, "agent", `步驟${i + 2}`));
  storeTurns(db, [at("2026-10-01", 1, "user", "幫我重構匯出"), ...replies]);

  const text = readEntry(db, "turn", "claude-code:s1:10")!;
  for (const kept of ["幫我重構匯出", "步驟8\n", "步驟9\n", "步驟10\n", "步驟11\n", "步驟12\n", "步驟21"]) expect(text).toContain(kept);
  expect(text).not.toContain("步驟7\n");
  expect(text).toContain("… 中間略過 6 段（session claude-code:s1:10 看整段對話）…"); // 2..7, between the prompt and the hit's neighbours
  expect(text).toContain("… 中間略過 8 段（session claude-code:s1:10 看整段對話）…"); // 13..20, before the last turn
  db.close();
});

test("reading a record shows its type, day, repo and what replaced it", () => {
  const db = freshDb();
  saveRecord(db, "old", "匯出改成整批重跑", "2026-09-01T12:00:00.000Z");
  saveRecord(db, "new", "匯出改成單筆重跑", "2026-10-01T12:00:00.000Z", "old");

  expect(readEntry(db, "record", "old")).toStartWith(
    "匯出改成整批重跑\ndecision · 2026-09-01 · example-org/example-repo · by a\nsuperseded by new: the decision changed, read that one\n\n",
  );
  expect(readEntry(db, "record", "new")).toContain("\nsupersedes old\n");
  db.close();
});

test("a session reads back whole and in order, by its id or by any of its turns", () => {
  const db = freshDb();
  storeTurns(db, [at("2026-10-01", 3, "agent", "第二句", "s9"), at("2026-10-01", 1, "user", "第一句", "s9"), at("2026-10-01", 1, "user", "別的對話", "s8")]);

  const text = readSession(db, "s9")!;
  expect(text.indexOf("第一句")).toBeLessThan(text.indexOf("第二句"));
  expect(text).not.toContain("別的對話");
  expect(readSession(db, "claude-code:s9:3")).toBe(text);
  expect(readSession(db, "nothing")).toBeNull();
  db.close();
});

test("a crowd of matching turns does not keep the one topic about it off the list", () => {
  const db = freshDb();
  const add = (n: number, text: string) => {
    db.run("insert into turn (id, host, session_id, line_no, role, text) values (?, 'claude-code', 's', ?, 'agent', ?)", [`t${n}`, n, text]);
    db.run("insert into fts (body, kind, ref) values (?, 'turn', ?)", [tokenizeForIndex(text), `t${n}`]);
  };
  for (let n = 0; n < 40; n++) add(n, "發票改版");
  for (let n = 40; n < 400; n++) add(n, "別的事情，跟這個查詢沒有關係"); // so the words searched for are rare enough to score
  // A little longer than the turns: behind all forty on bm25 alone, ahead of them once weighted.
  db.run("insert into topic (id, title, body, ts) values ('topic', '發票改版', '現況：還沒上線', '2026-09-20T00:00:00Z')");
  db.run("insert into fts (body, kind, ref) values (?, 'topic', 'topic')", [tokenizeForIndex("發票改版\n現況：還沒上線")]);

  expect(search(db, "發票改版", { limit: 5 })[0].kind).toBe("topic");
  db.close();
});

test("a card counts for every repo it names, however the name is capitalised", () => {
  const db = freshDb();
  addRecord(db, { type: "decision", title: "發票分批", body: "一批一百筆", repos: ["Acme/Billing", "acme/billing-core"] });
  const from = (repoId: string) => search(db, "發票分批", { repoId })[0];
  expect(from("acme/billing-core").repoId).toBe("acme/billing-core");
  expect(from("Acme/Billing").repoId).toBe("acme/billing");
  expect(from("acme/billing-core").score).toBe(from("acme/billing").score);
  expect(from("acme/other").score).toBeLessThan(from("acme/billing").score);
  expect(search(db, "發票分批", { kinds: [] })).toHaveLength(1); // no kinds named: all of them
});

test("the best hit from the open repo is there at any limit, under the names it had before too", () => {
  const db = freshDb();
  const other = Array.from({ length: 80 }, (_, i) => ({ ...turn(i + 1, "部署失敗", "acme/other"), ts: new Date(Date.UTC(2026, 8, 18, 1, i)).toISOString() }));
  storeTurns(db, [...other, turn(90, "部署失敗，看憑證", "acme/billing")]);
  addRecord(db, { type: "note", title: "部署失敗先看憑證", body: "內容", repos: ["acme/old-billing"] }, { cwd: "/" });
  for (let i = 0; i < 20; i++) addRecord(db, { type: "note", title: "部署失敗", body: `${i}`, repos: ["acme/other"] }, { cwd: "/" });

  const renamed = { "acme/old-billing": "acme/billing" };
  for (const limit of [1, 3]) {
    expect(search(db, "部署失敗", { limit, repoId: "acme/billing", kinds: ["turn"], renamed })[0].ref).toBe("claude-code:s1:90");
    expect(search(db, "部署失敗", { limit, repoId: "acme/billing", kinds: ["record"], renamed })[0].title).toContain("憑證");
  }
  expect(search(db, "部署失敗", { limit: 100, repoId: "acme/billing", kinds: ["turn"] })).toHaveLength(81); // none twice
  db.close();
});

test("a day that does not exist is refused instead of counted on into the next month", () => {
  const db = freshDb();
  for (const day of ["2026-13-45", "2026-02-30", "2026-00-10"]) expect(() => search(db, "一", { since: day })).toThrow(day);
  expect(search(db, "一", { since: "2028-02-29" })).toEqual([]);
  db.close();
});

test("what was said outside any repo does not push the open repo's own hits off the list", () => {
  const db = freshDb();
  storeTurns(db, [
    ...Array.from({ length: 13 }, (_, n) => ({ ...turn(n + 1, "今天匯出照片", null), id: `claude-code:s1:${n + 1}` })),
    { ...turn(14, "發票匯出改成排程", "acme/billing"), id: "claude-code:s1:14" },
  ]);
  const summary = db.prepare("insert into summary (id, host, session_id, day, repo_id, title, body, first_line, last_line, cwds, ts, model) values (?, 'claude-code', 's1', '2026-10-01', ?, ?, '', 1, 1, '[]', '2026-10-01T00:00:00.000Z', 'm')");
  for (let n = 0; n < 13; n++) summary.run(`n${n}`, null, "整理匯出的照片");
  summary.run("own", "acme/billing", "發票匯出改成排程");
  reindex(db, "summary", [...Array.from({ length: 13 }, (_, n) => `n${n}`), "own"]);
  for (const kind of ["turn", "summary"] as const) {
    expect(search(db, "發票匯出", { repoId: "acme/billing", kinds: [kind] })[0].repoId).toBe("acme/billing");
  }
  db.close();
});

test("any query, repo and limit gives what a plain calculation over every match gives", () => {
  let seed = 1;
  const pick = <T>(from: T[]): T => from[(seed = (seed * 1103515245 + 12345) % 2147483648) % 997 % from.length];
  const words = ["發票", "匯出", "排程", "失敗", "重試", "報表", "retry", "invoiceStatus"];
  const some = (most: number) => Array.from({ length: 1 + pick([...Array(most).keys()]) }, () => pick(words)).join(" ");
  const db = freshDb();
  const turns = Array.from({ length: 120 }, (_, n) => turn(n + 1, some(9), pick([null, null, "acme/billing", "acme/old", "acme/other"])));
  storeTurns(db, turns);

  for (let n = 0; n < 60; n++) {
    const query = some(3);
    const [limit, repoId, renamed] = [pick([1, 3, 10, 200]), pick([null, "acme/billing", "acme/none"]), pick([{}, { "acme/old": "acme/billing" }]) as Record<string, string>];
    const matches = db.query("select ref, bm25(fts) as score from fts where fts match ?").all(buildSearchQuery(query)) as { ref: string; score: number }[];
    const scores = new Map(
      matches.map(({ ref, score }) => {
        const repo = turns.find(({ id }) => id === ref)!.repoId;
        return [ref, repoId && repo && (renamed[repo] ?? repo) === repoId ? score * 2 : score];
      }),
    );
    const best = [...scores.values()].sort((a, b) => a - b).slice(0, limit); // a better match is further below zero
    expect(search(db, query, { limit, repoId, renamed }).map(({ ref }) => scores.get(ref)!)).toEqual(best);
  }
  db.close();
});
