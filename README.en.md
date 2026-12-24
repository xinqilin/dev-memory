# dev-memory

[繁體中文](README.md) · English

**For developers who talk to their coding agent in Chinese.** Your conversations with Claude Code and Codex CLI are kept
on your own machine, and can still be found in six months, in Chinese too.

The whole design on one [illustrated page](https://bill-lin.dev/dev-memory/design.html) (in Chinese).

| Feature | |
|---|---|
| **Records by itself** | Saves after every reply; plain code moving data, no AI tokens |
| **Chinese is searchable** | On the same data, a search for 例外 ("exception") finds 3 of 12 matches with SQLite's default tokenizer and all 12 here |
| **Code identifiers too** | `status` finds `invoiceStatus`; `prompt-audit` or `CLAUDE.md` puts text with the whole word first |
| **What it finds can be read** | Hits carry their date and repository, and are read with the question and the reply around them; searches can be limited to a period, such as "last week" |
| **One memory for both tools** | Claude Code and Codex CLI install the same plugin and search the same memory |
| **Nothing else to set up** | No model to install, no API key |
| **Automatic summaries** (optional) | Conversations become summaries and topics, so "how far did that get" has an overview. Off by default |

| Start | Look up | Maintain and fix |
|---|---|---|
| [Requirements](#requirements) | [Commands](#commands) | [Backup, changing machines](#backing-up-restoring-changing-machines) |
| [Install](#install) | [Configuration](#configuration) | [Updating, upgrading, removing](#updating-upgrading-removing) |
| [Getting started](#getting-started) | [Automatic summaries](#automatic-summaries) | [Troubleshooting](#troubleshooting) |
| [Day to day](#day-to-day) | [Privacy](#privacy-and-where-data-lives) | [FAQ](#faq) |

---

## How it works

```
In the background (fully automatic)
  after every turn            → saved in ~/.dev-memory/memory.db, searchable from then on
  after 30 quiet minutes      → summarized and filed under a topic (optional, uses Claude quota)

Your part (only when you want it)
  a decision is made          → the agent offers to save a card; saved only if you agree
  a question about the past   → the agent searches the memory, and reads around a hit before answering
```

The memory holds four kinds of entries. When looking something up, the agent goes from the top down:

| Term | In commands | What it is | Who writes it |
|---|---|---|---|
| Topic | `topic` | An overview of one piece of work: where it stands, the decisions, the pitfalls. It can span conversations and repositories | The agent, unreviewed |
| Card | `record` | One decision: why, what, and what was rejected | Drafted by the agent, **confirmed by you** |
| Summary | `summary` | What one conversation did on one day, why, and what went wrong | The agent, unreviewed |
| Message | `turn` | One thing you said, or one reply | Kept word for word |

> [!NOTE]
> **What the code does now is in the code.** A conversation usually records the proposal, not what finally shipped.

---

## Requirements

| Needs | Notes |
|---|---|
| [Bun](https://bun.sh) 1.3+ | **Must be on PATH**: hooks, the MCP server and the CLI all run on it. Developed on 1.3.4 |
| Claude Code or Codex CLI | One is enough |
| git | Tells which repository you are in, from its remote |
| SQLite with FTS5 | Usually nothing to do: macOS's own has it (tested on 3.51), and so does Bun on Linux |

- **Systems**: developed, used and tested on macOS; Linux should work but is not tested on every change; Windows is untested.
- **Language**: the interface is in Traditional Chinese; `--help` and messages about a mistyped command are in English.

---

## Install

> [!IMPORTANT]
> **Leave out what should not be collected before you install.** The first session after installing collects every
> conversation both tools still have.
>
> For a customer's code or a private project, first run `mkdir ~/.dev-memory` and create a `config.toml` in it, with:
>
> ```toml
> [capture]
> exclude = ["~/personal", "~/projects/customer-x"]
> ```
>
> What is already in can be taken out too: see [Leaving things out, or deleting them](#leaving-things-out-or-deleting-them).

### Claude Code

```bash
claude plugin marketplace add xinqilin/dev-memory
claude plugin install dev-memory@dev-memory
```

**Restart Claude Code** afterwards.

To check, `claude plugin details dev-memory` lists its skills, hooks, MCP server and the per-session token cost.

### Codex CLI

```bash
codex plugin marketplace add xinqilin/dev-memory
codex plugin add dev-memory@dev-memory
```

Codex only runs hooks you have trusted, so there are two more steps:

1. Trust dev-memory's hooks, on the review screen at startup or with `/hooks`.
2. **Start a new session.**

> [!WARNING]
> **Trust them again after every update of the plugin.** Nothing new is collected until you have.

Installation and the MCP server were tested in an isolated environment; the hooks have not yet been verified in a real
Codex session. Issues are welcome.

---

## Getting started

### 1. Set it up once

Start a new session and say "**set up dev-memory**". To do it yourself:

```bash
~/.dev-memory/bin/dm setup
```

It creates the config file, collects anything that was missed, and checks everything it depends on, printing the exact
command for anything missing. It is safe to re-run and **never overwrites a config you edited**.

<details>
<summary>What it prints when all is well (in Chinese)</summary>

```
✓ bun        1.3.4  /Users/you/.bun/bin/bun
✓ git        /opt/homebrew/bin/git
✓ 本機索引       /Users/you/.dev-memory  (schema v4, SQLite 3.51.0)
✓ 排除的目錄      沒有殘留的訊息
✓ 指令紀錄       沒有殘留的 ! 指令紀錄
✓ 機密遮罩       認得出來的機密都遮過了
✓ repo 名稱    每個目錄都只有一個 repo 名稱
✓ 自動摘要       沒開：對話照樣存，但不會整理成摘要和主題
            要開就跑 ~/.dev-memory/bin/dm setup --summary on（在背景用你的 Claude 額度，對話遮過機密後會送給 Anthropic）
✓ hook       沒有失敗紀錄
✓ dm 指令      /Users/you/.dev-memory/bin/dm（還不在 PATH，想自己下指令才需要）
            → echo 'export PATH="$HOME/.dev-memory/bin:$PATH"' >> ~/.zshrc，再開一個新的終端機
✓ 對話格式       最近的對話檔讀得懂

索引：沒有新的對話要收

都好了。對話會自動存；做出決定時 AI 會提議存成卡片，你點頭才存。
```

The conversations you already had were collected when the first session started, so it usually ends by saying there is
nothing new.

</details>

**To type just `dm`**, add it to your PATH with the `→` line it prints, written for the shell you use. The commands below
assume that, but day to day you will not need it: the agent runs what it needs.

`dm` is written into `~/.dev-memory/bin/` when a session starts (`dev-memory` is the same command) and always points at
the installed version, so updates need nothing from you.

### 2. Automatic summaries (optional)

```bash
dm setup --summary on
```

From then on "how far did that get" has an overview ready instead of being pieced together from conversations each time.

**What it takes**: your Claude quota, and the conversations (secrets masked) go to Anthropic. Details are under
[Automatic summaries](#automatic-summaries).

### 3. Check it is working

1. Start a new session and ask the agent whether it sees dev-memory in its context. It should report
   `dev-memory: N turns, M records indexed`.
2. Search for a word you have used with the agent, such as `dm search invoice`: a hit means everything works.

---

## Day to day

There is nothing to remember to do: conversations are stored on their own, and the agent asks about decisions worth
keeping. Talk in Chinese or English; the skills are chosen by meaning.

| You want to | You say | What the agent does |
|---|---|---|
| Ask how far something got | "Where did we get to with the invoice rework?" | Opens that topic's overview; without automatic summaries, pieces the answer together from the conversations |
| Recall how something was done | "How did we decide on the staging table last time?"<br>"What changed in the invoice export last week?" | Searches the memory first, only that period when you name one; reads code only when that has no answer |
| Keep a decision | "Yes" when the agent offers<br>"Save this decision" | Drafts a card and shows it to you; saves it only if you agree |
| Wrap up | "Let's wrap up and keep this session's decisions" | Lists the decisions made, you pick, and it saves only the drafts you agree to |
| Delete or leave out | "Delete that part from the memory"<br>"Do not remember this project" | Shows what would go and deletes only if you agree; a directory to leave out goes under `exclude` in the config |

<details>
<summary>The three skills and two MCP tools behind it</summary>

**Skills** are triggered by what you say. To call one explicitly, type `/dev-memory:mem-save` in Claude Code, or `$` and
pick `mem-save` in Codex.

| Skill | When | What it does |
|---|---|---|
| `mem-search` | You refer to something discussed before, a past decision, or project background | Searches the memory before answering, and knows how to pick Chinese search terms |
| `mem-save` | A decision was made, you ask it to remember, or you wrap up | Drafts a card. **Never saves one you have not seen** |
| `mem-setup` | "Set up dev-memory", recording seems to have stopped, or something should be deleted or left out | Runs `setup` and fixes what it reports; shows you what would go before deleting |

**MCP tools** work on the same data as `dm search` and `dm get`.

`memory_search` returns the kind, ref, date, repository and matching text of each hit.

- `query`: two to four key terms
- `repo` (optional): hits from this repository rank first. In Codex only when it is given, which the agent does from the note at session start
- `kind`, `since`, `until`, `limit` (optional): the kind, the first and last day, and how many (50 at most)

`memory_get` returns the full text for the `kind` and `ref` of a hit.

- A message comes with the question and the reply around it, a long one shortened in the middle
- A topic lists the summaries it was written from

</details>

---

## Commands

You rarely need these; the agent runs them. For debugging or doing it yourself, use `dm <command>`;
`dm <command> --help` lists every option.

**Look things up**

| Command | Purpose |
|---|---|
| `search <words>` | Keyword search; every hit shows its date and repository |
| `get <kind> <ref>` | Print a hit in full. A message comes with the question and the reply around it, a long one shortened in the middle |
| `session <id or ref>` | Print a whole conversation from start to end. Transcripts are deleted after 30 days; after that this is the only way to reread one |
| `topics` | List the topics, newest first; read one with `get topic <id>` |
| `records` | List the cards, newest first |
| `entities` | Tables, APIs and queues the cards mention, and which repositories write or read them |

**Manage what is stored**

`summarize`, `forget` and `redact` spend quota, delete or rewrite, so they show a preview first and only run with `--yes`.

| Command | Purpose |
|---|---|
| `setup` | Configure, index and check the environment; safe to repeat |
| `sweep` | Scan both tools' transcripts and pick up anything missed |
| `summarize` | Summarize conversations that have no summary yet, now; the last 7 days by default |
| `forget` | Delete messages or one card; they are not collected again |
| `redact` | Mask secrets in what was stored before masking covered them |
| `eval <file.yaml>` | Measure search quality against a case file |

<details>
<summary>Common options</summary>

| Command | Options |
|---|---|
| `search` | `--here`, `--repo <owner/name>`: rank that repository first<br>`--kind`: keep one kind (`topic`, `record`, `summary`, `turn`)<br>`--since`, `--until`, `--limit`, `--json` |
| `topics`, `records` | `--here`, `--repo`: list only that repository's<br>`--type`: list only one type (`records` only) |
| `setup` | `--summary on` or `off`: switch automatic summaries<br>`--skip-sweep`: do not collect conversations this time |
| `sweep` | `--again`: read every file from the start, for what an older version could not read |
| `summarize` | `--since YYYY-MM-DD`: go further back<br>`--session <id>`: only one conversation<br>`--again`: also rewrite what already has a summary |
| `forget` | `--turn`, `--session`, `--cwd`, `--before`, `--excluded`, `--commands`: combinable<br>`--record`: one card |
| `eval` | `--suggest`: draft cases from the memory |

- **How hits are ranked**: by how well the words match, then weighted by kind (topic 2.5, card 2, summary 1.5, message 1),
  and doubled for the repository you are in (on the command line, with `--here`). Those of other repositories are only
  lower, never hidden.
- **What `forget` takes along**: summaries written from those messages, and their copies in forked or resumed conversations.
- **When `eval` counts a hit**: when opening it (`memory_get`) shows the answer. The format is in the
  [example](plugins/dev-memory/eval/queries.example.yaml); keep your own in `~/.dev-memory/queries.yaml`.

</details>

### Examples

| Command | What it does |
|---|---|
| `dm search invoice --since 2026-09-01 --until 2026-09-30` | September only |
| `dm search invoice --kind topic --kind record` | Topics and cards only |
| `dm records --here` | What was decided in this repository |
| `dm session claude-code:3f2a:1` | The whole conversation around one hit |

**Search, then open one of the hits** with its kind and ref. The interface is in Chinese, and so are the words here:
"invoice export" and "failed".

```console
$ dm search 發票匯出 失敗
record 01MAJPY3G02EQZHJ8WPN2Q8ZX3  2026-10-01 · acme/billing
       發票匯出改成單筆失敗不中斷
       原因：整批 rollback 會讓已完成的[匯出]重跑 決定：[失敗]的列寫進 failedRows，整批繼續，最後回報 放棄：維持整批 rollback 提到：table export_j …

turn   claude-code:3f2a:1  2026-10-01 · acme/billing
       使用者: 發票匯出又整批失敗了，一筆壞掉全部都要重跑
       [發票匯出]又整批[失敗]了，一筆壞掉全部都要重跑

$ dm get record 01MAJPY3G02EQZHJ8WPN2Q8ZX3
發票匯出改成單筆失敗不中斷
decision · 2026-10-01 · acme/billing · branch main · by you

原因：整批 rollback 會讓已完成的匯出重跑
決定：失敗的列寫進 failedRows，整批繼續，最後回報
放棄：維持整批 rollback

提到：table export_job write
檔案：src/export/Runner.java
```

**Delete a conversation.** Without `--yes` it only says what would go: here, 3 messages of one conversation and the
summaries made from them.

```console
$ dm forget --session claude-code:3f2a
會刪掉 3 則訊息，出自 1 個對話，連同從它們整理出來的摘要；用到那些摘要的主題會清空重寫：
  claude-code:3f2a · 2026-10-01 · acme/billing · 3 則
確定要刪就加 --yes 再跑一次。刪了就回不來。
```

### The format of a card

The `mem-save` skill normally saves cards for you; this is for saving one yourself.

<details>
<summary>Save one with <code>dm record</code></summary>

Hand it the JSON, from inside the repository the card is about:

```bash
dm record <<'JSON'
{
  "type": "decision",
  "title": "One failed invoice no longer stops the export",
  "body": "Why: rolling back the whole batch exported finished invoices again\nDecision: failed rows go to failedRows, the batch goes on and reports them at the end\nRejected: keeping the rollback",
  "entities": [{"kind": "table", "name": "export_job", "access": "write"}],
  "files": ["src/export/Runner.java"]
}
JSON
```

| Field | What it is |
|---|---|
| `type`, `title`, `body` | **Required.** The usual types are `decision`, `feature`, `runbook` and `note`; any other works too |
| `entities` | The tables, APIs and queues it mentions; `dm entities` is made from these<br>`kind`: `table`, `api`, `queue`, `external`<br>`name`: what it is called<br>`access`: whether this repository does a `read` or a `write`; leave it out when unsure |
| `files`, `commits` | Related files and commits; the card is found by their names too<br>A file of another repository is written as `{"repo": "acme/web", "path": "src/a.ts"}` |
| `supersedes` | The id of the older card this one replaces. That one stays, and is marked as superseded when found |
| `product` | A grouping of your own, for `dm entities --product` |
| `repos`, `branch` | The repository and branch you are in, unless given |

The author and the time are filled in. Saving a card with the same title and body again does not make a second one.

</details>

---

## Configuration

`~/.dev-memory/config.toml`, created by the first `setup` unless you wrote one. What it leaves out has its default, and
changes apply at once:

```toml
[capture]
exclude = []               # conversations in these directories are never collected, e.g. ["~/personal"]

[summary]                  # automatic summaries; turn on with dm setup --summary on
enabled = false
model = "sonnet"           # or haiku, opus, or a full model name

[renamed]                  # a repo renamed or moved to another owner: old name = the name it has now
"acme/billing" = "acme/billing-core"
```

**Writing `exclude`**

- Full paths (`~/` is fine), with a comma between them
- Everything below a directory counts; `*` does not work
- Use the same capitalisation as on disk; a path through a symlink works too

**When to use `renamed`**

- Repo names come from the git remote. After a rename or a move to another owner, the conversations and cards stored
  before keep the old name, so they no longer rank first, and `--here` misses them
- One line fixes that without rewriting anything stored. When one directory has turned up under two names, `dm setup`
  prints the line to add

> [!WARNING]
> **When something is wrong with the file, collecting and searching stop**, so that what you excluded does not slip in.
> That means: it cannot be read, a comma is missing, a path is not a full one, or it has a name nobody knows, which may be
> a typo, or an `exclude` under another section. The agent says what is wrong at session start, and what was missed is
> collected once it is fixed.

### Automatic summaries

> [!IMPORTANT]
> Your own `claude` writes them, so Claude Code has to be installed, and **the conversations (secrets masked) go to
> Anthropic, those held in Codex too**. List directories you do not want sent under `[capture] exclude`.

| Command | What it does |
|---|---|
| `dm setup --summary on` | Turns it on; nothing else to do |
| `dm summarize --since 2026-10-01` | Optional: catches up on older conversations, and shows the size first |
| `dm summarize --session <id> --again` | Writes one that came out badly again |
| `dm setup --summary off` | Turns it off; what is already written stays, and stays searchable |

**What it keeps**: what was done, why, and what went wrong. Details that change, such as interface parameters, are left
where they are documented.

**What it costs**

- About 20,000 tokens per conversation on average (437K for 24 real ones), and again for a day that is rewritten
- A topic is written from all of its summaries each time, so a longer one costs more; a very long one is rewritten at most
  once a day
- The background run only looks at the last 7 days, so turning it on does not work through months of history

**When it runs**

- Once a conversation has been quiet for 30 minutes, started by the next session or the next reply, so the last one of the
  day waits until you open the tool again
- A conversation that stays open for days gets one summary per day. When it goes on later the same day, that day is written
  again from the start once it has been quiet for 3 hours

**It can be wrong**: nobody has read these, and they say so. The conversations are still there; check what matters with
`dm session`.

<details>
<summary>When it fails, why sonnet, and connection settings of a project</summary>

**When it fails** (offline, out of quota) it tries again an hour later; a conversation that has failed eight times in a
row is tried once a day (run `dm summarize` if you do not want to wait). After a day of failures the agent tells you at
session start.

**Why sonnet**: on the same 9 real conversations, haiku reported a rejected option as the current state, and took twice as
long.

**A project's own `.claude/settings.json` does not decide how it connects**, or other projects' conversations would go
wherever that one points:

- The names it sets are noted, so this holds when the file changes in the middle of a session, with another branch for
  example
- Once a directory the conversation was in has been deleted, there is no telling what it had set, so that conversation does
  not start the summaries; the next session elsewhere does
- After leaving such a project with `/cd`, restart Claude Code: after `/clear` its settings are still in effect, and
  nothing here shows it

</details>

---

## Privacy and where data lives

| What | Where |
|---|---|
| Conversations, summaries, topics and cards | `~/.dev-memory/memory.db` |
| Config | `~/.dev-memory/config.toml` |
| Hook error log | `~/.dev-memory/hook.log` |

No other account on the machine can enter `~/.dev-memory/`, and none of it goes into a git repository. The plugin itself
holds no credentials: the config holds paths and switches.

### When something leaves your machine

In two cases only; otherwise the plugin never touches the network:

| Case | Where it goes |
|---|---|
| Automatic summaries are on | Conversations (secrets masked) go to Anthropic to be summarized |
| The agent looked something up | What it found becomes part of the session you are in, as if you had pasted it, and goes to that tool's provider |

Both tools share one memory, so a conversation from Claude Code found in Codex goes to OpenAI, and so does one from
another project. Leave out what must not travel like that with `exclude`.

### What is collected, and what is not

It comes from the transcripts both tools keep themselves: `~/.claude/projects/` and `~/.codex/sessions/`, or wherever
`CLAUDE_CONFIG_DIR` and `CODEX_HOME` point.

| | Collected | Not collected |
|---|---|---|
| **Both tools** | What you typed, also while the agent was still working<br>What the agent wrote<br>The time, directory, repository and branch | Tool output, the agent's thinking, images<br>What subagents say<br>Shell commands run with `!`, and their output |
| **Claude Code** | The questions it asks in a menu, with your answers<br>The plans it asks you to approve<br>The reason you give for turning something down | Slash commands, with what is typed after them<br>The recap it writes when it compacts a conversation |
| **Codex** | | The AGENTS.md and environment details it adds to a conversation<br>What you answer in a menu |

### How secrets are masked

A token or connection string you pasted is collected along with the conversation, so conversations and cards are **masked
before they are stored**, as `[REDACTED:<kind>]`.

- **Keys of services**: AWS, GitHub, GitLab, Slack, npm, Stripe, Google, Anthropic, OpenAI, Hugging Face, Grafana, SendGrid
- **Common formats**: `Bearer` tokens, JWTs, private keys, credentials in URLs
- **Settings and phrases**: `password: ...`, `DB_PASSWORD=...`, `mysql -p...`, and the way people say it in Chinese (密碼是 …). A value
  without quotes is only recognised with a digit in it, except after `mysql -p` and a name in capitals such as `DB_PASSWORD=`

It errs on the side of masking too much, and it cannot mask a format it does not know. What was stored before a rule existed
is flagged by `dm setup`; `dm redact` masks it.

### Leaving things out, or deleting them

| You want to | Do this |
|---|---|
| Never collect a directory | List it under `[capture] exclude`; this only affects what is collected from then on |
| Remove what is already in from excluded directories | `dm forget --excluded` |
| Delete a conversation, a directory, or everything before a day | `dm forget`, with the options under [Commands](#commands) |
| Delete a card saved by mistake | `dm forget --record <id>`. When a decision changes there is no need to: save a new card that supersedes it |
| Remove what an older version collected though you never said it | `dm forget --commands`: `!` commands and their output (before 0.12.0), and the AGENTS.md and environment details Codex adds (before 1.0.0) |

`dm forget` always lists what would go first and only deletes with `--yes`; **a deletion cannot be undone**. `dm setup`
tells you when there is something to clear.

`~/.claude-mem`, where another memory tool runs its automated sessions, is always left out.

### When it was a secret

> [!CAUTION]
> `forget` only clears the copy in dev-memory. **The tool's own transcript still has the same words and has to be deleted
> too, and the secret itself replaced.**

1. **Note the id of the conversation first**: the middle part of a search result such as `claude-code:3f2a:1`. The
   transcript has it in its name, and it cannot be looked up afterwards.
2. Delete it with `dm forget`.
3. Delete that file under `~/.claude/projects/` or `~/.codex/sessions/`, with the files of conversations forked from it.
   Editing an earlier message in Codex and sending it again starts another conversation: delete both.
4. Deal with older backups as well.

**When you ask the agent to delete it, do not type the secret again**; say "the door code I pasted". Your request is
conversation too, and is stored once it has been answered. If you did type it, wait for the reply, find that message from a
terminal, and delete it with `dm forget --turn <ref>`.

What was deleted is not collected again, not even when the transcript moves or another conversation is forked from it; for
that it keeps when, in which conversation and by whom something was said, never what. All the database still has besides are
the paths of transcripts and the names, not the values, of variables your projects set.

### Backing up, restoring, changing machines

> [!IMPORTANT]
> **Back up `memory.db`, and never delete it to "rebuild".** Claude Code deletes its own transcripts after 30 days by
> default, after which this is the only copy of older conversations; it is always the only copy of your cards.

**Backing up**: keep it in your backups, or run this from time to time, and keep a copy of `config.toml` as well.

```bash
(umask 077; sqlite3 ~/.dev-memory/memory.db ".backup '$HOME/dev-memory-backup.db'")
```

- The backup is every conversation you had; `umask 077` keeps it readable by you alone. Run `chmod 600` on one you made
  before
- On Linux you may have to install the `sqlite3` command first

<details>
<summary>Restoring it, or moving to another machine</summary>

1. On a new machine, bring `~/.dev-memory/config.toml` there first, then install the plugin and start one session.
2. **Close Claude Code and Codex.**
3. Move what is there aside, and put the backup in its place:

```bash
old=~/dev-memory-old-$(date +%Y%m%d-%H%M%S)
ls ~/dev-memory-backup.db && mkdir -m 700 "$old" && mv ~/.dev-memory/memory.db* "$old"/ && cp ~/dev-memory-backup.db ~/.dev-memory/memory.db
```

- `memory.db-wal` and `memory.db-shm` have to move along, or old content gets mixed in; written like this, they do
- Conversations from after the backup are collected again at the next session start, as long as their transcripts still exist
- A backup still holds what you deleted with `forget` later, and restoring brings it back
- Once all is well, delete `~/dev-memory-old-…` yourself

</details>

---

## Updating, upgrading, removing

### Updating

> [!WARNING]
> **If you have 0.12 or earlier, read [the next section](#upgrading-from-012-or-earlier) first**: the first session after
> the update upgrades the database for good, so back it up before.

Claude Code:

```bash
claude plugin marketplace update dev-memory && claude plugin update dev-memory
```

Codex:

```bash
codex plugin marketplace upgrade dev-memory && codex plugin add dev-memory@dev-memory
```

- The first half fetches the new release; without it, the second says you are up to date
- **Start a new session** afterwards. In Codex, also trust the hooks once more with `/hooks`: it switches them off whenever
  the plugin changes
- **If you use both tools, update both**: they share one database, and an older copy may not know the newer format
- If you installed the Codex one from a clone, run `git pull` in that folder in place of the first half

### Upgrading from 0.12 or earlier

From 1.0.0 this is a tool for **one person**: the team doc repo, the review page and writing documents are gone, the
long-term memory stays, with every conversation and card in it.

<details>
<summary>The steps, what changes, and how to go back to 0.12</summary>

**Steps**

1. [Back up](#backing-up-restoring-changing-machines) first. **The old version cannot use the database once it is
   upgraded**; only the backup takes you back. Send off any cards and drafts of documents that are still waiting, with 0.12.
2. Update both tools and start a new session. The database upgrades itself, in about 1.5 seconds for 18,000 messages.
3. Run `~/.dev-memory/bin/dm setup` and do what it prints.
4. Bring in what was missed: `~/.dev-memory/bin/dm sweep --again`. What you typed while the agent was still working, your
   answers in menus, and the plans the agent proposed were not collected by 0.12; as long as the transcripts exist (30 days
   in Claude Code by default) they still can be.

**Mind these**

- **If you have used `forget` before, do not run step 4 yet**: 0.12 kept no note of what it deleted, so that would come
  back as well.
- **If you update only one tool**, the one still on the old version collects nothing any more and cannot save cards or
  search by date, while its `setup` says all is well. The updated one collects what was missed at its next session start.

**Conversations and cards**

| What | After the upgrade |
|---|---|
| Conversations and cards | All still there. Cards are now also found by the tables, files and commits they mention |
| The recaps Claude Code writes when it compacts a conversation | No longer collected. The ones already stored, in your name, stay: they may quote something that was missed at the time |
| What subagents said in Codex | No longer collected. What 0.12 stored is still there; `forget --session` removes it |
| Codex conversations that moved into an excluded directory | Left out from now on. 0.12 may have stored a few of those messages under the directory they came from, where `forget --excluded` does not find them; search for them and use `forget --turn` |
| Codex conversations forked from another | 0.12 gave the copied messages the time of the fork, so `forget` misses them when it deletes the original. `dm sweep --again` puts that right; run it before you delete anything |

**The former team features**

| What | After the upgrade |
|---|---|
| Team documents | They live in your doc repo and are not touched. The copies in the index here are removed, so they are no longer searched |
| The review status of cards | Gone; every card is simply yours |
| `[embedding]`, `[memory]` and `[repos]` in the config | Ignored; delete them if you like |
| `.dev-memory-worktrees` next to the doc repo | Where drafts of documents were kept; no longer used. Delete it once no draft in it is still unsent |

**To go back to 0.12**

1. Remove the plugin as in [the next section](#pausing-or-removing).
2. Add the old version, then install it again:
   - Claude Code: `claude plugin marketplace add xinqilin/dev-memory#v0.12.0`
   - Codex: `codex plugin marketplace add xinqilin/dev-memory@v0.12.0`
3. [Restore](#backing-up-restoring-changing-machines) the backup from before the upgrade.

</details>

### Pausing or removing

| | Claude Code | Codex |
|---|---|---|
| **Pause** | `claude plugin disable dev-memory`; `enable` brings it back | In `~/.codex/config.toml`, under `[plugins."dev-memory@dev-memory"]`, set `enabled` to `false` |
| **Remove** | `claude plugin uninstall dev-memory && claude plugin marketplace remove dev-memory` | `codex plugin remove dev-memory@dev-memory && codex plugin marketplace remove dev-memory` |

**While it is paused**

- **If you use both tools, pause both**: a session in either one collects what is new in both
- The agent cannot search the memory either
- What you say in the meantime is collected once it is back, if the transcripts still exist, so pausing does not keep
  anything out; `exclude` does

**Removing the plugin does not delete the memory**: it stays in `~/.dev-memory/`, and installing again picks it up. When you
are sure you no longer want it, delete these yourself:

- the folder `~/.dev-memory/`
- the backups you made, and any `~/dev-memory-old-…` a restore set aside
- the PATH line in your shell profile

---

## Troubleshooting

Run `dm setup` first: for anything missing, it tells you how to fix it.

### Nothing is recorded

| Symptom | Cause | Fix |
|---|---|---|
| Nothing is recorded at all | `bun` is not on PATH, so the hooks cannot start | `which bun`; apps launched from the GUI may not get your shell's PATH, so try launching from a terminal |
| Codex records nothing | Its hooks are not trusted, or not again since the plugin was updated | Trust dev-memory's hooks with `/hooks` in Codex, then start a new session |
| Recording stops now and then | A hook failed and swallowed the error (it must never break your session) | The `hook` line of `dm setup` shows the latest failure, and `~/.dev-memory/hook.log` has all that are not over yet. A hook that works again collects what was missed and clears its own entries |
| Nothing is collected and the agent says the config cannot be read | `config.toml` is broken, so collecting has stopped | Fix what the message names; what was missed is collected by itself |
| It says `memory.db` was made by a newer version | The two tools have different versions of the plugin, and the older one refuses to write | Update the plugin in the older one, then start a new session |
| Topics and summaries stay empty | Automatic summaries are off by default, or keep failing in the background | The 自動摘要 (summaries) and `hook` lines of `dm setup` |

### The hits are wrong

| Symptom | Cause | Fix |
|---|---|---|
| Something you discussed cannot be found | The wording differs too much, or that conversation was not collected yet | Ask again in other words; `dm sweep`; `dm search <words> --json` shows the actual hits |
| Hits full of "No output necessary" or `<observation>` | Another memory tool's (claude-mem) automated sessions, collected before 0.11.0 | `dm forget --excluded` to see what would go, then again with `--yes` |
| "User" turns that start with `<bash-input>` or `# AGENTS.md instructions` | `!` commands and their output, or what Codex adds itself, collected by an older version | `dm forget --commands` to see what would go, then again with `--yes` |

### `setup` fails a check

| Which one | Cause | Fix |
|---|---|---|
| 對話格式 (transcript format) | Claude Code or Codex changed the format of its transcripts, and this version cannot read them | Update dev-memory, then run `dm sweep --again` to bring in what was missed |
| 機密遮罩 (masking) | Something was stored before today's masking rules | `dm redact` lists which entries, with the words around each secret (the secret itself masked); add `--yes` once none is a false hit |
| repo 名稱 (repo name) | One directory has turned up under two repo names, usually after a rename or a move to another owner | If it was a rename, add the line `dm setup` prints under `[renamed]` in the config |

### `dm` itself, or updating

| Symptom | Cause | Fix |
|---|---|---|
| `dm` not found | No session has started yet, or `~/.dev-memory/bin` is not on PATH | Start Claude Code or Codex once, then type the full path `~/.dev-memory/bin/dm`, or add it to PATH as in [step 1](#1-set-it-up-once) |
| macOS asks whether the terminal may access Documents or a similar folder, and `dm` just waits | You had a conversation in that folder. To collect a new one it asks git which repository that is, and with `[capture] exclude` set it also checks whether the folder leads into an excluded directory; it is waiting for your answer | Either answer is fine. If you refuse, those of Claude Code have no repository, and exclusions go by the name of the path alone |
| `plugin update` says it is up to date when it is not | It only looks at what was fetched last | Run `claude plugin marketplace update dev-memory` first, then update again |

---

## FAQ

**Why can it search Chinese?**
Chinese has no spaces, so a standard full-text index treats a whole sentence as one word. dev-memory splits it into
overlapping two-character pieces plus single characters before indexing, with no dictionary and no model. Identifiers such
as `invoiceStatus` and `PAYMENT_OVERDUE_SECOND_NOTICE` are kept whole and also split into `invoice` and `status`, so
conversations that mix Chinese and English work too.

**How is this different from other memory tools for coding agents?**

- Many use SQLite FTS5's default tokenizer, which does not split Chinese, so Chinese conversations are nearly unsearchable.
- Some summarise every step into English with a model, which costs tokens and can lose a decision in the summary. dev-memory
  keeps the original text. Its summaries are optional, one per conversation, in Traditional Chinese for a conversation in
  Chinese and in the conversation's own language otherwise, and the original is there when one misses something.

If you work only in English, another tool may suit you better.

**Why no embeddings (semantic search)?**
It was **considered and left out for now**, not left unfinished; it can be added later without collecting anything again. The
full reasoning is in the [illustrated explainer](https://bill-lin.dev/dev-memory/design.html#embedding) (Chinese).

- Search results are read by the agent, which already rephrases and searches again on its own
- Most queries are code identifiers, which is exactly what keyword ranking (bm25) is good at
- Nobody has to run a model service, and when a search misses, you can see which word failed to match

**Why SQLite rather than PostgreSQL?**
The data is yours alone. SQLite is a single file with full-text search built in, and there is no server to run.

**Does it send my code or conversations anywhere?**
Only when automatic summaries are on, or when the agent looked something up: see
[When something leaves your machine](#when-something-leaves-your-machine).

**How many extra tokens does it cost?**

| What | Cost |
|---|---|
| Collecting conversations | None |
| Every session | About 1,000 tokens: a line or two per skill so the agent knows when to use it, a short note at session start, and the definitions of the two search tools |
| Automatic summaries (off by default) | About 20,000 tokens per conversation on average |

**How far back can it find things?**
From before you installed it, as far as the transcripts go: Claude Code keeps 30 days by default, and the first session
collects all of them. From then on everything stays until you delete it.

**How much space does it take?**
About 130 MB for 18,000 messages, on a real one.

**What happened to the team features?**
They are gone from 1.0.0 on; see [Upgrading from 0.12 or earlier](#upgrading-from-012-or-earlier).

---

## Status

| | |
|---|---|
| Works | Collecting conversations, Chinese search, automatic summaries and topics, reading back whole conversations, date filters, cards, wrap-up, deleting and masking after the fact |
| Not yet verified | Summaries written by Codex (only Claude writes them today)<br>Windows<br>Japanese and Korean: they go through the same tokenizer and should work in principle<br>The Codex hooks: run with Codex 0.180.0 against a stand-in for the model |
| Considered, left out for now | Semantic search ([why](https://bill-lin.dev/dev-memory/design.html#embedding)) |
| Not enough yet | The evaluation set has only 5 example cases |

---

## Development

```bash
git clone https://github.com/xinqilin/dev-memory.git
cd dev-memory/plugins/dev-memory
bun install
bun run check    # the type check
bun run test
bun run build    # bundles dist/ again, which every change to src/ or the packages needs
```

> [!WARNING]
> The tests never touch your own memory, but **a changed copy you try by hand does**: it uses the real `~/.dev-memory`, and
> upgrades it for good if you changed the database format. Point these somewhere else first:
>
> ```bash
> export DEV_MEMORY_HOME=$(mktemp -d)                      # for ~/.dev-memory
> export DEV_MEMORY_CLAUDE_ROOT="$DEV_MEMORY_HOME/claude"  # for ~/.claude/projects
> export DEV_MEMORY_CODEX_ROOT="$DEV_MEMORY_HOME/codex"    # for ~/.codex/sessions
> ```

Point the last two at a folder of test transcripts if you have one. Then run a command with `bun src/cli.ts <command>`, or a
whole session with this copy with `claude --plugin-dir .`.

<details>
<summary>What is where</summary>

```
.claude-plugin/marketplace.json     # Claude Code's marketplace
.agents/plugins/marketplace.json    # Codex's marketplace
package.json, bun.lock              # for installing the packages used in development
plugins/dev-memory/
├── .claude-plugin/plugin.json      # read by Claude Code
├── plugin.json                     # read by Codex
├── .mcp.json / mcp.json            # Claude Code reads only the first, Codex only the second; keep both
├── hooks/hooks.json                # shared: SessionStart catches up, Stop saves each turn incrementally
├── skills/                         # mem-search, mem-save, mem-setup
├── src/
│   ├── cli.ts                      # entry point for everything
│   ├── mcp-server.ts               # memory_search / memory_get
│   ├── hooks/                      # session-start, stop
│   ├── adapters/                   # both tools' transcripts → one format
│   └── core/                       # database, tokenizer, search, summaries, masking…
├── eval/queries.example.yaml       # an example evaluation set
├── scripts/licenses.ts             # part of the build: writes the licenses of the bundled packages into dist/
├── dist/                           # bundled MCP server and those licenses; committed
└── test/
```

</details>

### Releasing

1. Bump the version in `plugin.json`, `.claude-plugin/plugin.json` and `package.json` together. Without a new version
   number, users' `plugin update` will not pick up the change.
2. Run `bun run build` with Bun 1.3.4. Do it after bumping, because the MCP server embeds the version; another Bun gives a
   completely different `dist/`.
3. Run `bun run check` and `bun run test`, then commit.

CI (`.github/workflows/syntax.yml`) only checks the syntax and installs nothing. The type check, the tests and whether
`dist/` matches the source are for you to run on your own machine before a commit.

### Rules

**Data**

- Memories, conversations and real data **never go into this repository**: the plugin is copied to every machine that
  installs it
- User data always lives in `~/.dev-memory/`
- Once released, the database format (`MIGRATIONS` in `src/core/db.ts`) only grows by a new version at the end; the old ones
  never change, because users' databases have already been through them

**Packaging**

- `dist/` is committed: installing from git gives no `node_modules`
- `bun.lock` stays in the root of the repository: with one in the plugin's folder, Claude Code downloads the packages on
  every machine, though `dist/` has them all

**Running**

- Skills must not name a tool that only one of the two agents has; both have to work
- Never start `bun` in the repository the user has open: it reads `.env`, `bunfig.toml` and `tsconfig.json` there, which lets
  that repository run its own code. Every entry point changes to the plugin's directory first
- The plugin never installs software on its own

---

## License

[Apache-2.0](LICENSE). The packages bundled into `dist/` have their own, listed in
[THIRD_PARTY_LICENSES.txt](plugins/dev-memory/dist/THIRD_PARTY_LICENSES.txt).
