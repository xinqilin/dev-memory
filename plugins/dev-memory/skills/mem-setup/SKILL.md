---
name: mem-setup
description: Set up dev-memory on this machine, check why it is not working, or take things out of the memory. Use when the user just installed it, asks how to start, says the memory is not recording or searching, or wants something forgotten, a secret masked or a directory left out (把這段從記憶刪掉、這個專案不要記).
---

# Set up dev-memory

Installing the plugin is enough to start: conversations are collected and searchable on this machine
right away. This skill checks that everything works, offers the one optional part, and is also the first
thing to run when something stopped working.

To delete or mask something, or to leave a directory out, go straight to [Privacy](#privacy).

Let `CLI` mean `~/.dev-memory/bin/dm`. The session-start hook writes that file. When it is missing, the
hook has not run yet:

- In Codex, the user first has to trust the hooks of dev-memory with `/hooks`, and again after every update of the
  plugin; until then they never run.
- Then start a new session.
- Still missing in Claude Code: run `cd "${CLAUDE_PLUGIN_ROOT}/" && bun src/cli.ts setup`, which writes it.

## 1. Run the check

```bash
CLI setup
```

It reports each thing it needs and, for anything missing, the exact command that fixes it. Read the
output back to the user in their language and do the parts you can do safely.

## 2. What it checks, and who fixes it

| 檢查 | 誰來修 |
|---|---|
| `bun` 在 PATH | **使用者**：連 setup 都跑不起來、說找不到 `bun`，就是這一項。照 https://bun.sh 安裝（macOS 也可以 `brew install bun`）。plugin 不會自己安裝軟體 |
| `git` 在 PATH | **使用者**：照 setup 印的那行安裝 |
| 本機索引可用（SQLite 有 FTS5） | 自動建立；沒有 FTS5 的話中文搜尋無法運作，要換一個 SQLite |
| 排除的目錄沒有殘留的對話 | 你跑 `CLI forget --excluded`，把預覽給使用者看，**他同意才加 `--yes`** |
| 沒有殘留的 `!` 指令紀錄 | 你跑 `CLI forget --commands`，把預覽給使用者看，**他同意才加 `--yes`** |
| 存著的對話都遮過機密 | 你跑 `CLI redact`，把預覽給使用者看，**他同意才加 `--yes`** |
| 每個目錄都只有一個 repo 名稱 | 問使用者是不是改過名或換過 owner；是的話，把 setup 印的那一行加進 `~/.dev-memory/config.toml` 的 `[renamed]`（沒有這一段就加上） |
| 自動摘要 | 選配，預設關著。先跟使用者說清楚第 3 節的代價，**他同意才跑** `CLI setup --summary on` |
| hook 有沒有失敗 | 讀 `~/.dev-memory/hook.log` 最後幾行，照錯誤訊息處理；hook 失敗不會中斷對話，漏收的在它恢復後會自動補上 |
| 最近的對話檔讀得懂 | 工具換了格式。請**使用者**更新 dev-memory，之後你跑 `CLI sweep --again` 把漏掉的補回來 |
| `dm` 指令 | 每次開 session 會寫在 `~/.dev-memory/bin/`。使用者想自己下指令，才需要照 setup 印的那行加進 PATH |

## 3. Automatic summaries (optional)

Without them the memory holds raw conversation and the cards the user saved. With them, each conversation
is summarized in the background and gathered into topics, so "how far did that get" has an overview ready
instead of being pieced together from the conversations. Offer it once, and say what it takes before turning it on:

- it uses the user's own Claude quota in the background, about 20,000 tokens per conversation
- the conversations, with secrets masked, are sent to Anthropic, including the ones held in Codex
- directories that must not be sent go under `[capture] exclude` first

`CLI setup --summary on` turns it on, `off` turns it off. It only looks at the last 7 days. For older
conversations run `CLI summarize --since <YYYY-MM-DD>`, show the user the size it prints, and add `--yes`
only if they agree.

## 4. Confirm it is working

```bash
CLI search <一個他最近討論過的詞>
```

Hits mean the collection worked. Then tell them there is nothing to remember to do: conversations
are stored on their own, and when a decision is made the AI offers to save it as a card with the
mem-save skill, which is kept only if they say yes. Asking for it themselves is only for a decision
the AI did not notice.

## Back up the database

`~/.dev-memory/memory.db` is the only copy of old conversations (Claude Code deletes its own
transcripts after 30 days by default) and of every record. Tell the user to keep it in
Time Machine or copy it with `(umask 077; sqlite3 ~/.dev-memory/memory.db ".backup '$HOME/dev-memory-backup.db'")`. Never delete it
to "rebuild" the index.

## Privacy

The plugin holds no credentials; the risk is what people paste into conversations. Strings that look
like keys, tokens or passwords are masked before a turn is stored. A whole directory can be left out
— a customer's code, a private project — in `config.toml`. `~/.claude-mem`, where another memory
tool runs its automated sessions, is always left out:

```toml
[capture]
exclude = ["~/projects/customer-x"]
```

Full paths, with a comma between them; everything below a directory counts, and `*` is refused. When something in that file is wrong, nothing at all is collected or searched until
it is fixed, so run `CLI setup` after editing it and check that the directories it names are the ones the user meant.

Shell commands run with `!` in the prompt, and their output, are never collected either.

All of these only cover what is collected from now on. For what is already stored, `setup` reports
leftovers, and these take them out:

| Command | Removes |
|---|---|
| `CLI forget --excluded` | turns from the excluded directories |
| `CLI forget --commands` | what an older version stored though the user never said it: `!` commands and their output, and the AGENTS.md and environment details Codex adds |
| `CLI forget --cwd <dir>`, `--session <id>`, `--before <YYYY-MM-DD>`, `--turn <ref>` | the turns the user names; scopes combine |
| `CLI forget --record <id>` | one card |
| `CLI redact` | secrets in turns stored before masking covered them (masks them) |

Each one only previews. Show the preview to the user and add `--yes` only after they say so: nothing is
kept, so it cannot be undone. `redact` can hit words that are no secret, so go through its list with them,
but never open one of its entries yourself: that would print the secret into this conversation. The user can, in
their own terminal.

What was deleted is not collected again. But the tool's own transcript, under `~/.claude/projects/` or
`~/.codex/sessions/`, still has the words. When it was a
secret, say so: the user should delete that file too, with those of conversations forked from it, and replace the secret. To find a passage, use
`CLI search`; the middle part of its ref (`claude-code:<id>:<line>`) is in the name of that file, so note it
before deleting anything.

This conversation is stored as well, after each of your replies. So when the user wants a secret gone, do not repeat it
in a command or an answer, and ask them not to type it again: a description is enough to search by. If it was typed, tell
them to delete that message too, from a terminal, once you have answered: `CLI search <a word near it>`, then
`CLI forget --turn <ref> --yes`.

After an upgrade from 0.12, `CLI sweep --again` reads every transcript from the start and brings in what 0.12 could not
read, such as what was typed while the agent was still working, or answered in a menu. Ask first whether they have ever used `forget`: 0.12 kept
no note of what it deleted, so that would come back too.

## Semantic search

There is none, on purpose: search is by keyword only, and rewording a search is something the agent
already does. Do not offer to install a model for it.

## Notes

- Nothing is being recorded in Codex: check first that the hooks are trusted (`/hooks`). An update of the plugin takes
  that trust away.
- `setup` is safe to re-run; it changes nothing that is already correct.
