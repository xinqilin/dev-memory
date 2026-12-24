#!/usr/bin/env bun
// SessionStart hook: catch up on anything Stop missed (a killed session, a crash),
// then tell the agent what the memory holds and how to search it.
import { skippedNote, sweep, totals } from "../core/archive";
import { SetupError, loadConfig } from "../core/config";
import { openDb } from "../core/db";
import { clearHookErrors, logHookError } from "../core/hook-log";
import { repoIdFromDir } from "../core/repo-id";
import { dm, writeShims } from "../core/shim";
import { emitContext, hostFromEnv, hookTrouble, inWorker, readHookPayload, summarizeInBackground, summaryTrouble } from "./shared";

if (inWorker()) process.exit(0);

const HOOK = `${hostFromEnv()} session-start`;

const payload = await readHookPayload();

try {
  // Loaded first on purpose: when the exclusion list cannot be read, nothing is collected until it
  // can be. The cursors do not move, so the next run catches up and nothing is lost.
  const config = await loadConfig();
  let trouble: unknown = null;
  try {
    writeShims();
  } catch (error) {
    trouble = error; // a convenience; never worth skipping the sweep for
  }
  const db = openDb();
  let line: string;
  try {
    const swept = await sweep(db, { exclude: config.capture.exclude });
    const { inserted } = totals(swept);
    trouble = skippedNote(swept) ?? trouble;
    if (trouble) logHookError(HOOK, trouble);
    const turns = (db.query("select count(*) as n from turn").get() as { n: number }).n;
    const records = (db.query("select count(*) as n from record").get() as { n: number }).n;
    const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
    const repo = repoIdFromDir(cwd);

    line = [
      `dev-memory: ${turns} turns, ${records} records indexed${inserted ? ` (+${inserted} just now)` : ""}.`,
      `Repo: ${repo ?? "none here (no git remote named origin)"}.`,
      `When the user refers to something discussed before (上次、之前、那個…), asks about a past decision or how far something got (做到哪了), or needs background on this project, search the development memory first (memory_search, or \`${dm()} search <words>\`); the mem-search skill says how.`,
      "When a decision is made — the reason, what was decided, what was rejected — offer to save it with the mem-save skill.",
      "If you answered a question by piecing together records or raw conversation, offer to save the answer as a note with the mem-save skill.",
      trouble ? hookTrouble(HOOK) : null,
      summaryTrouble(config),
    ]
      .filter(Boolean)
      .join("\n");
    await summarizeInBackground(db, config, payload);
  } finally {
    db.close();
  }
  emitContext(line);
  if (!trouble) clearHookErrors(HOOK); // whatever failed before has been caught up with
} catch (error) {
  logHookError(HOOK, error);
  // This one does not pass by itself, and transcripts are deleted after a while: someone has to hear about it.
  const lasting = error instanceof SetupError ? `dev-memory is not collecting conversations: ${error.message}\nTell the user once.` : hookTrouble(HOOK);
  if (lasting) emitContext(lasting);
}

process.exit(0);
