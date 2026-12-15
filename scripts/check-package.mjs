import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const raw = execFileSync(npm, args, {
  cwd: root,
  encoding: "utf8",
  shell: process.platform === "win32",
});
const parsed = JSON.parse(raw);
const packed = Array.isArray(parsed)
  ? parsed[0]
  : parsed && Array.isArray(parsed.files)
    ? parsed
    : parsed?.[pkg.name] ?? Object.values(parsed ?? {}).find((value) => value && Array.isArray(value.files));
if (!packed || !Array.isArray(packed.files)) {
  throw new Error(`npm pack returned no file list: ${raw.slice(0, 1000)}`);
}
if (packed.name !== pkg.name || packed.version !== pkg.version) {
  throw new Error(`packed ${packed.name}@${packed.version}, expected ${pkg.name}@${pkg.version}`);
}

const files = new Set(packed.files.map((file) => file.path));
const missing = ["LICENSE", "README.md", "package.json", "CHANGELOG.md", "assets/mistral-logo.txt", "extensions/index.ts"]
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
  path === "CHANGELOG.md" || path === "assets/mistral-logo.txt" ||
  path.startsWith("extensions/");
const extra = [...files].filter((path) => !allowed(path));
if (extra.length > 0) throw new Error(`unexpected files in the tarball: ${extra.join(", ")}`);

// A credential in a published tarball cannot be unpublished, so scan every
// shipped file. Patterns are deliberately narrow: a placeholder must not fail
// the release, a real key must.
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key block"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9]{20,}/, "API key"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/, "GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/, "GitHub fine-grained token"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\bAIza[0-9A-Za-z_-]{35}/, "Google API key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, "JSON Web Token"],
];
const leaks = [];
for (const file of files) {
  const bytes = readFileSync(join(root, file));
  if (bytes.includes(0)) continue;
  const text = bytes.toString("utf8");
  for (const [pattern, label] of SECRET_PATTERNS) {
    if (pattern.test(text)) leaks.push(`${file}: ${label}`);
  }
}
if (leaks.length > 0) throw new Error(`possible credential in the tarball: ${leaks.join(", ")}`);

console.log(`PASS: ${packed.name}@${packed.version}, ${files.size} files, ${packed.unpackedSize} bytes unpacked.`);
