import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { buildSearchQuery, identifierParts, tokenizeForIndex } from "../src/core/tokenize";

describe("tokenizeForIndex", () => {
  test("CJK runs become overlapping bigrams, then their unigrams as a separate block", () => {
    expect(tokenizeForIndex("例外處理")).toBe("例外 外處 處理 例 外 處 理");
    expect(tokenizeForIndex("錯")).toBe("錯"); // a one-character run is already a unigram
  });

  test("punctuation splits CJK runs", () => {
    expect(tokenizeForIndex("例外，處理")).toBe("例外 例 外 處理 處 理");
  });

  test("identifiers keep full form plus parts", () => {
    expect(tokenizeForIndex("PAYMENT_OVERDUE_SECOND_NOTICE")).toBe("payment_overdue_second_notice payment overdue second notice");
    expect(tokenizeForIndex("invoiceStatus")).toBe("invoicestatus invoice status");
    expect(tokenizeForIndex("plain")).toBe("plain");
  });

  test("mixed Chinese and identifiers", () => {
    expect(tokenizeForIndex("invoiceStatus維持ON_HOLD")).toBe("invoicestatus invoice status 維持 維 持 on_hold on hold");
  });
});

// With bigrams alone, a character that ends a run is never the start of any token, so a
// one-character prefix query cannot reach it: "車" missed "搭公車" and "稅" missed "要繳稅".
describe("one-character queries", () => {
  function index(docs: string[]) {
    const db = new Database(":memory:");
    db.run(`create virtual table f using fts5(body, tokenize = "unicode61 tokenchars '_'")`);
    for (const doc of docs) db.run("insert into f values (?)", [tokenizeForIndex(doc)]);
    return (query: string) =>
      (db.query("select rowid from f where f match ? order by rowid").all(buildSearchQuery(query)!) as { rowid: number }[]).map(
        (row) => row.rowid,
      );
  }

  test("find a character wherever it sits in the run, including the end", () => {
    const find = index(["搭公車", "公車很慢", "要繳稅", "稅率調整", "火車站"]);
    expect(find("車")).toEqual([1, 2, 5]);
    expect(find("稅")).toEqual([3, 4]);
  });

  test("phrases still match: the unigrams sit after the bigrams, not between them", () => {
    const find = index(["例外處理完成", "處理例外"]);
    // "例外處理" as a phrase is "例外 外處 處理"; only the first document has it in that order.
    const db = new Database(":memory:");
    db.run(`create virtual table f using fts5(body, tokenize = "unicode61 tokenchars '_'")`);
    for (const doc of ["例外處理完成", "處理例外"]) db.run("insert into f values (?)", [tokenizeForIndex(doc)]);
    const hits = db.query("select rowid from f where f match ?").all('"例外 外處 處理"') as { rowid: number }[];
    expect(hits.map((row) => row.rowid)).toEqual([1]);
    // The search itself is deliberately broader: it also finds the reordered one.
    expect(find("例外處理")).toEqual([1, 2]);
  });
});

describe("identifierParts", () => {
  test("camelCase, PascalCase, acronyms, digits", () => {
    expect(identifierParts("ExportRecordType")).toEqual(["export", "record", "type"]);
    expect(identifierParts("HTTPServerError")).toEqual(["http", "server", "error"]);
    expect(identifierParts("fromValue2Json")).toEqual(["from", "value2", "json"]);
    expect(identifierParts("snake_case_name")).toEqual(["snake", "case", "name"]);
  });
});

describe("buildSearchQuery", () => {
  test("a run contributes the whole phrase and its bigrams, all OR-ed", () => {
    expect(buildSearchQuery("例外處理")).toBe('"例外 外處 處理" OR "例外" OR "外處" OR "處理"');
    expect(buildSearchQuery("retry 策略")).toBe('"retry" OR "策略"');
  });

  test("a lone particle is dropped from a longer question", () => {
    expect(buildSearchQuery("中文 的 斷詞")).toBe('"中文" OR "斷詞"');
    expect(buildSearchQuery("的")).toBe('"的"*'); // unless it is the whole query
    expect(buildSearchQuery("  ，。 ")).toBeNull();
  });

  test("a word joined by - . or / also goes in whole, as the index wrote it", () => {
    expect(buildSearchQuery("prompt-audit 設定")).toBe('"prompt audit" OR "prompt" OR "audit" OR "設定"');
    expect(buildSearchQuery("useMapStore.ts")).toBe('"usemapstore use map store ts" OR "usemapstore" OR "ts"');
  });

  test("text with the joined word itself ranks above shorter text that only has its parts", () => {
    const db = new Database(":memory:");
    db.run(`create virtual table f using fts5(body, tokenize = "unicode61 tokenchars '_'")`);
    for (const doc of ["audit 的 prompt", "prompt-audit 會檢查 CLAUDE.md 跟 SKILL.md", "SKILL.md 寫法"]) {
      db.run("insert into f values (?)", [tokenizeForIndex(doc)]);
    }
    const first = (query: string) => (db.query("select rowid from f where f match ? order by bm25(f) limit 1").get(buildSearchQuery(query)!) as { rowid: number }).rowid;
    expect(first("prompt-audit")).toBe(2);
  });
});

describe("FTS5 round trip", () => {
  const db = new Database(":memory:");
  db.run(`create virtual table doc using fts5(body, tokenize = "unicode61 tokenchars '_'")`);
  const rows = [
    "ExportRecordType 未知 type 改為不中斷",
    "invoiceStatus 維持 PAYMENT_OVERDUE_SECOND_NOTICE",
    "例外處理要彙總 log",
    "處理例外的方式",
    "PAYMENT_OVERDUE 是另一個狀態",
  ];
  for (const r of rows) db.run("insert into doc(body) values (?)", [tokenizeForIndex(r)]);
  const hits = (q: string) =>
    (db.query("select rowid from doc where doc match ? order by rowid").all(buildSearchQuery(q)!) as { rowid: number }[]).map((r) => r.rowid);

  test("Chinese substring semantics", () => {
    expect(hits("例外")).toEqual([3, 4]);
    const best = db.query("select rowid from doc where doc match ? order by bm25(doc) limit 1").get(buildSearchQuery("例外處理")!);
    expect(best).toEqual({ rowid: 3 }); // the one that has it word for word
    expect(hits("外處")).toEqual([3]);
  });

  test("full identifier does not match its prefix", () => {
    expect(hits("PAYMENT_OVERDUE_SECOND_NOTICE")).toEqual([2]);
    expect(hits("PAYMENT_OVERDUE")).toEqual([5]);
  });

  test("identifier parts are searchable", () => {
    expect(hits("status")).toEqual([2]);
    expect(hits("record type")).toEqual([1]);
  });
});

test("a pasted text of a million characters without a break is still indexed", () => {
  expect(tokenizeForIndex("記憶".repeat(500_000)).startsWith("記憶 憶記 記憶")).toBe(true);
});
