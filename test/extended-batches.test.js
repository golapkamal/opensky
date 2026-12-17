const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

test("extended model calls leave saved workflows capped at eight steps", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflows-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // This test file runs in its own process. Load both consumers with the flag on.
  process.env.OPENSKY_EXTENDED_BATCHES = "1";
  const { validate, tool } = require("../app/commands");
  const { workflow } = require("../app/workflows");
  const plan = (n) => Array.from({ length: n }, () => ({ action: "wait" }));
  assert.equal(tool.parameters.properties.steps.maxItems, 50);
  assert.equal(validate(plan(50)).length, 50);
  assert.throws(() => validate(plan(51)), /Expected 1–50/);
  const save = (name, n) =>
    workflow(
      "save workflow " + name + " " + JSON.stringify(Array(n).fill("wait")),
      { directory },
    );
  await save("eight", 8);
  await assert.rejects(save("nine", 9), /1–8 workflow steps/);
  assert.equal(await workflow("list workflows", { directory }), "eight");
});
