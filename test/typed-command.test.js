const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");
const { setImmediate: tick } = require("node:timers/promises");

function loadCommand(t, Client, driver = {}, cursor) {
  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  if (driver.gnome) t.after(() => ipcMain.emit("stop", {}));
  // Load the real command handler with no desktop, credentials, or provider.
  function stub(name, exports) {
    const id = require.resolve(name);
    const original = require.cache[id];
    require.cache[id] = { loaded: true, exports };
    t.after(() => {
      if (original) require.cache[id] = original;
      else delete require.cache[id];
    });
  }
  stub("electron", {
    ipcMain,
    app: {
      commandLine: { appendSwitch() {} },
      relaunch() {},
      exit() {},
      requestSingleInstanceLock: () => false,
      quit() {},
      on() {},
    },
    globalShortcut: { isRegistered: () => true, unregister() {} },
    screen: { getCursorScreenPoint: cursor },
  });
  stub("../app/updates", { Updates: class {} });
  stub("../app/native", driver);
  stub("../app/linux", { linux: () => driver });
  stub("../app/controls/platform", { platformAccess: () => ({ close() {} }) });
  stub("../app/providers", {
    takeProviderEnvironment: () => ({}),
    availableKey: () => "chatgpt",
    readKey: () => "",
    modelSettings: () => ({}),
    slots: {},
  });
  stub("../app/codex", { Subscription: Client });
  const main = require.resolve("../app/main");
  t.after(() => delete require.cache[main]);
  require("../app/main");
  const [command] = ipcMain.listeners("command");
  return command;
}

test("a late typed command failure cannot stop its replacement", async (t) => {
  const attempts = [];
  const errors = [];
  let restartOnAsk = false;
  class Client {
    constructor(_, callbacks) {
      this.interrupt = callbacks.cancel;
    }
    ask() {
      if (restartOnAsk) this.interrupt();
      const attempt = Promise.withResolvers();
      attempts.push(attempt);
      return attempt.promise;
    }
    fail(message) {
      errors.push(message);
    }
  }
  const command = loadCommand(t, Client);
  const first = command({}, "Describe this picture");
  await tick();
  const second = command({}, "Describe the other picture");
  await tick();
  assert.equal(attempts.length, 2);
  attempts[0].reject(Error("stale"));
  await first;
  assert.deepEqual(errors, []);
  attempts[1].reject(Error("current"));
  await second;
  assert.deepEqual(errors, ["current"]);

  // OpenAI Realtime interrupts synchronously at the start of ask().
  restartOnAsk = true;
  const third = command({}, "Describe the last picture");
  await tick();
  attempts[2].reject(Error("current after restart"));
  await third;
  assert.deepEqual(errors, ["current", "current after restart"]);
});

test("only a held Enter waits and takeover prevents dispatch", async (t) => {
  const attempts = [];
  class Client {
    constructor(_, callbacks) {
      this.interrupt = callbacks.cancel;
    }
    async ask(text) {
      attempts.push(text);
    }
  }
  let active = "first-window";
  let x = 0;
  let held = true;
  let change;
  const checks = [];
  const driver = {
    active: () => active,
    enterHeld: () => held,
    async waitForEnterRelease({ interrupted }) {
      checks.push(interrupted());
      change();
      const paused = interrupted();
      checks.push(paused);
      if (paused) throw Error("Paused · You took control");
    },
  };
  const command = loadCommand(t, Client, driver, () => ({ x, y: 0 }));
  change = () => (active = "replacement-window");
  await command({}, "Describe the first picture");
  change = () => (x += 80);
  await command({}, "Describe the second picture");
  assert.deepEqual(checks, [false, true, false, true]);
  assert.deepEqual(attempts, []);

  change = () => (held = false);
  await command({}, "Describe the third picture");
  // A button submit may have no foreground window as the bar blurs.
  active = null;
  await command({}, "Describe the fourth picture");
  assert.deepEqual(checks, [false, true, false, true, false, false]);
  assert.deepEqual(attempts, [
    "Describe the third picture",
    "Describe the fourth picture",
  ]);
});

test("GNOME asks to share for workflow replay only", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflows-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "workflows.json");
  let requests = 0;
  const driver = {
    gnome: true,
    ready: () => true,
    async open() {
      requests++;
      throw Error("Sharing declined");
    },
  };
  const command = loadCommand(t, null, driver);
  const getPath = t.mock.fn(() => directory);
  require("electron").app.getPath = getPath;
  await command({}, 'save workflow demo ["scroll down"]');
  await command({}, "Please list workflows");
  await command({}, "delete workflow");
  assert.equal(requests, 0);
  assert.equal(getPath.mock.callCount(), 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    demo: ["scroll down"],
  });

  await command({}, "Run workflow demo");
  assert.equal(requests, 1);
  assert.equal(getPath.mock.callCount(), 3);

  await command({}, "delete workflow demo");
  assert.equal(requests, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {});
});

test("Windows release() yields bar focus even when blur() leaves it focused", async () => {
  let focused = true;
  let visible = true;
  let active = "target-window";
  let refocusDuringWait = false;
  const events = [];
  const attempts = [];
  const errors = [];
  const sender = { send() {} };

  class Client {
    constructor(_, callbacks) {
      this.interrupt = callbacks.cancel;
    }
    async ask(text) {
      attempts.push(text);
    }
    fail(message) {
      errors.push(message);
    }
    close() {}
  }

  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  const driver = {
    active: () => active,
    focus: (target) => {
      active = target;
      events.push("focus:" + target);
    },
    enterHeld: () => true,
    async waitForEnterRelease({ interrupted }) {
      if (interrupted()) throw Error("Paused · You took control");
      if (refocusDuringWait) focused = true;
      if (interrupted()) throw Error("Paused · You took control");
    },
  };
  const mocks = {
    electron: {
      app: {
        commandLine: { appendSwitch() {} },
        relaunch() {},
        exit() {},
        requestSingleInstanceLock: () => false,
        quit() {},
        on() {},
      },
      ipcMain,
      globalShortcut: { isRegistered: () => true, unregister() {} },
      screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
    },
    "./native": driver,
    "./linux": { linux: () => driver },
    "./updates": { Updates: class {} },
    "./controls/platform": { platformAccess: () => ({ close() {} }) },
    "./providers": {
      takeProviderEnvironment: () => ({}),
      availableKey: () => "chatgpt",
      readKey: () => "",
      modelSettings: () => ({}),
      slots: {},
    },
    "./codex": { Subscription: Client },
  };

  const filename = require.resolve("../app/main");
  const load = createRequire(filename);
  const boot = compileFunction(
    fs.readFileSync(filename, "utf8") +
      `\nprevious = "target-window";
      bar = {
        isDestroyed: () => false,
        isVisible: () => state.visible,
        isFocused: () => state.focused,
        blur() { state.events.push("blur"); },
        hide() { state.visible = false; state.focused = false; state.events.push("hide"); },
        showInactive() { state.visible = true; state.events.push("showInactive"); },
        webContents: state.sender,
      };
      return { command: ipcMain.listeners("command")[0] };`,
    ["require", "process", "state"],
    { filename },
  );
  const state = {
    sender,
    get focused() {
      return focused;
    },
    set focused(v) {
      focused = v;
    },
    get visible() {
      return visible;
    },
    set visible(v) {
      visible = v;
    },
    events,
  };
  const { command } = boot(
    (name) => mocks[name] ?? load(name),
    { platform: "win32", env: {}, argv: [] },
    state,
  );

  await command({ sender }, "Describe this picture");
  assert.deepEqual(attempts, ["Describe this picture"]);
  assert.deepEqual(errors, []);
  assert.equal(events.includes("hide"), true);
  assert.equal(events.includes("showInactive"), true);
  assert.equal(visible, true);

  // Refocusing the bar after release() must still pause and block dispatch.
  focused = true;
  refocusDuringWait = true;
  await command({ sender }, "Describe the second picture");
  assert.deepEqual(attempts, ["Describe this picture"]);
});
