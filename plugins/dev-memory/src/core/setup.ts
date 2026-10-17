// One command a teammate runs after installing the plugin.
//
// Everything it checks is something that has actually blocked someone: bun missing from PATH
// (hooks and the MCP server both start with it), a SQLite without FTS5, gh not logged in, and
// the memory repo path that used to be a hand-edited line in config.toml.
import type { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sweep, totals } from "./archive";
import { configPath, ensureConfig, homeDir, loadConfig } from "./config";
import { hasFts5, openDb, schemaVersion, sqliteVersion } from "./db";
import { selectTurns, unmaskedTurns } from "./forget";
import { hookLogPath, lastHookError } from "./hook-log";
import { currentRepoId } from "./repo-id";
import { binDir, binDirOnPath, writeShims } from "./shim";
import { sync } from "./sync";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface SetupResult {
  checks: Check[];
  repo: string | null;
  swept: number;
  synced: { records: number; pages: number } | null;
}

export interface SetupOptions {
  repo?: string;
  branch?: string;
  sweep?: boolean;
  sync?: boolean;
}

const RECENT_FAILURE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Directories that have turned up under two repo names, which is what a rename looks like once the
 * clone's remote is updated: the older name, and the newest one it should count as.
 */
function unlinkedRenames(db: Database, renamed: Record<string, string>): { old: string; now: string }[] {
  const rows = db
    .query("select cwd, repo_id from turn where cwd is not null and repo_id is not null group by cwd, repo_id order by cwd, max(ts)")
    .all() as { cwd: string; repo_id: string }[];
  const byDir = new Map<string, string[]>();
  for (const row of rows) byDir.set(row.cwd, [...(byDir.get(row.cwd) ?? []), row.repo_id]);

  const found = new Map<string, string>();
  for (const names of byDir.values()) {
    const now = names.at(-1)!;
    for (const old of names.slice(0, -1)) {
      if (currentRepoId(old, renamed) !== currentRepoId(now, renamed)) found.set(old, now);
    }
  }
  return [...found].map(([old, now]) => ({ old, now }));
}

function run(command: string, args: string[], cwd?: string): { ok: boolean; out: string } {
  const result = spawnSync(command, args, { encoding: "utf8", cwd });
  return { ok: result.status === 0, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
}

/**
 * Writes the memory repo into config.toml, keeping the comments around it. Bun can parse TOML
 * but not serialize it, so the file is edited line by line rather than round-tripped.
 */
export async function setMemoryRepo(repo: string, branch?: string): Promise<void> {
  const path = configPath();
  const text = (await Bun.file(path).exists()) ? await Bun.file(path).text() : "";

  if (!text.includes("[memory]")) {
    await Bun.write(path, `${text.trimEnd()}\n\n[memory]\nrepo = "${repo}"\nbranch = "${branch ?? "main"}"\n`);
    return;
  }

  const lines = text.split("\n");
  let inMemory = false;
  let wroteRepo = false;
  let wroteBranch = branch === undefined;

  const next = lines.map((line) => {
    if (line.trim().startsWith("[")) inMemory = line.trim() === "[memory]";
    if (!inMemory) return line;

    if (/^\s*repo\s*=/.test(line)) {
      wroteRepo = true;
      const comment = line.includes("#") ? `  ${line.slice(line.indexOf("#"))}` : "";
      return `repo = "${repo}"${comment}`;
    }
    if (branch !== undefined && /^\s*branch\s*=/.test(line)) {
      wroteBranch = true;
      return `branch = "${branch}"`;
    }
    return line;
  });

  if (!wroteRepo) next.push(`repo = "${repo}"`);
  if (!wroteBranch) next.push(`branch = "${branch}"`);
  await Bun.write(path, next.join("\n"));
}

function checkMemoryRepo(repo: string | null): Check[] {
  if (!repo) {
    // Not an error: without a team repo the memory is personal, and everything but submitting works.
    return [
      {
        name: "memory repo",
        ok: true,
        detail: "沒設定：個人模式，對話跟紀錄只存在本機\n            要分享給團隊時再跑 dev-memory setup --repo <clone 的路徑>",
      },
    ];
  }

  const checks: Check[] = [];
  const inRepo = run("git", ["-C", repo, "rev-parse", "--is-inside-work-tree"]);
  if (!inRepo.ok) {
    checks.push({ name: "memory repo", ok: false, detail: `${repo} 不是 git repo`, fix: "確認路徑，或先 git clone" });
    return checks;
  }

  const origin = run("git", ["-C", repo, "remote", "get-url", "origin"]);
  checks.push({
    name: "memory repo",
    ok: origin.ok,
    detail: origin.ok ? `${repo}\n            ${origin.out}` : `${repo}（沒有 origin remote）`,
    fix: origin.ok ? undefined : "git remote add origin <團隊 repo 的網址>",
  });

  const scaffolded = ["schema.md", "README.md", "records"].every((entry) => existsSync(join(repo, entry)));
  checks.push({
    name: "repo 結構",
    ok: scaffolded,
    detail: scaffolded ? "schema.md、README.md、records/ 都在" : "還沒有 schema.md / README.md / records/",
    fix: scaffolded ? undefined : `dev-memory init-repo ${repo}`,
  });

  return checks;
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const checks: Check[] = [];
  await ensureConfig();
  if (options.repo) await setMemoryRepo(options.repo, options.branch);
  const config = await loadConfig();
  const repo = config.memory.repo;

  // 1. environment
  const bun = Bun.which("bun");
  checks.push({
    name: "bun",
    ok: bun !== null,
    detail: bun ? `${Bun.version}  ${bun}` : "PATH 裡找不到 bun",
    fix: bun ? undefined : "brew install bun，然後確認新開的終端機 which bun 找得到",
  });

  const git = Bun.which("git");
  checks.push({ name: "git", ok: git !== null, detail: git ?? "找不到 git", fix: git ? undefined : "xcode-select --install" });

  // gh only opens PRs, so personal mode does not need it.
  const gh = Bun.which("gh");
  const ghAuth = gh ? run("gh", ["auth", "status"]) : { ok: false, out: "" };
  const ghReady = gh !== null && ghAuth.ok;
  checks.push({
    name: "gh",
    ok: ghReady || !repo,
    detail: (!gh ? "找不到 gh" : ghAuth.ok ? "已登入" : "裝好了但還沒登入") + (!ghReady && !repo ? "（個人模式用不到）" : ""),
    fix: ghReady || !repo ? undefined : !gh ? "brew install gh && gh auth login" : "gh auth login",
  });

  // 2. local index
  const db = openDb();
  const fts5 = hasFts5(db);
  checks.push({
    name: "本機索引",
    ok: fts5,
    detail: `${homeDir()}  (schema v${schemaVersion(db)}, SQLite ${sqliteVersion(db)})`,
    fix: fts5 ? undefined : "這個 SQLite 沒有 FTS5，中文搜尋無法運作",
  });

  // An exclusion, masking and leaving out `!` commands only cover what is collected next; what came in before stays until removed.
  const leftover = selectTurns(db, { excluded: config.capture.exclude }).turns;
  checks.push({
    name: "排除的目錄",
    ok: leftover === 0,
    detail: leftover === 0 ? "沒有殘留的對話" : `還存著 ${leftover} 筆來自排除目錄的對話（包括 ~/.claude-mem 這類其他工具的自動 session）`,
    fix: leftover === 0 ? undefined : "dev-memory forget --excluded 先看會刪什麼，確定再加 --yes",
  });
  const commandTurns = selectTurns(db, { commands: true }).turns;
  checks.push({
    name: "指令紀錄",
    ok: commandTurns === 0,
    detail: commandTurns === 0 ? "沒有殘留的 ! 指令紀錄" : `還存著 ${commandTurns} 筆用 ! 跑的指令跟輸出，是這個版本之前收進來的`,
    fix: commandTurns === 0 ? undefined : "dev-memory forget --commands 先看會刪什麼，確定再加 --yes",
  });
  const unmasked = unmaskedTurns(db);
  checks.push({
    name: "機密遮罩",
    ok: unmasked.length === 0,
    detail:
      unmasked.length === 0
        ? "存著的對話都遮過了"
        : `${unmasked.length} 筆較早收進來的對話含疑似機密（${[...new Set(unmasked.flatMap((turn) => turn.kinds))].join("、")}）`,
    fix: unmasked.length === 0 ? undefined : "dev-memory redact 先看，確定再加 --yes 遮掉",
  });
  const splits = unlinkedRenames(db, config.renamed);
  checks.push({
    name: "repo 名稱",
    ok: splits.length === 0,
    detail:
      splits.length === 0
        ? "每個目錄都只有一個 repo 名稱"
        : `同一個目錄先後出現兩個 repo 名稱：${splits.map(({ old, now }) => `${old} → ${now}`).join("、")}`,
    fix:
      splits.length === 0
        ? undefined
        : `是改名的話，在 config.toml 加上 [renamed] 一段，寫 ${splits.map(({ old, now }) => `"${old}" = "${now}"`).join("、")}`,
  });

  // 3. memory repo
  checks.push(...checkMemoryRepo(repo));

  // 4. the hooks, whose errors are otherwise invisible
  const failure = lastHookError();
  const recent = failure !== null && Date.now() - failure.at.getTime() < RECENT_FAILURE_MS;
  checks.push({
    name: "hook",
    ok: !recent,
    detail: recent ? `最近一次失敗 ${failure.at.toLocaleString("zh-TW", { hour12: false })}：${failure.message}` : "最近 7 天沒有失敗",
    fix: recent ? `完整紀錄在 ${hookLogPath()}` : undefined,
  });

  // 5. the command, for people who want to run it themselves
  writeShims();
  checks.push({
    name: "dm 指令",
    ok: true,
    detail: `${binDir()}/dm${binDirOnPath() ? "" : "（還不在 PATH，想自己下指令才需要）"}`,
    fix: binDirOnPath() ? undefined : `echo 'export PATH="${binDir()}:$PATH"' >> ~/.zshrc，再開一個新的終端機`,
  });

  // 6. fill the index
  let swept = 0;
  if (options.sweep !== false) {
    swept = totals(await sweep(db, { exclude: config.capture.exclude })).inserted;
  }

  let synced: SetupResult["synced"] = null;
  if (repo && options.sync !== false && checks.every((check) => check.name !== "memory repo" || check.ok)) {
    try {
      const result = sync(db, repo, { branch: config.memory.branch });
      synced = { records: result.records.imported, pages: result.pages.imported };
    } catch {
      // offline, or no access yet: setup should still finish and say what is left to do
      checks.push({ name: "sync", ok: false, detail: "這次沒同步成功（可能離線或還沒有權限）", fix: "之後再跑 dev-memory sync" });
    }
  }

  db.close();
  return { checks, repo, swept, synced };
}

export function formatSetup(result: SetupResult): string {
  const lines = result.checks.map((check) => {
    const head = `${check.ok ? "✓" : "✗"} ${check.name.padEnd(10)} ${check.detail}`;
    return check.fix ? `${head}\n            → ${check.fix}` : head;
  });

  lines.push("");
  lines.push(`索引：${result.swept > 0 ? `新增 ${result.swept} 筆對話` : "沒有新的對話要收"}`);
  if (result.synced) lines.push(`同步：匯入 ${result.synced.records} 筆紀錄、${result.synced.pages} 個頁面`);

  const blocking = result.checks.filter((check) => !check.ok);
  lines.push("");
  lines.push(
    blocking.length === 0
      ? `都好了${result.repo ? "" : "（個人模式）"}。對話會自動存；做出決定時 AI 會提議存成卡片，你點頭才存。`
      : `還有 ${blocking.length} 件事要處理，照上面的 → 做完再跑一次 dev-memory setup。`,
  );
  return lines.join("\n");
}
