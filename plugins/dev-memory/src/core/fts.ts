// The keyword index: one fts row per entry, its text cut up by tokenize.ts. What is searched for each
// kind is said here and nowhere else, so adding, replacing and rebuilding cannot disagree. Callers
// write the entry's own table first and then name the entry.
import type { Database } from "bun:sqlite";
import { tokenizeForIndex } from "./tokenize";

export const KINDS = ["topic", "record", "summary", "turn"] as const;
export type Kind = (typeof KINDS)[number];

// The tables, files and commits a card names, without the words around them that every card has.
const NAMED = `(select coalesce(group_concat(atom, char(10)), '') from json_tree(json_array(json(entities), json(files), json(commits)))
                where type = 'text' and key not in ('kind', 'access', 'repo'))`;

const TEXT: Record<Kind, { key: string; from: string }> = {
  topic: { key: "id", from: "title || char(10) || body as text from topic where true" },
  record: { key: "id", from: `title || char(10) || body || char(10) || ${NAMED} as text from record where true` },
  summary: { key: "id", from: "title || char(10) || body as text from summary where title is not null" },
  turn: { key: "id", from: "text from turn where true" },
};

/** For entries that are not in the index yet; without `refs`, every entry of that kind. */
export function addToIndex(db: Database, kind: Kind, refs?: string[]): void {
  const { key, from } = TEXT[kind];
  const sql = `select ${key} as ref, ${from}`;
  if (refs) indexRows(db, kind, `${sql} and ${key} in (select value from json_each(?))`, JSON.stringify(refs));
  else indexRows(db, kind, sql);
}

/** `sql` gives a ref and its text. Called with its own SQL only by the migrations, which have to keep working on the tables of their time. */
export function indexRows(db: Database, kind: Kind, sql: string, ...params: string[]): void {
  const rows = db.query(sql).all(...params) as { ref: string; text: string }[];
  const insert = db.prepare("insert into fts (body, kind, ref) values (?, ?, ?)");
  for (const row of rows) insert.run(tokenizeForIndex(row.text), kind, row.ref);
}

/** One pass over the index however many there are, because fts5 cannot look a row up by its ref. */
export function dropFromIndex(db: Database, kind: Kind, refs: string[]): void {
  db.run("delete from fts where rowid in (select rowid from fts where kind = ? and ref in (select value from json_each(?)))", [kind, JSON.stringify(refs)]);
}

/** After entries changed or went away. */
export function reindex(db: Database, kind: Kind, refs: string[]): void {
  dropFromIndex(db, kind, refs);
  addToIndex(db, kind, refs);
}
