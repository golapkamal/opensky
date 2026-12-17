const { test } = require("node:test");
const assert = require("node:assert/strict");

// Load both native drivers against a recording system library. Each test file
// runs in its own process, so these overrides stay here.
delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
const platform = process.platform;
const posted = [];
let style, accepted, handle;
const library = {
  func(signature) {
    if (signature.includes("GetForegroundWindow")) return () => handle;
    if (signature.includes("GetWindowLongW"))
      return (window, index) => {
        assert.deepEqual([window, index], [handle, -16]);
        return style;
      };
    if (signature.includes("PostMessageW"))
      return (...args) => {
        posted.push(args);
        return accepted;
      };
    return () => 1;
  },
  struct: () => ({}),
};
const koffi = require.resolve("koffi");
require.cache[koffi] = {
  id: koffi,
  filename: koffi,
  loaded: true,
  exports: { load: () => library, struct: () => ({}) },
};
function native(name) {
  Object.defineProperty(process, "platform", { value: name });
  const file = require.resolve("../app/native");
  delete require.cache[file];
  try {
    return require(file);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
}

const { local, tool, validate } = require("../app/commands");
const { Guard, mutates, needsReview } = require("../app/controls/guard");
const { linux } = require("../app/linux");

function guard(events, reviewMode) {
  return new Guard({
    bounds: () => null,
    access: { close() {}, run: async () => null },
    read: async () => "same",
    patchMatches: (a, b) => a === b,
    approve: async () => {
      events.push("ask");
      return false;
    },
    showLabel() {},
    delay: async () => {},
    reviewMode,
  });
}

test("a model can minimize or maximize without a prompt in every approval mode", async () => {
  const { enum: offered } =
    tool.parameters.properties.steps.items.properties.action;
  for (const action of ["minimize", "maximize"]) {
    assert(offered.includes(action));
    const [step] = validate([{ action }]);
    assert.equal(needsReview(step), false);
    for (const mode of ["all", "clicks", "never"]) {
      const events = [];
      const current = guard(events, () => mode);
      await current.observe("same");
      await current.before(step, async () => {});
      assert.deepEqual(events, []);
    }
  }
});

test("clicking a button that calls itself Minimize still asks", async () => {
  const events = [];
  const current = guard(events);
  await current.observe("same");
  const click = { action: "click", x: 500, y: 5, text: "Minimize" };
  await assert.rejects(
    current.before(click, async () => {}),
    /cancelled/,
  );
  assert.deepEqual(events, ["ask"]);
  for (const text of ["primary+m", "meta+down", "alt+f4", "primary+w"])
    assert(needsReview({ action: "press", text }), text);
});

test("a window change with no visible effect is not repeated", async () => {
  const current = guard([]);
  const step = { action: "minimize" };
  assert(mutates(step));
  await current.observe("same");
  await current.before(step, async () => {});
  assert.match(await current.after(step, false), /No visible change/);
  await current.observe("same");
  await assert.rejects(
    current.before(step, async () => {}),
    /no visible effect/,
  );
});

test("exact window requests run locally and longer ones stay with the model", () => {
  for (const [input, action] of [
    ["minimize", "minimize"],
    ["Minimise this window.", "minimize"],
    ["Hey Opensky, can you minimize the window please?", "minimize"],
    ["maximize the current window", "maximize"],
    ["Maximise window", "maximize"],
  ])
    assert.deepEqual(local(input), { action }, input);
  for (const input of [
    "don't minimize the window",
    "minimize Chrome",
    "minimize all windows",
    "maximize the window and close it",
    "maximize profits",
  ])
    assert.equal(local(input), undefined, input);
});

test("Windows sends the title bar command to the active window only", () => {
  const driver = native("win32");
  handle = { window: 1 };
  accepted = 1;
  style = 0x30000;
  driver.window("minimize");
  driver.window("maximize");
  assert.deepEqual(posted.splice(0), [
    [handle, 0x112, 0xf020, 0],
    [handle, 0x112, 0xf030, 0],
  ]);
  // The desktop, the taskbar and fixed dialogs do not have these buttons.
  for (const [action, value] of [
    ["minimize", 0x10000],
    ["maximize", 0x20000],
    ["minimize", 0],
  ]) {
    style = value;
    assert.throws(() => driver.window(action), /can’t be changed/);
  }
  style = 0x30000;
  handle = null;
  assert.throws(() => driver.window("minimize"), /can’t be changed/);
  assert.deepEqual(posted, []);
  handle = { window: 2 };
  accepted = 0;
  assert.throws(() => driver.window("minimize"), /blocked input/);
});

test("Mac uses the standard window shortcuts", () => {
  const driver = native("darwin");
  const pressed = [];
  driver.press = (keys) => pressed.push(keys);
  driver.window("minimize");
  driver.window("maximize");
  assert.deepEqual(pressed, ["primary+m", "ctrl+primary+f"]);
});

test("X11 targets the active window and Hyprland sends nothing", async () => {
  const calls = [];
  const exec = async (...args) => calls.push(args);
  const driver = linux({}, exec);
  await driver.window("minimize");
  await driver.window("maximize");
  assert.deepEqual(calls.splice(0), [
    ["xdotool", ["getactivewindow", "windowminimize"]],
    [
      "xdotool",
      [
        "getactivewindow",
        "windowstate",
        "--add",
        "MAXIMIZED_VERT",
        "windowstate",
        "--add",
        "MAXIMIZED_HORZ",
      ],
    ],
  ]);
  for (const env of [
    { HYPRLAND_INSTANCE_SIGNATURE: "test", WAYLAND_DISPLAY: "wayland-1" },
    { WAYLAND_DISPLAY: "wayland-1" },
  ])
    await assert.rejects(linux(env, exec).window("minimize"));
  assert.deepEqual(calls, []);
});
