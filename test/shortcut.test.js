const test = require("node:test");
const assert = require("node:assert/strict");
const {
  defaultShortcut,
  normalizeShortcut,
  registerToggle,
  formatShortcut,
} = require("../app/shortcut");

test("shortcut normalization accepts Electron accelerators and rejects unsafe values", () => {
  assert.equal(normalizeShortcut("ctrl+shift+space"), "Control+Shift+Space");
  assert.equal(normalizeShortcut("CommandOrControl+Space"), defaultShortcut);
  assert.equal(normalizeShortcut("Alt+F4"), "Alt+F4");
  assert.equal(normalizeShortcut("cmdorctrl+,"), "CommandOrControl+Comma");
  assert.equal(normalizeShortcut("Super+1"), "Super+1");
  for (const value of [
    "",
    "Space",
    "Control+",
    "Control+A+B",
    "Control+Escape",
    null,
    5,
    "a".repeat(90),
  ])
    assert.throws(() => normalizeShortcut(value));
  assert.equal(
    formatShortcut("CommandOrControl+Shift+Space", "win32"),
    "Ctrl + Shift + Space",
  );
  assert.equal(
    formatShortcut("CommandOrControl+Space", "darwin"),
    "Cmd + Space",
  );
  assert.equal(formatShortcut("", "win32"), "");
});

test("shortcut registration falls back when the preferred accelerator is taken", () => {
  const registered = new Map();
  const globalShortcut = {
    isRegistered: (key) => registered.has(key),
    unregister: (key) => registered.delete(key),
    register(key, fn) {
      if (key === "Alt+Space") return false;
      registered.set(key, fn);
      return true;
    },
  };
  let calls = 0;
  const result = registerToggle(globalShortcut, "Alt+Space", () => calls++);
  assert.equal(result.accelerator, defaultShortcut);
  assert.equal(result.requested, "Alt+Space");
  registered.get(defaultShortcut)();
  assert.equal(calls, 1);
  const fallback = registerToggle(globalShortcut, "not a shortcut", () => {});
  assert.equal(fallback.accelerator, defaultShortcut);
  const none = registerToggle(
    {
      isRegistered: () => false,
      unregister: () => {},
      register: () => false,
    },
    defaultShortcut,
    () => {},
  );
  assert.equal(none.accelerator, "");
});
