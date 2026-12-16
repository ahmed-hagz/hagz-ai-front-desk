/**
 * Build the shared package before anything that imports it (2026-12-10).
 *
 * `@ai-front-desk/contracts` (services/shared) is a real package now: its `exports` point at
 * `dist`, so the compiled services can start with plain `node services/engine/dist/main.js`. The
 * development path (tsx) imports the same package by name, so it needs `dist` to exist too.
 *
 * This script builds it when `dist/index.js` is missing or older than the newest source file,
 * and does nothing otherwise. Every service script runs it first, so neither `npm test` nor
 * `npm run build` depends on someone remembering the order.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgDir = path.join(repoRoot, "services", "shared");
const entry = path.join(pkgDir, "dist", "index.js");

function newestMtime(dir) {
  let newest = 0;
  for (const entryName of readdirSync(dir, { withFileTypes: true })) {
    if (entryName.name === "node_modules" || entryName.name === "dist") continue;
    const full = path.join(dir, entryName.name);
    if (entryName.isDirectory()) {
      newest = Math.max(newest, newestMtime(full));
    } else if (entryName.name.endsWith(".ts")) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

const sourceIsNewer = () => {
  if (!existsSync(entry)) return true;
  return newestMtime(path.join(pkgDir, "src")) > statSync(entry).mtimeMs;
};

/**
 * The shared package has files `tsc` cannot emit: the i18n locale JSON (`en.json` is read at
 * runtime, `ar.json` is imported). `npm run build` copies them, but the README's quickstart is
 * `npm ci --include=dev` → `npm run typecheck` → `npm test`, with no build step: tsc emitted the
 * JS and left `en.json` behind, so every suite that imports the shared package died with
 * "Cannot find module './locales/en.json'" (2026-12-10). Copying is idempotent and cheap, so it
 * runs here, on every path that needs the package to work — build, dev, test and typecheck.
 */
const copySharedAssets = () => {
  const distDir = path.join(pkgDir, "dist");
  if (!existsSync(distDir)) return;
  const result = spawnSync(
    process.execPath,
    [path.join(repoRoot, "scripts", "copy-assets.mjs"), "services/shared"],
    { stdio: "inherit", cwd: repoRoot },
  );
  if (result.status !== 0) {
    console.error("[build] could not copy the shared package's locale files — imports will fail");
    process.exit(result.status ?? 1);
  }
};

if (sourceIsNewer()) {
  const compiler = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");
  // Runtime-only installs use a separately built release. Full npm ci has the toolchain and
  // must leave contracts ready for the documented node --import tsx/esm entrypoints.
  if (process.argv.includes("--if-toolchain") && !existsSync(compiler)) process.exit(0);
  const result = spawnSync(
    process.execPath,
    [compiler, "-p", path.join(pkgDir, "tsconfig.build.json")],
    { stdio: "inherit", cwd: pkgDir },
  );
  if (result.status !== 0) {
    console.error("[build] @ai-front-desk/contracts failed to build — the services cannot import it");
    process.exit(result.status ?? 1);
  }
}

copySharedAssets();
