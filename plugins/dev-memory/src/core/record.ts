// Cards: a decision or a note the user said yes to. The only thing in the memory a person has checked.
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { addToIndex } from "./fts";
import { repoIdFromDir } from "./repo-id";
import { redactJson, redactSecrets } from "./secrets";

export interface RecordInput {
  type: string; // decision | feature | runbook | ...
  title: string;
  body: string;
  product?: string | null;
  repos?: string[];
  branch?: string | null;
  entities?: unknown[];
  files?: unknown[];
  commits?: unknown[];
  supersedes?: string | null;
}

export interface StoredRecord extends Required<Omit<RecordInput, "product" | "branch" | "supersedes">> {
  id: string;
  author: string;
  product: string | null;
  branch: string | null;
  supersedes: string | null;
  contentHash: string;
  createdAt: string;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** ULID: sortable by time, and unique without asking the database. */
export function ulid(now = Date.now()): string {
  let time = "";
  for (let i = 9; i >= 0; i--) {
    time = CROCKFORD[(now / 32 ** (9 - i)) % 32 | 0] + time;
  }
  const random = crypto.getRandomValues(new Uint8Array(16));
  return time + Array.from(random.slice(0, 16), (byte) => CROCKFORD[byte % 32]).join("");
}

/** Of what is stored, so saving the same card twice is noticed even when part of it is masked. */
export function contentHash(input: RecordInput): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${input.type}\n${redactSecrets(input.title)}\n${redactSecrets(input.body)}`);
  return `sha256:${hasher.digest("hex")}`;
}

export function gitAuthor(cwd: string): string {
  const result = spawnSync("git", ["-C", cwd, "config", "user.name"], { encoding: "utf8" });
  const name = result.status === 0 ? result.stdout.trim() : "";
  return name || process.env.USER || "unknown";
}

function gitBranch(cwd: string): string | null {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

export interface AddRecordOptions {
  cwd?: string;
  now?: Date;
}

export function addRecord(db: Database, given: RecordInput, options: AddRecordOptions = {}): StoredRecord {
  const input: RecordInput = JSON.parse(redactJson(JSON.stringify(given)));
  const cwd = options.cwd ?? process.cwd();
  const repoId = repoIdFromDir(cwd);
  const record: StoredRecord = {
    id: ulid(options.now?.getTime()),
    author: gitAuthor(cwd),
    product: input.product ?? null,
    repos: (input.repos ?? (repoId ? [repoId] : [])).map((repo) => repo.toLowerCase()),
    branch: input.branch ?? gitBranch(cwd),
    type: input.type,
    title: input.title,
    body: input.body,
    entities: input.entities ?? [],
    files: input.files ?? [],
    commits: input.commits ?? [],
    supersedes: input.supersedes ?? null,
    contentHash: contentHash(input),
    createdAt: (options.now ?? new Date()).toISOString(),
  };

  db.transaction(() => {
    db.run(
      `insert into record (id, author, product, repos, branch, type, title, body, entities, files, commits, supersedes, content_hash, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.author,
        record.product,
        JSON.stringify(record.repos),
        record.branch,
        record.type,
        record.title,
        record.body,
        JSON.stringify(record.entities),
        JSON.stringify(record.files),
        JSON.stringify(record.commits),
        record.supersedes,
        record.contentHash,
        record.createdAt,
      ],
    );
    addToIndex(db, "record", [record.id]);
  })();

  return record;
}

/** Same title and body as an existing record: the author is saving the same thing twice. */
export function findByContentHash(db: Database, hash: string): string | null {
  const row = db.query("select id from record where content_hash = ?").get(hash) as { id: string } | null;
  return row?.id ?? null;
}
