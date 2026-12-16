// Workflow execution history, kept beside the saved workflow definitions.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const maxRuns = 60;

function file(directory) {
  return path.join(directory, "workflow-history.json");
}

function list(directory) {
  try {
    const list = JSON.parse(fs.readFileSync(file(directory), "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function record(directory, entry) {
  const item = {
    id: randomUUID(),
    name: String(entry.name || "").slice(0, 60),
    inputs: entry.inputs ?? null,
    status: entry.status === "completed" ? "completed" : "failed",
    result: String(entry.result || "").slice(0, 1000),
    startedAt: Number(entry.startedAt) || Date.now(),
    finishedAt: Date.now(),
  };
  const next = [...list(directory), item].slice(-maxRuns);
  const target = file(directory);
  const temp = target + "." + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return item;
}

function clear(directory) {
  fs.rmSync(file(directory), { force: true });
  return true;
}

module.exports = { list, record, clear };
