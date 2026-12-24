# dev-memory

繁體中文 · [English](README.en.md)

**給用中文跟 AI 寫程式的開發者。** 你跟 Claude Code、Codex CLI 的對話會自動存在自己的電腦，半年後還搜得到，中文也可以。

圖解版：[一頁看完整個設計](https://bill-lin.dev/dev-memory/design.html)

| 特色 | |
|---|---|
| **自動記錄** | 每次 AI 回覆完就存，純程式搬資料，不花 AI 額度 |
| **中文搜得到** | 同一份資料搜「例外」，SQLite 預設的切法找到 12 筆中的 3 筆，這裡 12 筆全中 |
| **程式識別字也行** | 搜 `status` 找得到 `invoiceStatus`；搜 `prompt-audit`、`CLAUDE.md`，整個詞都對上的排前面 |
| **找回來讀得懂** | 附日期跟 repo，連同當時的提問跟回覆一起讀；也可以只看某段時間，例如「上週」 |
| **兩個工具共用** | Claude Code 跟 Codex CLI 裝同一個 plugin，查的是同一份記憶 |
| **不用另外準備** | 不用裝模型，也不用 API key |
| **自動整理**（選配） | 把對話整理成摘要跟主題，問「那件事做到哪了」就有總覽。預設關閉 |

| 開始用 | 查用法 | 維護跟除錯 |
|---|---|---|
| [需求](#需求) | [指令](#指令) | [備份、換電腦](#備份還原換電腦) |
| [安裝](#安裝) | [設定檔](#設定檔) | [更新、升級、移除](#更新升級移除) |
| [快速上手](#快速上手) | [自動摘要](#自動摘要) | [卡住的時候](#卡住的時候) |
| [平常怎麼用](#平常怎麼用) | [隱私](#隱私與資料放在哪) | [常見問題](#常見問題) |

---

## 它怎麼運作

```
背景（完全自動）
  每講完一回合       → 存進 ~/.dev-memory/memory.db，之後搜得到
  對話安靜 30 分鐘後 → 整理成摘要，歸進主題（選配，會用 Claude 額度）

你的動線（需要時才發生）
  做了決定           → AI 提議存成卡片，你點頭才存
  問以前的事         → AI 先搜記憶，讀過前後文再回答
```

記憶裡有四種東西，AI 查的時候由上往下看：

| 名詞 | 指令裡叫 | 是什麼 | 誰寫 |
|---|---|---|---|
| 主題 | `topic` | 同一件事的總覽：現況、重要決定、踩過的雷。可以跨好幾次對話、好幾個 repo | AI，沒有人看過 |
| 卡片 | `record` | 一個決定：原因、決定、放棄了什麼 | AI 起草，**你確認過** |
| 摘要 | `summary` | 一段對話在某一天做了什麼、為什麼、踩過的雷 | AI，沒有人看過 |
| 訊息 | `turn` | 你講的一句，或 AI 回的一則 | 原文照存 |

> [!NOTE]
> 程式現在怎麼跑，**以程式碼為準**。對話裡記的常常是當初的提案，不是最後的實作。

---

## 需求

| 需要 | 說明 |
|---|---|
| [Bun](https://bun.sh) 1.3 以上 | **必須在 PATH 裡**，hook、MCP server、CLI 都用它啟動。開發用的是 1.3.4 |
| Claude Code 或 Codex CLI | 裝一個就能用 |
| git | 從 git remote 認出你在哪個 repo |
| 有 FTS5 的 SQLite | 通常不用管：macOS 內建的就有（測過 3.51），Linux 上 Bun 自帶的也有 |

- **系統**：主要在 macOS 上開發、使用跟測試；Linux 應該能用，但不是每次改動都測；Windows 沒有測過。
- **語言**：介面訊息（`setup` 的檢查結果、部分指令的輸出）目前是繁體中文。

---

## 安裝

> [!IMPORTANT]
> **有不想被收的目錄，先排除再裝。** 裝好後第一次開 session，就會把兩個工具現有的對話都收進來。
>
> 客戶的程式、私人專案，先 `mkdir ~/.dev-memory`，在裡面建一個 `config.toml`，寫上：
>
> ```toml
> [capture]
> exclude = ["~/personal", "~/projects/customer-x"]
> ```
>
> 已經收進來的也清得掉，看[不想被收，或想刪掉](#不想被收或想刪掉)。

### Claude Code

```bash
claude plugin marketplace add xinqilin/dev-memory
claude plugin install dev-memory@dev-memory
```

裝完**重開 Claude Code** 才會生效。

想確認的話，`claude plugin details dev-memory` 會列出 skill、hook、MCP，以及每個 session 的常駐 token 成本。

### Codex CLI

```bash
codex plugin marketplace add xinqilin/dev-memory
codex plugin add dev-memory@dev-memory
```

Codex 只會執行你信任過的 hook，所以還要兩步：

1. 開 session 時在 hook 審查畫面、或輸入 `/hooks`，信任 dev-memory 的 hook。
2. **重開 session**。

> [!WARNING]
> **每次更新 plugin 之後都要再信任一次**，還沒信任之前不會收新的對話。

在隔離的環境實測過安裝跟 MCP；hook 還沒在真實的 Codex session 裡驗證過。遇到問題歡迎開 issue。

---

## 快速上手

### 1. 設定一次

開一個新的 session，在對話裡說「**幫我設定 dev-memory**」就好。想自己來的話：

```bash
~/.dev-memory/bin/dm setup
```

它會產生設定檔、補收漏掉的對話，再逐項檢查環境，缺什麼就告訴你要跑哪一行。可以重複跑，**不會覆蓋你手改過的設定**。

<details>
<summary>正常的輸出長這樣</summary>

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

既有的對話在第一次開 session 時就收好了，所以最後通常會說沒有新的。

</details>

**想直接打 `dm`**：照輸出裡 `→` 那行加進 PATH（會依你用的 shell 換成對的設定檔）。下面的指令都假設你加了，但平常用不到，該跑的指令 AI 會自己跑。

`dm` 是開 session 時寫進 `~/.dev-memory/bin/` 的（`dev-memory` 是同一個指令），每次都會指向目前裝的版本，更新 plugin 之後不用改任何東西。

### 2. 自動摘要（選用）

```bash
dm setup --summary on
```

打開之後，問「那件事做到哪了」就有現成的總覽，不用每次從原始對話拼。

**代價**：用你的 Claude 額度，而且對話內容（遮過機密）會送給 Anthropic。細節在[自動摘要](#自動摘要)。

### 3. 確認在運作

1. 開一個新 session，問 AI：「context 裡有 dev-memory 的訊息嗎？」應該會看到 `dev-memory: N turns, M records indexed`。
2. 搜一個你跟 AI 聊過的詞，例如 `dm search 發票`，找得到就是裝好了。

---

## 平常怎麼用

你不用記得做什麼：對話自己會存，該存的決定 AI 會來問你。

| 你想做什麼 | 你說 | AI 會做什麼 |
|---|---|---|
| 問做到哪了 | 「發票改版做到哪了？」 | 找那個主題的總覽；沒開自動摘要就從原始對話拼出答案 |
| 查以前怎麼做的 | 「上次那個中介表怎麼決定的？」<br>「上週發票拋轉改了什麼？」 | 先搜記憶，提到時間就只看那段日子；答不出來才去讀程式碼 |
| 存一個決定 | AI 提議時說「好」<br>「把這個決定存起來」 | 起草一張卡片給你看，你說可以才存 |
| 收工時整理 | 「收工，整理這次的決定」 | 列出做了哪些決定，你挑要存的，看過草稿才存 |
| 刪掉或不要收 | 「把剛剛那段從記憶刪掉」<br>「這個專案不要記」 | 先列出會刪什麼，你同意才刪；不要記的目錄寫進設定檔的 `exclude` |

<details>
<summary>AI 背後用的三個 skill 跟兩個 MCP 工具</summary>

**Skill** 會依你說的話自己被叫起來。想確定叫到某一個，在 Claude Code 打 `/dev-memory:mem-save`，在 Codex 打 `$` 再選 `mem-save`。

| skill | 什麼時候 | 做什麼 |
|---|---|---|
| `mem-search` | 你提到「上次、之前、那個…」、問過去的決定或專案背景 | 先搜記憶再回答，教 AI 怎麼挑中文關鍵字 |
| `mem-save` | 做出決定時 AI 主動提議、你要它存，或收工時要它整理 | 起草卡片。**沒給你看過的不准存** |
| `mem-setup` | 「幫我設定 dev-memory」、記錄好像停了、要刪掉或不要收某些內容 | 跑 `setup`，逐項修；刪除前先給你看 |

**MCP 工具**跟 `dm search`、`dm get` 查的是同一份資料。

`memory_search`：搜尋，回傳每筆的種類、編號、日期、repo 跟命中的片段。

- `query`：兩到四個關鍵詞
- `repo`（選填）：這個 repo 的結果排前面。在 Codex 要給了才有，AI 會照 session 開頭的說明填
- `kind`、`since`、`until`、`limit`（選填）：種類、起訖日期、筆數（最多 50）

`memory_get`：讀全文，給搜尋結果裡的 `kind` 跟 `ref`。

- 訊息會連同當時的提問跟回覆，太長的會略過中間
- 主題會列出它是從哪些摘要寫的

</details>

---

## 指令

平常用不到，AI 會幫你跑。除錯或想自己來的時候用 `dm <指令>`，`dm <指令> --help` 會列出每個選項。

**查東西**

| 指令 | 用途 |
|---|---|
| `search <字詞>` | 關鍵字搜尋，每筆附日期跟 repo |
| `get <kind> <ref>` | 印出某一筆的完整內容。訊息會連同當時的提問跟回覆，太長的會略過中間 |
| `session <id 或 ref>` | 從頭到尾印出一整段對話。原始對話檔 30 天後會被刪，之後只能從這裡重讀 |
| `topics` | 列出主題，新的在前；內容用 `get topic <id>` 看 |
| `records` | 列出卡片，新的在前 |
| `entities` | 卡片提到哪些資料表、API、queue，哪個 repo 寫、哪個 repo 讀 |

**整理跟清理**

`summarize`、`forget`、`redact` 會用到額度、刪除或改寫，所以先預覽，加 `--yes` 才做。

| 指令 | 用途 |
|---|---|
| `setup` | 設定、建索引、檢查環境，可以重複跑 |
| `sweep` | 掃描兩個工具的所有對話紀錄，補上漏掉的 |
| `summarize` | 馬上整理還沒有摘要的對話，預設看最近 7 天 |
| `forget` | 刪掉訊息或一張卡片，之後也不會再收進來 |
| `redact` | 較早存進來、當時還沒遮的內容，補遮機密 |
| `eval <file.yaml>` | 用評測集量搜尋準不準 |

<details>
<summary>常用的選項</summary>

| 指令 | 選項 |
|---|---|
| `search` | `--here`、`--repo <owner/name>`：那個 repo 排前面<br>`--kind`：只看某一種（`topic`、`record`、`summary`、`turn`）<br>`--since`、`--until`、`--limit`、`--json` |
| `topics`、`records` | `--here`、`--repo`：只列那個 repo 的<br>`--type`：只列某一類（只有 `records`） |
| `setup` | `--summary on` 或 `off`：開關自動摘要<br>`--skip-sweep`：這次不收對話 |
| `sweep` | `--again`：從頭再讀一次每個檔案，補回舊版讀不懂而漏掉的 |
| `summarize` | `--since YYYY-MM-DD`：看更早的<br>`--session <id>`：只做一段<br>`--again`：已經有摘要的也重寫 |
| `forget` | `--turn`、`--session`、`--cwd`、`--before`、`--excluded`、`--commands`：可以組合<br>`--record`：一張卡片 |
| `eval` | `--suggest`：從記憶生候選題目 |

- **搜尋怎麼排序**：關鍵字對得越準越前面，再依種類加權（主題 2.5、卡片 2、摘要 1.5、訊息 1），你現在所在的 repo 再乘 2（自己下指令要加 `--here`）。別的 repo 只是排後面，不會被藏起來。
- **`forget` 會一起刪的**：從那些訊息整理出來的摘要，還有分岔、續接的對話裡的同一句。
- **`eval` 怎麼算找到**：打開那筆結果（`memory_get`）讀得到答案才算。格式看[範例](plugins/dev-memory/eval/queries.example.yaml)，自己的放 `~/.dev-memory/queries.yaml`。

</details>

### 例子

| 指令 | 做什麼 |
|---|---|
| `dm search 發票 --since 2026-09-01 --until 2026-09-30` | 只看九月 |
| `dm search 發票 --kind topic --kind record` | 只看主題跟卡片 |
| `dm records --here` | 這個 repo 存過哪些決定 |
| `dm session claude-code:3f2a:1` | 從搜尋結果的某一則，讀整段對話 |

**搜尋，再打開其中一筆**（種類跟編號照搜尋結果的抄）：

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

**刪掉一段對話**，不加 `--yes` 只會先告訴你會刪什麼：

```console
$ dm forget --session claude-code:3f2a
會刪掉 3 則訊息，出自 1 個對話，連同從它們整理出來的摘要；用到那些摘要的主題會清空重寫：
  claude-code:3f2a · 2026-10-01 · acme/billing · 3 則
確定要刪就加 --yes 再跑一次。刪了就回不來。
```

### 卡片的格式

平常由 `mem-save` 幫你存，這段是給想自己存的人看的。

<details>
<summary>用 <code>dm record</code> 自己存一張</summary>

在那個 repo 的目錄裡，把 JSON 交給它：

```bash
dm record <<'JSON'
{
  "type": "decision",
  "title": "發票匯出改成單筆失敗不中斷",
  "body": "原因：整批 rollback 會讓已完成的匯出重跑\n決定：失敗的列寫進 failedRows，整批繼續，最後回報\n放棄：維持整批 rollback",
  "entities": [{"kind": "table", "name": "export_job", "access": "write"}],
  "files": ["src/export/Runner.java"]
}
JSON
```

| 欄位 | 說明 |
|---|---|
| `type`、`title`、`body` | **必填**。`type` 常用 `decision`、`feature`、`runbook`、`note`，也可以自己取 |
| `entities` | 提到的資料表、API、queue，`dm entities` 就是從這裡整理的<br>`kind`：`table`、`api`、`queue`、`external`<br>`name`：它的名字<br>`access`：這個 repo 對它是 `read` 還是 `write`，不確定就不寫 |
| `files`、`commits` | 相關的檔案跟 commit，用它們的名字也搜得到這張卡片<br>別的 repo 的檔案寫成 `{"repo": "acme/web", "path": "src/a.ts"}` |
| `supersedes` | 取代哪一張舊卡片（填編號）。舊的還在，搜到時會標明已經被取代 |
| `product` | 自己分的類，給 `dm entities --product` 用 |
| `repos`、`branch` | 不寫就用你所在的 repo 跟 branch |

作者跟時間會自動填。標題跟內容都一樣的卡片再存一次，不會變成兩張。

</details>

---

## 設定檔

`~/.dev-memory/config.toml`，第一次跑 `setup` 時產生，也可以自己先寫。沒寫到的就用預設值，改了馬上生效：

```toml
[capture]
exclude = []               # 這些目錄裡的對話不收，例如 ["~/personal", "~/projects/customer-x"]

[summary]                  # 自動摘要，用 dm setup --summary on 打開
enabled = false
model = "sonnet"           # 也可以填 haiku、opus，或完整的模型名稱

[renamed]                  # repo 改名或換 owner：舊名 = 現在的名字
"acme/billing" = "acme/billing-core"
```

**`exclude` 的寫法**

- 寫完整路徑，`~/` 開頭也可以；目錄之間用逗號隔開
- 底下的子目錄都算，不能用 `*`
- 大小寫要跟實際一樣；寫連結（symlink）的路徑也可以

**`renamed` 什麼時候要寫**

- repo 的名字取自 git remote。改名或換 owner 之後，以前存的對話跟卡片還掛在舊名底下，搜尋時不會排前面，`--here` 也找不到
- 寫一行就好，存著的資料不會被改。同一個目錄出現兩個名字時，`dm setup` 會印出要加的那一行

> [!WARNING]
> **檔案寫錯的話，收對話跟搜尋都會先停下來**，免得把你排除的目錄也收進來。
> 讀不懂、少了逗號、路徑不完整，或有不認得的名字（可能是打錯，或像 `exclude` 寫到別的段落底下）都算。開 session 時 AI 會告訴你哪裡錯，修好之後會補收。

### 自動摘要

> [!IMPORTANT]
> 摘要由你的 `claude` 來寫，所以要有 Claude Code，而且**對話內容（遮過機密）會送給 Anthropic，在 Codex 裡的對話也一樣**。
> 不想送的目錄寫進 `[capture] exclude`。

| 指令 | 做什麼 |
|---|---|
| `dm setup --summary on` | 打開；之後不用再管 |
| `dm summarize --since 2026-10-01` | 選配：補整理以前的對話，先看要花多少 |
| `dm summarize --session <id> --again` | 哪一段整理得不好，就重寫那一段 |
| `dm setup --summary off` | 關掉；已經整理好的還在，照樣搜得到 |

**記什麼**：做了什麼、為什麼、踩過什麼雷。介面參數這種會變動的細節不記，只留下它寫在哪裡。

**花多少**

- 一段對話平均約 2 萬 token（實測 24 段用了 437K），重寫的那次要再花一次
- 主題每次都用它全部的摘要重寫，所以愈長愈貴；很長的一天最多重寫一次
- 背景只看最近 7 天，剛打開不會一口氣整理好幾個月

**什麼時候整理**

- 對話安靜 30 分鐘後，由下一次開 session 或下一次回覆順便觸發，所以當天最後一段會等到你下次打開工具才整理
- 一個對話開好幾天，就一天一則。同一天又接著聊，等它安靜 3 小時再把那天的從頭重寫一次

**會寫錯**：摘要跟主題都沒有人看過，內容裡會標明。原始對話都還在，要緊的事用 `dm session` 對一下。

<details>
<summary>失敗會怎樣、為什麼用 sonnet、專案自己設的連線方式</summary>

**失敗的話**（離線、額度用完）：隔一小時再試；同一段連續失敗 8 次後，改成一天試一次，不想等就自己跑 `dm summarize`。連續失敗超過一天，開 session 時 AI 會跟你說。

**為什麼預設 sonnet**：用同樣的 9 段真實對話比過，haiku 把當時否決的做法寫成現況，而且慢一倍。

**專案的 `.claude/settings.json` 設的連線方式不會被拿來用**，免得別的專案的對話送到那裡：

- 對話進行中它被改掉（例如換了 branch）也一樣，因為設過哪些名稱都先記下來了
- 對話待過的目錄已經刪掉的話，就分不出哪些是它設的，所以那段對話不會啟動整理，等你開別的 session 再做
- 用 `/cd` 離開這種專案之後，要重開 Claude Code 才算真的離開；只用 `/clear`，它設的連線方式還在，這裡也看不出來

</details>

---

## 隱私與資料放在哪

| 東西 | 放哪 |
|---|---|
| 對話、摘要、主題、卡片 | `~/.dev-memory/memory.db` |
| 設定 | `~/.dev-memory/config.toml` |
| hook 的錯誤紀錄 | `~/.dev-memory/hook.log` |

`~/.dev-memory/` 只有你的帳號進得去，同一台電腦的其他帳號讀不到，也不會進任何 git repo。plugin 本身不用任何帳密，設定檔只有路徑跟開關。

### 什麼時候會離開你的電腦

只有兩種情況，其他時候 plugin 完全不會連網：

| 情況 | 送去哪 |
|---|---|
| 打開自動摘要 | 對話內容（遮過機密）送給 Anthropic 整理 |
| AI 查了記憶 | 找到的那幾段會進到當時的對話，跟你自己貼給它一樣，送到那個工具的服務商 |

兩個工具共用一份記憶，所以在 Codex 裡查到 Claude Code 的對話，那段就會送給 OpenAI；別的專案的也一樣。不能這樣的內容，用 `exclude` 整個不收。

### 收什麼、不收什麼

從兩個工具自己存的對話紀錄收：`~/.claude/projects/`、`~/.codex/sessions/`；設了 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 就從那裡收。

| | 收 | 不收 |
|---|---|---|
| **兩個工具** | 你打的字（AI 還在忙的時候打的也算）<br>AI 回的文字<br>時間、目錄、repo、branch | 工具的輸出、AI 的 thinking、圖片<br>子代理的對話<br>用 `!` 跑的指令跟它的輸出 |
| **Claude Code** | AI 用選單問你的問題跟你的回答<br>它提出來給你核准的計畫<br>你拒絕某個動作時寫的理由 | 斜線指令，連同寫在後面的字<br>壓縮對話時寫的前情提要 |
| **Codex** | | 它自己加進對話的 AGENTS.md 跟環境資訊<br>你在選單裡選的回答 |

### 機密怎麼遮

你貼過的 token、連線字串會跟著對話被收進來，所以對話跟卡片**存進來之前先遮掉**，存的是 `[REDACTED:種類]`。

- **服務的 key**：AWS、GitHub、GitLab、Slack、npm、Stripe、Google、Anthropic、OpenAI、Hugging Face、Grafana、SendGrid
- **通用格式**：`Bearer` token、JWT、私鑰、URL 裡的帳密
- **設定跟講法**：`password: ...`、`DB_PASSWORD=...`、「密碼是 …」「token 是 …」、`mysql -p…`。沒加引號的值要有數字才認得出來（`mysql -p…` 跟 `DB_PASSWORD=...` 這種全大寫的不用）

會有誤遮，寧可多遮；認不得的格式遮不到。規則變多之前就存進來的，`dm setup` 會提醒，用 `dm redact` 補遮。

### 不想被收，或想刪掉

| 你要 | 怎麼做 |
|---|---|
| 整個目錄不收 | 寫進設定檔的 `[capture] exclude`，只影響之後的對話 |
| 清掉排除目錄裡已經收的 | `dm forget --excluded` |
| 刪掉某段對話、某個目錄、某天以前的 | `dm forget`，選項看[指令](#指令) |
| 刪掉存錯的卡片 | `dm forget --record <id>`。決定改了不用刪，存一張新的取代它就好 |
| 清掉舊版收進來、但不是你說的話 | `dm forget --commands`：`!` 指令跟輸出（0.12.0 之前）、Codex 的 AGENTS.md 跟環境資訊（1.0.0 之前） |

`dm forget` 都是先列出會刪什麼，加 `--yes` 才真的刪，**刪了就回不來**。有該清的，`dm setup` 會提醒。

`~/.claude-mem`（另一個記憶工具跑自動 session 的地方）不用寫，一律不收。

### 刪的是機密的話

> [!CAUTION]
> `forget` 只清 dev-memory 這一份。**工具自己的原始對話檔還留著同一段話，要另外刪；機密本身也要換掉。**

1. **先記下對話的 id**，就是搜尋結果 `claude-code:3f2a:1` 中間那段。對話檔的檔名裡有它，刪了就查不到。
2. 用 `dm forget` 刪掉。
3. 到 `~/.claude/projects/`、`~/.codex/sessions/` 刪掉那個檔案，還有從那段對話分岔出去的檔案。在 Codex 回頭改寫前面某一句再送出，之後會算成另一段對話，兩段都要刪。
4. 以前的備份也要一起處理。

**請 AI 幫你刪的時候，不要把機密再打一次**，說「我貼過的那組門禁碼」就好：這句要求也是對話，回覆完就會存進來。已經打了的話，等它回覆完，自己在終端機搜出那一則，用 `dm forget --turn <編號>` 刪掉。

刪掉的不會再收進來，對話檔搬了位置、或從那段對話分岔出去也一樣：只記下是哪段對話、什麼時間、誰說的，不留內容。資料庫裡還會留著的只有對話檔的路徑，跟專案設定過的變數名稱（不含值）。

### 備份、還原、換電腦

> [!IMPORTANT]
> **`memory.db` 要備份，不要為了「重建」刪掉它。** Claude Code 預設 30 天就刪掉原始對話檔，之後舊對話只剩這一份；卡片也只存在這裡。

**備份**：放進 Time Machine，或定期跑下面這行。設定檔 `config.toml` 也一起留一份。

```bash
(umask 077; sqlite3 ~/.dev-memory/memory.db ".backup '$HOME/dev-memory-backup.db'")
```

- 備份就是你全部的對話，`umask 077` 讓它只有你讀得到。以前做過的備份，先對那個檔案跑 `chmod 600`
- Linux 沒有 `sqlite3` 指令的話要先裝

<details>
<summary>還原，或搬到另一台電腦</summary>

1. 搬到新電腦的話，先把 `~/.dev-memory/config.toml` 帶過去，再裝好 plugin、開過一次 session。
2. **關掉 Claude Code 跟 Codex**。
3. 把現在的移到旁邊，再把備份放進去：

```bash
old=~/dev-memory-old-$(date +%Y%m%d-%H%M%S)
ls ~/dev-memory-backup.db && mkdir -m 700 "$old" && mv ~/.dev-memory/memory.db* "$old"/ && cp ~/dev-memory-backup.db ~/.dev-memory/memory.db
```

- `memory.db-wal`、`memory.db-shm` 要跟著一起移，不然舊的內容會混進來；上面這樣寫就會一起移
- 備份之後的對話，只要原始對話檔還在，下次開 session 會自動補收
- 備份裡還留著你後來用 `forget` 刪掉的內容，還原就會回來
- 確認沒問題之後，移到旁邊的 `~/dev-memory-old-…` 可以自己刪掉

</details>

---

## 更新、升級、移除

### 更新

> [!WARNING]
> **現在裝的是 0.12 或更早的話，先看[下一節](#從-012-或更早的版本升級)**：更新後第一次開 session 就會升級資料庫，退不回來，要先備份。

Claude Code：

```bash
claude plugin marketplace update dev-memory && claude plugin update dev-memory
```

Codex：

```bash
codex plugin marketplace upgrade dev-memory && codex plugin add dev-memory@dev-memory
```

- 前半段是去抓新版，不能省：少了它，後半段會說已經是最新版
- 更新完**重開 session** 才生效；Codex 還要再輸入一次 `/hooks`，重新信任 hook，因為 plugin 的內容一變，Codex 就會停掉它們
- **兩個工具都有裝的話，兩邊都要更新**：它們共用同一個資料庫，舊的那份可能認不得新的格式
- Codex 版如果當初是用 clone 下來的資料夾裝的，前半段換成在那個資料夾裡 `git pull`

### 從 0.12 或更早的版本升級

1.0.0 起是**個人版**：拿掉團隊文件庫、審核頁跟寫文件的功能，只留長期記憶。之前存的對話跟卡片都還在。

<details>
<summary>升級步驟、升級後的差別、怎麼退回 0.12</summary>

**步驟**

1. 先[備份](#備份還原換電腦)。**資料庫升上去，舊版就不能用了**，要退回只能靠備份。還沒送出去的卡片跟文件草稿，先用 0.12 送完。
2. 兩個工具都更新，再重開 session。資料庫會自動升級，1.8 萬則訊息實測約 1.5 秒。
3. 跑 `~/.dev-memory/bin/dm setup`，照它印的處理。
4. 補回以前漏收的：`~/.dev-memory/bin/dm sweep --again`。AI 還在忙時你打的字、你在選單裡的回答、AI 提出來的計畫，0.12 都沒收到；原始對話檔還在的（Claude Code 預設留 30 天）就補得回來。

**注意**

- **以前用 `forget` 刪過東西的話，先不要跑第 4 步**：0.12 沒有記下刪了什麼，會一起回來。
- **只更新一個工具的話**，還是舊版的那個不會再收對話，也存不進卡片、不能用日期搜尋，但它的 `setup` 看不出來。漏掉的，新版的那個下次開 session 會補收。

**對話跟卡片**

| 東西 | 升級後 |
|---|---|
| 對話、卡片 | 都還在。卡片現在用它提到的資料表、檔案、commit 也搜得到 |
| Claude Code 壓縮對話時寫的前情提要 | 之後不再收。以前收的標成「使用者」說的，先留著：裡面可能引用了當時漏收的話 |
| Codex 子代理的對話 | 之後不再收。0.12 收過的還在，不想留就用 `forget --session` 刪 |
| Codex 對話中途換到排除的目錄 | 之後不收。0.12 可能把其中幾句記在原本的目錄底下，`forget --excluded` 找不到；有這種情況就搜出來，用 `forget --turn` 刪 |
| 從 Codex 對話分岔出去的對話 | 0.12 把抄過去的句子記成分岔的時間，`forget` 刪原句時不會一起刪到。跑過 `dm sweep --again` 就會改對，所以要刪東西的話先跑它 |

**以前的團隊功能**

| 東西 | 升級後 |
|---|---|
| 團隊文件 | 本來就在你的文件庫裡，不受影響；這裡的索引副本會清掉，所以不再搜得到 |
| 卡片的送審狀態 | 拿掉，每張卡片都一樣是你自己的 |
| 設定檔的 `[embedding]`、`[memory]`、`[repos]` | 會被忽略，可以自己刪掉 |
| 文件庫旁邊的 `.dev-memory-worktrees` | 以前寫文件用的草稿資料夾，不會再用到。確定沒有還沒送出的草稿，就可以自己刪掉 |

**要退回 0.12**

1. 照[下一節](#暫停或移除)移除 plugin。
2. 加回舊版，再安裝一次：
   - Claude Code：`claude plugin marketplace add xinqilin/dev-memory#v0.12.0`
   - Codex：`codex plugin marketplace add xinqilin/dev-memory@v0.12.0`
3. [還原](#備份還原換電腦)升級前的備份。

</details>

### 暫停或移除

| | Claude Code | Codex |
|---|---|---|
| **暫停** | `claude plugin disable dev-memory`，用 `enable` 恢復 | 在 `~/.codex/config.toml` 的 `[plugins."dev-memory@dev-memory"]` 底下，把 `enabled` 改成 `false` |
| **移除** | `claude plugin uninstall dev-memory && claude plugin marketplace remove dev-memory` | `codex plugin remove dev-memory@dev-memory && codex plugin marketplace remove dev-memory` |

**暫停要注意**

- **兩個工具都有裝的話，兩邊都要停**：任何一邊開 session，都會把兩個工具的新對話一起收進來
- 暫停的時候 AI 也查不到記憶
- 恢復之後，暫停期間的對話會補收（原始對話檔還在的話），所以不想被收的內容不能靠暫停，要寫進 `exclude`

**移除 plugin 不會刪掉記憶**，都還在 `~/.dev-memory/`，之後裝回來就接得上。確定不要了，再自己刪掉：

- `~/.dev-memory/` 這個資料夾
- 你做過的備份，還有還原時移到旁邊的 `~/dev-memory-old-…`
- shell 設定檔裡加 PATH 的那一行

---

## 卡住的時候

先跑一次 `dm setup`，缺什麼它會直接告訴你怎麼修。

### 沒在記錄

| 症狀 | 原因 | 怎麼辦 |
|---|---|---|
| 完全沒在記錄 | `bun` 不在 PATH，hook 起不來 | `which bun`；從圖形介面啟動的工具可能拿不到 shell 的 PATH，改從終端機啟動試試 |
| Codex 沒在記錄 | hook 沒被信任，或更新 plugin 之後還沒重新信任 | 在 Codex 輸入 `/hooks` 信任 dev-memory 的 hook，然後重開 session |
| 記錄有時斷掉 | hook 出錯被吞掉了（它不能讓你的對話中斷） | `dm setup` 的 `hook` 那行會說最近一次失敗，還沒恢復的都在 `~/.dev-memory/hook.log`。恢復之後會自動補收，並清掉自己的失敗紀錄 |
| 都沒在收對話，AI 說設定檔有問題 | `config.toml` 寫錯了，先停收 | 照訊息修好；中間漏掉的會自動補收 |
| 說 `memory.db` 是較新版建的 | 兩個工具裝的 plugin 版本不一樣，舊的那份不敢寫 | 把舊的那個工具的 plugin 也更新，再重開 session |
| 主題或摘要一直是空的 | 自動摘要預設是關的，或背景一直失敗 | `dm setup` 看「自動摘要」跟 `hook` 那兩行 |

### 搜尋結果不對

| 症狀 | 原因 | 怎麼辦 |
|---|---|---|
| 搜不到明明討論過的東西 | 說法差太多，或那段對話還沒收進來 | 換個說法再問一次；`dm sweep` 補收；`dm search <詞> --json` 看實際命中 |
| 混著「No output necessary」、`<observation>` 這類句子 | 另一個記憶工具（claude-mem）的自動 session，0.11.0 之前會收進來 | `dm forget --excluded` 先看會刪什麼，確定再加 `--yes` |
| 有 `<bash-input>`、`# AGENTS.md instructions` 開頭的「使用者」發言 | `!` 指令跟輸出，或 Codex 自己加的內容，舊版會收進來 | `dm forget --commands` 先看會刪什麼，確定再加 `--yes` |

### `setup` 有一項沒過

| 哪一項 | 原因 | 怎麼辦 |
|---|---|---|
| 對話格式 | Claude Code 或 Codex 換了對話檔的格式，這一版讀不懂 | 更新 dev-memory，再跑 `dm sweep --again` 把這段時間的補回來 |
| 機密遮罩 | 有內容是在現在這些遮罩規則之前存的 | `dm redact` 會列出哪幾筆、前後的字（機密已遮掉），確定不是誤遮再加 `--yes` |
| repo 名稱 | 同一個目錄先後出現兩個 repo 名稱，通常是 repo 改名或換了 owner | 是改名的話，把 `dm setup` 印的那一行加進設定檔的 `[renamed]` |

### `dm` 或更新的問題

| 症狀 | 原因 | 怎麼辦 |
|---|---|---|
| 找不到 `dm` | 還沒開過 session，或 `~/.dev-memory/bin` 不在 PATH | 開一次 Claude Code／Codex，然後打完整路徑 `~/.dev-memory/bin/dm`，或照[快速上手](#1-設定一次)加進 PATH |
| macOS 問要不要讓終端機取用「文件」等檔案夾，`dm` 停著不動 | 你在那個檔案夾裡開過對話。收新的對話要用 git 查它是哪個 repo；有設 `[capture] exclude` 的話，還要查它是不是連到排除的目錄。它在等你回答 | 允許或不允許都可以。不允許的話，Claude Code 的那些對話不會記是哪個 repo，排除只照路徑的名字判斷 |
| `plugin update` 說已經是最新版，其實有新版 | 它只看上次抓下來的版本 | 先跑 `claude plugin marketplace update dev-memory`，再更新一次 |

---

## 常見問題

**為什麼中文搜得到？**
中文沒有空格，一般的全文檢索會把一整句當成一個詞。dev-memory 存進去之前會先切成兩字一塊、再加上單字，不靠詞庫，也不靠模型。
`invoiceStatus`、`PAYMENT_OVERDUE_SECOND_NOTICE` 這種識別字會整個保留，同時拆成 `invoice`、`status`，所以中英混著講也搜得到。

**跟其他 AI 記憶工具差在哪？**

- 很多工具用 SQLite FTS5 預設的斷詞，它不會切中文，所以中文對話幾乎搜不到。
- 也有工具用 AI 把每一步摘要成英文，成本高，而且摘要時可能把決定漏掉。dev-memory 存的是原文；要摘要的話是一段對話一則，中文對話就用繁體中文寫，漏了還有原文可以查。

如果你只用英文，其他工具可能更適合你。

**為什麼沒有用 embedding（語意搜尋）？**
是**評估過後暫時不做**，不是還沒做到；之後真的需要，加上去也不用重收資料。完整的理由在[圖解完整版](https://bill-lin.dev/dev-memory/design.html#embedding)。

- 搜尋結果是給 AI 看的，換個說法重搜這件事 AI 自己就會做
- 要搜的大多是程式識別字，這正是關鍵字排序（bm25）的強項
- 不用每個人多跑一個模型服務；搜不到的時候，也查得出是哪個詞沒對上

**為什麼用 SQLite，不用 PostgreSQL？**
資料是你自己的，SQLite 就是一個檔案，FTS5 內建全文檢索，不用多開一個服務。

**會把我的程式碼或對話送去哪裡嗎？**
只有打開自動摘要、或 AI 查了記憶的時候，看[什麼時候會離開你的電腦](#什麼時候會離開你的電腦)。

**會多花多少 AI 額度？**

| 什麼 | 花多少 |
|---|---|
| 背景存對話 | 不花 |
| 每個 session 常駐 | 約 1,000 token：三個 skill 各一兩行說明（讓 AI 知道什麼時候該叫它）、session 開頭一小段說明、兩個搜尋工具的定義 |
| 自動摘要（預設關） | 一段對話平均約 2 萬 token |

**找得到多久以前的對話？**
裝好之前的，看原始對話檔還剩多少：Claude Code 預設留 30 天，裝好後第一次開 session 會全部收進來。裝好之後的會一直留著，除非你自己刪。

**會佔多少空間？**
實測 1.8 萬則訊息約 130 MB。

**以前的團隊功能呢？**
1.0.0 起拿掉了，看[從 0.12 或更早的版本升級](#從-012-或更早的版本升級)。

---

## 目前狀態

| | |
|---|---|
| 可以用 | 自動收對話、中文搜尋、自動摘要跟主題、整段對話回讀、時間篩選、存卡片、收工整理、事後刪除與補遮 |
| 還沒驗證 | 用 Codex 寫摘要（目前只用 Claude）<br>Windows<br>日文、韓文：用的是同一套切法，理論上適用<br>Codex 的 hook：用 Codex 0.180.0 跑過，接的是假模型 |
| 評估後暫不做 | 語意搜尋（[理由](https://bill-lin.dev/dev-memory/design.html#embedding)） |
| 還不夠 | 評測集目前只有 5 題範例 |

---

## 開發

```bash
git clone https://github.com/xinqilin/dev-memory.git
cd dev-memory/plugins/dev-memory
bun install
bun run check    # 型別檢查
bun run test
bun run build    # 重新打包 dist/，改了 src/ 或套件就要跑
```

> [!WARNING]
> 測試不會碰到你自己的記憶，但**手動試改過的版本會**：用的是真的 `~/.dev-memory`，資料庫格式有改的話，還會被升上去、退不回來。先換掉這幾個位置：
>
> ```bash
> export DEV_MEMORY_HOME=$(mktemp -d)                      # 代替 ~/.dev-memory
> export DEV_MEMORY_CLAUDE_ROOT="$DEV_MEMORY_HOME/claude"  # 代替 ~/.claude/projects
> export DEV_MEMORY_CODEX_ROOT="$DEV_MEMORY_HOME/codex"    # 代替 ~/.codex/sessions
> ```

後兩個可以指到放測試對話的資料夾。設好之後用 `bun src/cli.ts <指令>` 跑指令，或用 `claude --plugin-dir .` 開一個用這份 plugin 的 session。

<details>
<summary>檔案結構</summary>

```
.claude-plugin/marketplace.json     # Claude Code 的 marketplace
.agents/plugins/marketplace.json    # Codex 的 marketplace
package.json、bun.lock              # 開發時裝套件用的
plugins/dev-memory/
├── .claude-plugin/plugin.json      # Claude Code 讀這份
├── plugin.json                     # Codex 讀這份
├── .mcp.json / mcp.json            # Claude Code 只讀前者，Codex 只讀後者，兩份都要留
├── hooks/hooks.json                # 兩邊共用：SessionStart 補收對話、Stop 每回合增量存檔
├── skills/                         # mem-search、mem-save、mem-setup
├── src/
│   ├── cli.ts                      # 所有功能的入口
│   ├── mcp-server.ts               # memory_search / memory_get
│   ├── hooks/                      # session-start、stop
│   ├── adapters/                   # 兩個工具的對話紀錄 → 同一種格式
│   └── core/                       # 資料庫、斷詞、搜尋、摘要、遮罩…
├── eval/queries.example.yaml       # 評測集的範例
├── scripts/licenses.ts             # build 時把用到的套件的授權聲明寫進 dist/
├── dist/                           # 打包好的 MCP server 跟授權聲明，要 commit 進 repo
└── test/
```

</details>

### 發版

1. `plugin.json`、`.claude-plugin/plugin.json`、`package.json` 三個版本號一起改。版本號沒變，使用者的 `plugin update` 就拉不到新版。
2. 用 Bun 1.3.4 跑 `bun run build`。要在改完版本之後，因為 MCP server 會帶版本號；換一版 Bun，`dist/` 會整份不一樣。
3. 跑 `bun run check`、`bun run test`，再 commit。

CI（`.github/workflows/syntax.yml`）只檢查語法，不安裝任何東西。型別檢查、測試、`dist/` 有沒有跟上原始碼，都要 commit 之前自己在電腦上跑。

### 幾條規則

**資料**

- 記憶、對話、真實資料**絕對不能進這個 repo**：plugin 會整包複製到每個安裝者的電腦
- 使用者資料一律放 `~/.dev-memory/`
- 資料庫格式（`src/core/db.ts` 的 `MIGRATIONS`）發布之後只能往後加一版，不能改舊的：使用者的資料庫已經照舊的升過了

**打包**

- `dist/` 要 commit：從 git 安裝的人不會有 `node_modules`
- `bun.lock` 要留在 repo 的根目錄：plugin 目錄裡有它的話，Claude Code 會在每台電腦上自己下載套件，但 `dist/` 裡都有了

**執行**

- skill 裡不能寫死任何一個工具專屬的 tool 名稱，因為要同時支援兩個工具
- 不在使用者打開的 repo 裡啟動 `bun`：它會讀那裡的 `.env`、`bunfig.toml`、`tsconfig.json`，等於讓那個 repo 跑它的程式。每個入口都先 `cd` 到 plugin 目錄
- plugin 不自己安裝任何軟體

---

## 授權

[Apache-2.0](LICENSE)。`dist/` 裡打包的套件各有自己的授權，列在 [THIRD_PARTY_LICENSES.txt](plugins/dev-memory/dist/THIRD_PARTY_LICENSES.txt)。
