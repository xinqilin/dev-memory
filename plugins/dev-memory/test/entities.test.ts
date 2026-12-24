import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/core/db";
import { entityIndex } from "../src/core/entities";
import { addRecord } from "../src/core/record";
import { readEntry } from "../src/core/search";

const dirs: string[] = [];
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-entities-"));
  dirs.push(dir);
  return { dir, db: openDb(join(dir, "memory.db")) };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function addRecordRow(db: ReturnType<typeof openDb>, overrides: Record<string, unknown> = {}) {
  const row = {
    id: `01JBP3${Math.random().toString(36).slice(2, 10).toUpperCase().padEnd(20, "0")}`,
    author: "demo.user",
    product: "billing",
    repos: JSON.stringify(["acme/billing-jobs"]),
    entities: JSON.stringify([{ kind: "table", name: "export_job", access: "write" }]),
    title: "匯出報表改成單筆失敗不中斷",
    body: "原因：…\n決定：…",
    created_at: "2026-09-18T01:00:00.000Z",
    ...overrides,
  };
  db.run(
    `insert into record (id, author, product, repos, branch, type, title, body, entities, files, commits, supersedes, content_hash, created_at)
     values (?, ?, ?, ?, null, 'decision', ?, ?, ?, '[]', '[]', null, 'sha256:x', ?)`,
    [row.id, row.author, row.product, row.repos, row.title, row.body, row.entities, row.created_at],
  );
  return row;
}

test("collects who writes and who reads, across repos", () => {
  const { db } = workspace();
  addRecordRow(db);
  addRecordRow(db, { repos: JSON.stringify(["acme/billing-core"]), entities: JSON.stringify([{ kind: "table", name: "export_job", access: "read" }]) });
  addRecordRow(db, { repos: JSON.stringify(["acme/billing-site"]), entities: JSON.stringify([{ kind: "api", name: "GET /exports" }]) });

  const entities = entityIndex(db);
  const table = entities.find((entity) => entity.name === "export_job")!;
  expect(table.writers).toEqual(["acme/billing-jobs"]);
  expect(table.readers).toEqual(["acme/billing-core"]);
  expect(table.recordIds).toHaveLength(2);

  const api = entities.find((entity) => entity.kind === "api")!;
  expect(api.uses[0]).toMatchObject({ repo: "acme/billing-site", access: "unknown" });
  db.close();
});

test("filters by product", () => {
  const { db } = workspace();
  addRecordRow(db);
  addRecordRow(db, { product: "crm", entities: JSON.stringify([{ kind: "queue", name: "crm-sync" }]) });

  expect(entityIndex(db, { product: "crm" }).map((entity) => entity.name)).toEqual(["crm-sync"]);
  db.close();
});

test("a renamed repo is one repo, by the name it has now", () => {
  const { db } = workspace();
  const renamed = { "acme/billing": "acme/billing-core" };
  const entities = [{ kind: "table", name: "export_job", access: "write" }];
  const { id } = addRecord(db, { type: "note", title: "改名前", body: "舊", repos: ["acme/billing"], entities }, { cwd: "/" });
  addRecord(db, { type: "note", title: "改名後", body: "新", repos: ["acme/billing-core"], entities }, { cwd: "/" });

  expect(entityIndex(db, { renamed })[0].writers).toEqual(["acme/billing-core"]);
  expect(readEntry(db, "record", id, renamed)).toContain(" · acme/billing-core · ");
  db.close();
});
