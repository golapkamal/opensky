const { test } = require("node:test");
const assert = require("node:assert/strict");

// Load the Windows driver against a recording user32.dll. Each test file runs
// in its own process, so the platform override stays here.
Object.defineProperty(process, "platform", { value: "win32" });
const sent = [];
const windowCalls = [];
const user32 = {
  func: (signature) =>
    signature.includes("PostMessageW")
      ? (...args) => {
          windowCalls.push(args);
          return 1;
        }
      : signature.includes("SendInput")
        ? (count, input) => {
            sent.push(Buffer.from(input));
            return count;
          }
        : () => 1,
};
const koffi = require.resolve("koffi");
require.cache[koffi] = {
  id: koffi,
  filename: koffi,
  loaded: true,
  exports: { load: () => user32 },
};
const driver = require("../app/native");
const { normalizeShortcut, validate } = require("../app/commands");
const { chord, linux } = require("../app/linux");
const events = () =>
  sent
    .splice(0)
    .map((b) => ({ vk: b.readUInt16LE(8), flags: b.readUInt32LE(12) }));

test("models can close a window with Alt+F4 in any common spelling", () => {
  for (const spelling of ["alt+f4", "Alt+F4", "ALT + F4", "option+F4"]) {
    assert.equal(normalizeShortcut(spelling), "alt+f4");
    const [step] = validate([{ action: "press", text: spelling }]);
    assert.equal(step.text, "alt+f4");
  }
});

test("F1 to F12 are accepted and nothing beyond them", () => {
  for (let n = 1; n <= 12; n++) validate([{ action: "press", text: "f" + n }]);
  for (const text of ["f0", "f13", "f20", "ff4", "alt+f4+f5", "f4+alt"])
    assert.throws(
      () => validate([{ action: "press", text }]),
      /Unsupported shortcut/,
      text,
    );
});

test("Windows sends the function-key virtual codes", () => {
  driver.press("alt+f4");
  assert.deepEqual(events(), [
    { vk: 18, flags: 0 },
    { vk: 115, flags: 0 },
    { vk: 115, flags: 2 },
    { vk: 18, flags: 2 },
  ]);
  for (let n = 1; n <= 12; n++) {
    driver.press("f" + n);
    assert.deepEqual(events(), [
      { vk: 111 + n, flags: 0 },
      { vk: 111 + n, flags: 2 },
    ]);
  }
});

test("Windows requests a normal close on the captured foreground window", () => {
  driver.closeWindow(1);
  assert.deepEqual(windowCalls, [[1, 0x0010, 0, 0]]);
  assert.throws(() => driver.closeWindow(2), /target changed/);
});

test("Linux names function keys for xdotool and Hyprland", async () => {
  assert.deepEqual(chord("alt+f4"), { mods: ["alt"], key: "F4" });
  assert.equal(chord("f12").key, "F12");
  assert.throws(() => chord("f13"), /Unsupported shortcut/);
  const calls = [];
  await linux({}, async (...args) => calls.push(args)).press("alt+f4");
  assert.deepEqual(calls[0].slice(0, 2), [
    "xdotool",
    ["key", "--clearmodifiers", "alt+F4"],
  ]);
});

test("typed press commands reach function keys too", () => {
  const { local } = require("../app/commands");
  for (const [input, text] of [
    ["press f5", "f5"],
    ["press alt+f4", "alt+f4"],
    ["press Control + F5", "ctrl+f5"],
  ]) {
    const step = local(input);
    assert.deepEqual(step, { action: "press", text }, input);
    validate([step]);
  }
  assert.equal(local("press f13"), undefined);
});
