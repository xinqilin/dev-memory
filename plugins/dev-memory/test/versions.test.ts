import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

test("both manifests and the package say the same version", async () => {
  const root = join(import.meta.dir, "..");
  const versions = await Promise.all(["package.json", "plugin.json", ".claude-plugin/plugin.json"].map(async (path) => (await Bun.file(join(root, path)).json()).version));
  expect(new Set(versions).size).toBe(1);
});

test("the manifest Codex reads names the hooks file: without that it loads none", async () => {
  const root = join(import.meta.dir, "..");
  const { extensions } = await Bun.file(join(root, "plugin.json")).json();
  const { hooks } = await Bun.file(join(root, extensions["com.openai"].hooks)).json();
  expect(Object.keys(hooks)).toEqual(["SessionStart", "Stop"]);
});

test("no lockfile in the plugin: with one, Claude Code installs packages on every machine, though they are all in dist/", () => {
  expect(existsSync(join(import.meta.dir, "..", "bun.lock"))).toBe(false);
});
