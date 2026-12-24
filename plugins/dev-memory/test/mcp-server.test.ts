// The server as a tool starts it: over stdio, answering from the database in DEV_MEMORY_HOME.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Turn } from "../src/adapters/types";
import { storeTurns } from "../src/core/archive";
import { openDb } from "../src/core/db";

let home = "";
const client = new Client({ name: "test", version: "0" });

function said(n: number, day: string): Turn {
  const text = `發票匯出第 ${n} 版`;
  return { id: `codex:s1:${n}`, host: "codex", sessionId: "s1", lineNo: n, ts: `${day}T12:00:00.000Z`, role: "user", text, cwd: null, repoId: "acme/billing", branch: null };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "dev-memory-mcp-"));
  const db = openDb(join(home, "memory.db"));
  storeTurns(db, [said(1, "2026-09-01"), said(2, "2026-09-10"), said(3, "2026-09-20")]);
  db.close();
  const env = { ...(process.env as Record<string, string>), DEV_MEMORY_HOME: home };
  await client.connect(new StdioClientTransport({ command: "bun", args: [join(import.meta.dir, "..", "src", "mcp-server.ts")], env }));
});
afterAll(async () => {
  await client.close();
  rmSync(home, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const { content } = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] };
  return content[0].text;
}

test("both tools say that they only read, so a tool that asks before a change does not ask for these", async () => {
  const { tools } = await client.listTools();
  expect(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([
    ["memory_search", true],
    ["memory_get", true],
  ]);
});

test("a search keeps to its days, and an empty list of kinds means every kind", async () => {
  expect(await call("memory_search", { query: "發票匯出", since: "2026-09-05", until: "2026-09-15" })).toContain("1 hits");
  expect(await call("memory_search", { query: "發票匯出", since: "2026-09-05" })).toContain("2 hits");
  expect(await call("memory_search", { query: "發票匯出", kind: [] })).toContain("3 hits");
});

test("nothing found says which limit to lift first", async () => {
  expect(await call("memory_search", { query: "發票匯出", since: "2026-10-01" })).toContain("without since");
  expect(await call("memory_search", { query: "發票匯出", kind: ["record"] })).toContain("without kind");
  expect(await call("memory_search", { query: "發票匯出", kind: ["record"], since: "2026-01-01", until: "2026-01-02" })).toContain("without kind, since and until");
  expect(await call("memory_search", { query: "zzz" })).toContain("different words");
});

test("an entry is read in full by its ref", async () => {
  expect(await call("memory_get", { kind: "turn", ref: "codex:s1:2" })).toContain("發票匯出第 2 版");
  expect(await call("memory_get", { kind: "record", ref: "01J" })).toContain("Not found");
});
