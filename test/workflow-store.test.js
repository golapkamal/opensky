const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  listWorkflows,
  saveWorkflow,
  removeWorkflow,
  compile,
} = require("../app/workflows");
const history = require("../app/workflow-history");

test("Studio workflow helpers save, list, overwrite and remove validated workflows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-wf-"));
  assert.deepEqual(listWorkflows(dir), []);
  const saved = saveWorkflow(dir, "Daily Notes", [
    "click Save",
    "type {{note}}",
  ]);
  assert.equal(saved.name, "daily-notes");
  assert.deepEqual(saved.fields, ["note"]);
  assert.equal(listWorkflows(dir).length, 1);
  assert.throws(
    () => saveWorkflow(dir, "daily-notes", ["click Save"]),
    /already exists/,
  );
  const overwritten = saveWorkflow(dir, "daily-notes", ["click Cancel"], true);
  assert.deepEqual(overwritten.lines, ["click Cancel"]);
  assert.throws(
    () => saveWorkflow(dir, "bad name!", ["click Save"]),
    /short workflow name/,
  );
  assert.throws(
    () => saveWorkflow(dir, "broken", ["type hello {{x}}"]),
    /separate input/,
  );
  assert.throws(
    () => compile(["unknown command here"]),
    /Unknown workflow step/,
  );
  assert.equal(removeWorkflow(dir, "daily-notes"), true);
  assert.deepEqual(listWorkflows(dir), []);
  assert.throws(() => removeWorkflow(dir, "daily-notes"), /not found/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("workflow execution history records runs and caps stored entries", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-wfh-"));
  assert.deepEqual(history.list(dir), []);
  const item = history.record(dir, {
    name: "daily-notes",
    inputs: '{"note":"hello"}',
    status: "completed",
    result: "Done",
    startedAt: 1000,
  });
  assert.equal(item.name, "daily-notes");
  assert.equal(item.status, "completed");
  assert.equal(history.list(dir).length, 1);
  for (let i = 0; i < 70; i++)
    history.record(dir, { name: "run-" + i, status: "failed", result: "nope" });
  const list = history.list(dir);
  assert.equal(list.length, 60);
  assert.equal(list.at(-1).name, "run-69");
  assert.equal(list.at(-1).status, "failed");
  history.clear(dir);
  assert.deepEqual(history.list(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
