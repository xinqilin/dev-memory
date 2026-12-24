// The one command to run after installing the plugin.
//
// Everything it checks is something that has actually blocked someone: bun missing from PATH
// (hooks and the MCP server both start with it), a SQLite without FTS5, hooks that fail unseen.
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { ADAPTERS } from "../adapters";
import { skippedNote, sweep, totals, unreadable } from "./archive";
import { type Config, ensureConfig, homeDir, loadConfig, setConfigValues, configPath } from "./config";
import { hasFts5, openDb, schemaVersion, sqliteVersion } from "./db";
import { selectTurns, unmasked } from "./forget";
import { hookErrors, hookLogPath } from "./hook-log";
import { currentRepoId } from "./repo-id";
import { binDir, binDirOnPath, dm, writeShims } from "./shim";
import { autoSince, dueSummaries } from "./summary";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface SetupResult {
  checks: Check[];
  swept: number;
}

export interface SetupOptions {
  /** Turns the background summaries on or off; undefined leaves them as they are. */
  summary?: boolean;
  sweep?: boolean;
}

const MAC = process.platform === "darwin";

/** The line that puts `dm` on PATH, for the shell this person uses. */
function addToPath(): string {
  const profile = { zsh: "~/.zshrc", bash: MAC ? "~/.bash_profile" : "~/.bashrc" }[basename(process.env.SHELL ?? "")];
  return profile ? `echo 'export PATH="${binDir()}:$PATH"' >> ${profile}` : `把 ${binDir()} 加進 PATH`;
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

function checkSummary(db: Database, config: Config): Check {
  const name = "自動摘要";
  if (!config.summary.enabled) {
    return {
      name,
      ok: true,
      detail: `沒開：對話照樣存，但不會整理成摘要和主題\n            要開就跑 ${dm()} setup --summary on（在背景用你的 Claude 額度，對話遮過機密後會送給 Anthropic）`,
    };
  }
  const claude = Bun.which("claude");
  const missed = dueSummaries(db, { since: "1970-01-01", exclude: config.capture.exclude }).filter((due) => due.day < autoSince() || due.failures > 0);
  const first = missed.map((due) => due.day).sort()[0] ?? autoSince();
  const failed = (db.query("select count(*) as n from topic where stale = 1 and failures > 0").get() as { n: number }).n;
  const behind = [missed.length > 0 && `${missed.length} 段對話沒整理`, failed > 0 && `${failed} 個主題沒更新`].filter(Boolean).join("、");
  const { summaries, topics } = db
    .query("select (select count(*) from summary where title is not null) as summaries, (select count(*) from topic) as topics")
    .get() as { summaries: number; topics: number };
  return {
    name,
    ok: claude !== null,
    detail: claude ? `開著，對話遮過機密後送給 Anthropic，用 ${config.summary.model} 整理：${summaries} 則摘要、${topics} 個主題${behind ? `\n            背景只看最近 7 天。還有 ${behind}，要補就跑 ${dm()} summarize --since ${first}` : ""}` : "開著，但 PATH 裡找不到 claude，沒辦法整理",
    fix: claude ? undefined : `裝好 Claude Code 並登入，或用 ${dm()} setup --summary off 關掉`,
  };
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const checks: Check[] = [];
  await ensureConfig();
  if (options.summary !== undefined) await setConfigValues("summary", { enabled: options.summary });
  const config = await loadConfig();

  // 1. environment
  const bun = Bun.which("bun");
  checks.push({
    name: "bun",
    ok: bun !== null,
    detail: bun ? `${Bun.version}  ${bun}` : "PATH 裡找不到 bun",
    fix: bun ? undefined : `${MAC ? "brew install bun" : "照 https://bun.sh 安裝"}，然後確認新開的終端機 which bun 找得到`,
  });

  const git = Bun.which("git");
  checks.push({ name: "git", ok: git !== null, detail: git ?? "找不到 git", fix: git ? undefined : (MAC ? "xcode-select --install" : "用系統的套件管理員裝 git") });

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
  // The directories are named, so that a wrong one can be seen.
  const { exclude } = config.capture;
  const missing = exclude.filter((dir) => !existsSync(dir));
  const leftover = selectTurns(db, { excluded: exclude }).turns;
  checks.push({
    name: "排除的目錄",
    ok: leftover === 0,
    detail:
      leftover === 0
        ? `${exclude.length === 0 ? "" : `不收 ${exclude.join("、")}；`}沒有殘留的訊息${missing.length === 0 ? "" : `；這幾個目錄不存在，看看是不是打錯：${missing.join("、")}`}`
        : `還存著 ${leftover} 則來自排除目錄的訊息（包括 ~/.claude-mem 這類其他工具的自動 session）`,
    fix: leftover === 0 ? undefined : `${dm()} forget --excluded 先看會刪什麼，確定再加 --yes`,
  });
  const commandTurns = selectTurns(db, { commands: true }).turns;
  checks.push({
    name: "指令紀錄",
    ok: commandTurns === 0,
    detail: commandTurns === 0 ? "沒有殘留的 ! 指令紀錄" : `還存著 ${commandTurns} 則不是你說的話：用 ! 跑的指令跟輸出，或 Codex 自己加的 AGENTS.md，是舊版收進來的`,
    fix: commandTurns === 0 ? undefined : `${dm()} forget --commands 先看會刪什麼，確定再加 --yes`,
  });
  const secrets = unmasked(db);
  checks.push({
    name: "機密遮罩",
    ok: secrets.length === 0,
    detail:
      secrets.length === 0
        ? "認得出來的機密都遮過了"
        : `${secrets.length} 筆較早存的內容含疑似機密（${[...new Set(secrets.flatMap((entry) => entry.secrets))].join("、")}）`,
    fix: secrets.length === 0 ? undefined : `${dm()} redact 先看，確定再加 --yes 遮掉`,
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

  checks.push(checkSummary(db, config));

  // 3. the hooks, whose errors are otherwise invisible
  const failure = hookErrors()
    .filter(({ message }) => !message.includes(configPath())) // it has just been read, so whatever was wrong with it is not any more
    .at(-1);
  const recent = failure !== undefined && Date.now() - failure.at.getTime() < RECENT_FAILURE_MS;
  checks.push({
    name: "hook",
    ok: !recent,
    detail: recent ? `最近一次失敗 ${failure.at.toLocaleString("zh-TW", { hour12: false })}：${failure.message}` : "沒有失敗紀錄",
    fix: recent ? `完整紀錄在 ${hookLogPath()}` : undefined,
  });

  // 4. the command, for people who want to run it themselves
  writeShims();
  checks.push({
    name: "dm 指令",
    ok: true,
    detail: `${binDir()}/dm${binDirOnPath() ? "" : "（還不在 PATH，想自己下指令才需要）"}`,
    fix: binDirOnPath() ? undefined : `${addToPath()}，再開一個新的終端機`,
  });

  // 5. fill the index
  let swept = 0;
  if (options.sweep !== false) {
    const sweeping = await sweep(db, { exclude: config.capture.exclude });
    swept = totals(sweeping).inserted;
    const skipped = skippedNote(sweeping);
    if (skipped) checks.push({ name: "對話檔", ok: false, detail: skipped, fix: `看看這些檔案是誰的、能不能讀（ls -l），改好再跑一次 ${dm()} setup。工具會定期刪掉舊的對話檔，刪掉就收不到了` });
    const unread = (await unreadable()).map((host) => ADAPTERS[host].name).join("、");
    checks.push({
      name: "對話格式",
      ok: unread === "",
      detail: unread === "" ? "最近的對話檔讀得懂" : `${unread} 最近的對話檔裡讀不出任何訊息，可能是它換了格式`,
      fix: unread === "" ? undefined : `更新 dev-memory，再跑 ${dm()} sweep --again 把這段時間漏掉的補回來`,
    });
  }

  db.close();
  return { checks, swept };
}

export function formatSetup(result: SetupResult): string {
  const lines = result.checks.map((check) => {
    const head = `${check.ok ? "✓" : "✗"} ${check.name.padEnd(10)} ${check.detail}`;
    return check.fix ? `${head}\n            → ${check.fix}` : head;
  });

  lines.push("");
  lines.push(`索引：${result.swept > 0 ? `新增 ${result.swept} 則訊息` : "沒有新的對話要收"}`);

  const blocking = result.checks.filter((check) => !check.ok);
  lines.push("");
  lines.push(
    blocking.length === 0
      ? `都好了。對話會自動存；做出決定時 AI 會提議存成卡片，你點頭才存。`
      : `還有 ${blocking.length} 件事要處理，照上面的 → 做完再跑一次 ${dm()} setup。`,
  );
  return lines.join("\n");
}
