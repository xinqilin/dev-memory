// User data always lives in ~/.dev-memory, never in the plugin directory:
// the plugin is copied to every machine that installs it.
// DEV_MEMORY_HOME overrides the location, which is what the tests use.
import { chmodSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface Config {
  /** Sessions whose working directory is under one of these are never collected. */
  capture: {
    exclude: string[];
  };
  /** Conversations summarized in the background. Off until asked for: it spends the user's own AI quota. */
  summary: {
    enabled: boolean;
    model: string;
  };
  /**
   * A repo renamed or moved to another owner: its old "owner/repo" mapped to the one it has now.
   * What was stored under the old name then counts as that repo; nothing stored is rewritten.
   */
  renamed: Record<string, string>;
}

export const DEFAULT_CONFIG: Config = {
  capture: { exclude: [] },
  summary: { enabled: false, model: "sonnet" },
  renamed: {},
};

// Bun parses TOML but cannot serialize it (1.3.4), so the default file is a template.
const CONFIG_TEMPLATE = `# dev-memory configuration

# Conversations in these directories are never collected: a private project, a customer's code.
# ~/.claude-mem, where another memory tool runs its automated sessions, is always left out as well.
# Full paths, with a comma between them; when something is wrong here, nothing is collected or searched until it is fixed.
# Only affects what is collected from now on; \`dm forget --excluded\` removes what is already in.
[capture]
exclude = []                          # e.g. ["~/personal", "~/projects/customer-x"]

# Summarize conversations in the background, so what you did is remembered without saving anything.
# It runs \`claude -p\`: that uses your own Claude quota and sends the conversations, Codex ones included and
# with secrets masked, to Anthropic. Turn it on with \`dm setup --summary on\`.
[summary]
enabled = false
model = "sonnet"                      # "haiku" | "sonnet" | "opus", or a full model name

# A repo renamed or moved to another owner: the old name = the name it has now. What was stored
# under the old name then counts as the same repo. \`dm setup\` says when one directory
# has turned up under two names.
[renamed]
# "acme/billing" = "acme/billing-service"
`;

export function homeDir(): string {
  return process.env.DEV_MEMORY_HOME ?? join(homedir(), ".dev-memory");
}

export function dbPath(): string {
  return join(homeDir(), "memory.db");
}

export function configPath(): string {
  return join(homeDir(), "config.toml");
}

/** Only the owner may enter: every conversation is in there. An earlier version left it open to other accounts. */
export function ensureHomeDir(): string {
  const dir = homeDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
  return dir;
}

/** A link that leads nowhere is not "no config": what it said to leave out would be collected. */
async function hasConfig(): Promise<boolean> {
  if (await Bun.file(configPath()).exists()) return true;
  if (lstatSync(configPath(), { throwIfNoEntry: false })) throw new SetupError(`${configPath()} 不是檔案，或是連到不存在的地方。${STOPPED}`);
  return false;
}

/** Writes the default config when there is none. Never overwrites an existing file. */
export async function ensureConfig(): Promise<{ path: string; created: boolean }> {
  ensureHomeDir();
  const path = configPath();
  if (await hasConfig()) return { path, created: false };
  await Bun.write(path, CONFIG_TEMPLATE);
  return { path, created: true };
}

/** Every name the file can hold; null takes any that is not a misplaced exclusion. The last three are what 0.12 wrote; nothing reads them. */
const KNOWN: Record<string, string[] | null> = { capture: ["exclude"], summary: ["enabled", "model"], renamed: null, embedding: null, memory: null, repos: null };

/**
 * An exclusion where any name goes: [renamed] is the last section, so one added at the end of the file lands in it. Anything
 * else there is let through: 0.12 itself wrote its `repo` and `branch` at the end too.
 */
function isMisplacedExclusion(key: string, value: unknown): boolean {
  // A list, or a table with one in it. Misspelled as `exlude` or `exculde` it is one as well; `exclusive-deals` and `exclude/app` are repos.
  return typeof value === "object" || /^(?:capture[._ -]?)?e(?:xc|cx|x|c)(?:lu|ul|u|l)d[^/]*$/i.test(key);
}

function unknownNames(toml: object): string[] {
  return Object.entries(toml).flatMap(([section, values]) => {
    if (!Object.hasOwn(KNOWN, section)) return [section];
    const keys = KNOWN[section];
    return Object.entries(values)
      .filter(([key, value]) => (keys ? !keys.includes(key) : isMisplacedExclusion(key, value)))
      .map(([key]) => `${section}.${key}`);
  });
}

/** How many strings are written after `exclude =`. Bun's parser ends a list where a comma is missing and says nothing about the rest. */
function writtenExclusions(text: string): number {
  let [depth, count, previous, inside] = [0, 0, "", false];
  for (const [token] of text.matchAll(/"(?:[^"\\\n]|\\.)*"|'[^'\n]*'|#.*|[[\]=\n]|[^\s"'#[\]=]+/g)) {
    if (token.startsWith("#")) continue;
    if (!inside) {
      inside = token === "=" && /^["']?(capture\.)?exclude["']?$/.test(previous);
      previous = token;
      continue;
    }
    if (token === "\n" && depth === 0) break;
    if (token === "[") depth++;
    if (token === "]") depth--;
    if (/^["']/.test(token)) count++;
  }
  return count;
}

const STOPPED = "修好之前不會收對話，也不能搜尋。";
const EXCLUDE_LIKE = '["~/personal", "~/projects/customer-x"]';

/** Anything in the file that might be an exclusion gone wrong stops collecting: a private conversation cannot be un-collected by a later fix. */
export async function loadConfig(): Promise<Config> {
  if (!(await hasConfig())) return DEFAULT_CONFIG;

  const text = await Bun.file(configPath())
    .text()
    .catch((error) => {
      throw new SetupError(`${configPath()} 讀不到：${error.message}。${STOPPED}`);
    });
  let toml: object;
  try {
    toml = Bun.TOML.parse(text);
  } catch (error) {
    throw new SetupError(`${configPath()} 讀不懂：${error instanceof Error ? error.message : error}。${STOPPED}`);
  }
  const unknown = unknownNames(toml);
  if (unknown.length > 0) {
    throw new SetupError(`${configPath()} 裡的 ${unknown.join("、")} 這一版不認得：可能是拼錯、放錯段落，或新版才有。${STOPPED}`);
  }
  const parsed = toml as Partial<{
    capture: Partial<{ exclude: unknown }>;
    summary: Partial<{ enabled: unknown; model: unknown }>;
    renamed: Record<string, unknown>;
  }>;
  const wrong = (problem: string) => new SetupError(`${configPath()}：[capture] exclude ${problem}。${STOPPED}`);
  const exclude = parsed.capture?.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some((dir) => typeof dir !== "string")) throw wrong(`要寫成清單，例如 ${EXCLUDE_LIKE}`);
  if (exclude.length !== writtenExclusions(text)) throw wrong(`要寫成一個清單，目錄之間用逗號隔開，例如 ${EXCLUDE_LIKE}`);
  const dirs = (exclude as string[]).filter((dir) => dir.trim() !== "").map((dir) => expandHome(dir.trim()));
  const partial = dirs.find((dir) => !isAbsolute(dir));
  if (partial) throw wrong(`裡的 "${partial}" 不是完整路徑，要用 / 或 ~/ 開頭`);
  const pattern = dirs.find((dir) => /[*?]/.test(dir));
  if (pattern) throw wrong(`裡的 "${pattern}" 不能用：這裡寫整個目錄，不能用 * 或 ?。底下的子目錄本來就都算`);
  // Lowercase like every repo ID, so "Acme/Billing" in the file still matches.
  const renamed: Record<string, string> = {};
  for (const [old, now] of Object.entries(parsed.renamed ?? {})) {
    if (typeof now === "string" && now.trim()) renamed[old.trim().toLowerCase()] = now.trim().toLowerCase();
  }
  return {
    capture: {
      exclude: dirs,
    },
    summary: {
      enabled: parsed.summary?.enabled === true,
      model: parsed.summary?.model ? String(parsed.summary.model) : DEFAULT_CONFIG.summary.model,
    },
    renamed,
  };
}

/** "~/x" is what people type in a config file; nothing downstream understands it. */
export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

/** Something only the user can put right: shown as one line that says what to do, not as a crash. */
export class SetupError extends Error {}

const HEADER = /^\s*\[\s*("?)([^\]"]+)\1\s*\]\s*(#.*)?$/;

/**
 * Sets keys in one section of config.toml and leaves everything else, comments included, as it is.
 * Bun can parse TOML but not write it, so this edits lines, and writes nothing unless the result
 * reads back as asked: a config that does not parse stops the hooks from collecting anything.
 */
export async function setConfigValues(section: string, values: Record<string, string | boolean>): Promise<void> {
  const path = configPath();
  const lines = (await hasConfig()) ? (await Bun.file(path).text()).trimEnd().split("\n") : [];
  let header = lines.findIndex((line) => HEADER.exec(line)?.[2].trim() === section);
  if (header === -1) header = lines.push(...(lines.length > 0 ? [""] : []), `[${section}]`) - 1;

  for (const [key, value] of Object.entries(values)) {
    const next = lines.findIndex((line, index) => index > header && HEADER.test(line));
    const end = next === -1 ? lines.length : next;
    const at = lines.findIndex((line, index) => index > header && index < end && /^\s*([\w-]+)\s*=/.exec(line)?.[1] === key);
    const written = `${key} = ${JSON.stringify(value)}`;
    if (at === -1) {
      let after = header + 1; // up to the first blank line: what follows it may be a comment on the next section
      while (after < end && lines[after].trim() !== "") after++;
      lines.splice(after, 0, written);
    } else {
      const comment = /^[^=]*=\s*(?:"(?:[^"\\]|\\.)*"|[^"#]*)(\s*#.*)$/.exec(lines[at])?.[1] ?? "";
      lines[at] = `${written}${comment && `  ${comment.trim()}`}`;
    }
  }

  const text = `${lines.join("\n")}\n`;
  let read: Record<string, unknown> | undefined;
  try {
    read = (Bun.TOML.parse(text) as Record<string, Record<string, unknown>>)[section];
  } catch {
    // reported below, with what to do about it
  }
  if (!read || Object.entries(values).some(([key, value]) => read[key] !== value)) {
    throw new SetupError(`${path} 改不了，所以沒有動它。請自己在 [${section}] 底下設定 ${Object.keys(values).join("、")}。`);
  }
  await Bun.write(path, text);
}
