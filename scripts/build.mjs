// Bundles the plugin's three entry points into plugin/dist. The bundles are
// committed, because Claude Code copies a plugin as it is in git and runs no
// build step. Each bundle is self-contained, so the installed plugin needs
// no node_modules.
//
//   node scripts/build.mjs           write plugin/dist
//   node scripts/build.mjs --check   fail if plugin/dist is out of date

import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const check = process.argv.includes("--check");
const outdir = check ? mkdtempSync(join(tmpdir(), "rooms-build-")) : join(root, "plugin", "dist");
const { version } = JSON.parse(readFileSync(join(root, "plugin", ".claude-plugin", "plugin.json"), "utf8"));

if (!check) rmSync(outdir, { recursive: true, force: true });

await build({
  absWorkingDir: root,
  entryPoints: { server: "src/server.ts", hook: "src/hook.ts", cli: "src/cli.ts" },
  outdir,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // Some dependencies still call require() for Node built-ins.
  banner: { js: 'import { createRequire as __roomsCreateRequire } from "node:module";\nconst require = __roomsCreateRequire(import.meta.url);' },
  define: { __ROOMS_VERSION__: JSON.stringify(version) },
  // Optional native accelerators for ws. It works without them.
  external: ["bufferutil", "utf-8-validate"],
  legalComments: "none",
  logLevel: "warning",
});

if (check) {
  const committed = join(root, "plugin", "dist");
  let stale = false;
  for (const name of readdirSync(outdir)) {
    let same = false;
    try {
      same = readFileSync(join(outdir, name)).equals(readFileSync(join(committed, name)));
    } catch {
      same = false;
    }
    if (!same) {
      stale = true;
      console.error(`plugin/dist/${name} is out of date`);
    }
  }
  rmSync(outdir, { recursive: true, force: true });
  if (stale) {
    console.error("Run `npm run build` and commit plugin/dist.");
    process.exit(1);
  }
  console.log("plugin/dist is up to date");
} else {
  for (const name of readdirSync(outdir)) {
    console.log(`plugin/dist/${name}  ${(readFileSync(join(outdir, name)).length / 1024).toFixed(0)} KB`);
  }
}
