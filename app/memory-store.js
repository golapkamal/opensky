// Optional, user-controlled memory. Facts and conversation history live in
// separate files from provider config and can be searched, edited and removed.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function atomicWrite(file, value) {
  const next = file + "." + randomUUID();
  try {
    fs.writeFileSync(next, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    fs.renameSync(next, file);
  } finally {
    fs.rmSync(next, { force: true });
  }
}

function cleanText(value, max) {
  if (typeof value !== "string") throw Error("Enter text.");
  const text = value.trim();
  if (!text) throw Error("Enter text.");
  if (text.length > max) throw Error("That text is too long.");
  return text;
}

class MemoryStore {
  constructor({
    directory,
    enabled = false,
    historyEnabled = false,
    maxFacts = 200,
    maxHistory = 400,
  }) {
    if (!directory) throw Error("Memory needs a storage directory.");
    this.directory = directory;
    this.maxFacts = maxFacts;
    this.maxHistory = maxHistory;
    this.state = {
      enabled: !!enabled,
      historyEnabled: !!historyEnabled,
      facts: [],
      history: [],
    };
    this.load();
  }
  get file() {
    return path.join(this.directory, "memory.json");
  }
  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (raw && typeof raw === "object") {
        this.state.enabled = raw.enabled === true;
        this.state.historyEnabled = raw.historyEnabled === true;
        if (Array.isArray(raw.facts))
          this.state.facts = raw.facts
            .filter(
              (f) =>
                f && typeof f.id === "string" && typeof f.text === "string",
            )
            .slice(-this.maxFacts);
        if (Array.isArray(raw.history))
          this.state.history = raw.history
            .filter(
              (m) =>
                m && typeof m.id === "string" && typeof m.content === "string",
            )
            .slice(-this.maxHistory);
      }
    } catch {
      // Missing or damaged memory starts empty; it is never regenerated silently.
    }
  }
  save() {
    atomicWrite(this.file, this.state);
  }
  preferences() {
    return {
      enabled: this.state.enabled,
      historyEnabled: this.state.historyEnabled,
      facts: this.state.facts.length,
      history: this.state.history.length,
      maxFacts: this.maxFacts,
      maxHistory: this.maxHistory,
    };
  }
  configure({ enabled, historyEnabled } = {}) {
    if (typeof enabled === "boolean") this.state.enabled = enabled;
    if (typeof historyEnabled === "boolean") {
      this.state.historyEnabled = historyEnabled;
      if (!historyEnabled) this.state.history = [];
    }
    this.save();
    return this.preferences();
  }
  listFacts(query = "") {
    const needle = String(query || "")
      .trim()
      .toLowerCase();
    return this.state.facts
      .filter((f) => !needle || f.text.toLowerCase().includes(needle))
      .slice()
      .reverse();
  }
  addFact(text) {
    const clean = cleanText(text, 500);
    if (this.state.facts.length >= this.maxFacts)
      throw Error("Memory is full. Delete a fact first.");
    const now = Date.now();
    const fact = {
      id: randomUUID(),
      text: clean,
      createdAt: now,
      updatedAt: now,
    };
    this.state.facts.push(fact);
    this.save();
    return fact;
  }
  updateFact(id, text) {
    const fact = this.state.facts.find((f) => f.id === id);
    if (!fact) throw Error("That memory was not found.");
    fact.text = cleanText(text, 500);
    fact.updatedAt = Date.now();
    this.save();
    return fact;
  }
  deleteFact(id) {
    const before = this.state.facts.length;
    this.state.facts = this.state.facts.filter((f) => f.id !== id);
    if (this.state.facts.length === before)
      throw Error("That memory was not found.");
    this.save();
    return true;
  }
  clearFacts() {
    this.state.facts = [];
    this.save();
    return true;
  }
  // Facts are injected only while memory is enabled and are capped so they
  // never crowd out the person's current request or preferences.
  factsPrompt(maxChars = 1500) {
    if (!this.state.enabled || !this.state.facts.length) return "";
    let text = "User-controlled memory facts (editable in Studio):\n";
    for (const fact of this.state.facts.slice(-30)) {
      const line = "- " + fact.text.replace(/\s+/g, " ").slice(0, 300) + "\n";
      if (text.length + line.length > maxChars) {
        text += "- …more facts are in Studio.\n";
        break;
      }
      text += line;
    }
    return text.trim();
  }
  appendMessage(role, content, meta = {}) {
    if (!this.state.historyEnabled) return null;
    if (!["user", "assistant"].includes(role)) return null;
    const text =
      typeof content === "string" ? content.trim().slice(0, 20000) : "";
    if (!text) return null;
    const entry = {
      id: randomUUID(),
      role,
      content: text,
      createdAt: Date.now(),
      ...(meta.provider
        ? { provider: String(meta.provider).slice(0, 40) }
        : {}),
    };
    this.state.history.push(entry);
    if (this.state.history.length > this.maxHistory)
      this.state.history = this.state.history.slice(-this.maxHistory);
    this.save();
    return entry;
  }
  searchHistory(query = "", { limit = 50 } = {}) {
    const needle = String(query || "")
      .trim()
      .toLowerCase();
    return this.state.history
      .filter((m) => !needle || m.content.toLowerCase().includes(needle))
      .slice()
      .reverse()
      .slice(0, Math.max(1, Math.min(limit, this.maxHistory)));
  }
  deleteMessage(id) {
    const before = this.state.history.length;
    this.state.history = this.state.history.filter((m) => m.id !== id);
    if (this.state.history.length === before)
      throw Error("That message was not found.");
    this.save();
    return true;
  }
  clearHistory() {
    this.state.history = [];
    this.save();
    return true;
  }
}

module.exports = { MemoryStore };
