const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: tick } = require("node:timers/promises");
const realLinux = require("../app/linux");

const HDMI = {
  name: "HDMI-A-1",
  x: 0,
  y: 0,
  width: 1920,
  height: 1080,
  scale: 1,
  transform: 0,
  disabled: false,
};
const DP3 = {
  name: "DP-3",
  x: 1920,
  y: 0,
  width: 1920,
  height: 1080,
  scale: 1,
  transform: 0,
  disabled: false,
};
const DISPLAY_1 = {
  id: 1,
  label: "Dell Inc. DELL U2414H (HDMI-A-1)",
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  scaleFactor: 1,
};
const DISPLAY_2 = {
  id: 2,
  label: "Dell Inc. DELL U2414H (DP-3)",
  bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
  workArea: { x: 1920, y: 0, width: 1920, height: 1080 },
  scaleFactor: 1,
};

async function loadHyprMain(t, options = {}) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-hypr-unit-"));
  const videosDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "opensky-hypr-videos-"),
  );
  t.after(() => {
    fs.rmSync(userDir, { recursive: true, force: true });
    fs.rmSync(videosDir, { recursive: true, force: true });
  });

  fs.writeFileSync(
    path.join(userDir, "preferences.json"),
    JSON.stringify({ provider: "gemini", onboarded: true }),
  );
  const ipcMain = new EventEmitter();
  const handlers = new Map();
  ipcMain.handle = (name, fn) => handlers.set(name, fn);
  const app = new EventEmitter();
  Object.assign(app, {
    commandLine: { appendSwitch() {} },
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    getPreferredSystemLanguages: () => ["en-US"],
    getLocale: () => "en-US",
    getVersion: () => "0.0.0",
    getPath: (name) => (name === "videos" ? videosDir : userDir),
    quit() {},
    exit() {},
    relaunch() {},
  });

  const screen = new EventEmitter();
  let displays = [DISPLAY_1, DISPLAY_2];
  screen.getPrimaryDisplay = () => displays[0];
  screen.getAllDisplays = () => displays;
  screen.getDisplayMatching = (b) =>
    displays.find(
      (d) =>
        b.x >= d.bounds.x &&
        b.x < d.bounds.x + d.bounds.width &&
        b.y >= d.bounds.y &&
        b.y < d.bounds.y + d.bounds.height,
    ) || displays[0];
  screen.getCursorScreenPoint = () => ({ x: 100, y: 100 });

  let displayMediaHandler;
  let getSources = async () => [{ display_id: "1" }, { display_id: "2" }];
  const uiEvents = [];
  const windows = [];

  class BrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.bounds = {
        x: opts.x || 0,
        y: opts.y || 0,
        width: opts.width || 360,
        height: opts.height || 62,
      };
      this.visible = false;
      this.focused = false;
      this.destroyed = false;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { id: "main-" + windows.length },
        send: (channel, ...args) => {
          uiEvents.push([this.file, channel, ...args]);
          if (channel === "ui" && args[0] === "media" && options.onMedia)
            options.onMedia(args[1], ipcMain);
        },
        setWindowOpenHandler() {},
      });
      windows.push(this);
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    loadFile(file) {
      this.file = path.basename(file);
    }
    getBounds() {
      return { ...this.bounds };
    }
    setBounds(next) {
      this.bounds = { ...this.bounds, ...next };
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return this.focused;
    }
    show() {
      this.visible = true;
    }
    showInactive() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
      this.focused = false;
    }
    focus() {
      this.focused = true;
    }
    blur() {
      this.focused = false;
    }
  }

  let monitors = [
    { ...HDMI, focused: false },
    { ...DP3, focused: true },
  ];
  let cursor = { x: 2200, y: 200 };
  let dispatch = async () => {};
  const captures = [];
  const keys = [];
  const pointer = [];
  const driver = realLinux.linux(
    { HYPRLAND_INSTANCE_SIGNATURE: "test", WAYLAND_DISPLAY: "wayland-1" },
    async (file, args, stdin) => {
      if (file === "hyprctl" && args[1] === "monitors")
        return Buffer.from(JSON.stringify(monitors));
      if (file === "hyprctl" && args[1] === "cursorpos")
        return Buffer.from(JSON.stringify(cursor));
      if (file === "hyprctl") await dispatch(args[1]);
      if (file === "wlrctl") pointer.push(args);
      if (file === "grim") {
        captures.push(args[1]);
        return Buffer.from("fake-png:" + args[1]);
      }
      if (file === "wtype") {
        keys.push({ args, stdin });
        return Buffer.from("");
      }
      return Buffer.from("ok");
    },
  );

  const clients = [];
  class FakeGemini {
    constructor(_, callbacks) {
      this.callbacks = callbacks;
      this.closed = false;
      this.rate = 16000;
      clients.push(this);
    }
    async voiceReady() {}
    interrupt() {}
    audio() {}
    close() {
      this.closed = true;
    }
  }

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
    app,
    BrowserWindow,
    globalShortcut: {
      isRegistered: () => false,
      register: () => false,
      unregister() {},
      unregisterAll() {},
    },
    dialog: {},
    Notification: class {},
    ipcMain,
    screen,
    desktopCapturer: { getSources: (...a) => getSources(...a) },
    session: {
      defaultSession: {
        setDisplayMediaRequestHandler: (fn) => (displayMediaHandler = fn),
      },
    },
    systemPreferences: {},
    safeStorage: { isEncryptionAvailable: () => false },
    clipboard: { write: async () => {} },
    ClipboardItem: class {},
    nativeImage: {
      createFromPath: () => ({ resize: () => ({}) }),
      createFromBuffer: (buf) => ({
        isEmpty: () => !buf?.length,
        getSize: () => ({ width: 1920, height: 1080 }),
        resize() {
          return this;
        },
        toJPEG: () => Buffer.from(buf),
      }),
    },
    shell: { openExternal() {}, openPath: async () => "" },
    Menu: { buildFromTemplate: () => ({}) },
    Tray: class extends EventEmitter {
      setToolTip() {}
      setContextMenu() {}
    },
  });
  stub("../app/updates", {
    Updates: class {
      schedule() {}
      shouldTell() {}
    },
  });
  stub("../app/presence", {
    Presence: class {
      apply() {}
      refresh() {}
      setToolTip() {}
    },
  });
  stub("../app/login", {
    Login: class {
      launchedAtLogin() {
        return false;
      }
      status() {
        return {};
      }
    },
    LOGIN_FLAG: "--login",
  });
  if (options.onApprove) {
    const review = require("../app/controls/review");
    stub("../app/controls/review", {
      ...review,
      approve: (...a) => options.onApprove(...a),
      patchMatches: () => true,
    });
  }
  stub("../app/linux", { ...realLinux, linux: () => driver });
  stub("../app/controls/platform", { platformAccess: () => ({ close() {} }) });
  stub("../app/providers", {
    ...require("../app/providers"),
    takeProviderEnvironment: () => ({}),
    availableKey: () => "gemini",
    readKey: () => "synthetic-key",
    modelSettings: () => ({ gemini: "gemini-4-live" }),
    liveModels: { gemini: true },
    defaults: {},
    codexModels: [],
    credentials: () => ({}),
    saveConfig: (c) => c,
  });
  stub("../app/gemini", { Gemini: FakeGemini });
  stub("../app/codex", {
    Subscription: FakeGemini,
    Server: class {
      close() {}
    },
  });

  const prevPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  t.after(() => Object.defineProperty(process, "platform", prevPlatform));

  const mainId = require.resolve("../app/main");
  t.after(() => {
    app.emit("will-quit");
    delete require.cache[mainId];
  });
  require("../app/main");
  await tick();

  const overlay = windows.find((w) => w.file === "overlay.html");
  const bar = windows.find((w) => w.file === "bar.html");
  return {
    app,
    bar,
    overlay,
    screen,
    ipcMain,
    handlers,
    captures,
    event: { sender: bar.webContents },
    keys,
    pointer,
    clients,
    uiEvents,
    videosDir,
    setMonitors: (next) => (monitors = next),
    setCursor: (x, y) => (cursor = { x, y }),
    setDispatch: (fn) => (dispatch = fn),
    said: () =>
      uiEvents
        .filter(([, ch, kind]) => ch === "ui" && kind === "end")
        .map(([, , , end]) => end.text ?? end.notice.text),
    setDisplays: (next) => (displays = next),
    setGetSources: (fn) => (getSources = fn),
    requestDisplayMedia: () =>
      new Promise((resolve) =>
        displayMediaHandler({ frame: bar.webContents.mainFrame }, resolve),
      ),
  };
}

test("Hyprland live sharing stays pinned across focus changes, finish and show, and stops when the output disappears", async (t) => {
  const env = await loadHyprMain(t);

  // Start live voice on focused DP-3.
  await env.handlers.get("voice")(env.event);
  assert.equal(env.clients.length, 1);
  const live = env.clients[0];

  // Background frame 1 captures DP-3.
  const first = await live.callbacks.frame(true);
  assert.match(first, /^data:image\/jpeg;base64,/);
  assert.deepEqual(env.captures, ["DP-3"]);

  // Switch focus to HDMI-A-1 without stopping: background frame 2 must still capture DP-3.
  env.setMonitors([
    { ...HDMI, focused: true },
    { ...DP3, focused: false },
  ]);
  const second = await live.callbacks.frame(true);
  assert.match(second, /^data:image\/jpeg;base64,/);
  assert.deepEqual(env.captures, ["DP-3", "DP-3"]);

  // finish() and show() while voice is active must not unpin or switch displays.
  live.callbacks.done("Done");
  env.bar.blur();
  env.app.emit("second-instance", {}, ["opensky"], "", { waylandOnly: false });
  await tick();
  const third = await live.callbacks.frame(true);
  assert.match(third, /^data:image\/jpeg;base64,/);
  assert.deepEqual(env.captures, ["DP-3", "DP-3", "DP-3"]);
  assert(!env.captures.includes("HDMI-A-1"));

  // If the pinned output disappears, capture fails closed and live sharing stops.
  env.setMonitors([{ ...HDMI, focused: true }]);
  await assert.rejects(live.callbacks.frame(true), /no longer available/);
  assert.equal(live.closed, true);

  // A display-removed event during an active voice session also stops sharing immediately.
  env.setMonitors([
    { ...HDMI, focused: false },
    { ...DP3, focused: true },
  ]);
  await env.handlers.get("voice")(env.event);
  assert.equal(env.clients.length, 2);
  const secondLive = env.clients[1];
  env.screen.emit("display-removed");
  assert.equal(secondLive.closed, true);
});

test("Hyprland recording rejects mismatched or missing displays, rechecks after getSources, and uses fresh streams across outputs", async (t) => {
  const mediaRequests = [];
  const granted = [];
  let env;
  env = await loadHyprMain(t, {
    onMedia(req, ipcMain) {
      mediaRequests.push(req);
      if (req.kind !== "record") return;
      env.requestDisplayMedia().then((result) => {
        granted.push(result);
        if (result.video)
          ipcMain.emit("result", null, req.id, Uint8Array.from([1, 2, 3]));
        else ipcMain.emit("result", null, req.id, null, "Recording denied");
      });
    },
  });
  const [command] = env.ipcMain.listeners("command");

  // 1. Display 2 (DP-3) pinned with only a single mismatched source ("1") -> denied, never returns display 1.
  env.setMonitors([
    { ...HDMI, focused: false },
    { ...DP3, focused: true },
  ]);
  env.setDisplays([DISPLAY_1, DISPLAY_2]);
  env.setGetSources(async () => [{ display_id: "1" }]);
  await command(env.event, "record 1");
  assert.equal(mediaRequests.at(-1).fresh, true);
  assert.deepEqual(granted.at(-1), {});

  // 2. No display match (only an unrelated display exists) -> shared() fails closed for both label and record.
  env.setDisplays([DISPLAY_1]);
  env.setGetSources(async () => [{ display_id: "1" }]);
  const beforeMedia = mediaRequests.length;
  await command(env.event, "record 1");
  assert.equal(mediaRequests.length, beforeMedia);
  assert(
    env
      .said()
      .some((text) =>
        /Can't verify the focused display on Hyprland/.test(text),
      ),
  );
  env.overlay.visible = false;
  await command(env.event, "label Test");
  assert.equal(env.overlay.visible, false);

  // 3. Selection cleared while getSources() is pending -> rechecked and denied.
  env.setDisplays([DISPLAY_1, DISPLAY_2]);
  const pending = Promise.withResolvers();
  env.setGetSources(() => pending.promise);
  const recordPromise = command(env.event, "record 1");
  await tick();
  await tick();
  env.ipcMain.emit("stop", env.event);
  pending.resolve([{ display_id: "2" }]);
  await recordPromise;
  assert.deepEqual(granted.at(-1), {});

  // 4. Two successive recordings on different outputs each request a fresh stream and match their own source.
  env.setGetSources(async () => [{ display_id: "1" }, { display_id: "2" }]);
  env.setMonitors([
    { ...HDMI, focused: false },
    { ...DP3, focused: true },
  ]);
  await command(env.event, "record 1");
  assert.equal(mediaRequests.at(-1).fresh, true);
  assert.deepEqual(granted.at(-1), { video: { display_id: "2" } });

  env.setMonitors([
    { ...HDMI, focused: true },
    { ...DP3, focused: false },
  ]);
  await command(env.event, "record 1");
  assert.equal(mediaRequests.at(-1).fresh, true);
  assert.deepEqual(granted.at(-1), { video: { display_id: "1" } });
});

test("Hyprland refuses conflicting logical vs native displays for both review and recording", async (t) => {
  const reviewDisplays = [];
  const env = await loadHyprMain(t, {
    onApprove: async (_proposal, _tr, opts) => {
      reviewDisplays.push(opts.display);
      return true;
    },
  });
  const [command] = env.ipcMain.listeners("command");

  // Three adjacent displays with scaleFactor 2 and empty labels:
  // display 2's native rect (1920,0 1920x1080) collides with display 3's DIP rect.
  const left = {
    name: "DP-1",
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
    scale: 1,
    transform: 0,
    disabled: false,
    focused: false,
  };
  const middle = {
    name: "DP-2",
    x: 1920,
    y: 0,
    width: 1920,
    height: 1080,
    scale: 1,
    transform: 0,
    disabled: false,
    focused: true,
  };
  const right = {
    name: "DP-3",
    x: 3840,
    y: 0,
    width: 3840,
    height: 2160,
    scale: 1,
    transform: 0,
    disabled: false,
    focused: false,
  };
  env.setMonitors([left, middle, right]);
  env.setDisplays([
    {
      id: 1,
      label: "",
      scaleFactor: 2,
      nativeOrigin: { x: 0, y: 0 },
      bounds: { x: 0, y: 0, width: 960, height: 540 },
      workArea: { x: 0, y: 0, width: 960, height: 540 },
    },
    {
      id: 2,
      label: "",
      scaleFactor: 2,
      nativeOrigin: { x: 1920, y: 0 },
      bounds: { x: 960, y: 0, width: 960, height: 540 },
      workArea: { x: 960, y: 0, width: 960, height: 540 },
    },
    {
      id: 3,
      label: "",
      scaleFactor: 2,
      nativeOrigin: { x: 3840, y: 0 },
      bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
      workArea: { x: 1920, y: 0, width: 1920, height: 1080 },
    },
  ]);
  env.setGetSources(async () => [
    { display_id: "1" },
    { display_id: "2" },
    { display_id: "3" },
  ]);

  // Review path (model action calling approve -> shared()): must reject, never pass display 3.
  await env.handlers.get("voice")(env.event);
  const { act } = env.clients[0].callbacks;
  await assert.rejects(
    act([{ action: "press", text: "enter" }], false),
    /Can't verify the focused display on Hyprland/,
  );
  assert.deepEqual(reviewDisplays, []);
  assert.deepEqual(env.keys, []);

  // Recording path (both media("record") shared() check and display media handler): must deny.
  assert.deepEqual(await env.requestDisplayMedia(), {});
  await command(env.event, "record 1");
  assert(
    env
      .said()
      .some((text) =>
        /Can't verify the focused display on Hyprland/.test(text),
      ),
  );
});

test("Hyprland rechecks focused output before keyboard input and keeps the camera on the pinned display", async (t) => {
  let onApprove;
  const env = await loadHyprMain(t, {
    onApprove: async (...a) => (onApprove ? onApprove(...a) : true),
  });
  const [command] = env.ipcMain.listeners("command");

  // Start voice pinned on DP-3.
  env.setMonitors([
    { ...HDMI, focused: false },
    { ...DP3, focused: true },
  ]);
  await env.handlers.get("voice")(env.event);
  const live = env.clients[0];

  // Switch focus to HDMI-A-1 and submit a local Enter command:
  // must pause without calling wtype, and keep live camera pinned to DP-3.
  env.setMonitors([
    { ...HDMI, focused: true },
    { ...DP3, focused: false },
  ]);
  await command(env.event, "press enter");
  assert.deepEqual(env.keys, []);
  assert.equal(live.closed, false);
  assert.match(env.said().at(-1), /Paused · The focused display changed/);
  await live.callbacks.frame(true);
  assert.deepEqual(env.captures, ["DP-3"]);

  // Unknown/ambiguous focus before local typing: must also pause with zero keys and keep DP-3 camera.
  env.setMonitors([
    { ...HDMI, focused: false },
    { ...DP3, focused: false },
  ]);
  await command(env.event, "type hello");
  assert.deepEqual(env.keys, []);
  assert.equal(live.closed, false);
  await live.callbacks.frame(true);
  assert.deepEqual(env.captures, ["DP-3", "DP-3"]);

  // Focus changes during approval of a model keyboard step:
  // must recheck after approval, send zero keys, and keep DP-3 camera.
  env.setMonitors([
    { ...HDMI, focused: false },
    { ...DP3, focused: true },
  ]);
  onApprove = async () => {
    env.setMonitors([
      { ...HDMI, focused: true },
      { ...DP3, focused: false },
    ]);
    return true;
  };
  await assert.rejects(
    live.callbacks.act([{ action: "press", text: "enter" }], false),
    /Paused · The focused display changed/,
  );
  assert.deepEqual(env.keys, []);
  assert.equal(live.closed, false);
  await live.callbacks.frame(true);
  assert.deepEqual(env.captures.at(-1), "DP-3");
});

test("Hyprland voice stops when its display goes away while it is still starting", async (t) => {
  const env = await loadHyprMain(t);
  const only = [{ ...HDMI, focused: true }];
  const both = [
    { ...HDMI, focused: false },
    { ...DP3, focused: true },
  ];
  // Hold release() at the point where nothing is marked busy or listening yet.
  const start = async (change) => {
    env.setMonitors(both);
    env.bar.focus();
    const reached = Promise.withResolvers(),
      held = Promise.withResolvers();
    env.setDispatch(() => {
      reached.resolve();
      return held.promise;
    });
    const started = env.handlers.get("voice")(env.event);
    await reached.promise;
    await change();
    held.resolve();
    const result = await started;
    env.setDispatch(async () => {});
    env.bar.blur();
    return { result, live: env.clients.at(-1) };
  };

  // The event arrives in time.
  const removed = await start(() => {
    env.setMonitors(only);
    env.screen.emit("display-removed");
  });
  assert.equal(removed.result, undefined);
  assert.equal(removed.live.closed, true);

  // The compositor already knows, but Electron hasn't said so yet.
  const silent = await start(() => env.setMonitors(only));
  assert.equal(silent.result, undefined);
  assert.equal(silent.live.closed, true);
  assert.deepEqual(env.captures, []);

  // Showing the bar from another display meanwhile doesn't move the pin.
  const moved = await start(async () => {
    env.setMonitors([
      { ...HDMI, focused: true },
      { ...DP3, focused: false },
    ]);
    env.bar.blur();
    env.app.emit("second-instance", {}, ["opensky"], "", {
      waylandOnly: false,
    });
    await tick();
  });
  assert.equal(moved.live.closed, false);
  await moved.live.callbacks.frame(true);
  assert.deepEqual(env.captures, ["DP-3"]);
});

test("Hyprland sends no model click or scroll while the pointer is on another display", async (t) => {
  let onApprove = async () => true;
  const env = await loadHyprMain(t, {
    onApprove: (...a) => onApprove(...a),
  });
  await env.handlers.get("voice")(env.event);
  const live = env.clients[0];
  const left = /Paused · The pointer left the shared display/;
  const act = (step) => live.callbacks.act([step], false);

  // A scroll without coordinates goes wherever the pointer is.
  env.setCursor(100, 100);
  await assert.rejects(act({ action: "scroll", dy: 3 }), left);
  await assert.rejects(act({ action: "click" }), left);

  // One pixel short of DP-3 is within the movement tolerance, not within DP-3.
  env.setCursor(1920, 200);
  env.setDispatch(async (expr) => {
    if (expr.includes("cursor.move")) env.setCursor(1919, 200);
  });
  await assert.rejects(act({ action: "click", x: 0, y: 185 }), left);
  env.setDispatch(async () => {});

  // The same has to hold after someone has approved the click.
  env.setCursor(1920, 200);
  onApprove = async () => {
    env.setCursor(1919, 200);
    return true;
  };
  await assert.rejects(act({ action: "click" }), left);
  assert.deepEqual(env.pointer, []);
  assert.equal(live.closed, false);

  // Back on the shared display both work.
  onApprove = async () => true;
  env.setCursor(2200, 200);
  await act({ action: "scroll", dy: 3 });
  assert.deepEqual(
    env.pointer.map(([, kind]) => kind),
    ["scroll"],
  );
});

test("Hyprland never records a display that replaced the pinned one during enumeration", async (t) => {
  const env = await loadHyprMain(t);
  const both = [
    { ...HDMI, x: -1920, focused: false },
    { ...DP3, focused: true },
  ];
  const grant = async (change) => {
    env.setMonitors(both);
    env.setDisplays([DISPLAY_2]);
    await env.handlers.get("voice")(env.event);
    const pending = Promise.withResolvers();
    env.setGetSources(() => pending.promise);
    const request = env.requestDisplayMedia();
    await tick();
    change();
    pending.resolve([{ display_id: "2" }, { display_id: "3" }]);
    const result = await request;
    env.ipcMain.emit("stop", env.event);
    return result;
  };
  const replaced = { ...DP3, name: "HDMI-A-1", focused: true };
  const label = "Dell Inc. DELL U2414H (HDMI-A-1)";

  assert.deepEqual(await grant(() => {}), { video: { display_id: "2" } });
  // Hyprland has the new display. Electron still describes the old one.
  assert.deepEqual(await grant(() => env.setMonitors([replaced])), {});
  // Electron has the new display under the old or a new ID.
  for (const id of [2, 3])
    assert.deepEqual(
      await grant(() => env.setDisplays([{ ...DISPLAY_2, id, label }])),
      {},
    );
  assert.deepEqual(
    await grant(() => env.setDisplays([{ ...DISPLAY_2, id: 3, label: "" }])),
    {},
  );
  assert.deepEqual(await grant(() => env.ipcMain.emit("stop", env.event)), {});
});
