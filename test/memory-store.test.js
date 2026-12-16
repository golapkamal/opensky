const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { MemoryStore } = require("../app/memory-store");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opensky-memory-"));
}

test("memory is off by default and nothing is injected or saved", () => {
  const dir = tempDir();
  const store = new MemoryStore({ directory: dir });
  assert.equal(store.preferences().enabled, false);
  assert.equal(store.preferences().historyEnabled, false);
  assert.equal(store.factsPrompt(), "");
  const fact = store.addFact("My project folder is D:\\Notes");
  assert.equal(store.factsPrompt(), "");
  assert.equal(store.appendMessage("user", "hello"), null);
  store.configure({ enabled: true });
  assert.match(store.factsPrompt(), /My project folder is D:\\Notes/);
  assert.equal(store.appendMessage("user", "hello"), null);
  store.configure({ historyEnabled: true });
  assert.equal(store.appendMessage("user", "hello").content, "hello");
  assert.equal(fact.text, "My project folder is D:\\Notes");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("facts are editable, searchable, deletable and persisted separately", () => {
  const dir = tempDir();
  const store = new MemoryStore({ directory: dir, enabled: true });
  const a = store.addFact("Uses dark mode");
  const b = store.addFact("Prefers concise answers");
  assert.throws(() => store.addFact("   "), /Enter text/);
  assert.throws(() => store.addFact("x".repeat(501)), /too long/);
  store.updateFact(a.id, "Uses light mode");
  assert.match(store.listFacts("light")[0].text, /light mode/);
  assert.equal(store.listFacts().length, 2);
  const reopened = new MemoryStore({ directory: dir });
  assert.equal(reopened.preferences().enabled, true);
  assert.equal(reopened.listFacts("light").length, 1);
  reopened.deleteFact(a.id);
  assert.equal(reopened.listFacts().length, 1);
  assert.throws(() => reopened.deleteFact("missing"), /not found/);
  assert.equal(reopened.facts, undefined);
  assert.match(reopened.factsPrompt(), /concise answers/);
  assert.ok(!reopened.factsPrompt().includes("light mode"));
  reopened.clearFacts();
  assert.equal(reopened.factsPrompt(), "");
  assert.ok(fs.existsSync(path.join(dir, "memory.json")));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("conversation history is searchable, separate from facts, and cleared when disabled", () => {
  const dir = tempDir();
  const store = new MemoryStore({
    directory: dir,
    enabled: true,
    historyEnabled: true,
  });
  store.addFact("A durable fact");
  store.appendMessage("user", "Open the budget spreadsheet", {
    provider: "nvidia",
  });
  store.appendMessage("assistant", "I found the budget file.");
  assert.equal(store.searchHistory("budget").length, 2);
  assert.equal(store.searchHistory("budget")[0].role, "assistant");
  assert.equal(store.searchHistory("durable").length, 0);
  assert.equal(store.listFacts("budget").length, 0);
  const entry = store.appendMessage("user", "temporary");
  store.deleteMessage(entry.id);
  assert.equal(store.searchHistory("temporary").length, 0);
  assert.equal(store.appendMessage("system", "bad"), null);
  const reopened = new MemoryStore({ directory: dir });
  assert.equal(reopened.searchHistory("budget").length, 2);
  reopened.configure({ historyEnabled: false });
  assert.equal(reopened.searchHistory("").length, 0);
  assert.equal(
    reopened.listFacts().length,
    1,
    "facts survive history clearing",
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("facts prompt is capped and memory limits are enforced", () => {
  const dir = tempDir();
  const store = new MemoryStore({
    directory: dir,
    enabled: true,
    maxFacts: 2,
  });
  store.addFact("a".repeat(400));
  store.addFact("b".repeat(400));
  assert.throws(() => store.addFact("third"), /full/);
  const prompt = store.factsPrompt(900);
  assert.ok(prompt.length <= 950);
  fs.rmSync(dir, { recursive: true, force: true });
});
