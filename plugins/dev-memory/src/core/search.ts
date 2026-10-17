// Keyword search over the local index. Ranking is bm25 from FTS5, then the scope rules from
// PLAN.md: wiki page > record > raw turn, and same repo before everything else.
//
// Snippets come from the original text, never from the FTS body: the indexed body is
// pre-tokenized (Chinese split into bigrams), which is unreadable for a human.
import type { Database } from "bun:sqlite";
import { currentRepoId } from "./repo-id";
import { buildSearchQuery, queryTerms } from "./tokenize";

export type Kind = "page" | "record" | "turn";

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

const KIND_WEIGHT: Record<Kind, number> = { page: 3, record: 2, turn: 1 };
const SNIPPET_RADIUS = 60;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The UTC instant a local calendar day starts at, because turns and records are stamped in UTC. */
export function dayStart(day: string, plusDays = 0): string {
  if (!DAY.test(day)) throw new Error(`a date looks like 2026-10-01, not "${day}"`);
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date + plusDays).toISOString();
}

/** The calendar day the author saw: in UTC, a Taipei morning before 08:00 would read as yesterday. */
export function localDay(ts: string | null): string | null {
  if (!ts || DAY.test(ts)) return ts;
  const at = new Date(ts);
  if (Number.isNaN(at.getTime())) return ts;
  return [at.getFullYear(), String(at.getMonth() + 1).padStart(2, "0"), String(at.getDate()).padStart(2, "0")].join("-");
}

function localTime(ts: string): string {
  const at = new Date(ts);
  return Number.isNaN(at.getTime()) ? ts : `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** When and where a hit is from, on one line: what lets a reader prefer the newer of two answers. */
export function hitMeta(hit: SearchHit): string {
  return [localDay(hit.ts), hit.repoId, hit.supersededBy ? `superseded by ${hit.supersededBy}` : null].filter(Boolean).join(" · ");
}

/** FTS5's bm25 is negative and more negative means a better match; flip it so bigger is better. */
function relevance(bm25: number): number {
  return Math.max(0, -bm25);
}

export function makeSnippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const terms = queryTerms(query);
  const haystack = flat.toLowerCase();

  let at = -1;
  let hit = "";
  for (const term of terms) {
    const index = haystack.indexOf(term.toLowerCase());
    if (index !== -1 && (at === -1 || index < at)) {
      at = index;
      hit = flat.slice(index, index + term.length);
    }
  }
  if (at === -1) return flat.slice(0, SNIPPET_RADIUS * 2) + (flat.length > SNIPPET_RADIUS * 2 ? " …" : "");

  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(flat.length, at + hit.length + SNIPPET_RADIUS);
  return `${start > 0 ? "… " : ""}${flat.slice(start, at)}[${hit}]${flat.slice(at + hit.length, end)}${end < flat.length ? " …" : ""}`;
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

function describe(db: Database, kind: Kind, ref: string): Source {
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
    const row = db.query("select title, body, repos, created_at from record where id = ?").get(ref) as
      | { title: string; body: string; repos: string; created_at: string }
      | null;
    if (!row) return { title: ref, body: "", repoId: null, ts: null, supersededBy: null };
    return {
      title: row.title,
      body: row.body,
      repoId: (JSON.parse(row.repos) as string[])[0] ?? null,
      ts: row.created_at,
      supersededBy: newerRecord(db, ref),
    };
  }

  const row = db.query("select title, body, updated from page where path = ?").get(ref) as
    | { title: string | null; body: string; updated: string | null }
    | null;
  return { title: row?.title ?? ref, body: row?.body ?? "", repoId: null, ts: row?.updated ?? null, supersededBy: null };
}

export function search(db: Database, query: string, options: SearchOptions = {}): SearchHit[] {
  const match = buildSearchQuery(query);
  if (!match) return [];

  const limit = options.limit ?? 10;
  const kinds = options.kinds ?? (["page", "record", "turn"] as Kind[]);

  // Only a time filter needs the rows behind the index, so a plain search stays a pure FTS query.
  // Pages carry a calendar day and turns and records a UTC instant, so each is compared in its own terms.
  const filters: string[] = [];
  const params: (string | number)[] = [];
  if (options.since) {
    filters.push("case f.kind when 'page' then substr(p.updated, 1, 10) >= ? else coalesce(t.ts, r.created_at) >= ? end");
    params.push(options.since, dayStart(options.since));
  }
  if (options.until) {
    filters.push("case f.kind when 'page' then substr(p.updated, 1, 10) <= ? else coalesce(t.ts, r.created_at) < ? end");
    params.push(options.until, dayStart(options.until, 1));
  }
  const joins = filters.length
    ? `left join turn t on f.kind = 'turn' and t.id = f.ref
         left join record r on f.kind = 'record' and r.id = f.ref
         left join page p on f.kind = 'page' and p.path = f.ref`
    : "";

  const rows = db
    .query(
      `select f.kind as kind, f.ref as ref, bm25(fts) as bm25
         from fts f
         ${joins}
        where fts match ? and f.kind in (${kinds.map(() => "?").join(", ")})${filters.map((filter) => ` and ${filter}`).join("")}
        order by bm25(fts)
        limit ?`,
    )
    .all(match, ...kinds, ...params, limit * 5) as { kind: Kind; ref: string; bm25: number }[];

  const renamed = options.renamed ?? {};
  const repoId = currentRepoId(options.repoId ?? null, renamed);
  return rows
    .map((row) => {
      const source = describe(db, row.kind, row.ref);
      const hitRepo = currentRepoId(source.repoId, renamed);
      const sameRepo = repoId && hitRepo === repoId ? 2 : 1;
      return {
        kind: row.kind,
        ref: row.ref,
        title: source.title,
        snippet: makeSnippet(source.body, query),
        repoId: hitRepo,
        ts: source.ts,
        supersededBy: source.supersededBy,
        score: relevance(row.bm25) * KIND_WEIGHT[row.kind] * sameRepo,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** Full text behind a hit, nothing around it. */
export function get(db: Database, kind: Kind, ref: string): string | null {
  const table = { turn: ["text", "turn", "id"], record: ["body", "record", "id"], page: ["body", "page", "path"] }[kind];
  const row = db.query(`select ${table[0]} as body from ${table[1]} where ${table[2]} = ?`).get(ref) as { body: string } | null;
  return row?.body ?? null;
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

function sessionHead(first: TurnRow): string {
  return [`${first.host} session ${first.session_id}`, localDay(first.ts), first.repo_id, first.branch ? `branch ${first.branch}` : null]
    .filter(Boolean)
    .join(" · ");
}

/** The prompt at or before the hit and every turn up to the next prompt, the hit in full. */
function readExchange(db: Database, ref: string): string | null {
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

  const parts = [sessionHead(turns[0])];
  let previous = -1;
  for (const index of shown) {
    if (index - previous > 1) parts.push(`… 中間略過 ${index - previous - 1} 段 …`);
    parts.push(turnBlock(turns[index], index === at, index === at ? " ← 命中" : ""));
    previous = index;
  }
  return parts.join("\n\n");
}

/** What `memory_get` and `dev-memory get` show: the text, with when and where it came from. */
export function readEntry(db: Database, kind: Kind, ref: string): string | null {
  if (kind === "turn") return readExchange(db, ref);

  if (kind === "record") {
    const row = db.query("select * from record where id = ?").get(ref) as
      | { title: string; type: string; body: string; repos: string; branch: string | null; status: string; supersedes: string | null; created_at: string }
      | null;
    if (!row) return null;
    const newer = newerRecord(db, ref);
    const lines = [
      row.title,
      [row.type, localDay(row.created_at), (JSON.parse(row.repos) as string[]).join(", ") || null, row.branch ? `branch ${row.branch}` : null, row.status]
        .filter(Boolean)
        .join(" · "),
    ];
    if (row.supersedes) lines.push(`supersedes ${row.supersedes}`);
    if (newer) lines.push(`superseded by ${newer}: the decision changed, read that one`);
    return `${lines.join("\n")}\n\n${row.body}`;
  }

  const row = db.query("select path, updated, body from page where path = ?").get(ref) as
    | { path: string; updated: string | null; body: string }
    | null;
  if (!row) return null;
  return `${row.path}${row.updated ? ` · updated ${row.updated}` : ""}\n\n${row.body}`;
}

/**
 * A whole conversation in order, from a turn ref, `<host>:<session>` or a bare session id. The
 * transcripts it came from are deleted after 30 days by default; after that this is the only way to reread one.
 */
export function readSession(db: Database, ref: string): string | null {
  const [host, session] = /^(claude-code|codex):([^:]+)/.exec(ref)?.slice(1) ?? [null, ref];
  const turns = (
    host
      ? db.query("select * from turn where host = ? and session_id = ? order by line_no").all(host, session)
      : db.query("select * from turn where session_id = ? order by host, line_no").all(session)
  ) as TurnRow[];
  if (turns.length === 0) return null;
  return [sessionHead(turns[0]), ...turns.map((turn) => turnBlock(turn, true))].join("\n\n");
}
