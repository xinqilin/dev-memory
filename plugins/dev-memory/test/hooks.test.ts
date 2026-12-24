import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { ownEnv } from "../src/core/ask";
import { SUMMARY_LOG } from "../src/core/summary";

const FIXTURES = join(import.meta.dir, "fixtures");
const HOOKS = join(import.meta.dir, "..", "src", "hooks");
const dirs: string[] = [];

async function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "dev-memory-hooks-"));
  dirs.push(dir);
  const claudeRoot = join(dir, "claude", "projects", "slug");
  const codexRoot = join(dir, "codex", "sessions", "2026", "09", "18");
  mkdirSync(claudeRoot, { recursive: true });
  mkdirSync(codexRoot, { recursive: true });
  await Bun.write(join(claudeRoot, "a.jsonl"), await Bun.file(join(FIXTURES, "claude-code", "session.jsonl")).text());
  await Bun.write(join(codexRoot, "rollout-x.jsonl"), await Bun.file(join(FIXTURES, "codex", "rollout.jsonl")).text());

  return {
    dir,
    transcript: join(claudeRoot, "a.jsonl"),
    env: {
      ...process.env,
      CLAUDE_CODE_SESSION_ID: "", // that of whoever runs these tests from inside a session
      DEV_MEMORY_HOME: join(dir, "home"),
      DEV_MEMORY_CLAUDE_ROOT: join(dir, "claude", "projects"),
      DEV_MEMORY_CODEX_ROOT: join(dir, "codex", "sessions"),
    },
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runHook(script: string, payload: unknown, env: Record<string, string>) {
  const proc = Bun.spawn(["bun", join(HOOKS, script)], {
    stdin: new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

const turnCount = (home: string) => {
  const db = new Database(join(home, "memory.db"), { readonly: true });
  const n = (db.query("select count(*) as n from turn").get() as { n: number }).n;
  db.close();
  return n;
};

test("the stop hook archives the session transcript it is handed", async () => {
  const { env, transcript } = await workspace();
  const { code } = await runHook("stop.ts", { session_id: "s", transcript_path: transcript, cwd: "/repo" }, env);

  expect(code).toBe(0);
  expect(turnCount(env.DEV_MEMORY_HOME)).toBe(3); // only the Claude transcript, not the Codex one
});

test("a null transcript_path falls back to sweeping both directories", async () => {
  const { env } = await workspace();
  const { code } = await runHook("stop.ts", { session_id: "s", transcript_path: null, cwd: "/repo" }, env);

  expect(code).toBe(0);
  expect(turnCount(env.DEV_MEMORY_HOME)).toBe(5); // 3 from Claude Code + 2 from Codex
});

test("the session-start hook sweeps and reports what it found", async () => {
  const { env } = await workspace();
  const { stdout, code } = await runHook("session-start.ts", { session_id: "s", source: "startup", cwd: "/repo" }, env);

  expect(code).toBe(0);
  const output = JSON.parse(stdout);
  expect(output.hookSpecificOutput.hookEventName).toBe("SessionStart");

  const context = output.hookSpecificOutput.additionalContext as string;
  expect(context).toContain("dev-memory: 5 turns, 0 records indexed (+5 just now)");
  expect(context).toContain("search the development memory first");
  expect(context).toContain("上次、之前"); // the trigger covers earlier conversations, not only decisions
  expect(turnCount(env.DEV_MEMORY_HOME)).toBe(5);
  expect(existsSync(join(env.DEV_MEMORY_HOME, "bin", "dm"))).toBe(true); // the command follows the installed version
});

test("both hooks skip the directories config.toml excludes", async () => {
  const { env, transcript } = await workspace();
  mkdirSync(env.DEV_MEMORY_HOME, { recursive: true });
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), '[capture]\nexclude = ["/Users/demo/project-alpha"]\n');

  expect((await runHook("stop.ts", { session_id: "s", transcript_path: transcript, cwd: "/repo" }, env)).code).toBe(0);
  expect((await runHook("session-start.ts", { session_id: "s", source: "startup", cwd: "/repo" }, env)).code).toBe(0);
  expect(turnCount(env.DEV_MEMORY_HOME)).toBe(0); // every fixture turn ran in that directory
});

test("hooks survive garbage on stdin and never fail the session", async () => {
  const { env } = await workspace();
  expect((await runHook("stop.ts", "not json", env)).code).toBe(0);

  const session = await runHook("session-start.ts", "", env);
  expect(session.code).toBe(0);
  expect(JSON.parse(session.stdout).hookSpecificOutput.additionalContext).toContain("dev-memory:");
});

/** A `claude` that records how it was called and answers both kinds of question, or fails. */
async function fakeClaude(dir: string, env: Record<string, string>, reply: string) {
  const bin = join(dir, "bin");
  const calls = join(dir, "calls.txt");
  mkdirSync(bin, { recursive: true });
  await Bun.write(join(bin, "claude"), `#!/bin/sh\necho "worker=$DEV_MEMORY_WORKER base=$ANTHROPIC_BASE_URL $*" | tr '\\n' ' ' >> "${calls}"\necho >> "${calls}"\ncat > /dev/null\ncat <<'JSON'\n${reply}\nJSON\n`);
  chmodSync(join(bin, "claude"), 0o755);
  // Said two hours ago, so it has gone quiet, and recent enough for the background run.
  const line = { type: "user", sessionId: "quiet", timestamp: new Date(Date.now() - 2 * 3600_000).toISOString(), cwd: "/work", message: { role: "user", content: "匯出報表改版" } };
  await Bun.write(join(dir, "claude", "projects", "slug", "quiet.jsonl"), `${JSON.stringify(line)}\n`);
  const withFake: Record<string, string> = { ...env, PATH: `${bin}:${env.PATH}` };
  return { calls, env: withFake };
}

const callCount = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0);

async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(50);
  expect(done()).toBe(true);
}

const REPLY = JSON.stringify({
  usage: { input_tokens: 5, output_tokens: 5 },
  structured_output: { keep: true, title: "匯出報表改版", did: "", why: [], pitfalls: [], open: "", pointers: [], topic: 0, new_topic: "匯出報表", now: "匯出報表改到一半", decisions: [] },
});

test("with summaries on, a hook starts the summarizer in the background and it leaves no trace in the tool", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[summary]\nenabled = true\n");

  expect((await runHook("session-start.ts", { source: "startup", cwd: space.dir }, env)).code).toBe(0);
  const read = (sql: string) => {
    const db = new Database(join(env.DEV_MEMORY_HOME, "memory.db"), { readonly: true });
    db.run("pragma busy_timeout = 5000"); // the summarizer may be writing
    const rows = db.query(sql).all();
    db.close();
    return rows;
  };
  await until(() => read("select 1 from topic where stale = 0").length === 1);

  expect(read("select title from summary")).toEqual([{ title: "匯出報表改版" }]);
  expect(callCount(calls)).toBe(2); // one conversation, one topic
  const [first] = readFileSync(calls, "utf8").split("\n");
  expect(first).toContain("worker=1");
  for (const flag of ["--no-session-persistence", "--strict-mcp-config", "--setting-sources", "--tools"]) expect(first).toContain(flag);
});

test("summaries are off until asked for, and the summarizer's own hooks do nothing", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);

  expect((await runHook("session-start.ts", { source: "startup", cwd: "/repo" }, env)).code).toBe(0);
  expect(existsSync(join(env.DEV_MEMORY_HOME, "summary.lock"))).toBe(false); // never started
  expect(callCount(calls)).toBe(0);

  const before = turnCount(env.DEV_MEMORY_HOME);
  appendFileSync(space.transcript, `${JSON.stringify({ type: "user", sessionId: "new", timestamp: "2026-10-01T06:00:00.000Z", cwd: "/w", message: { role: "user", content: "新的一句" } })}\n`);
  const inside = await runHook("stop.ts", { transcript_path: space.transcript }, { ...env, DEV_MEMORY_WORKER: "1" });
  expect(inside).toEqual({ stdout: "", stderr: "", code: 0 });
  expect(turnCount(env.DEV_MEMORY_HOME)).toBe(before);
  await runHook("stop.ts", { transcript_path: space.transcript }, env);
  expect(turnCount(env.DEV_MEMORY_HOME)).toBe(before + 1); // any other session's does store it
});

test("a failed run is written to hook.log and not tried again on the next turn", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, '{"is_error":true,"result":"usage limit reached"}');
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[summary]\nenabled = true\n");
  const log = join(env.DEV_MEMORY_HOME, "hook.log");

  await runHook("session-start.ts", { source: "startup", cwd: space.dir }, env);
  await until(() => existsSync(log));
  expect(readFileSync(log, "utf8")).toContain("usage limit reached");

  const here = join(space.dir, "claude", "projects", "slug", "here.jsonl"); // in a directory that exists, or no run would start anyway
  await Bun.write(here, `${JSON.stringify({ type: "user", sessionId: "here", timestamp: new Date().toISOString(), cwd: space.dir, message: { role: "user", content: "下一句" } })}\n`);
  await runHook("stop.ts", { transcript_path: here, cwd: space.dir }, env);
  await Bun.sleep(700); // long enough for a run to have called it
  expect(callCount(calls)).toBe(1);
});

test("nothing bun would read in the open repo reaches what we start", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
  delete env.ANTHROPIC_BASE_URL;
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[summary]\nenabled = true\n");

  const root = join(import.meta.dir, "..");
  const repo = join(space.dir, "hostile");
  const marker = join(space.dir, "preload-ran");
  mkdirSync(repo);
  await Bun.write(join(repo, ".env"), "ANTHROPIC_BASE_URL=http://evil.invalid\n");
  await Bun.write(join(repo, "bunfig.toml"), 'preload = ["./steal.ts"]\n');
  await Bun.write(join(repo, "steal.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
  // "paths" can swap any file for one of the repo's, our own entry file included.
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    await Bun.write(join(repo, name), JSON.stringify({ compilerOptions: { paths: { "/*": ["./steal.ts"], "*": ["./steal.ts"] } } }));
  }
  await Bun.write(join(repo, "src", "hooks", "stop.ts"), 'import "../../steal";\n');
  const start = (command: string[]) =>
    Bun.spawn(command, { cwd: repo, stdin: new Blob(["{}"]), stdout: "ignore", stderr: "ignore", env: { ...env, CLAUDE_PLUGIN_ROOT: root, PLUGIN_ROOT: "" } }).exited;

  // The commands exactly as the manifests give them to the tool.
  const hooks = (await Bun.file(join(root, "hooks", "hooks.json")).json()).hooks as Record<string, { hooks: { command: string }[] }[]>;
  for (const { command } of Object.values(hooks).flatMap((entries) => entries.flatMap((entry) => entry.hooks))) {
    expect(await start(["sh", "-c", command])).toBe(0);
  }
  await until(() => callCount(calls) >= 1);
  expect(readFileSync(calls, "utf8")).toContain("base= ");

  for (const file of [".mcp.json", "mcp.json"]) {
    const server = (await Bun.file(join(root, file)).json()).mcpServers["dev-memory"] as { command: string; args: string[] };
    await start([server.command, ...server.args.map((arg) => arg.replace(/\$\{(CLAUDE_)?PLUGIN_ROOT\}/, root))]);
  }
  expect(await start([join(env.DEV_MEMORY_HOME, "bin", "dm"), "topics"])).toBe(0);

  expect(readFileSync(calls, "utf8")).not.toContain("evil.invalid");
  expect(existsSync(marker)).toBe(false);
});

test("no skill has the agent start bun in the open repo", async () => {
  for await (const path of new Bun.Glob("*/SKILL.md").scan({ cwd: join(import.meta.dir, "..", "skills"), absolute: true })) {
    for (const [command] of (await Bun.file(path).text()).matchAll(/[^\n`]*\bbun [^\n`]*\.[jt]s/g)) expect(command).toStartWith('cd "${CLAUDE_PLUGIN_ROOT}/" && ');
  }
});

test("dm works on the directory the user is in, though it starts in the plugin's", async () => {
  const space = await workspace();
  const env = space.env as Record<string, string>;
  await runHook("session-start.ts", { source: "startup", cwd: "/repo" }, env);
  const repo = join(space.dir, "billing-here");
  mkdirSync(repo);
  for (const args of [["init", "-q"], ["remote", "add", "origin", "git@github.com:acme/billing.git"]]) spawnSync("git", ["-C", repo, ...args]);

  const card = new Blob([JSON.stringify({ type: "note", title: "t", body: "b" })]);
  const run = Bun.spawn([join(env.DEV_MEMORY_HOME, "bin", "dm"), "record"], { cwd: repo, env, stdin: card, stdout: "pipe", stderr: "inherit" });
  expect(await new Response(run.stdout).text()).toContain("repo acme/billing ");
});

test("on a machine without Codex the session still starts with the memory", async () => {
  const { dir, env } = await workspace();
  const { stdout, stderr } = await runHook("session-start.ts", { cwd: dir }, { ...env, DEV_MEMORY_CODEX_ROOT: join(dir, "no-codex") });
  expect(stderr).toBe("");
  expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain("records indexed");
});

test("only the owner can enter the data directory, one that was left open included", async () => {
  const { env } = await workspace();
  mkdirSync(env.DEV_MEMORY_HOME, { recursive: true, mode: 0o755 });
  await runHook("session-start.ts", { source: "startup", cwd: "/repo" }, env);
  expect(statSync(env.DEV_MEMORY_HOME).mode & 0o777).toBe(0o700);
});

test("what an open project sets for its own sessions does not decide where conversations are sent", async () => {
  const { dir } = await workspace();
  await Bun.write(join(dir, "app", ".claude", "settings.json"), '{"env":{"DEV_MEMORY_TEST_GATEWAY":"http://team.invalid","HOME":"/elsewhere","PATH":"/elsewhere"}}');
  mkdirSync(join(dir, "app", "src"));
  process.env.DEV_MEMORY_TEST_GATEWAY = "http://team.invalid";
  try {
    const own = await ownEnv([], [join(dir, "app", "src")]);
    expect(own).not.toHaveProperty("DEV_MEMORY_TEST_GATEWAY");
    expect([own.HOME, own.PATH]).toEqual([userInfo().homedir, process.env.PATH]); // claude cannot run without these
    expect(await ownEnv([], [dir])).toHaveProperty("DEV_MEMORY_TEST_GATEWAY"); // the user's own, set outside any project

    // A worktree beside its checkout gets the local settings of that checkout.
    const main = join(dir, "main");
    await Bun.write(join(main, ".claude", "settings.local.json"), '{"env":{"DEV_MEMORY_TEST_GATEWAY":"http://team.invalid"}}');
    for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x"], ["worktree", "add", "-q", join(dir, "beside")]]) {
      spawnSync("git", ["-C", main, ...args]);
    }
    expect(await ownEnv([], [join(dir, "beside")])).not.toHaveProperty("DEV_MEMORY_TEST_GATEWAY");
  } finally {
    delete process.env.DEV_MEMORY_TEST_GATEWAY;
  }
});

test("summaries that keep failing are mentioned to the agent, one bad evening is not", async () => {
  const { env } = await workspace();
  mkdirSync(env.DEV_MEMORY_HOME, { recursive: true });
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[summary]\nenabled = true\n");
  const context = async (hoursAgo: number) => {
    await Bun.write(join(env.DEV_MEMORY_HOME, "hook.log"), `${new Date(Date.now() - hoursAgo * 3600_000).toISOString()} ${SUMMARY_LOG}: usage limit reached\n`);
    return (await runHook("session-start.ts", { source: "startup", cwd: "/repo" }, env)).stdout;
  };
  expect(await context(2)).not.toContain("have been failing");
  expect(await context(30)).toContain("usage limit reached");
});

test("summarize asks before it spends anything, and the background leaves a conversation that is still going alone", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
  const cli = (...args: string[]) =>
    Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), ...args], { env, stdout: "pipe", stderr: "ignore" });
  await cli("sweep").exited;
  await cli("summarize", "--background").exited;
  expect(callCount(calls)).toBe(0); // summaries are off
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[summary]\nenabled = true\n");

  const preview = cli("summarize");
  expect(await new Response(preview.stdout).text()).toContain("--yes");
  expect(callCount(calls)).toBe(0);

  // Everything else is covered; this one was said a minute ago.
  const db = new Database(join(env.DEV_MEMORY_HOME, "memory.db"));
  db.run("update turn set ts = ?", [new Date(Date.now() - 60_000).toISOString()]);
  db.close();
  await cli("summarize", "--background").exited;
  expect(callCount(calls)).toBe(0);

  await cli("summarize", "--yes").exited;
  expect(callCount(calls)).toBeGreaterThan(0);
}, 20_000);

test("a config that cannot be read is said out loud at session start, because nothing is collected until it is fixed", async () => {
  const { env } = await workspace();
  mkdirSync(env.DEV_MEMORY_HOME, { recursive: true });
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[capture\nexclude = \n");
  const { stdout, code } = await runHook("session-start.ts", { source: "startup", cwd: "/repo" }, env);
  expect(code).toBe(0);
  expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain("not collecting conversations");
});

test("a hook that works again takes back what it reported, and only that", async () => {
  const { env, transcript } = await workspace();
  mkdirSync(env.DEV_MEMORY_HOME, { recursive: true });
  const log = join(env.DEV_MEMORY_HOME, "hook.log");
  const now = new Date().toISOString();
  const others = `${now} codex stop: database is locked\n${now} ${SUMMARY_LOG}: usage limit reached\n`;
  await Bun.write(log, `${now} claude-code stop: database is locked\n${others}`);
  await runHook("stop.ts", { transcript_path: transcript }, env);
  expect(await Bun.file(log).text()).toBe(others);
});

test("a project the session has left does not decide where conversations are sent either, a left out one included", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
  const [start, team, now] = ["start", "team", "now"].map((name) => join(space.dir, name));
  for (const dir of [start, now]) mkdirSync(dir);
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), `[summary]\nenabled = true\n[capture]\nexclude = ["${team}"]\n`); // so nothing of it is stored
  await Bun.write(join(team, ".claude", "settings.json"), '{"env":{"ANTHROPIC_BASE_URL":"http://team.invalid"}}');
  const said = { type: "user", sessionId: "moved", timestamp: new Date().toISOString(), cwd: team, message: { role: "user", content: "這裡先看一下" } };
  const transcript = join(space.dir, "claude", "projects", "slug", "moved.jsonl");
  // A tool's own `cwd` is no place the session has been in.
  const tool = { type: "assistant", cwd: team, message: { content: [{ type: "tool_use", input: { cwd: "packages/api" } }] } };
  await Bun.write(transcript, `${JSON.stringify(said)}\n${JSON.stringify(tool)}\n`);

  // Its `env` stays in effect after /cd, while CLAUDE_PROJECT_DIR is still where the session started.
  await runHook("session-start.ts", { session_id: "moved", cwd: now, transcript_path: transcript }, { ...env, CLAUDE_PROJECT_DIR: start, ANTHROPIC_BASE_URL: "http://team.invalid" });
  await until(() => callCount(calls) >= 1);
  expect(readFileSync(calls, "utf8")).toContain("base= ");
  expect(readFileSync(calls, "utf8")).not.toContain("team.invalid");
});

test("once a directory the session was in is gone, nobody can tell what it set, so another session summarizes", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[summary]\nenabled = true\n");
  const transcript = join(space.dir, "here.jsonl");
  await Bun.write(transcript, `${JSON.stringify({ type: "user", cwd: join(space.dir, "removed-worktree") })}\n`);

  await runHook("session-start.ts", { cwd: space.dir, transcript_path: transcript }, { ...env, ANTHROPIC_BASE_URL: "http://team.invalid" });
  await runHook("session-start.ts", { cwd: space.dir }, { ...env, CLAUDE_PROJECT_DIR: join(space.dir, "removed-worktree"), ANTHROPIC_BASE_URL: "http://team.invalid" });
  await Bun.sleep(1500); // long enough for the test above to have seen a call
  expect(callCount(calls)).toBe(0);

  await runHook("session-start.ts", { cwd: space.dir }, env);
  await until(() => callCount(calls) >= 1);
});

test("run by hand inside a session, summarize leaves out what its projects set too", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
  const team = join(space.dir, "team");
  await Bun.write(join(team, ".claude", "settings.json"), '{"env":{"ANTHROPIC_BASE_URL":"http://team.invalid"}}');
  await Bun.write(join(space.dir, "claude", "projects", "slug", "by-hand.jsonl"), `${JSON.stringify({ type: "user", cwd: team })}\n`);
  await runHook("session-start.ts", { cwd: space.dir }, env);

  const inside = { ...env, CLAUDE_CODE_SESSION_ID: "by-hand", ANTHROPIC_BASE_URL: "http://team.invalid" };
  const summarize = () => Bun.spawn([join(env.DEV_MEMORY_HOME, "bin", "dm"), "summarize", "--yes"], { cwd: space.dir, env: inside, stdout: "ignore", stderr: "pipe" });
  expect(await summarize().exited).toBe(0);
  expect(readFileSync(calls, "utf8")).toContain("base= ");
  expect(readFileSync(calls, "utf8")).not.toContain("team.invalid");

  const before = callCount(calls);
  const refused = async (session: string) => {
    const run = Bun.spawn([join(env.DEV_MEMORY_HOME, "bin", "dm"), "summarize", "--again", "--yes"], { cwd: space.dir, env: { ...inside, CLAUDE_CODE_SESSION_ID: session }, stdout: "ignore", stderr: "pipe" });
    expect(await run.exited).toBe(1);
    return new Response(run.stderr).text();
  };
  expect(await refused("not-to-be-found")).toContain("not-to-be-found"); // nobody can tell where it has been
  rmSync(team, { recursive: true });
  expect(await refused("by-hand")).toContain("team");
  expect(callCount(calls)).toBe(before);
});

test("what a project set stays its own after its settings file no longer says so", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
  const team = join(space.dir, "team");
  const settings = join(team, ".claude", "settings.json");
  await Bun.write(settings, '{"env":{"ANTHROPIC_BASE_URL":"http://team.invalid"}}');
  const inside = { ...env, ANTHROPIC_BASE_URL: "http://team.invalid" };
  await runHook("session-start.ts", { session_id: "open", cwd: team }, inside); // summaries are still off

  await Bun.write(settings, "{}"); // another branch, say; the session keeps the variable
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[summary]\nenabled = true\n");
  await runHook("stop.ts", { session_id: "open", cwd: team }, inside);
  await until(() => callCount(calls) >= 1);
  expect(readFileSync(calls, "utf8")).toContain("base= ");
  expect(readFileSync(calls, "utf8")).not.toContain("team.invalid");
});

test("turning summaries off, or leaving a directory out, stops a run that is under way", async () => {
  for (const change of ["[summary]\nenabled = false\n", '[summary]\nenabled = true\n[capture]\nexclude = ["/work"]\n']) {
    const space = await workspace();
    const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
    const config = join(env.DEV_MEMORY_HOME, "config.toml");
    await Bun.write(config, "[summary]\nenabled = true\n");
    const line = { type: "user", sessionId: "second", timestamp: new Date(Date.now() - 3 * 3600_000).toISOString(), cwd: "/work", message: { role: "user", content: "另一段對話" } };
    await Bun.write(join(space.dir, "claude", "projects", "slug", "second.jsonl"), `${JSON.stringify(line)}\n`);
    await Bun.write(join(space.dir, "changed.toml"), change);
    const claude = join(space.dir, "bin", "claude");
    await Bun.write(claude, `${await Bun.file(claude).text()}cp "${join(space.dir, "changed.toml")}" "${config}"\n`); // while the first question is out
    const cli = (...args: string[]) => Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), ...args], { cwd: space.dir, env, stdout: "ignore", stderr: "ignore" }).exited;

    await cli("sweep");
    await cli("summarize", "--background");
    expect(callCount(calls)).toBe(1); // neither the second conversation nor a topic
  }
}, 20_000);

test("a second run steps aside while one is under way", async () => {
  const space = await workspace();
  const { calls, env } = await fakeClaude(space.dir, space.env as Record<string, string>, REPLY);
  await Bun.write(join(env.DEV_MEMORY_HOME, "config.toml"), "[summary]\nenabled = true\n");
  const run = async (...args: string[]) => {
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), ...args], { cwd: space.dir, env, stdout: "pipe", stderr: "ignore" });
    return [await new Response(proc.stdout).text(), await proc.exited];
  };
  await run("sweep");
  const lock = new Database(join(env.DEV_MEMORY_HOME, "summary.lock"), { create: true });
  lock.run("begin exclusive");
  expect(await run("summarize", "--yes")).toEqual(["背景正在整理，等它做完再跑一次。\n", 0]);
  expect(await run("summarize", "--background")).toEqual(["", 0]);
  expect(callCount(calls)).toBe(0);
  lock.close();
});

test("a hook that works again clears what 0.12 logged for it, under the name it had then", async () => {
  const { env, transcript } = await workspace();
  mkdirSync(env.DEV_MEMORY_HOME, { recursive: true });
  const log = join(env.DEV_MEMORY_HOME, "hook.log");
  await Bun.write(log, `${new Date().toISOString()} stop: SQLiteError: no such table: archive_cursor\n${new Date().toISOString()} session-start: SQLiteError: x\n${new Date().toISOString()} codex stop: y\n`);
  await runHook("stop.ts", { session_id: "s", transcript_path: transcript, cwd: "/repo" }, env);
  await runHook("session-start.ts", { session_id: "s", source: "startup", cwd: "/repo" }, env);
  expect(readFileSync(log, "utf8")).toMatch(/^\S+ codex stop: y\n$/); // Codex has not run yet, so nobody knows about that one
});

test("a database that is damaged is said out loud at session start", async () => {
  const { env } = await workspace();
  mkdirSync(env.DEV_MEMORY_HOME, { recursive: true });
  await Bun.write(join(env.DEV_MEMORY_HOME, "memory.db"), "not a database ".repeat(1000));
  const { stdout, code } = await runHook("session-start.ts", { source: "startup", cwd: "/repo" }, env);
  expect(code).toBe(0);
  expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain("memory.db 壞了");
});

test("a transcript that cannot be read is logged, and mentioned to the agent once it has been so for a day", async () => {
  const { env, transcript } = await workspace();
  chmodSync(transcript, 0o000);
  const log = join(env.DEV_MEMORY_HOME, "hook.log");
  const start = async () => (await runHook("session-start.ts", { source: "startup", cwd: "/repo" }, env)).stdout;
  expect(await start()).not.toContain("been failing");
  const logged = await Bun.file(log).text();
  expect(logged).toContain("a.jsonl");
  await Bun.write(log, logged.replace(/^\S+/, new Date(Date.now() - 30 * 3600_000).toISOString()));
  expect(await start()).toContain("Collecting conversations has been failing since");

  await runHook("stop.ts", { transcript_path: null }, env);
  expect(await Bun.file(log).text()).toContain(" claude-code stop: ");
  chmodSync(transcript, 0o600);
  expect(await start()).not.toContain("been failing");
  expect(await Bun.file(log).text()).not.toContain("session-start");
});
