const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const { setImmediate: tick } = require("node:timers/promises");

const ipcMain = new EventEmitter();
const instances = [];
class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.webContents = Object.assign(new EventEmitter(), {
      mainFrame: {},
      sent: [],
      send: (channel, data) => this.webContents.sent.push([channel, data]),
      setWindowOpenHandler: () => {},
    });
    this.destroyed = false;
    this.visible = false;
    instances.push(this);
  }
  isDestroyed() {
    return this.destroyed;
  }
  showInactive() {
    this.visible = true;
  }
  destroy() {
    this.destroyed = true;
    this.visible = false;
  }
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setContentProtection() {}
  loadFile() {
    return Promise.resolve();
  }
}
const fakeElectron = {
  BrowserWindow: FakeWindow,
  ipcMain,
  shortcut: null,
  globalShortcut: {
    register(_key, callback) {
      fakeElectron.shortcut = callback;
      return true;
    },
    unregister() {
      fakeElectron.shortcut = null;
    },
  },
  screen: {
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 0, width: 1280, height: 720 },
    }),
  },
  nativeImage: {},
};
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === "electron"
    ? fakeElectron
    : load.call(this, request, ...rest);
};
const { approve } = require("../app/controls/review");
Module._load = load;

async function open(
  t,
  cancelled = () => false,
  { voice = true, globalKeys = false } = {},
) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const controller = new AbortController();
  let resolved = false,
    result;
  const done = approve(
    {
      step: { action: "type", text: "unrelated text" },
      item: null,
      frame: "before",
      signal: controller.signal,
    },
    (text) => text,
    { globalKeys, locale: "en", voice, cancelled },
  ).then((value) => {
    resolved = true;
    result = value;
    return value;
  });
  await tick();
  const panel = instances.at(-1);
  const event = {
    sender: panel.webContents,
    senderFrame: panel.webContents.mainFrame,
  };
  assert.equal(panel.webContents.sent.at(-1)[0], "proposal");
  ipcMain.emit("opensky:painted", event);
  assert.equal(panel.visible, true);
  return {
    panel,
    event,
    done,
    settled: () => resolved,
    value: () => result,
    allow: () => ipcMain.emit("opensky:review", event, true),
    shortcut: () => fakeElectron.shortcut?.(),
  };
}

test("silence and unrelated speech never approve a painted prompt; one Allow permits one action", async (t) => {
  let cancelled = false,
    approvals = 0;
  const view = await open(t, () => cancelled);
  await tick();
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(view.settled(), false, "silence must not approve");
  cancelled = false; // recognition ran but heard unrelated speech, not cancel
  t.mock.timers.tick(5000);
  await tick();
  assert.equal(view.settled(), false, "unrelated speech must not approve");
  assert.equal(approvals, 0);
  view.allow();
  await view.done;
  if (view.value() === true) approvals++;
  assert.equal(view.value(), true);
  assert.equal(approvals, 1);
  // A duplicate click from the destroyed panel cannot approve anything else.
  view.allow();
  await tick();
  assert.equal(approvals, 1);
  assert.equal(view.panel.destroyed, true);
});

test("voice can cancel an explicit prompt but is never an approval path", async (t) => {
  let cancelled = false;
  const view = await open(t, () => cancelled);
  await tick();
  t.mock.timers.tick(3000);
  await tick();
  assert.equal(view.settled(), false, "quiet voice session still needs Allow");
  cancelled = true;
  t.mock.timers.tick(60);
  assert.equal(await view.done, false);
  assert.equal(view.panel.destroyed, true);
});

test("recognized cancellation wins even when Allow arrives before the next interval tick", async (t) => {
  for (const mode of ["button", "shortcut"]) {
    await t.test(mode, async (t) => {
      let approvals = 0;
      const view = await open(t, () => true, {
        globalKeys: mode === "shortcut",
      });
      await tick();
      // Fake clock has not advanced: the cancellation is already recognized,
      // but the interval has not fired yet. An explicit Allow still reaches
      // the same final decision and must lose to cancellation.
      if (mode === "button") view.allow();
      else view.shortcut();
      assert.equal(await view.done, false);
      if (view.value() === true) approvals++;
      assert.equal(approvals, 0);
      assert.equal(view.panel.destroyed, true);
    });
  }
});
