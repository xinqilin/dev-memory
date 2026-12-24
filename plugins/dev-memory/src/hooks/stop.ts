#!/usr/bin/env bun
// Stop hook: archive whatever the session has written since the last turn.
// This is the main collection path, because SessionEnd only gets 1-3 seconds.
// It must never fail the session: every error is swallowed after a log line.
import { archiveFile, skippedNote, sweep } from "../core/archive";
import { loadConfig } from "../core/config";
import { openDb } from "../core/db";
import { clearHookErrors, logHookError } from "../core/hook-log";
import { hostFromEnv, inWorker, readHookPayload, summarizeInBackground } from "./shared";

if (inWorker()) process.exit(0);

const HOOK = `${hostFromEnv()} stop`;

const payload = await readHookPayload();

try {
  const config = await loadConfig();
  const { exclude } = config.capture;
  const db = openDb();
  let skipped: string | null = null;
  try {
    const path = typeof payload.transcript_path === "string" ? payload.transcript_path : null;
    if (path) {
      await archiveFile(db, path, hostFromEnv(), exclude);
    } else {
      // Codex may pass null; fall back to scanning both transcript directories.
      skipped = skippedNote(await sweep(db, { exclude }));
    }
    await summarizeInBackground(db, config, payload);
  } finally {
    db.close();
  }
  if (skipped) logHookError(HOOK, skipped);
  else clearHookErrors(HOOK); // whatever failed before has been caught up with
} catch (error) {
  logHookError(HOOK, error);
}

process.exit(0);
