import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseClaudeTranscript } from "../src/adapters/claude-code";
import { parseCodexRollout } from "../src/adapters/codex";

const FIXTURES = join(import.meta.dir, "fixtures");
const read = (...parts: string[]) => Bun.file(join(FIXTURES, ...parts)).text();
const stubRepo = () => "example-org/example-repo";

describe("claude-code adapter", () => {
  test("keeps only what the author and the agent actually said", async () => {
    const turns = parseClaudeTranscript(await read("claude-code", "session.jsonl"), { resolveRepoId: stubRepo });

    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ["user", "匯出報表失敗時不要整批中斷，改成記下來繼續跑"],
      ["agent", "決定：單筆失敗寫進 failedRows，整批照跑；放棄原本的整批 rollback"],
      ["user", "順便把 retry 次數設成 3"], // the system-reminder block is stripped, the prompt stays
    ]);
  });

  test("ids carry the file line number, so a broken line does not shift them", async () => {
    const turns = parseClaudeTranscript(await read("claude-code", "session.jsonl"), { resolveRepoId: stubRepo });
    expect(turns.map((t) => t.id)).toEqual([
      "claude-code:sess-fixture-1:1",
      "claude-code:sess-fixture-1:6",
      "claude-code:sess-fixture-1:12",
    ]);
  });

  test("carries cwd, branch, repo and timestamp", async () => {
    const [first] = parseClaudeTranscript(await read("claude-code", "session.jsonl"), { resolveRepoId: stubRepo });
    expect(first).toMatchObject({
      host: "claude-code",
      sessionId: "sess-fixture-1",
      cwd: "/Users/demo/project-alpha",
      branch: "feature/export-report",
      repoId: "example-org/example-repo",
      ts: "2026-09-18T01:00:00.000Z",
    });
  });

  test("resolves the repo once per cwd", async () => {
    let calls = 0;
    parseClaudeTranscript(await read("claude-code", "session.jsonl"), {
      resolveRepoId: () => {
        calls++;
        return null;
      },
    });
    expect(calls).toBe(1);
  });

  test("startLineNo supports reading a chunk from the middle of a file", () => {
    const line = `{"type":"user","sessionId":"s","timestamp":null,"cwd":null,"message":{"role":"user","content":"後來加的"}}`;
    const [turn] = parseClaudeTranscript(line, { startLineNo: 41, resolveRepoId: stubRepo });
    expect(turn.lineNo).toBe(41);
    expect(turn.id).toBe("claude-code:s:41");
    expect(turn.repoId).toBeNull();
  });

  test("a shell command run with ! and its output are left out; a message that only mentions the tag stays", () => {
    const transcript = [
      "<bash-input>git status</bash-input>",
      "<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>",
      "剛剛 <bash-stdout> 那段是什麼意思",
    ]
      .map((content) => JSON.stringify({ type: "user", sessionId: "s", timestamp: null, cwd: null, message: { role: "user", content } }))
      .join("\n");
    expect(parseClaudeTranscript(transcript, { resolveRepoId: stubRepo }).map((t) => t.text)).toEqual(["剛剛 <bash-stdout> 那段是什麼意思"]);
  });
});

describe("codex adapter", () => {
  const line = (type: string, payload: object) => JSON.stringify({ timestamp: "2026-10-01T06:00:00.000Z", type, payload });
  const said = (message: string) => line("event_msg", { type: "user_message", message });

  test("a plan made in plan mode is what the agent said: no message repeats it", () => {
    const plan = line("event_msg", { type: "item_completed", item: { type: "Plan", id: "p", text: "1. 匯出改成分批\n2. 失敗的寫進 failedRows\n" } });
    const { turns } = parseCodexRollout([line("session_meta", { id: "s", cwd: "/w" }), said("先給我計畫"), plan, said("好，照這個做")].join("\n"));
    expect(turns.map((turn) => [turn.role, turn.text])).toEqual([["user", "先給我計畫"], ["agent", "1. 匯出改成分批\n2. 失敗的寫進 failedRows"], ["user", "好，照這個做"]]);
  });

  test("a subagent's file is left out: what its user says was written by another agent", () => {
    const meta = { session_id: "main", id: "helper", source: { subagent: { thread_spawn: { parent_thread_id: "main", depth: 1 } } } };
    const { turns, context } = parseCodexRollout([line("session_meta", meta), said("去查匯出的程式")].join("\n"));
    expect(turns).toEqual([]);
    expect(parseCodexRollout(said("再查一個"), { startLineNo: 3, context }).turns).toEqual([]); // the next chunk of the same file
  });

  test("a conversation goes by the id of its own file, also when it carries the header of the one it was forked from", () => {
    const { turns } = parseCodexRollout(
      [line("session_meta", { session_id: "main", id: "fork", source: "cli" }), line("session_meta", { session_id: "main", id: "main", source: "cli" }), said("改走另一種做法")].join("\n"),
    );
    expect(turns.map((turn) => turn.id)).toEqual(["codex:fork:3"]);
  });

  test("takes what was said from event_msg, and not its copy for the model", async () => {
    const { turns } = parseCodexRollout(await read("codex", "rollout.jsonl"));
    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ["user", "匯出報表失敗時不要整批中斷"],
      ["agent", "決定：單筆失敗寫進 failedRows，整批繼續；retry 上限 3 次"],
    ]);
  });

  test("session_meta fills repo, branch, cwd and session id", async () => {
    const { turns, context } = parseCodexRollout(await read("codex", "rollout.jsonl"));
    expect(context).toEqual({
      sessionId: "01999000-fixture-codex",
      cwd: "/Users/demo/project-alpha",
      repoId: "example-org/example-repo",
      branch: "feature/export-report",
      automated: false,
    });
    expect(turns[0]).toMatchObject({ host: "codex", id: "codex:01999000-fixture-codex:3", repoId: "example-org/example-repo" });
  });

  test("a paginated file says it in another form, and what Codex adds in the user's name is not kept", async () => {
    const { turns, context } = parseCodexRollout(await read("codex", "rollout-no-git.jsonl"));
    expect(context.repoId).toBeNull();
    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ["user", "在非 git 目錄裡問問題"],
      ["agent", "沒有 git 就不記 repo，之後預設不提交"],
    ]);
    // Read while the conversation is going on, before the event is written.
    expect(parseCodexRollout((await read("codex", "rollout-no-git.jsonl")).split("\n").slice(0, 5).join("\n")).turns).toEqual([]);
  });

  test("turn_context can move the cwd mid-session", () => {
    const content = [
      `{"type":"session_meta","timestamp":"t0","payload":{"session_id":"s","cwd":"/a","git":null}}`,
      `{"type":"turn_context","timestamp":"t1","payload":{"cwd":"/b"}}`,
      `{"type":"event_msg","timestamp":"t2","payload":{"type":"user_message","message":"換目錄之後"}}`,
    ].join("\n");
    const { turns } = parseCodexRollout(content);
    expect(turns[0].cwd).toBe("/b");
  });

  test("a chunk without session_meta inherits the context of the previous chunk", () => {
    const content = `{"type":"event_msg","timestamp":"t","payload":{"type":"agent_message","message":"接著上一段"}}`;
    const { turns } = parseCodexRollout(content, {
      startLineNo: 87,
      context: { sessionId: "s9", cwd: "/repo", repoId: "example-org/example-repo", branch: "main" },
    });
    expect(turns[0]).toMatchObject({ id: "codex:s9:87", repoId: "example-org/example-repo", branch: "main" });
  });
});

const claudeLine = (entry: object) => JSON.stringify({ sessionId: "s", timestamp: "2026-10-01T06:00:00.000Z", cwd: "/w", ...entry });

test("what is typed while Claude is still working is kept, and the notices that travel the same way are not", () => {
  const queued = (attachment: object) => claudeLine({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", ...attachment } });
  const turns = parseClaudeTranscript(
    [
      queued({ prompt: "不對，發票改分批", origin: { kind: "human" } }),
      queued({ prompt: [{ type: "text", text: "看這張圖" }, { type: "image", source: {} }], origin: { kind: "human" } }),
      queued({ prompt: "較早的版本沒有 origin" }),
      queued({ prompt: "背景工作好了", commandMode: "task-notification", origin: { kind: "task-notification" } }),
      queued({ prompt: "別的 agent 說的", isMeta: true, origin: { kind: "peer" } }),
      claudeLine({ type: "attachment", attachment: { type: "file", content: "檔案內容" } }),
    ].join("\n"),
    { resolveRepoId: stubRepo },
  );
  expect(turns.map((turn) => [turn.lineNo, turn.role, turn.text])).toEqual([
    [1, "user", "不對，發票改分批"],
    [2, "user", "看這張圖"],
    [3, "user", "較早的版本沒有 origin"],
  ]);
  expect(turns[0]).toMatchObject({ ts: "2026-10-01T06:00:00.000Z", cwd: "/w", repoId: "example-org/example-repo" });
});

test("a message about a tag is kept; only what the tool wrote with it is dropped", () => {
  const said = (type: string, content: string, more = {}) => claudeLine({ type, message: { role: type, content }, ...more });
  const turns = parseClaudeTranscript(
    [
      said("user", "transcript 裡的 <command-name> 是什麼？順便決定發票改分批"),
      said("assistant", "<task-notification> 是背景工作的通知"),
      said("user", "<command-name>/clear</command-name>"),
      said("user", "<system-reminder>提醒</system-reminder>\n<task-notification>好了</task-notification>"),
      said("user", "This session is being continued from a previous conversation that ran out of context.", { isCompactSummary: true }),
    ].join("\n"),
    { resolveRepoId: stubRepo },
  );
  expect(turns.map((turn) => turn.lineNo)).toEqual([1, 2]);
});

test("a codex conversation that moves to another repo is stored under that one from there on", () => {
  const line = (type: string, payload: object) => JSON.stringify({ timestamp: "2026-10-01T06:00:00.000Z", type, payload });
  const said = (message: string) => line("event_msg", { type: "user_message", message });
  const { turns } = parseCodexRollout(
    [
      line("session_meta", { id: "c1", cwd: "/w/billing", git: { branch: "main", repository_url: "https://github.com/acme/billing" } }),
      line("turn_context", { cwd: "/w/billing" }),
      said("第一句"),
      line("turn_context", { cwd: "/w/web" }),
      said("第二句"),
    ].join("\n"),
    { resolveRepoId: (dir) => (dir === "/w/web" ? "acme/web" : null) },
  );
  expect(turns.map((turn) => [turn.cwd, turn.repoId, turn.branch])).toEqual([
    ["/w/billing", "acme/billing", "main"],
    ["/w/web", "acme/web", null],
  ]);
});

test("answers to the agent's questions, plans, and why something was turned down are kept", () => {
  const line = (type: string, content: unknown, more = {}) => JSON.stringify({ type, sessionId: "s1", timestamp: "2026-10-01T06:00:00.000Z", cwd: null, message: { role: type, content }, ...more });
  const result = (content: string, is_error = false) => [{ type: "tool_result", tool_use_id: "t1", content, ...(is_error && { is_error }) }];
  const rejected = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
  const text = [
    line("assistant", [{ type: "tool_use", id: "t1", name: "AskUserQuestion", input: { questions: [{ question: "匯出要分批嗎？" }] } }]),
    line("user", result('Your questions have been answered: "匯出要分批嗎？"="分批". You can now continue with these answers in mind.'), {
      toolUseResult: { questions: [{ question: "匯出要分批嗎？" }], answers: { "匯出要分批嗎？": "分批" }, annotations: { "匯出要分批嗎？": { notes: "一批不超過 500 筆" } } },
    }),
    line("assistant", [{ type: "tool_use", id: "t2", name: "ExitPlanMode", input: { plan: "# 計畫\n改成排程" } }]),
    line("user", result(`${rejected} To tell you how to proceed, the user said:\n先不要動資料表\n\nNote: The user's next message may contain a correction.`, true), { toolUseResult: "Error: rejected" }),
    line("user", result(`${rejected} STOP what you are doing and wait for the user to tell you how to proceed.`, true)),
    line("user", result('Your questions have been answered: "要刪嗎？"="全部刪掉"'), { toolUseResult: { stdout: "Your questions have been answered", stderr: "" } }), // a file that was printed
    line("assistant", [{ type: "tool_use", id: "t3", name: "Bash", input: { plan: "不是計畫" } }]),
  ].join("\n");
  expect(parseClaudeTranscript(text).map(({ role, text }) => [role, text])).toEqual([
    ["user", "問：匯出要分批嗎？\n答：分批\n註：一批不超過 500 筆"],
    ["agent", "# 計畫\n改成排程"],
    ["user", "先不要動資料表"],
  ]);
});

test("what codex says to itself is not a conversation", () => {
  const line = (type: string, payload: object) => JSON.stringify({ timestamp: "2026-10-01T06:00:00.000Z", type, payload });
  for (const source of [{ subagent: "review" }, { internal: "memory" }]) {
    const text = [line("session_meta", { id: "x", source }), line("event_msg", { type: "user_message", message: "整理一下" })].join("\n");
    expect(parseCodexRollout(text).turns).toEqual([]);
  }
});
