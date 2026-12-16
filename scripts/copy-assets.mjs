/**
 * Copy a package's non-TypeScript assets into its `dist` (2026-12-10).
 *
 * `tsc` emits only JavaScript: prompts, locale JSON and the bundled qrcode script live beside
 * the sources and are read at runtime with paths relative to the module. Without this step the
 * compiled services fail at startup with MODULE_NOT_FOUND (first seen for
 * services/shared/dist/i18n/locales/en.json).
 *
 * Usage: node scripts/copy-assets.mjs services/shared services/engine services/gateway
 */
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ASSET_EXTENSIONS = new Set([".json", ".md", ".txt", ".html", ".css", ".svg"]);

function collect(dir) {
  const found = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) found.push(...collect(full));
    else if (ASSET_EXTENSIONS.has(path.extname(item.name)) || item.name.endsWith(".min.js")) found.push(full);
  }
  return found;
}

const packages = process.argv.slice(2);
if (packages.length === 0) {
  console.error("usage: node scripts/copy-assets.mjs <package-dir>...");
  process.exit(2);
}

for (const pkg of packages) {
  const src = path.join(repoRoot, pkg, "src");
  const dist = path.join(repoRoot, pkg, "dist");
  if (!existsSync(dist)) {
    console.error(`[build] ${pkg}/dist does not exist — build it before copying assets`);
    process.exit(1);
  }
  const assets = collect(src);
  let copied = 0;
  for (const file of assets) {
    const target = path.join(dist, path.relative(src, file));
    // Copy only what is missing or older: this runs before every test/dev/build, and a line of
    // output on every one of those is noise.
    let stale = true;
    try {
      stale = statSync(target).mtimeMs < statSync(file).mtimeMs;
    } catch {
      stale = true;
    }
    if (!stale) continue;
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(file, target);
    copied++;
  }
  if (copied > 0) console.log(`[build] ${pkg}: copied ${copied} asset file(s) into dist`);
}
