// Keyword search over the local index. Ranking is bm25 from FTS5 times a weight per kind:
// topic > record > summary > turn, and twice that for the repo the reader is in. A topic goes
// above a card because it answers "how far did it get", although nobody checked it: every topic and
// summary says so, in the list of hits and in the entry itself.
//
// Snippets come from the original text, never from the FTS body: the indexed body is
// pre-tokenized (Chinese split into bigrams), which is unreadable for a human.
import { sessionRef } from "../adapters/types";
import type { Database } from "bun:sqlite";
import { dayStart, localDay, localTime } from "./day";
import { KINDS, type Kind } from "./fts";
import { currentRepoId, currentRepoIds } from "./repo-id";
import { dm } from "./shim";
import { buildSearchQuery, visibleTerms } from "./tokenize";

export interface SearchHit {
  kind: Kind;
  ref: string;
  title: string;
  snippet: string;
  repoId: string | null;
  ts: string | null;
  /** The newer record that replaces this one: answering from an overturned decision is the mistake to avoid. */
  supersededBy: string | null;
  score: number;
}

export interface SearchOptions {
  limit?: number;
  /** Hits from this repo rank first; everything else still shows up. */
  repoId?: string | null;
  kinds?: Kind[];
  /** Local calendar days, YYYY-MM-DD, both ends included. */
  since?: string;
  until?: string;
  /** config.toml [renamed]: a hit stored under a repo's old name counts as, and shows, the name it has now. */
  renamed?: Record<string, string>;
}

const KIND_WEIGHT: Record<Kind, number> = { topic: 2.5, record: 2, summary: 1.5, turn: 1 };
export const DEFAULT_LIMIT = 10;
const SNIPPET_RADIUS = 60;

const ONE_REPO = "coalesce(e.repo_id, '') in (select value from json_each(?))"; // null would make the whole score null, and that sorts first
const MANY_REPOS = "exists (select 1 from json_each(e.repos) mine where lower(mine.value) in (select value from json_each(?)))";
/** Where each kind keeps when it is from, and how to ask whether it belongs to one of the repos in a JSON list. */
const STORED: Record<Kind, { ts: string; inRepo: string }> = {
  topic: { ts: "ts", inRepo: MANY_REPOS },
  record: { ts: "created_at", inRepo: MANY_REPOS },
  summary: { ts: "ts", inRepo: ONE_REPO },
  turn: { ts: "ts", inRepo: ONE_REPO },
};

/** When and where a hit is from, on one line: what lets a reader prefer the newer of two answers. */
export function hitMeta(hit: SearchHit): string {
  return [
    localDay(hit.ts),
    hit.repoId,
    hit.kind === "topic" || hit.kind === "summary" ? "AI-written, not reviewed" : null,
    hit.supersededBy ? `superseded by ${hit.supersededBy}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** FTS5's bm25 is negative and more negative means a better match; flip it so bigger is better. */
function relevance(bm25: number): number {
  return Math.max(0, -bm25);
}

/** The stretch of a text that has the most of the query in it, with every match marked; its start when none can be seen. */
export function makeSnippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const haystack = flat.toLowerCase();
  const matches: { start: number; end: number }[] = [];
  for (const term of visibleTerms(query)) {
    for (let at = haystack.indexOf(term); at !== -1; at = haystack.indexOf(term, at + term.length)) matches.push({ start: at, end: at + term.length });
  }
  if (matches.length === 0) return flat.slice(0, SNIPPET_RADIUS * 2) + (flat.length > SNIPPET_RADIUS * 2 ? " …" : "");
  matches.sort((one, other) => one.start - other.start || other.end - one.end);

  let best = { length: 0, inside: matches };
  matches.forEach((first, index) => {
    const inside = [first];
    for (let next = index + 1; next < matches.length && matches[next].end <= first.start + SNIPPET_RADIUS; next++) inside.push(matches[next]);
    const length = [...new Set(inside.map(({ start, end }) => haystack.slice(start, end)))].join("").length;
    if (length > best.length) best = { length, inside };
  });

  const from = Math.max(0, best.inside[0].start - SNIPPET_RADIUS);
  let shown = from > 0 ? "… " : "";
  let at = from;
  for (const { start, end } of merged(best.inside)) {
    shown += `${flat.slice(at, start)}[${flat.slice(start, end)}]`;
    at = end;
  }
  return `${shown}${flat.slice(at, at + SNIPPET_RADIUS)}${at + SNIPPET_RADIUS < flat.length ? " …" : ""}`;
}

/** Matches that overlap are one: 對帳 and 帳逾, in 對帳逾時. */
function merged(matches: { start: number; end: number }[]): { start: number; end: number }[] {
  const whole: { start: number; end: number }[] = [];
  for (const { start, end } of matches) {
    const last = whole.at(-1);
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else whole.push({ start, end });
  }
  return whole;
}

interface Source {
  title: string;
  body: string;
  repoId: string | null;
  ts: string | null;
  supersededBy: string | null;
}

function newerRecord(db: Database, id: string): string | null {
  const row = db.query("select id from record where supersedes = ? order by created_at desc limit 1").get(id) as { id: string } | null;
  return row?.id ?? null;
}

/** Stands where a topic's text was: it goes when something it was written from is deleted, and when it is new it is not there yet. */
function unwritten(): string {
  return `（這個主題還沒重寫。背景整理開著的話之後會補上；要馬上整理就跑 ${dm()} summarize）`;
}

/** "kind, since and until" */
export function inWords(names: string[]): string {
  return names.join(", ").replace(/, ([^,]+)$/, " and $1");
}

/** A card or a topic belongs to every repo it names, so searching from any of them ranks it first. */
function repoAmong(stored: string, repoId: string | null, renamed: Record<string, string>): string | null {
  const repos = currentRepoIds(stored, renamed);
  return (repoId && repos.includes(repoId) ? repoId : repos[0]) ?? null;
}

function describe(db: Database, kind: Kind, ref: string, repoId: string | null, renamed: Record<string, string>): Source {
  if (kind === "turn") {
    const row = db.query("select role, text, repo_id, ts from turn where id = ?").get(ref) as
      | { role: string; text: string; repo_id: string | null; ts: string | null }
      | null;
    if (!row) return { title: ref, body: "", repoId: null, ts: null, supersededBy: null };
    return {
      title: `${row.role === "user" ? "使用者" : "AI"}: ${row.text.replace(/\s+/g, " ").slice(0, 40)}`,
      body: row.text,
      repoId: row.repo_id,
      ts: row.ts,
      supersededBy: null,
    };
  }

  if (kind === "record") {
    const row = db.query("select * from record where id = ?").get(ref) as
      | (Named & { title: string; body: string; repos: string; created_at: string })
      | null;
    if (!row) return { title: ref, body: "", repoId: null, ts: null, supersededBy: null };
    return {
      title: row.title,
      body: `${row.body}\n${namedOn(row)}`,
      repoId: repoAmong(row.repos, repoId, renamed),
      ts: row.created_at,
      supersededBy: newerRecord(db, ref),
    };
  }

  if (kind === "summary") {
    const row = db.query("select title, body, repo_id, ts from summary where id = ?").get(ref) as
      | { title: string; body: string; repo_id: string | null; ts: string }
      | null;
    return { title: row?.title ?? ref, body: row?.body ?? "", repoId: row?.repo_id ?? null, ts: row?.ts ?? null, supersededBy: null };
  }

  kind satisfies "topic"; // a kind added later does not compile until it is handled above
  const row = db.query("select title, body, repos, ts from topic where id = ?").get(ref) as
    | { title: string; body: string; repos: string; ts: string }
    | null;
  if (!row) return { title: ref, body: "", repoId: null, ts: null, supersededBy: null };
  return { title: row.title, body: row.body || unwritten(), repoId: repoAmong(row.repos, repoId, renamed), ts: row.ts, supersededBy: null };
}

export function search(db: Database, query: string, options: SearchOptions = {}): SearchHit[] {
  const match = buildSearchQuery(query);
  if (!match) return [];

  const limit = options.limit ?? DEFAULT_LIMIT;
  const kinds = options.kinds?.length ? options.kinds : KINDS;

  const renamed = options.renamed ?? {};
  const repoId = currentRepoId(options.repoId ?? null, renamed);
  const names = [repoId, ...Object.keys(renamed).filter((old) => renamed[old] === repoId)];

  // Candidates per kind, not overall: there are hundreds of turns to every topic, and enough of them
  // match any common word to fill one shared list before a kind's weight is ever applied.
  const best = kinds.map((kind) => {
    const { ts, inRepo } = STORED[kind];
    const filters: [where: string, value: string][] = [["f.kind = ?", kind]];
    if (options.since) filters.push([`e.${ts} >= ?`, dayStart(options.since)]);
    if (options.until) filters.push([`e.${ts} < ?`, dayStart(options.until, 1)]);
    return {
      sql: `select * from (select f.*, ${repoId ? inRepo : "0"} as here from found f join ${kind} e on e.id = f.ref
                            where ${filters.map(([condition]) => condition).join(" and ")} order by bm25 * (1 + here) limit ?)`,
      params: [...(repoId ? [JSON.stringify(names)] : []), ...filters.map(([, value]) => value), limit],
    };
  });
  const rows = db
    .query(`with found as materialized (select kind, ref, bm25(fts) as bm25 from fts where fts match ?) ${best.map(({ sql }) => sql).join(" union all ")}`)
    .all(match, ...best.flatMap(({ params }) => params)) as { kind: Kind; ref: string; bm25: number; here: number }[];

  return rows
    .map((row) => {
      const source = describe(db, row.kind, row.ref, repoId, renamed);
      return {
        kind: row.kind,
        ref: row.ref,
        title: source.title,
        body: source.body,
        repoId: currentRepoId(source.repoId, renamed),
        ts: source.ts,
        supersededBy: source.supersededBy,
        score: relevance(row.bm25) * KIND_WEIGHT[row.kind] * (1 + row.here),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ body, ...hit }) => ({ ...hit, snippet: makeSnippet(body, query) }));
}

// Claude Code writes every text block of a reply as its own line, so one answer is often a dozen
// turns, and the one that matched can be "Now let me check the config". The exchange around it is
// what can be answered from. Measured on a real index: 90% of exchanges have 8 turns or fewer.
const EXCHANGE_TURNS = 12;
const TURN_CHARS = 1500;

interface TurnRow {
  id: string;
  host: string;
  session_id: string;
  line_no: number;
  role: string;
  ts: string | null;
  text: string;
  repo_id: string | null;
  branch: string | null;
}

function turnBlock(turn: TurnRow, whole: boolean, mark = ""): string {
  const label = `[${turn.role === "user" ? "使用者" : "AI"}${turn.ts ? ` ${localTime(turn.ts)}` : ""}${mark}]`;
  if (whole || turn.text.length <= TURN_CHARS) return `${label}\n${turn.text}`;
  return `${label}\n${turn.text.slice(0, TURN_CHARS)}\n… 還有 ${turn.text.length - TURN_CHARS} 字（get turn ${turn.id} 看全文）`;
}

function sessionHead(first: TurnRow, renamed: Record<string, string>): string {
  return [`${first.host} session ${first.session_id}`, localDay(first.ts), currentRepoId(first.repo_id, renamed), first.branch ? `branch ${first.branch}` : null]
    .filter(Boolean)
    .join(" · ");
}

/** The prompt at or before the hit and every turn up to the next prompt, the hit in full. */
function readExchange(db: Database, ref: string, renamed: Record<string, string>): string | null {
  const hit = db.query("select host, session_id, line_no from turn where id = ?").get(ref) as
    | { host: string; session_id: string; line_no: number }
    | null;
  if (!hit) return null;

  const scope = "host = ? and session_id = ? and role = 'user'";
  const start =
    (db.query(`select max(line_no) as n from turn where ${scope} and line_no <= ?`).get(hit.host, hit.session_id, hit.line_no) as { n: number | null }).n ??
    hit.line_no;
  const end = (db.query(`select min(line_no) as n from turn where ${scope} and line_no > ?`).get(hit.host, hit.session_id, start) as { n: number | null }).n;
  const turns = db
    .query(`select * from turn where host = ? and session_id = ? and line_no >= ? and line_no < ? order by line_no`)
    .all(hit.host, hit.session_id, start, end ?? Number.MAX_SAFE_INTEGER) as TurnRow[];

  const at = turns.findIndex((turn) => turn.id === ref);
  // A long run keeps the prompt, the hit with two turns either side, and how the reply ended.
  const shown =
    turns.length <= EXCHANGE_TURNS
      ? turns.map((_, index) => index)
      : [...new Set([0, at - 2, at - 1, at, at + 1, at + 2, turns.length - 1])].filter((index) => index >= 0 && index < turns.length).sort((a, b) => a - b);

  const parts = [sessionHead(turns[0], renamed)];
  let previous = -1;
  for (const index of shown) {
    if (index - previous > 1) parts.push(`… 中間略過 ${index - previous - 1} 段（session ${ref} 看整段對話）…`);
    parts.push(turnBlock(turns[index], index === at, index === at ? " ← 命中" : ""));
    previous = index;
  }
  return parts.join("\n\n");
}

/** On every summary and topic: nobody checked it, so a reader about to act on it knows where to look. */
const AI_WRITTEN = "（AI 自動整理，沒有人看過；要緊的事先對過原始對話。）\n";

/** A table, file or commit on a card is whatever the agent wrote: "a/b.ts", or {"repo": …, "path": …}. */
function sourceText(source: unknown): string {
  return source && typeof source === "object" ? Object.values(source).join(" ") : String(source);
}

/** What a card names, stored as JSON lists. */
interface Named {
  entities: string;
  files: string;
  commits: string;
}

function namedOn(card: Named): string {
  return [["提到", card.entities], ["檔案", card.files], ["commit", card.commits]]
    .map(([label, json]) => [label, (JSON.parse(json) as unknown[]).map(sourceText).join("、")])
    .filter(([, text]) => text)
    .map(([label, text]) => `${label}：${text}`)
    .join("\n");
}

/** What `memory_get` and `dev-memory get` show: the text, with when and where it came from. `renamed` as in SearchOptions. */
export function readEntry(db: Database, kind: Kind, ref: string, renamed: Record<string, string> = {}): string | null {
  if (kind === "turn") return readExchange(db, ref, renamed);

  if (kind === "record") {
    const row = db.query("select * from record where id = ?").get(ref) as
      | (Named & { title: string; type: string; body: string; author: string; repos: string; branch: string | null; supersedes: string | null; created_at: string })
      | null;
    if (!row) return null;
    const newer = newerRecord(db, ref);
    const lines = [
      row.title,
      [row.type, localDay(row.created_at), currentRepoIds(row.repos, renamed).join(", ") || null, row.branch ? `branch ${row.branch}` : null, `by ${row.author}`]
        .filter(Boolean)
        .join(" · "),
    ];
    if (row.supersedes) lines.push(`supersedes ${row.supersedes}`);
    if (newer) lines.push(`superseded by ${newer}: the decision changed, read that one`);
    return [lines.join("\n"), row.body, namedOn(row)].filter(Boolean).join("\n\n");
  }

  if (kind === "summary") {
    const row = db
      .query("select s.*, t.title as topic from summary s left join topic t on t.id = s.topic_id where s.id = ? and s.title is not null")
      .get(ref) as { title: string; body: string; day: string; repo_id: string | null; host: string; session_id: string; topic_id: string | null; topic: string | null } | null;
    if (!row) return null;
    const lines = [row.title, [row.day, currentRepoId(row.repo_id, renamed)].filter(Boolean).join(" · ")];
    if (row.topic_id) lines.push(`主題：${row.topic}（topic ${row.topic_id}）`);
    return `${lines.join("\n")}\n\n${row.body}\n\n${AI_WRITTEN}原始對話：${dm()} session ${row.host}:${row.session_id}`;
  }

  kind satisfies "topic";
  const row = db.query("select title, body, repos, ts from topic where id = ?").get(ref) as
    | { title: string; body: string; repos: string; ts: string }
    | null;
  if (!row) return null;
  const parts = db.query("select id, day, repo_id, title from summary where topic_id = ? order by ts desc").all(ref) as {
    id: string; day: string; repo_id: string | null; title: string;
  }[];
  const head = [`到 ${localDay(row.ts)}`, currentRepoIds(row.repos, renamed).join(", ")].filter(Boolean).join(" · ");
  const from = parts.map((part) => `- ${part.day}  ${part.title}${part.repo_id ? ` · ${currentRepoId(part.repo_id, renamed)}` : ""}  [summary ${part.id}]`);
  return `${row.title}\n${head}\n\n${row.body || unwritten()}\n\n${AI_WRITTEN}來自 ${parts.length} 則摘要，新的在前：\n${from.join("\n")}`;
}

/**
 * A whole conversation in order, from a turn ref, `<host>:<session>` or a bare session id. The
 * transcripts it came from are deleted after 30 days by default; after that this is the only way to reread one.
 */
export function readSession(db: Database, ref: string, renamed: Record<string, string> = {}): string | null {
  const { host, session } = sessionRef(ref);
  const turns = (
    host
      ? db.query("select * from turn where host = ? and session_id = ? order by line_no").all(host, session)
      : db.query("select * from turn where session_id = ? order by host, line_no").all(session)
  ) as TurnRow[];
  if (turns.length === 0) return null;
  return [sessionHead(turns[0], renamed), ...turns.map((turn) => turnBlock(turn, true))].join("\n\n");
}
