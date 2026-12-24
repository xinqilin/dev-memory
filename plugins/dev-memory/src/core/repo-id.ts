// Normalizes git remotes from every source into one repo ID: "owner/repo" (lowercase).
// The host is dropped on purpose so SSH host aliases (git@github-work:...) map to the same ID.
// Lowercase because GitHub owner/repo names are case-insensitive.

import { spawnSync } from "node:child_process";

export function normalizeRemote(remote: string): string | null {
  const url = remote.trim();
  let path: string | undefined;

  const scp = url.match(/^[^/@\s]+@[^:/\s]+:(.+)$/); // git@github.com:owner/repo.git
  if (scp) {
    path = scp[1];
  } else {
    try {
      path = new URL(url).pathname; // ssh://, https://, git://
    } catch {
      return null;
    }
  }

  const parts = path.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return `${parts.at(-2)}/${parts.at(-1)}`.toLowerCase();
}

// Works for normal clones and linked worktrees alike: worktrees share the main repo's config.
export function repoIdFromDir(dir: string): string | null {
  const result = spawnSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  return normalizeRemote(result.stdout);
}

/** The name a repo has now: an old name listed under config.toml [renamed] becomes the one it maps to. However it was typed, it is lowercase. */
export function currentRepoId(id: string | null, renamed: Record<string, string>): string | null {
  const name = id?.toLowerCase();
  return name ? (renamed[name] ?? name) : null;
}

/** The repos of a card or a topic, as stored: by the names they have now, each once. 0.12 took cards with anything in that list. */
export function currentRepoIds(stored: string, renamed: Record<string, string>): string[] {
  const ids = (JSON.parse(stored) as unknown[]).filter((id) => typeof id === "string");
  return [...new Set(ids.map((id) => currentRepoId(id, renamed)!))];
}
