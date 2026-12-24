// The licenses of the packages that `bun build` put into dist/mcp-server.js, which leaves them out: they ask to go along
// with every copy. Run by `bun run build`, right after the bundle is made.
import { readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const bundle = await Bun.file(join(root, "dist", "mcp-server.js")).text();
// In front of each file it takes in, the bundler writes where that came from.
const packages = new Set([...bundle.matchAll(/^\/\/ (\S*node_modules\/(?:@[^/\s]+\/)?[^/\s]+)\/\S+$/gm)].map(([, dir]) => dir));
if (packages.size === 0) throw new Error("found no packages in dist/mcp-server.js: does the bundler still say where each file came from?");

const parts = await Promise.all(
  [...packages].map(async (dir) => {
    const { name, version, license } = await Bun.file(join(root, dir, "package.json")).json();
    const file = readdirSync(join(root, dir)).find((entry) => /^licen[cs]e/i.test(entry));
    if (!file) throw new Error(`${name} has no license file`);
    return `${name} ${version} (${license})\n\n${(await Bun.file(join(root, dir, file)).text()).trim()}\n`;
  }),
);
await Bun.write(join(root, "dist", "THIRD_PARTY_LICENSES.txt"), `dist/mcp-server.js contains these packages.\n\n${parts.sort().join(`\n${"-".repeat(80)}\n\n`)}`);
