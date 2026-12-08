import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
const raw = process.env.npm_execpath
  ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd: root, encoding: "utf8" })
  : execFileSync("npm", args, { cwd: root, encoding: "utf8", shell: true });
const parsed = JSON.parse(raw);
const packed = Array.isArray(parsed) ? parsed[0] : parsed;
if (!packed || !Array.isArray(packed.files)) throw new Error("npm pack returned no file list");
if (packed.name !== pkg.name || packed.version !== pkg.version) {
  throw new Error(`packed ${packed.name}@${packed.version}, expected ${pkg.name}@${pkg.version}`);
}

const files = new Set(packed.files.map((file) => file.path));
const missing = ["LICENSE", "README.md", "package.json", "assets/mistral-logo.txt", "extensions/index.ts"]
  .filter((path) => !files.has(path));
if (missing.length > 0) throw new Error(`missing from the tarball: ${missing.join(", ")}`);

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [relative(root, path).split(sep).join("/")];
  });
}
for (const path of walk(join(root, "extensions"))) {
  if (!files.has(path)) throw new Error(`extension source missing from the tarball: ${path}`);
}

const allowed = (path) =>
  path === "package.json" || path === "README.md" || path === "LICENSE" ||
  path === "assets/mistral-logo.txt" || path.startsWith("extensions/");
const extra = [...files].filter((path) => !allowed(path));
if (extra.length > 0) throw new Error(`unexpected files in the tarball: ${extra.join(", ")}`);

console.log(`PASS: ${packed.name}@${packed.version}, ${files.size} files, ${packed.unpackedSize} bytes unpacked.`);
