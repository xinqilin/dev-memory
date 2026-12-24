import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { configPath, ensureConfig, loadConfig } from "../src/core/config";

const originalHome = process.env.DEV_MEMORY_HOME;
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dev-memory-config-"));
  process.env.DEV_MEMORY_HOME = dir;
});
afterEach(() => {
  process.env.DEV_MEMORY_HOME = originalHome;
  rmSync(dir, { recursive: true, force: true });
});

test("the default config excludes nothing, whether the file is missing or freshly written", async () => {
  expect((await loadConfig()).capture.exclude).toEqual([]);
  await ensureConfig();
  expect((await loadConfig()).capture.exclude).toEqual([]);
});

test("excluded directories are read with ~ expanded and blanks dropped", async () => {
  await Bun.write(configPath(), '[capture]\nexclude = ["~/personal", "/work/customer-x/", "  "]\n');
  expect((await loadConfig()).capture.exclude).toEqual([join(homedir(), "personal"), "/work/customer-x/"]);
});

test("an exclusion that is not a list stops everything instead of excluding nothing", async () => {
  for (const wrong of ['"/work/customer-x"', "[1]", "{ dir = \"/work\" }"]) {
    await Bun.write(configPath(), `[capture]\nexclude = ${wrong}\n`);
    await expect(loadConfig()).rejects.toThrow("要寫成清單");
  }
});

test("[renamed] maps an old repo name to the current one, lowercased like every repo ID", async () => {
  expect((await loadConfig()).renamed).toEqual({});
  await Bun.write(configPath(), '[renamed]\n"Acme/Billing" = "acme/billing-service"\n"acme/blank" = " "\n');
  expect((await loadConfig()).renamed).toEqual({ "acme/billing": "acme/billing-service" });
});

test("a missing comma, which the parser lets pass with only the first directory, stops everything", async () => {
  const wrong = ['["/w/personal" "/w/customer-x"]', "['/w/personal' '/w/customer-x']", '[\n  "/w/personal" # mine\n  "/w/customer-x",\n]', '["/w/personal"] ["/w/customer-x"]'];
  for (const list of wrong) {
    await Bun.write(configPath(), `[capture]\nexclude = ${list}\n\n[summary]\nmodel = "haiku"\n`);
    await expect(loadConfig()).rejects.toThrow("修好之前不會收對話");
  }
  const right = '[capture]\n# exclude = ["/x"] was "too much"\nexclude = [ # "not this one"\n  "/w/personal", # mine, and "quoted"\n  "/w/a#b, c",\n]\n[renamed]\n"acme/exclude" = "acme/a"\n"acme/b" = "acme/c"\n';
  await Bun.write(configPath(), right);
  expect((await loadConfig()).capture.exclude).toEqual(["/w/personal", "/w/a#b, c"]);
});

test("a name it does not know stops everything too: it may be a misspelled exclusion", async () => {
  const wrong = ['[captrue]\nexclude = ["/w"]', '[capture]\nexcludes = ["/w"]', 'exclude = ["/w"]', '[summary]\nexclude = ["/w"]', '[Capture]\nexclude = ["/w"]'];
  for (const text of wrong) {
    await Bun.write(configPath(), `${text}\n`);
    await expect(loadConfig()).rejects.toThrow("不認得");
  }
  // At the end of the file is where [renamed] is, and the sections 0.12 wrote are still in older files.
  for (const section of ["renamed", "embedding", "memory", "repos"]) {
    const misplaced = ['exclude = ["/w"]', 'exclude = "/w"', 'capture.exclude = ["/w"]', 'Excludes = ["/w"]', 'exlude = "/w"', 'exculde = "/w"', 'excude = "/w"', '"capture.exclude" = "/w"', '"acme/a" = { exclude = ["/w"] }', '["acme/a"]\nexclude = ["/w"]'];
    for (const line of misplaced) {
      const text = line.startsWith("[") ? `[${section}.${line.slice(1)}` : `[${section}]\n${line}`;
      await Bun.write(configPath(), `[capture]\nexclude = []\n${text}\n`);
      await expect(loadConfig()).rejects.toThrow(`${section}.`);
    }
  }
  await Bun.write(configPath(), '[memory]\nrepo = "x"\nbranch = "main"\n[repos]\n"acme/a" = "/w"\n[embedding]\nprovider = "none"\nmodel = ""\nendpoint = "http://127.0.0.1:11434"\n[capture]\nexclude = ["/w"]\n'); // as 0.12 wrote it
  expect((await loadConfig()).capture.exclude).toEqual(["/w"]);
});

test("names without an owner, and what 0.12 added at the end of the file, stop nothing", async () => {
  await Bun.write(configPath(), '[repos]\nbilling = "~/projects/billing"\n[renamed]\nbilling = "acme/billing"\n"exlabs/app" = "acme/app"\nexclusive-deals = "acme/deals"\n"exclude/app" = "acme/x"\nrepo = "/w/docs"\nbranch = "develop"\n');
  expect((await loadConfig()).renamed).toMatchObject({ billing: "acme/billing", "exlabs/app": "acme/app" });
});

test("a directory that is not a full path would leave nothing out, so it stops everything", async () => {
  for (const wrong of ["work/customer-x", "$HOME/customer-x", "~someone/x"]) {
    await Bun.write(configPath(), `[capture]\nexclude = ["${wrong}"]\n`);
    await expect(loadConfig()).rejects.toThrow(wrong);
  }
  await Bun.write(configPath(), '[capture]\nexclude = ["~"]\n');
  expect((await loadConfig()).capture.exclude).toEqual([homedir()]);
});

test("a wildcard, which would match no directory, stops everything", async () => {
  for (const dir of ["~/projects/customer-*", "/work/customer-x/**", "/work/customer-?"]) {
    await Bun.write(configPath(), `[capture]\nexclude = ["${dir}"]\n`);
    await expect(loadConfig()).rejects.toThrow("整個目錄");
  }
});

test("a config that is a link to nowhere, a directory or not readable stops everything too, and is not written over", async () => {
  symlinkSync(join(dir, "gone.toml"), configPath());
  expect(loadConfig()).rejects.toThrow("連到不存在的地方");
  expect(ensureConfig()).rejects.toThrow("連到不存在的地方");
  expect(existsSync(join(dir, "gone.toml"))).toBe(false);
  rmSync(configPath());
  mkdirSync(configPath());
  expect(loadConfig()).rejects.toThrow("不是檔案");
  rmdirSync(configPath());
  await Bun.write(configPath(), "[capture]\n");
  chmodSync(configPath(), 0o000);
  expect(loadConfig()).rejects.toThrow("讀不到");
});
