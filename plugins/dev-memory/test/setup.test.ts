import { afterEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, SetupError, configPath, ensureConfig, loadConfig, setConfigValues } from "../src/core/config";
import { storeTurns, unreadable } from "../src/core/archive";
import { openDb } from "../src/core/db";
import { hookLogPath, logHookError } from "../src/core/hook-log";
import { formatSetup, runSetup } from "../src/core/setup";

const dirs: string[] = [];
const originalHome = process.env.DEV_MEMORY_HOME;

function home() {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-setup-"));
  dirs.push(dir);
  process.env.DEV_MEMORY_HOME = dir;
  return dir;
}

afterEach(() => {
  process.env.DEV_MEMORY_HOME = originalHome;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a config value is edited in place, the comments and the rest of the file stay", async () => {
  home();
  await ensureConfig();
  await setConfigValues("summary", { model: "haiku" });
  const text = await Bun.file(configPath()).text();
  expect(text).toContain('model = "haiku"  # "haiku" | "sonnet"');
  expect(text.match(/model = /g)).toHaveLength(1); // replaced, not appended
  expect(text).toContain("exclude = []");
  expect((await loadConfig()).summary).toEqual({ enabled: false, model: "haiku" });
});

test("a fresh machine needs nothing but the plugin", async () => {
  home();
  const result = await runSetup({ sweep: false });
  expect(result.checks.find((check) => check.name === "本機索引")!.ok).toBe(true);
  expect(formatSetup(result)).toContain("都好了。");
});

test("the line that puts dm on PATH is for the shell in use", async () => {
  home();
  const { SHELL } = process.env;
  const fix = async (shell: string) => {
    process.env.SHELL = shell;
    return (await runSetup({ sweep: false })).checks.find((check) => check.name === "dm 指令")!.fix;
  };
  try {
    expect(await fix("/bin/zsh")).toContain(">> ~/.zshrc");
    expect(await fix("/usr/bin/bash")).toContain(">> ~/.bash");
    expect(await fix("/usr/bin/fish")).not.toContain("export"); // not its syntax
  } finally {
    if (SHELL === undefined) delete process.env.SHELL;
    else process.env.SHELL = SHELL;
  }
});

test("what a config still says about the team's doc repo is ignored", async () => {
  home();
  await Bun.write(configPath(), '[memory]\nrepo = "/work/docs"\n\n[repos]\n"acme/api" = "/work/api"\n\n[capture]\nexclude = ["/x"]\n');
  expect(await loadConfig()).toEqual({ ...DEFAULT_CONFIG, capture: { exclude: ["/x"] } });
});

test("a hook that failed this week is reported, with where to read the rest", async () => {
  home();
  const silence = spyOn(console, "error").mockImplementation(() => {});
  logHookError("stop", "database is locked");
  silence.mockRestore();

  const hook = (await runSetup({ sweep: false })).checks.find((check) => check.name === "hook")!;
  expect(hook.ok).toBe(false);
  expect(hook.detail).toContain("stop: database is locked");
  expect(hook.fix).toContain(hookLogPath());
});

test("a config that is fixed is no longer reported as broken", async () => {
  home();
  const silence = spyOn(console, "error").mockImplementation(() => {});
  await Bun.write(configPath(), '[capture]\nexclude = ["/work/a" "/work/b"]\n');
  const broken = await loadConfig().catch((error) => error);
  logHookError("session-start", broken);

  await Bun.write(configPath(), '[capture]\nexclude = ["/work/a", "/work/b"]\n');
  const hook = async () => (await runSetup({ sweep: false })).checks.find((check) => check.name === "hook")!;
  expect((await hook()).ok).toBe(true);

  logHookError("stop", "database is locked"); // anything else that went wrong still counts
  logHookError("session-start", broken);
  silence.mockRestore();
  expect((await hook()).detail).toContain("database is locked");
});

test("an old hook failure no longer counts", async () => {
  home();
  await Bun.write(hookLogPath(), "2026-01-02T03:04:05.000Z stop: database is locked\n");

  const hook = (await runSetup({ sweep: false })).checks.find((check) => check.name === "hook")!;
  expect(hook.ok).toBe(true);
});

test("turns stored before an exclusion, before masking or before ! commands were left out are reported with the command that clears them", async () => {
  const dir = home();
  await Bun.write(configPath(), '[capture]\nexclude = ["/work/customer-x"]\n');
  const db = openDb(join(dir, "memory.db"));
  const insert = db.prepare("insert into turn (id, host, session_id, line_no, role, text, cwd) values (?, 'claude-code', 's1', ?, 'user', ?, ?)");
  insert.run("claude-code:s1:1", 1, "客戶的設定", "/work/customer-x/api");
  insert.run("claude-code:s1:2", 2, `token ghp_${"a".repeat(36)}`, "/repo");
  insert.run("claude-code:s1:3", 3, "<bash-input>git status</bash-input>", "/repo");
  db.close();

  const checks = (await runSetup({ sweep: false })).checks;
  const leftover = checks.find((check) => check.name === "排除的目錄")!;
  expect(leftover.ok).toBe(false);
  expect(leftover.detail).toContain("1 則");
  expect(leftover.fix).toContain("forget --excluded");
  const masking = checks.find((check) => check.name === "機密遮罩")!;
  expect(masking.ok).toBe(false);
  expect(masking.detail).toContain("GitHub token");
  expect(masking.fix).toContain("redact");
  const commands = checks.find((check) => check.name === "指令紀錄")!;
  expect(commands.ok).toBe(false);
  expect(commands.detail).toContain("1 則");
  expect(commands.fix).toContain("forget --commands");
});

test("a directory seen under two repo names is reported until config.toml says it was a rename", async () => {
  const dir = home();
  const db = openDb(join(dir, "memory.db"));
  const insert = db.prepare(
    "insert into turn (id, host, session_id, line_no, ts, role, text, cwd, repo_id) values (?, 'claude-code', 's1', ?, ?, 'user', '寫報表', '/work/billing', ?)",
  );
  insert.run("claude-code:s1:1", 1, "2026-09-01T12:00:00.000Z", "acme/billing");
  insert.run("claude-code:s1:2", 2, "2026-10-01T12:00:00.000Z", "acme/billing-service");
  db.close();

  const check = async () => (await runSetup({ sweep: false })).checks.find((c) => c.name === "repo 名稱")!;
  const split = await check();
  expect(split.ok).toBe(false);
  expect(split.detail).toContain("acme/billing → acme/billing-service");
  expect(split.fix).toContain('"acme/billing" = "acme/billing-service"');

  await Bun.write(configPath(), '[renamed]\n"acme/billing" = "acme/billing-service"\n');
  expect((await check()).ok).toBe(true);
});

test("--summary turns the background summaries on and off, keeping the rest of the file", async () => {
  const dir = home();
  await ensureConfig();
  expect((await loadConfig()).summary).toEqual({ enabled: false, model: "sonnet" });

  await setConfigValues("summary", { enabled: true });
  const text = await Bun.file(configPath()).text();
  expect((await loadConfig()).summary).toEqual({ enabled: true, model: "sonnet" });
  expect(text.match(/^enabled = /gm)).toHaveLength(1);
  expect(text).toContain("# A repo renamed or moved"); // what follows the section is still there
  await setConfigValues("summary", { enabled: false });
  expect((await loadConfig()).summary.enabled).toBe(false);

  // A config written before summaries existed, and one where only the model was set by hand.
  await Bun.write(join(dir, "config.toml"), '[capture]\nexclude = ["/x"]\n');
  await setConfigValues("summary", { enabled: true });
  expect(await loadConfig()).toMatchObject({ capture: { exclude: ["/x"] }, summary: { enabled: true } });
  await Bun.write(join(dir, "config.toml"), '[summary]\nmodel = "haiku"\n\n[capture]\nexclude = ["/x"]\n');
  await setConfigValues("summary", { enabled: true });
  expect(await loadConfig()).toMatchObject({ capture: { exclude: ["/x"] }, summary: { enabled: true, model: "haiku" } });
});

test("setup says whether summaries are on, and that they need claude", async () => {
  home();
  const off = await runSetup({ sweep: false });
  expect(off.checks.find((check) => check.name === "自動摘要")).toMatchObject({ ok: true, detail: expect.stringContaining("--summary on") });

  const which = spyOn(Bun, "which").mockImplementation((name) => (name === "claude" ? null : `/usr/bin/${name}`));
  try {
    const on = await runSetup({ sweep: false, summary: true });
    expect(on.checks.find((check) => check.name === "自動摘要")).toMatchObject({ ok: false, fix: expect.stringContaining("Claude Code") });
  } finally {
    which.mockRestore();
  }
});

test("a section header with a comment, or on the first line, is edited rather than written twice", async () => {
  const dir = home();
  const path = join(dir, "config.toml");
  // The second is how README shows it.
  for (const before of ["[summary]\nenabled = false\n", '[capture]\nexclude = []\n\n[summary]                  # automatic summaries\nenabled = false # off\nmodel = "haiku"\n']) {
    await Bun.write(path, before);
    await setConfigValues("summary", { enabled: true });
    expect(await Bun.file(path).text()).toBe(before.replace("enabled = false # off", "enabled = true  # off").replace("enabled = false", "enabled = true"));
  }
  await Bun.write(path, "[summary]   # off by default\n\n# about the next one\n[capture]\nexclude = []\n");
  await setConfigValues("summary", { enabled: true });
  expect(await Bun.file(path).text()).toBe('[summary]   # off by default\nenabled = true\n\n# about the next one\n[capture]\nexclude = []\n');
});

test("an edit that would break the file is refused, and a broken file says which file it is", async () => {
  const dir = home();
  const path = join(dir, "config.toml");
  const inline = "summary = { enabled = false }\n"; // valid, but nothing a line editor can change
  await Bun.write(path, inline);
  await expect(setConfigValues("summary", { enabled: true })).rejects.toThrow(SetupError);
  expect(await Bun.file(path).text()).toBe(inline);

  await Bun.write(path, "[summary]\nenabled = true\nenabled = false\n");
  await expect(loadConfig()).rejects.toThrow(path);
});

test("a config from before summaries keeps them off", async () => {
  const dir = home();
  for (const old of ['[capture]\nexclude = []\n', '[summary]\nmodel = "opus"\n', '[summary]\nenabled = "yes"\n']) {
    await Bun.write(join(dir, "config.toml"), old);
    expect((await loadConfig()).summary.enabled).toBe(false);
  }
});

test("setup counts the conversations the background will not get to, and says how to have them summarized", async () => {
  home();
  const db = openDb();
  const said = (session: string, daysAgo: number) => ({
    id: `claude-code:${session}:1`, host: "claude-code" as const, sessionId: session, lineNo: 1,
    ts: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), role: "user" as const, text: "發票改版", cwd: "/work", repoId: null, branch: null,
  });
  storeTurns(db, [said("old", 30), said("new", 1)]);
  db.close();
  const which = spyOn(Bun, "which").mockReturnValue("/bin/claude"); // the machine the tests run on may have none
  const { checks } = await runSetup({ sweep: false, summary: true }).finally(() => which.mockRestore());
  const detail = checks.find((check) => check.name === "自動摘要")!.detail;
  expect(detail).toContain("還有 1 段對話沒整理");
  expect(detail).toMatch(/summarize --since \d{4}-\d{2}-\d{2}/);
});

test("the directories left out are named, so a wrong one shows", async () => {
  home();
  await Bun.write(configPath(), '[capture]\nexclude = ["/work/customer-x", "/work/customer-y"]\n');
  const check = (await runSetup({ sweep: false })).checks.find((check) => check.name === "排除的目錄")!;
  expect(check.detail).toContain("不收 /work/customer-x、/work/customer-y；");
});

test("transcripts in a form it cannot read are reported, since nothing else would say so", async () => {
  const dir = home();
  const { DEV_MEMORY_CLAUDE_ROOT, DEV_MEMORY_CODEX_ROOT } = process.env;
  process.env.DEV_MEMORY_CLAUDE_ROOT = join(dir, "claude");
  process.env.DEV_MEMORY_CODEX_ROOT = join(dir, "codex");
  const format = async () => (await runSetup()).checks.find((check) => check.name === "對話格式")!;
  try {
    expect((await format()).ok).toBe(true); // nothing there yet
    for (const n of [1, 2, 3]) await Bun.write(join(dir, "claude", "slug", `${n}.jsonl`), `${JSON.stringify({ kind: "said", by: "user", words: "改了格式" })}\n`);
    const changed = await format();
    expect(changed.ok).toBe(false);
    expect(changed.detail).toContain("Claude Code");
    expect(changed.fix).toContain("sweep --again");
    await Bun.write(join(dir, "claude", "slug", "4.jsonl"), `${JSON.stringify({ type: "user", sessionId: "s", cwd: null, message: { content: "認得的" } })}\n`);
    expect((await format()).ok).toBe(true);

    for (const n of [1, 2, 3, 4]) chmodSync(join(dir, "claude", "slug", `${n}.jsonl`), 0o000);
    const { checks } = await runSetup();
    expect(checks.find((check) => check.name === "對話格式")!.ok).toBe(true); // that is not what is wrong with them
    expect(checks.find((check) => check.name === "對話檔")).toBeUndefined(); // nothing new in them since they were read
    chmodSync(join(dir, "claude", "slug", "4.jsonl"), 0o600);
    await Bun.write(join(dir, "claude", "slug", "5.jsonl"), "x\n");
    chmodSync(join(dir, "claude", "slug", "5.jsonl"), 0o000);
    const result = await runSetup();
    expect(result.checks.find((check) => check.name === "對話檔")!.detail).toContain("5.jsonl");
    expect(formatSetup(result)).not.toContain("都好了");

    chmodSync(join(dir, "claude", "slug"), 0o000);
    const folder = await runSetup();
    chmodSync(join(dir, "claude", "slug"), 0o700);
    expect(folder.checks.find((check) => check.name === "對話檔")!.detail).toContain("slug");
  } finally {
    process.env.DEV_MEMORY_CLAUDE_ROOT = DEV_MEMORY_CLAUDE_ROOT ?? "";
    process.env.DEV_MEMORY_CODEX_ROOT = DEV_MEMORY_CODEX_ROOT ?? "";
    if (DEV_MEMORY_CLAUDE_ROOT === undefined) delete process.env.DEV_MEMORY_CLAUDE_ROOT;
    if (DEV_MEMORY_CODEX_ROOT === undefined) delete process.env.DEV_MEMORY_CODEX_ROOT;
  }
});

test("looking at the form of transcripts asks git nothing about their directories: for one in ~/Documents macOS asks, and waits for the answer", async () => {
  const dir = home();
  const { DEV_MEMORY_CLAUDE_ROOT, DEV_MEMORY_CODEX_ROOT } = process.env;
  process.env.DEV_MEMORY_CLAUDE_ROOT = join(dir, "claude");
  process.env.DEV_MEMORY_CODEX_ROOT = join(dir, "codex");
  const lines = [
    { type: "session_meta", payload: { id: "c", cwd: "/nowhere/start" } },
    { type: "turn_context", payload: { cwd: "/nowhere/Documents/codex" } },
    { type: "event_msg", payload: { type: "user_message", message: "認得的" } },
  ];
  await Bun.write(join(dir, "claude", "slug", "1.jsonl"), `${JSON.stringify({ type: "user", sessionId: "s", cwd: "/nowhere/Documents/chat", message: { content: "認得的" } })}\n`);
  await Bun.write(join(dir, "codex", "2026", "12", "24", "rollout-2026-c.jsonl"), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const git = spyOn(childProcess, "spawnSync");
  try {
    expect(await unreadable()).toEqual([]);
    expect(git.mock.calls.map((call) => String(call[1])).filter((args) => args.includes("/nowhere"))).toEqual([]);
  } finally {
    git.mockRestore();
    if (DEV_MEMORY_CLAUDE_ROOT === undefined) delete process.env.DEV_MEMORY_CLAUDE_ROOT;
    else process.env.DEV_MEMORY_CLAUDE_ROOT = DEV_MEMORY_CLAUDE_ROOT;
    if (DEV_MEMORY_CODEX_ROOT === undefined) delete process.env.DEV_MEMORY_CODEX_ROOT;
    else process.env.DEV_MEMORY_CODEX_ROOT = DEV_MEMORY_CODEX_ROOT;
  }
});

test("a database that is damaged says so, and what to do", async () => {
  const dir = home();
  await Bun.write(join(dir, "memory.db"), "not a database ".repeat(1000));
  const error = await runSetup({ sweep: false }).catch((thrown) => thrown);
  expect(error).toBeInstanceOf(SetupError);
  expect(error.message).toContain("壞了");
});
