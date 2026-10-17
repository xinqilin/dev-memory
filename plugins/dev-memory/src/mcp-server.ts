#!/usr/bin/env bun
// stdio MCP server exposing the local index. Both tools load it from their own mcp config,
// and both get the same two tools. Bundled with `bun run build` so a git install needs no node_modules.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { version } from "../package.json";
import { loadConfig } from "./core/config";
import { openDb } from "./core/db";
import { repoIdFromDir } from "./core/repo-id";
import { type Kind, hitMeta, readEntry, search } from "./core/search";

const KINDS = ["page", "record", "turn"] as const;
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

const server = new McpServer({ name: "dev-memory", version });

server.registerTool(
  "memory_search",
  {
    title: "Search development memory",
    description:
      "Search the development memory: documents, saved records and raw conversation turns from past sessions. " +
      "Works with Chinese and with code identifiers. Ask in the words you would use with a teammate, " +
      "and try a second wording if the first one returns nothing.",
    inputSchema: {
      query: z.string().describe("What to look for, in Chinese or English"),
      repo: z.string().optional().describe("owner/repo whose hits should rank first; defaults to the repo of cwd"),
      kind: z.enum(KINDS).array().optional().describe("Restrict to these kinds"),
      limit: z.number().int().min(1).max(50).optional(),
      since: DAY.optional().describe("Only hits from this local day on, YYYY-MM-DD"),
      until: DAY.optional().describe("Only hits up to and including this local day, YYYY-MM-DD"),
    },
  },
  async ({ query, repo, kind, limit, since, until }) => {
    const { renamed } = await loadConfig(); // read per call, so an edited config needs no restart
    const db = openDb();
    try {
      const hits = search(db, query, {
        limit,
        repoId: repo ?? repoIdFromDir(process.cwd()),
        kinds: kind as Kind[] | undefined,
        since,
        until,
        renamed,
      });
      if (hits.length === 0) {
        return { content: [{ type: "text", text: `No hits for "${query}". Try different words, or fewer of them.` }] };
      }
      const lines = hits.map(
        (hit) => `- [${hit.kind}] ${hit.ref}  ${hitMeta(hit)}\n  ${hit.title}\n  ${hit.snippet.replace(/\s+/g, " ")}`,
      );
      return {
        content: [{ type: "text", text: `${hits.length} hits for "${query}":\n\n${lines.join("\n")}\n\nUse memory_get for the full text.` }],
      };
    } finally {
      db.close();
    }
  },
);

server.registerTool(
  "memory_get",
  {
    title: "Read one memory entry",
    description:
      "Return the full text behind a memory_search hit, with its date and repo. " +
      "For a conversation turn this is the whole exchange: the question and the reply around the hit.",
    inputSchema: {
      kind: z.enum(KINDS),
      ref: z.string().describe("The ref from memory_search"),
    },
  },
  async ({ kind, ref }) => {
    const db = openDb();
    try {
      const body = readEntry(db, kind, ref);
      return body === null
        ? { content: [{ type: "text", text: `Not found: ${kind} ${ref}` }], isError: true }
        : { content: [{ type: "text", text: body }] };
    } finally {
      db.close();
    }
  },
);

await server.connect(new StdioServerTransport());
