const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");
const { setImmediate: tick } = require("node:timers/promises");

function loadCommand(t, Client, driver = {}, cursor, desktop) {
  const ipcMain = new EventEmitter();
  ipcMain.handle = (name, handler) => {
    if (desktop && name === "voice")
      desktop.listen = () => handler({ sender: desktop.bar.webContents });
  };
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
    screen: { getCursorScreenPoint: cursor, ...desktop?.screen },
  });
  stub("../app/updates", { Updates: class {} });
  stub("../app/native", driver);
  stub("../app/linux", { linux: () => driver });
  stub("../app/controls/platform", {
    platformAccess: () => ({ close() {}, run: desktop?.snapshot }),
  });
  stub("../app/providers", {
    takeProviderEnvironment: () => ({}),
    availableKey: () => "chatgpt",
    readKey: () => "",
    modelSettings: () => ({}),
    liveModels: {},
    slots: {},
  });
  stub("../app/codex", { Subscription: Client });
  const main = require.resolve("../app/main");
  t.after(() => delete require.cache[main]);
  if (desktop) {
    const load = compileFunction(
      `${fs.readFileSync(main, "utf8")}\nbar = desktop.bar; previous = desktop.previous;
       config = { followWindow: true, shareControls: true };
       desktop.listening = () => voice;
       desktop.selected = () => windowDisplay?.check().id;
       desktop.controlMap = () => guard.observation?.map;
       visibility = { park: () => false, restore() {} };`,
      ["require", "__dirname", "process", "desktop"],
      { filename: main },
    );
    desktop.ipc = ipcMain;
    t.after(() => ipcMain.emit("stop", { sender: desktop.bar.webContents }));
    load(
      createRequire(main),
      path.dirname(main),
      { platform: "win32", env: {}, argv: [] },
      desktop,
    );
  } else require("../app/main");
  const [command] = ipcMain.listeners("command");
  return command;
}

function pinnedCommand(context, options = {}) {
  const primary = { id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 } };
  const left = { id: 2, bounds: { x: -800, y: 0, width: 800, height: 600 } };
  let focused = true;
  const state = {
    previous: 10,
    active: 10,
    bounds: left.bounds,
    cursor: options.cursor ?? { x: 100, y: 100 },
    captures: 0,
    requests: 0,
    scrolls: [],
    errors: [],
    snapshot: options.snapshot ?? (async () => null),
    screen: {
      getPrimaryDisplay: () => primary,
      getAllDisplays: () => [primary, left],
      dipToScreenRect: (_, bounds) => bounds,
      dipToScreenPoint: (point) => point,
    },
    bar: {
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => focused,
      blur: () => {
        focused = false;
      },
      webContents: {
        send(_, name, data) {
          if (name === "end" && data.notice)
            state.errors.push(data.notice.text);
          if (name === "media") {
            state.captures++;
            state.ipc.emit("result", null, data.id, "frame");
          }
        },
      },
    },
  };
  const driver = {
    active: () => state.active,
    windowOwner: () => state.owner ?? 42,
    focus: (handle) => {
      state.active = options.restore ?? handle;
    },
    windowBounds: () => state.bounds,
    enterHeld: () => !!options.waitForEnterRelease,
    waitForEnterRelease: options.waitForEnterRelease,
    typing: () => false,
    move: (point) => {
      state.cursor = point;
    },
    scroll: () => state.scrolls.push(state.cursor),
  };
  class Client {
    constructor(_, callbacks) {
      this.callbacks = callbacks;
      state.cancel = callbacks.cancel;
      state.done = callbacks.done;
      this.interrupt = callbacks.cancel;
      this.voiceReady = options.voiceReady;
    }
    async ask() {
      if (options.scroll)
        return this.callbacks.act([
          { action: "scroll", dy: 120, ...options.scroll },
        ]);
      const frame = await this.callbacks.frame();
      state.hints = await this.callbacks.observe(frame);
      state.controls = await state.controlMap();
      state.requests++;
    }
    fail(message) {
      state.errors.push(message);
    }
    close() {}
  }
  const command = loadCommand(
    context,
    Client,
    driver,
    () => options.cursorRead?.() ?? state.cursor,
    state,
  );
  state.run = (text = "Describe this picture") =>
    command({ sender: state.bar.webContents }, text);
  state.stop = () => state.ipc.emit("stop", { sender: state.bar.webContents });
  return state;
}

test("failed focus restoration cannot share the replacement window", async (context) => {
  const state = pinnedCommand(context, { restore: 11 });
  await state.run();
  assert.match(state.errors.at(-1), /Display changed/);
  assert.equal(state.captures, 0);
  assert.equal(state.requests, 0);
});

test("a focus switch during local pointing cannot start model fallback", async (context) => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const state = pinnedCommand(context, {
    snapshot: () => {
      started.resolve();
      return pending.promise;
    },
  });
  const run = state.run("Point to the search button.");
  await started.promise;
  state.active = 11;
  pending.resolve(null);
  await run;
  assert.match(state.errors.at(-1), /Display changed/);
  assert.equal(state.captures, 0);
  assert.equal(state.requests, 0);
});

for (const outcome of [
  "owner changed",
  "moved",
  "rescaled",
  "takeover",
  "stable",
]) {
  test(
    `unmatched local pointing: ${outcome}`,
    { timeout: 3000 },
    async (context) => {
      const pending = Promise.withResolvers();
      const started = Promise.withResolvers();
      const paused = Promise.withResolvers();
      let reads = 0;
      const state = pinnedCommand(context, {
        cursorRead: () => ({
          x: outcome === "takeover" ? ++reads * 100 : 0,
          y: 0,
        }),
        snapshot: () => {
          started.resolve();
          return pending.promise;
        },
      });
      const send = state.bar.webContents.send;
      state.bar.webContents.send = (channel, name, data) => {
        if (name === "end" && data.kind === "paused") paused.resolve();
        send(channel, name, data);
      };
      const run = state.run("Point to the search button.");
      await started.promise;
      assert.equal(state.selected(), undefined);
      if (outcome === "owner changed") state.owner = 43;
      if (outcome === "moved")
        state.bounds = state.screen.getPrimaryDisplay().bounds;
      if (outcome === "rescaled")
        state.screen.getAllDisplays()[1].scaleFactor = 2;
      if (outcome === "takeover") await paused.promise;
      pending.resolve(null);
      await run;
      const expected = outcome === "stable" ? 1 : 0;
      assert.equal(state.captures, expected);
      assert.equal(state.requests, expected);
      assert.equal(state.selected(), expected ? 2 : undefined);
    },
  );
}

test("the display is fixed before waiting for Enter release", async (context) => {
  const state = pinnedCommand(context, {
    waitForEnterRelease: async () => {
      state.bounds = state.screen.getPrimaryDisplay().bounds;
    },
  });
  await state.run();
  assert.equal(state.captures, 0);
  assert.equal(state.requests, 0);
});

function delayedPoint(context) {
  const lookup = Promise.withResolvers();
  const started = Promise.withResolvers();
  const ready = Promise.withResolvers();
  const voiceReady = context.mock.fn(() => ready.promise);
  const state = pinnedCommand(context, {
    snapshot: () => {
      started.resolve();
      return lookup.promise;
    },
    voiceReady,
  });
  return { state, lookup, started, ready, voiceReady };
}

for (const end of ["stop", "done"]) {
  test(
    `voice waits for the typed display request to end: ${end}`,
    { timeout: 3000 },
    async (context) => {
      const { state, lookup, started, ready, voiceReady } =
        delayedPoint(context);
      const run = state.run("Point to the search button.");
      assert.equal(await state.listen(), undefined);
      await started.promise;
      assert.equal(await state.listen(), undefined);
      lookup.resolve(null);
      await run;
      assert.equal(state.selected(), 2);
      assert.equal(state.requests, 1);
      assert.equal(await state.listen(), undefined);
      assert.equal(state.listening(), false);
      assert.equal(voiceReady.mock.callCount(), 0);
      state[end]("Done");
      ready.resolve();
      assert.equal((await state.listen()).capture, true);
      assert.equal(state.listening(), true);
      assert.equal(state.selected(), undefined);
    },
  );
}

for (const first of ["voice", "lookup"]) {
  test(
    `typed request during voice startup: ${first} settles first`,
    { timeout: 3000 },
    async (context) => {
      const { state, lookup, started, ready, voiceReady } =
        delayedPoint(context);
      const listening = state.listen();
      assert.equal(voiceReady.mock.callCount(), 1);
      const run = state.run("Point to the search button.");
      await started.promise;
      if (first === "voice") {
        ready.resolve();
        await listening;
        assert.equal(state.listening(), false);
        lookup.resolve(null);
      } else {
        lookup.resolve(null);
        await run;
        ready.resolve();
      }
      await run;
      assert.equal(await listening, undefined);
      assert.equal(state.listening(), false);
      assert.equal(state.selected(), 2);
      assert.equal(state.requests, 1);
    },
  );
}

test("Stop frees a pending display before the local lookup finishes", async (context) => {
  const { state, lookup, started, ready } = delayedPoint(context);
  const run = state.run("Point to the search button.");
  await started.promise;
  state.stop();
  ready.resolve();
  assert.equal((await state.listen()).capture, true);
  lookup.resolve(null);
  await run;
  assert.equal(state.listening(), true);
  assert.equal(state.selected(), undefined);
  assert.equal(state.captures, 0);
  assert.equal(state.requests, 0);
});

for (const outcome of ["switch", "cancel", "same window", "A-B-A", "reused"]) {
  test(`control lookup before sending a pinned frame: ${outcome}`, async (context) => {
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const state = pinnedCommand(context, {
      snapshot: () => {
        started.resolve();
        return pending.promise;
      },
    });
    const run = state.run();
    await started.promise;
    if (outcome === "switch") state.active = 11;
    if (outcome === "cancel") state.cancel();
    if (outcome === "A-B-A") state.active = 11;
    const snapshot = {
      window: "local-token",
      handle: String(state.active),
      owner: outcome === "reused" ? 43 : 42,
      controls: [
        {
          id: "item",
          name: "Search",
          role: "button",
          x: -400,
          y: 100,
          width: 40,
          height: 30,
        },
      ],
    };
    if (outcome === "A-B-A") state.active = 10;
    pending.resolve(snapshot);
    await run;
    assert.equal(state.captures, 1);
    const stopped = outcome === "switch" || outcome === "cancel";
    assert.equal(state.requests, stopped ? 0 : 1);
    if (outcome === "same window") {
      assert.match(state.hints, /Search/);
      assert.doesNotMatch(state.hints, /local-token/);
      assert.equal(state.controls.length, 1);
    } else if (!stopped) {
      assert.equal(state.hints, "");
      assert.deepEqual(state.controls, []);
    }
    if (outcome === "switch")
      assert.match(state.errors.at(-1), /Display changed/);
  });
}

test("pinned scrolls check the final pointer; local shortcuts stay local", async (context) => {
  const outside = pinnedCommand(context, {
    scroll: {},
    cursor: { x: 0, y: 100 },
  });
  await outside.run();
  assert.match(outside.errors.at(-1), /Display changed/);
  assert.deepEqual(outside.scrolls, []);
  const inside = pinnedCommand(context, {
    scroll: {},
    cursor: { x: -800, y: 0 },
  });
  await inside.run();
  assert.deepEqual(inside.scrolls, [{ x: -800, y: 0 }]);
  const moved = pinnedCommand(context, { scroll: { x: 500, y: 500 } });
  await moved.run();
  assert.deepEqual(moved.scrolls, [{ x: -400, y: 300 }]);
  const local = pinnedCommand(context);
  await local.run("scroll down");
  assert.deepEqual(local.scrolls, [{ x: 100, y: 100 }]);
});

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
