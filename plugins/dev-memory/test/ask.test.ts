import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAsk } from "../src/core/ask";

const { PATH, DEV_MEMORY_HOME } = process.env;
let dir = "";
afterEach(() => {
  process.env.PATH = PATH;
  process.env.DEV_MEMORY_HOME = DEV_MEMORY_HOME;
  rmSync(dir, { recursive: true, force: true });
});

test("a claude that is a wrapper cannot outstay the time limit through the program it started", async () => {
  dir = mkdtempSync(join(tmpdir(), "dev-memory-ask-"));
  await Bun.write(join(dir, "claude"), "#!/bin/sh\nsleep 6\necho late\n");
  chmodSync(join(dir, "claude"), 0o755);
  process.env.PATH = `${dir}:${PATH}`;
  process.env.DEV_MEMORY_HOME = join(dir, "home");
  const started = Date.now();
  await expect(claudeAsk("sonnet", { ...process.env }, 300)("", "", {})).rejects.toThrow("claude");
  expect(Date.now() - started).toBeLessThan(4000);
});
