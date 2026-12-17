// Controlled, user-scoped file access. Only directories the user explicitly
// grants are searchable or readable; symlinks cannot escape a granted root.
const fs = require("node:fs");
const path = require("node:path");

const maxReadBytes = 256 * 1024;
const maxSearchFiles = 2000;
const maxSearchDepth = 6;
const maxContentBytes = 1024 * 1024;
const ignored = new Set([
  ".git",
  "node_modules",
  "$recycle.bin",
  "system volume information",
  ".cache",
  ".venv",
  "__pycache__",
]);
const textExtensions = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonc",
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".css",
  ".scss",
  ".html",
  ".htm",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".csv",
  ".tsv",
  ".log",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".cs",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".sh",
  ".ps1",
  ".bat",
  ".cmd",
  ".sql",
  ".env.example",
  ".gitignore",
  ".editorconfig",
]);

function normalizeRoot(root) {
  if (typeof root !== "string" || !root.trim())
    throw Error("Choose a folder to allow.");
  const resolved = path.resolve(root);
  const real = fs.realpathSync.native(resolved);
  if (!fs.statSync(real).isDirectory())
    throw Error("Allowed paths must be folders.");
  return real;
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return (
    !!rel &&
    rel !== ".." &&
    !rel.startsWith(".." + path.sep) &&
    !path.isAbsolute(rel)
  );
}

function resolveGranted(roots, target) {
  if (!Array.isArray(roots) || !roots.length)
    throw Error("No folders are allowed. Add a folder in Studio first.");
  if (typeof target !== "string" || !target.trim())
    throw Error("Choose a file.");
  let real;
  try {
    real = fs.realpathSync.native(path.resolve(target));
  } catch {
    throw Error("That file could not be found inside an allowed folder.");
  }
  let granted = false;
  for (const root of roots) {
    let realRoot;
    try {
      realRoot = fs.realpathSync.native(root);
    } catch {
      continue;
    }
    if (inside(realRoot, real)) {
      granted = true;
      break;
    }
  }
  if (!granted) throw Error("That file is outside the allowed folders.");
  return real;
}

function isProbablyText(file) {
  const ext = path.extname(file).toLowerCase();
  if (textExtensions.has(ext)) return true;
  if (ext) return false;
  const name = path.basename(file).toLowerCase();
  return name.startsWith(".env") || !name.includes(".");
}

function readText(roots, file, { maxBytes = maxReadBytes } = {}) {
  const real = resolveGranted(roots, file);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw Error("Choose a regular file.");
  const limit = Math.min(Math.max(1024, maxBytes), maxReadBytes);
  const size = Math.min(stat.size, limit);
  const fd = fs.openSync(real, "r");
  let buffer;
  try {
    buffer = Buffer.alloc(size);
    fs.readSync(fd, buffer, 0, size, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (buffer.includes(0)) throw Error("That looks like a binary file.");
  return {
    path: real,
    name: path.basename(real),
    size: stat.size,
    truncated: stat.size > limit,
    modifiedAt: stat.mtimeMs,
    content: buffer.toString("utf8"),
  };
}

function searchFiles(roots, query, { limit = 30 } = {}) {
  if (typeof query !== "string" || !query.trim())
    throw Error("Enter something to search for.");
  const needle = query.trim().toLowerCase().slice(0, 120);
  const results = [];
  let visited = 0;
  const realRoots = [];
  for (const root of roots || []) {
    try {
      const real = fs.realpathSync.native(root);
      if (fs.statSync(real).isDirectory() && !realRoots.includes(real))
        realRoots.push(real);
    } catch {
      // Missing roots are skipped.
    }
  }
  function walk(dir, root, depth) {
    if (depth > maxSearchDepth || visited >= maxSearchFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= limit || visited >= maxSearchFiles) return;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (ignored.has(entry.name.toLowerCase())) continue;
        walk(full, root, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      visited++;
      if (entry.name.toLowerCase().includes(needle)) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        results.push({
          path: full,
          name: entry.name,
          root,
          relative: path.relative(root, full),
          size,
          match: "name",
        });
        continue;
      }
      if (!isProbablyText(full)) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.size > maxContentBytes) continue;
        const text = fs.readFileSync(full, "utf8");
        const index = text.toLowerCase().indexOf(needle);
        if (index === -1) continue;
        const start = Math.max(0, index - 60);
        results.push({
          path: full,
          name: entry.name,
          root,
          relative: path.relative(root, full),
          size: stat.size,
          match: "content",
          snippet: text
            .slice(start, index + needle.length + 100)
            .replace(/\s+/g, " "),
        });
      } catch {
        // Unreadable files are skipped.
      }
    }
  }
  for (const root of realRoots) walk(root, root, 0);
  return results;
}

function summaryPrompt(name, content, maxChars = 8000) {
  const text = String(content || "").slice(
    0,
    Math.max(500, Math.min(maxChars, 24000)),
  );
  return (
    "Summarize the following file content for me. Point out key facts, risks and action items.\n\n" +
    "File: " +
    String(name || "file").slice(0, 160) +
    "\n---\n" +
    text +
    "\n---"
  );
}

module.exports = {
  maxReadBytes,
  normalizeRoot,
  inside,
  resolveGranted,
  readText,
  searchFiles,
  summaryPrompt,
};
