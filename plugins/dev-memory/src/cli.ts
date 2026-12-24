#!/usr/bin/env bun
// dev-memory CLI. Everything the hooks and skills do goes through here, so both tools behave alike.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { skippedNote, sweep, totals } from "./core/archive";
import { claudeAsk, notedEnv, ownEnv } from "./core/ask";
import type { Database } from "bun:sqlite";
import { SetupError, expandHome, loadConfig } from "./core/config";
import { databaseTrouble, openDb } from "./core/db";
import { formatReport, parseCases, runEval, suggestCases } from "./core/eval";
import { entityIndex } from "./core/entities";
import { type TurnScope, type TurnSelection, forgetRecord, forgetTurns, redactStored, selectTurns, unmasked } from "./core/forget";
import { formatSetup, runSetup } from "./core/setup";
import { currentRepoId, currentRepoIds, repoIdFromDir } from "./core/repo-id";
import { type RecordInput, addRecord, contentHash, findByContentHash } from "./core/record";
import { DEFAULT_LIMIT, type SearchHit, hitMeta, inWords, readEntry, readSession, search } from "./core/search";
import { localDay } from "./core/day";
import { KINDS, type Kind } from "./core/fts";
import { clearHookErrors, logHookError } from "./core/hook-log";
import { dm, returnToStart } from "./core/shim";
import { SUMMARY_LOG, autoSince, dayText, dropOrphans, dueSummaries, runSummaries, staleTopics, takeSummaryLock } from "./core/summary";

/** Stored text goes to the terminal, which would act on the control characters in it: only newlines and tabs get there. */
function print(text: string): void {
  console.log(text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
}

/** A mistake in what was typed: main() prints it with that command's usage and exits 2. */
class UsageError extends Error {}

function oneOf<T extends string>(option: string, value: string, allowed: readonly T[]): T {
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new UsageError(`${option} takes ${allowed.join(", ")}, not "${value}"`);
}

function positive(option: string, value: string): number {
  const number = Number(value);
  if (Number.isInteger(number) && number > 0) return number;
  throw new UsageError(`${option} takes a whole number above 0, not "${value}"`);
}

const isText = (item: unknown) => typeof item === "string";
const hasName = (item: unknown) => isText((item as { name?: unknown } | null)?.name);

/** The lists on a card, what each item has to be, and one to copy from. */
const CARD_LISTS = [
  ["repos", isText, '["acme/billing"]'],
  ["entities", hasName, '[{"kind":"table","name":"export_job"}]'],
  ["files", Boolean, '["src/export/Runner.java"]'],
  ["commits", Boolean, '["1a2b3c4"]'],
] as const;

/** What is wrong with a card, if anything: one kept in another shape could not be listed or read again. */
function cardProblem(card: RecordInput): string | undefined {
  if (!card?.type || !card.title || !card.body) return 'record needs at least {"type":"decision","title":"…","body":"…"}';
  const text = (["type", "title", "body", "product", "branch", "supersedes"] as const).find((name) => !isText(card[name] ?? ""));
  if (text) return `record: ${text} has to be text`;
  const list = CARD_LISTS.find(([name, fits]) => {
    const given: unknown = card[name] ?? [];
    return !(Array.isArray(given) && given.every(fits));
  });
  if (list) return `record: ${list[0]} has to be a list like ${list[2]}`;
}

/** The mem-save skill pipes JSON in, which avoids quoting a multi-line body on a command line. */
async function addRecordFromStdin(): Promise<number> {
  const raw = await Bun.stdin.text();
  let input: RecordInput;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    console.error(`record expects JSON on stdin: ${error}`);
    return 2;
  }
  const problem = cardProblem(input);
  if (problem) {
    console.error(problem);
    return 2;
  }

  const db = openDb();
  try {
    if (input.supersedes && !db.query("select 1 from record where id = ?").get(input.supersedes)) {
      console.error(`record: supersedes has to be the id of a saved card, and there is no ${input.supersedes}`);
      return 2;
    }
    const existing = findByContentHash(db, contentHash(input));
    if (existing) {
      print(`已經存過了：${existing}`);
      return 0;
    }
    const record = addRecord(db, input);
    print(`存好了：${record.id}（${record.type}）${record.title}`);
    if (record.title !== input.title || record.body !== input.body) print(`像是機密的字已經遮掉，用 ${dm()} get record ${record.id} 看一下有沒有遮錯。`);
    print(`作者 ${record.author} · repo ${record.repos.join("、") || "無"} · branch ${record.branch ?? "無"}`);
    return 0;
  } finally {
    db.close();
  }
}

async function runEntities(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { product: { type: "string" }, json: { type: "boolean" } } });
  const { renamed } = await loadConfig();
  const db = openDb();
  try {
    const entities = entityIndex(db, { product: values.product, renamed });
    if (values.json) {
      print(JSON.stringify(entities, null, 2));
      return 0;
    }
    if (entities.length === 0) {
      print(`${values.product ? `product 是 ${values.product} 的` : ""}卡片裡還沒有提到任何資料表、API 或 queue。`);
      return 0;
    }
    for (const entity of entities) {
      print(`${entity.kind.padEnd(9)} ${entity.name}`);
      if (entity.writers.length > 0) print(`          寫入：${entity.writers.join(", ")}`);
      if (entity.readers.length > 0) print(`          讀取：${entity.readers.join(", ")}`);
      const unknown = entity.uses.filter((use) => use.access === "unknown").map((use) => use.repo);
      if (unknown.length > 0) print(`          未標明讀寫：${[...new Set(unknown)].join(", ")}`);
      print(`          來自 ${entity.recordIds.length} 張卡片`);
    }
    return 0;
  } finally {
    db.close();
  }
}

async function runEvalFile(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { limit: { type: "string" }, json: { type: "boolean" }, suggest: { type: "boolean" } },
    allowPositionals: true,
  });

  if (values.suggest) {
    const db = openDb();
    try {
      print(suggestCases(db, values.limit ? positive("--limit", values.limit) : 30));
      return 0;
    } finally {
      db.close();
    }
  }

  const path = positionals[0];
  if (!path) {
    throw new UsageError("eval needs a case file");
  }

  if (!existsSync(path)) throw new UsageError(`there is no file ${path}`);
  const cases = parseCases(await Bun.file(path).text());
  const db = openDb();
  try {
    const report = runEval(db, cases, values.limit ? positive("--limit", values.limit) : 5);
    print(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
    return 0;
  } finally {
    db.close();
  }
}

async function setup(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      summary: { type: "string" },
      "skip-sweep": { type: "boolean" },
    },
  });
  const summary = values.summary === undefined ? undefined : oneOf("--summary", values.summary, ["on", "off"]);

  const result = await runSetup({ summary: summary && summary === "on", sweep: !values["skip-sweep"] });
  print(formatSetup(result));
  return result.checks.every((check) => check.ok) ? 0 : 1;
}

async function sweepAll(args: string[]): Promise<number> {
  const { again } = parseArgs({ args, options: { again: { type: "boolean" } } }).values;
  const { exclude } = (await loadConfig()).capture;
  const db = openDb();
  const swept = await sweep(db, { exclude, again });
  const stored = (db.query("select count(*) as n from turn").get() as { n: number }).n;
  db.close();

  const { files, inserted, duplicates } = totals(swept);
  print(`看了 ${swept.results.length} 個對話檔，從 ${files} 個檔案收進 ${inserted} 則新訊息，${duplicates} 則本來就有。`);
  print(`目前共 ${stored} 則訊息。`);
  const skipped = skippedNote(swept);
  if (skipped) console.error(skipped);
  return skipped ? 1 : 0;
}

async function runSearch(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      repo: { type: "string" },
      kind: { type: "string", multiple: true },
      limit: { type: "string" },
      json: { type: "boolean" },
      here: { type: "boolean" }, // rank hits from the current repo first
      since: { type: "string" },
      until: { type: "string" },
    },
    allowPositionals: true,
  });

  const query = positionals.join(" ").trim();
  if (!query) throw new UsageError("search needs something to look for");

  const kinds = values.kind?.map((kind) => oneOf("--kind", kind, KINDS));
  const limit = values.limit === undefined ? DEFAULT_LIMIT : positive("--limit", values.limit);

  const { renamed } = await loadConfig();
  const db = openDb();
  let hits: SearchHit[];
  try {
    hits = search(db, query, {
      limit: limit + 1, // to know whether there are more
      repoId: values.repo ?? (values.here ? repoIdFromDir(process.cwd()) : null),
      kinds,
      since: values.since,
      until: values.until,
      renamed,
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  } finally {
    db.close();
  }

  const more = hits.length > limit;
  hits = hits.slice(0, limit);
  if (values.json) {
    print(JSON.stringify(hits, null, 2));
  } else if (hits.length === 0) {
    const limits = (["kind", "since", "until"] as const).filter((name) => values[name]).map((name) => `--${name}`);
    print(limits.length > 0 ? `沒有找到。拿掉 ${limits.join("、")} 再試一次。` : "沒有找到。換個說法，或少打幾個詞再試一次。");
  } else {
    for (const hit of hits) {
      print(`${hit.kind.padEnd(6)} ${hit.ref}  ${hitMeta(hit)}`);
      print(`       ${hit.title}`);
      print(`       ${hit.snippet.replace(/\s+/g, " ")}\n`);
    }
    if (more) print(`只列出最相關的 ${limit} 筆，還有別的。加 --limit ${limit * 3} 多看一些，或多給一個詞。`);
  }
  return 0;
}

async function runGet(args: string[]): Promise<number> {
  const [given, ref] = args;
  if (!given || !ref) throw new UsageError("get needs a kind and a ref");
  const kind = oneOf("get", given, KINDS);
  const { renamed } = await loadConfig();
  const db = openDb();
  const body = readEntry(db, kind, ref, renamed);
  db.close();
  if (body === null) {
    console.error(`找不到 ${kind} ${ref}`);
    return 1;
  }
  print(body);
  return 0;
}

const FORGET_SHOWN = 20;

/** One line per conversation, without what was said in it: that may be why it has to go. */
function listSelection({ from }: TurnSelection): string[] {
  const lines = from.slice(0, FORGET_SHOWN).map(({ session, repo, first, last, turns, copies }) => {
    const days = [...new Set([localDay(first), localDay(last)])].filter(Boolean).join(" 到 ");
    const copied = copies > 0 ? `，其中 ${copies} 則是接續或分岔時帶過去的同一句` : "";
    return `  ${[session, days, repo, `${turns} 則`].filter(Boolean).join(" · ")}${copied}`;
  });
  return from.length > FORGET_SHOWN ? [...lines, `  …還有 ${from.length - FORGET_SHOWN} 個對話`] : lines;
}

function forgetCard(db: Database, id: string, apply: boolean): number {
  const title = (db.query("select title from record where id = ?").get(id) as { title: string } | null)?.title;
  const result = forgetRecord(db, id, apply);
  if (result === "missing") {
    console.error(`找不到卡片 ${id}`);
    return 1;
  }
  if (result !== "ok") {
    console.error(`卡片 ${result.supersededBy} 取代了 ${id}，刪掉會讓它指向不存在的卡片。要刪就先刪 ${result.supersededBy}。`);
    return 1;
  }
  if (!apply) {
    print(`會刪掉卡片 ${id}：${title}`);
    print("確定要刪就加 --yes 再跑一次。刪了就回不來。");
    return 0;
  }
  print(`已刪掉卡片 ${id}：${title}`);
  return 0;
}

async function runForget(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      turn: { type: "string" },
      session: { type: "string" },
      cwd: { type: "string" },
      before: { type: "string" },
      excluded: { type: "boolean" },
      commands: { type: "boolean" },
      record: { type: "string" },
      yes: { type: "boolean" },
    },
  });
  const { record, yes, ...messages } = values;
  if (record && Object.keys(messages).length > 0) throw new UsageError(`--record deletes one card, so it does not go with ${inWords(Object.keys(messages).map((name) => `--${name}`))}`);
  const config = await loadConfig();
  const scope: TurnScope = {
    turn: values.turn,
    session: values.session,
    cwd: values.cwd ? resolve(expandHome(values.cwd)) : undefined,
    before: values.before,
    excluded: values.excluded ? config.capture.exclude : undefined,
    commands: values.commands,
  };

  const db = openDb();
  try {
    if (record) return forgetCard(db, record, yes ?? false);

    let selection: TurnSelection;
    try {
      selection = selectTurns(db, scope);
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
    if (selection.turns === 0) {
      print("沒有符合的訊息，什麼都沒刪。");
      return 0;
    }
    if (!values.yes) {
      print(`會刪掉 ${selection.turns} 則訊息，出自 ${selection.from.length} 個對話，連同從它們整理出來的摘要；用到那些摘要的主題會清空重寫：`);
      for (const line of listSelection(selection)) print(line);
      print("確定要刪就加 --yes 再跑一次。刪了就回不來。");
      return 0;
    }
    print("刪除中，檔案裡的殘留也會一起清掉；資料很多的話要一兩分鐘。");
    print(`已刪掉 ${forgetTurns(db, scope)} 則訊息。`);
    const first = selection.from.find((part) => part.first)?.first;
    const left = first ? dueSummaries(db, { since: localDay(first)!, exclude: config.capture.exclude }).filter((due) => due.day < autoSince()) : [];
    if (config.summary.enabled && left.length > 0) {
      print(`${left.length} 段較早的對話還有留下的訊息但沒有摘要，背景不會補。要重新整理就跑 ${dm()} summarize --since ${left.map((due) => due.day).sort()[0]}`);
    }
    if (scope.cwd) print("這個目錄之後的對話還是會照設定收；不想收就把它加進 config.toml 的 [capture] exclude。");
    return 0;
  } finally {
    db.close();
  }
}

const KIND_NAMES: Record<Kind, string> = { topic: "主題", record: "卡片", summary: "摘要", turn: "訊息" };

function tally(names: string[]): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => `${name} ${count}`).join("、");
}

const REDACT_SHOWN = 20;

function runRedact(args: string[]): number {
  const { values } = parseArgs({ args, options: { yes: { type: "boolean" } } });
  const db = openDb();
  try {
    const found = unmasked(db);
    if (found.length === 0) {
      print("沒有要遮的：認得出來的機密都遮過了。");
      return 0;
    }
    if (!values.yes) {
      print(`${found.length} 筆內容含疑似機密（${tally(found.map((entry) => KIND_NAMES[entry.kind]))}）：${tally(found.flatMap((entry) => entry.secrets))}`);
      for (const { kind, ref, near } of found.slice(0, REDACT_SHOWN)) print(`  ${kind} ${ref}  ${near}`);
      if (found.length > REDACT_SHOWN) print(`  …還有 ${found.length - REDACT_SHOWN} 筆`);
      print(`遮掉就加 --yes 再跑一次。遮了就回不來；規則寧可多遮，可能會遮到不是機密的字。\n要看原文，自己在終端機跑 ${dm()} get <種類> <編號>；不要叫 AI 跑，機密會跟著進到對話裡。`);
      return 0;
    }
    print(`已遮掉 ${redactStored(db)} 筆內容裡的機密。`);
    return 0;
  } finally {
    db.close();
  }
}

async function runSummarize(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      since: { type: "string" },
      session: { type: "string" },
      again: { type: "boolean" },
      yes: { type: "boolean" },
      background: { type: "boolean" },
    },
  });
  const background = values.background ?? false;
  const config = await loadConfig();
  if (background && !config.summary.enabled) return 0; // it shows no preview, so only the setting lets it run
  const release = takeSummaryLock();
  if (!release) {
    if (!background) print("背景正在整理，等它做完再跑一次。");
    return 0;
  }

  const db = openDb();
  try {
    dropOrphans(db);
    const since = values.since ?? (values.session ? "1970-01-01" : autoSince());
    const { exclude } = config.capture;
    const quietAt = background ? new Date() : undefined;
    const due = dueSummaries(db, { since, exclude, session: values.session, again: values.again, quietAt });
    if (due.length === 0 && (values.session || staleTopics(db, exclude, quietAt).length === 0)) {
      if (!background) print(values.session ? `沒有要整理的：找不到 ${values.session}，或已經整理過了（要重寫就加 --again）。` : `${since} 之後的對話都整理過了。更早的用 --since YYYY-MM-DD，要重寫就加 --again。`);
      return 0;
    }
    if (!background && !values.yes) {
      const topics = staleTopics(db, exclude).length;
      if (topics > 0) print(`會重寫 ${topics} 個主題，它們有還沒併進去的摘要。`);
      const chars = due.reduce((sum, item) => sum + dayText(db, item, exclude).text.length, 0);
      if (due.length > 0) print(`會${values.again ? "重新" : ""}整理 ${values.session ? `${values.session} ` : `${since} 之後`}的 ${due.length} 段對話（一段是一個對話的一天），約 ${Math.ceil(chars / 10000)} 萬字。`);
      print(`會用到你的 Claude 額度（${config.summary.model}），內容會送給 Anthropic，包括在 Codex 裡的對話。確定就加 --yes 再跑一次。`);
      return 0;
    }

    const model = config.summary.model;
    const stillExcluded = async () => {
      const now = await loadConfig();
      return background && !now.summary.enabled ? null : now.capture.exclude;
    };
    const report = await runSummaries(db, due, claudeAsk(model, await ownEnv(notedEnv(db))), { model, exclude: stillExcluded, quietAt, log: background ? undefined : print });
    if (report.summaries + report.skipped + report.topics > 0) clearHookErrors(SUMMARY_LOG);
    if (background) {
      for (const error of report.errors) logHookError(SUMMARY_LOG, error);
    } else {
      print(`\n${report.summaries} 則摘要，${report.skipped} 段沒有值得記的，更新 ${report.topics} 個主題，用了約 ${Math.ceil(report.tokens / 1000)}K tokens`);
      if (report.errors.length > 0) print(`${report.errors.length} 次失敗，沒做完的下次會再試。`);
    }
    return report.errors.length > 0 ? 1 : 0;
  } catch (error) {
    if (background) logHookError(SUMMARY_LOG, error);
    else console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    db.close();
    release();
  }
}

/** The one repo to list, or null for all of them. */
function repoAsked({ repo, here }: { repo?: string; here?: boolean }): string | null {
  if (repo || !here) return repo ?? null;
  const found = repoIdFromDir(process.cwd());
  if (!found) throw new SetupError("這個目錄沒有 repo 名稱（名稱取自 git remote origin），用不了 --here。改用 --repo <owner/name>。");
  return found;
}

async function runTopics(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { here: { type: "boolean" }, repo: { type: "string" }, json: { type: "boolean" } } });
  const { renamed, summary } = await loadConfig();
  const repoId = currentRepoId(repoAsked(values), renamed);

  const db = openDb();
  try {
    const rows = db
      .query("select t.id, t.title, t.repos, t.ts, (select count(*) from summary s where s.topic_id = t.id) as summaries from topic t order by t.ts desc")
      .all() as { id: string; title: string; repos: string; ts: string; summaries: number }[];
    const shown = rows
      .map((row) => ({ ...row, repos: currentRepoIds(row.repos, renamed) }))
      .filter((row) => !repoId || row.repos.includes(repoId));

    if (values.json) {
      print(JSON.stringify(shown, null, 2));
      return 0;
    }
    if (shown.length === 0) {
      const none = summary.enabled ? "還沒有任何主題。" : `還沒有任何主題：自動摘要沒開。要開就跑 ${dm()} setup --summary on（在背景用你的 Claude 額度，對話遮過機密後會送給 Anthropic）`;
      print(rows.length === 0 ? none : "沒有符合的主題。");
      return 0;
    }
    for (const row of shown) {
      print(`${localDay(row.ts)}  ${row.id}  ${row.title}`);
      print(`            ${row.summaries} 則摘要${row.repos.length > 0 ? ` · ${row.repos.join(", ")}` : ""}`);
    }
    return 0;
  } finally {
    db.close();
  }
}

async function runRecords(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { here: { type: "boolean" }, repo: { type: "string" }, type: { type: "string" }, json: { type: "boolean" } },
  });
  const { renamed } = await loadConfig();
  const repoId = currentRepoId(repoAsked(values), renamed);

  const db = openDb();
  try {
    const rows = db.query("select id, type, title, repos, supersedes, created_at from record order by created_at desc").all() as {
      id: string;
      type: string;
      title: string;
      repos: string;
      supersedes: string | null;
      created_at: string;
    }[];
    const newer = new Map(rows.filter((row) => row.supersedes).map((row) => [row.supersedes, row.id]));
    const shown = rows
      .map((row) => ({
        ...row,
        repos: currentRepoIds(row.repos, renamed),
        supersededBy: newer.get(row.id) ?? null,
      }))
      .filter((row) => (!repoId || row.repos.includes(repoId)) && (!values.type || row.type === values.type));

    if (values.json) {
      print(JSON.stringify(shown, null, 2));
      return 0;
    }
    if (shown.length === 0) {
      const types = values.type ? `現有的類型：${[...new Set(rows.map((row) => row.type))].join("、")}。` : "";
      print(rows.length === 0 ? "還沒有任何卡片。" : `沒有符合的卡片。${types}`);
      return 0;
    }
    for (const row of shown) {
      print(`${localDay(row.created_at)}  ${row.type.padEnd(8)} ${row.id}  ${row.title}`);
      const notes = [row.repos.join(", ") || "不在任何 repo", row.supersededBy ? `已被 ${row.supersededBy} 取代` : null];
      print(`            ${notes.filter(Boolean).join(" · ")}`);
    }
    return 0;
  } finally {
    db.close();
  }
}

async function runSession(args: string[]): Promise<number> {
  const ref = args[0];
  if (!ref) throw new UsageError("session needs a session id or the ref of a message in it");
  const { renamed } = await loadConfig();
  const db = openDb();
  const text = readSession(db, ref, renamed);
  db.close();
  if (text === null) {
    console.error(`找不到這個對話：${ref}`);
    return 1;
  }
  print(text);
  return 0;
}

interface Command {
  args?: string;
  about: string;
  /** Shown by `<command> --help`. */
  options?: string[];
  run: (args: string[]) => number | Promise<number>;
}

const JSON_OPTION = "--json                  the same as JSON";
const ONLY_REPO_OPTIONS = ["--repo <owner/name>     only this repo", "--here                  only the repo you are in"];
const PREVIEW = "--yes                   do it; without this it only shows what would happen";

/** Every command, grouped the way README lists them. Usage, `--help` and dispatch all read this. */
const GROUPS: { title: string; commands: Record<string, Command> }[] = [
  {
    title: "Start here",
    commands: {
      setup: {
        about: "Set everything up and check it; safe to run again",
        options: [
          "--summary on|off        automatic summaries: uses your Claude quota and sends conversations to Anthropic",
          "--skip-sweep            do not collect conversations now",
        ],
        run: setup,
      },
    },
  },
  {
    title: "Look things up",
    commands: {
      search: {
        args: "<words>",
        about: "Keyword search, best first, each hit with its date and repo",
        options: [
          `--kind <kind>           only this kind: ${KINDS.join(", ")} (can be repeated)`,
          "--repo <owner/name>     put this repo's hits first; the others still show",
          "--here                  the same, for the repo you are in",
          "--since, --until <day>  YYYY-MM-DD, both days included",
          "--limit <n>             how many hits, 10 by default",
          JSON_OPTION,
        ],
        run: runSearch,
      },
      get: {
        args: "<kind> <ref>",
        about: "Print one hit in full; for a turn, the question and the reply around it (session prints all of a long one)",
        options: [`<kind>                  ${KINDS.join(", ")}`],
        run: runGet,
      },
      session: { args: "<id|ref>", about: "Print a whole conversation, oldest first", run: runSession },
      topics: { about: "List the topics, newest first; read one with get topic <id>", options: [...ONLY_REPO_OPTIONS, JSON_OPTION], run: runTopics },
      records: {
        about: "List the saved cards, newest first; read one with get record <id>",
        options: [...ONLY_REPO_OPTIONS, "--type <type>           decision, note, or any other type a card has", JSON_OPTION],
        run: runRecords,
      },
      entities: {
        about: "Which tables, APIs and queues the cards mention, and which repos read or write them",
        options: ["--product <name>        only this product", JSON_OPTION],
        run: runEntities,
      },
    },
  },
  {
    title: "Manage what is stored",
    commands: {
      summarize: {
        about: "Summarize conversations that have no summary yet; previews first",
        options: [
          "--since <day>           YYYY-MM-DD; the last 7 days by default",
          "--session <id|ref>      only this conversation, however old",
          "--again                 also what already has a summary: write it again",
          PREVIEW,
        ],
        run: runSummarize,
      },
      forget: {
        about: "Delete messages, and the summaries made from them, or one card; previews first",
        options: [
          "--session <id|ref>      a whole conversation",
          "--turn <ref>            one message",
          "--cwd <dir>             everything said in this directory and below",
          "--before <day>          everything before YYYY-MM-DD",
          "--excluded              what came from directories [capture] exclude leaves out",
          "--commands              shell commands run with ! and their output, and what Codex adds (AGENTS.md)",
          "--record <id>           one card; not combined with the others",
          PREVIEW,
        ],
        run: runForget,
      },
      redact: { about: "Mask secrets in what was stored before masking covered them; previews first", options: [PREVIEW], run: runRedact },
      sweep: {
        about: "Collect whatever is missing from every transcript of both tools",
        options: ["--again                 read them all from the start, for what an earlier version missed; brings back what 0.12 deleted"],
        run: sweepAll,
      },
      eval: {
        args: "<file.yaml>",
        about: "Measure how well search finds the answers in a case file",
        options: ["--suggest               print candidate cases drawn from the memory", "--limit <n>             how many hits count, 5 by default", JSON_OPTION],
        run: runEvalFile,
      },
    },
  },
  {
    title: "Used by the mem-save skill",
    commands: {
      record: {
        about: "Save one card; reads its JSON from stdin",
        options: [
          "type, title, body       required; type is decision, note, feature, runbook or your own word",
          "product, branch         text",
          ...CARD_LISTS.map(([name, , example]) => `${name.padEnd(23)} ${example}`),
          "supersedes              the id of the card this one replaces",
        ],
        run: addRecordFromStdin,
      },
    },
  },
];

function usage(): string {
  const groups = GROUPS.map(({ title, commands }) => {
    const lines = Object.entries(commands).map(([name, { args = "", about }]) => `  ${`${name} ${args}`.padEnd(21)} ${about}`);
    return `${title}\n${lines.join("\n")}`;
  });
  return `Usage: dm <command>, or dev-memory <command>\n\n${groups.join("\n\n")}\n\ndm <command> --help lists its options.`;
}

function commandUsage(name: string, { args, about, options = [] }: Command): string {
  const head = ["Usage: dm", name, args, options.some((option) => option.startsWith("--")) && "[options]"].filter(Boolean).join(" ");
  return [head, about, ...(options.length > 0 ? ["", ...options.map((option) => `  ${option}`)] : [])].join("\n");
}

async function main([name, ...args]: string[]): Promise<number> {
  if (name === undefined || ["help", "--help", "-h"].includes(name)) {
    print(usage());
    return 0;
  }
  const command = GROUPS.map(({ commands }) => commands).find((commands) => Object.hasOwn(commands, name))?.[name];
  if (!command) {
    console.error(`Unknown command: ${name}\n\n${usage()}`);
    return 2;
  }
  if (args.includes("--help") || args.includes("-h")) {
    print(commandUsage(name, command));
    return 0;
  }
  try {
    return await command.run(args);
  } catch (error) {
    const known = error instanceof SetupError ? error : databaseTrouble(error);
    if (known) {
      console.error(known.message);
      return 1;
    }
    const typed = error instanceof UsageError || String((error as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS");
    if (!typed) throw error;
    console.error(`${(error as Error).message}\n\n${commandUsage(name, command)}`);
    return 2;
  }
}

returnToStart();
process.exit(await main(process.argv.slice(2)));
