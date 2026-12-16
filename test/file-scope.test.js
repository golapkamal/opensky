const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const scope = require("../app/file-scope");

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-files-"));
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  fs.mkdirSync(path.join(allowed, "notes"), { recursive: true });
  fs.mkdirSync(path.join(allowed, "node_modules", "pkg"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(
    path.join(allowed, "notes", "plan.md"),
    "Project plan\nBudget review on Friday\n",
  );
  fs.writeFileSync(
    path.join(allowed, "notes", "other.txt"),
    "Nothing relevant here",
  );
  fs.writeFileSync(path.join(allowed, "data.bin"), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(
    path.join(allowed, "node_modules", "pkg", "budget.js"),
    "budget",
  );
  fs.writeFileSync(path.join(outside, "secret.txt"), "Budget secret");
  return { base, allowed, outside };
}

test("file search only covers granted folders and skips ignored directories", () => {
  const { base, allowed, outside } = fixture();
  const root = scope.normalizeRoot(allowed);
  assert.equal(root, fs.realpathSync.native(allowed));
  const byName = scope.searchFiles([root], "plan");
  assert.equal(byName.length, 1);
  assert.equal(byName[0].match, "name");
  assert.equal(byName[0].name, "plan.md");
  const byContent = scope.searchFiles([root], "budget");
  assert.equal(byContent.length, 1);
  assert.equal(byContent[0].match, "content");
  assert.match(byContent[0].snippet, /Budget review/);
  assert.ok(
    !scope
      .searchFiles([root], "budget")
      .some((r) => r.path.includes("node_modules")),
  );
  assert.equal(
    scope.searchFiles([root], "secret").length,
    0,
    "outside files are never searched",
  );
  assert.equal(scope.searchFiles([], "plan").length, 0);
  assert.throws(() => scope.searchFiles([root], " "), /Enter something/);
  assert.throws(
    () => scope.readText([root], path.join(outside, "secret.txt")),
    /outside the allowed folders/,
  );
  assert.throws(
    () =>
      scope.readText([root], path.join(allowed, "..", "outside", "secret.txt")),
    /outside the allowed folders/,
  );
  assert.throws(
    () => scope.readText([], path.join(allowed, "notes", "plan.md")),
    /No folders/,
  );
  fs.rmSync(base, { recursive: true, force: true });
});

test("file reads are text-only, bounded and report truncation", () => {
  const { base, allowed } = fixture();
  const root = scope.normalizeRoot(allowed);
  const read = scope.readText([root], path.join(allowed, "notes", "plan.md"));
  assert.match(read.content, /Budget review/);
  assert.equal(read.truncated, false);
  assert.equal(read.name, "plan.md");
  assert.throws(
    () => scope.readText([root], path.join(allowed, "data.bin")),
    /binary/,
  );
  assert.throws(
    () => scope.readText([root], path.join(allowed, "notes")),
    /regular file/,
  );
  fs.writeFileSync(path.join(allowed, "notes", "large.md"), "a".repeat(2000));
  const truncated = scope.readText(
    [root],
    path.join(allowed, "notes", "large.md"),
    {
      maxBytes: 1024,
    },
  );
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.content.length, 1024);
  assert.equal(truncated.size, 2000);
  assert.throws(
    () => scope.normalizeRoot(path.join(base, "missing")),
    /ENOENT|no such file/i,
  );
  const prompt = scope.summaryPrompt("plan.md", "x".repeat(20000));
  assert.ok(prompt.length < 8300);
  assert.match(prompt, /File: plan\.md/);
  fs.rmSync(base, { recursive: true, force: true });
});

test("a root that is itself a file is rejected", () => {
  const { base, allowed } = fixture();
  assert.throws(
    () => scope.normalizeRoot(path.join(allowed, "notes", "plan.md")),
    /folders/,
  );
  assert.throws(() => scope.normalizeRoot(""), /Choose a folder/);
  fs.rmSync(base, { recursive: true, force: true });
});
