const test = require("node:test");
const assert = require("node:assert/strict");
const { restoreWindowsFocus } = require("../app/controls/windows-focus");

function setup({
  active = null,
  cancelOnHide = false,
  cancelOnShow = false,
  cancelOnActive = false,
  focused = true,
  target = { window: "original" },
  destroyed = false,
  automatic = true,
} = {}) {
  const state = {
    epoch: 1,
    requested: 1,
    visible: true,
    focused,
    hides: 0,
    shows: 0,
    stopped: [],
    target,
    destroyed,
    automatic,
  };
  const bar = {
    isDestroyed: () => state.destroyed,
    isVisible: () => state.visible,
    isFocused: () => state.focused,
    hide: () => {
      state.hides++;
      state.visible = false;
      if (cancelOnHide) state.epoch++;
    },
    showInactive: () => {
      state.shows++;
      state.visible = true;
      state.focused = false;
      if (cancelOnShow) state.epoch++;
    },
  };
  const driver = {
    active: () => {
      if (cancelOnActive) state.epoch++;
      return active ?? state.target;
    },
  };
  const run = () =>
    restoreWindowsFocus({
      bar,
      target: state.target,
      driver,
      cancelled: () => state.requested !== state.epoch,
      stop: (message) => state.stopped.push(message),
      tr: (text) => text,
      platform: "win32",
      automatic: state.automatic,
    });
  return { state, run };
}

test("Windows focus restoration stops voice if hiding changed the original target", async () => {
  const { state, run } = setup({ active: "different window" });
  assert.equal(await run(), false);
  assert.equal(state.hides, 1);
  assert.equal(state.shows, 1);
  assert.deepEqual(state.target, { window: "original" });
  assert.deepEqual(state.stopped, [
    "Paused · Focus the intended window and try voice again.",
  ]);
  assert.equal(
    state.visible,
    true,
    "the bar is restored but voice does not start",
  );
});

test("Windows focus restoration refuses a bar that remains focused", async () => {
  const { state, run } = setup({ active: "intended" });
  state.focused = true;
  const originalShow = state.shows;
  // Even if showInactive did not clear focus, the explicit check must stop.
  const result = await restoreWindowsFocus({
    bar: {
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      hide: () => {},
      showInactive: () => {},
    },
    target: state.target,
    driver: { active: () => "intended" },
    cancelled: () => false,
    stop: (message) => state.stopped.push(message),
    tr: (text) => text,
    platform: "win32",
  });
  assert.equal(result, false);
  assert.equal(originalShow, 0);
  assert.deepEqual(state.stopped, [
    "Paused · Focus the intended window and try voice again.",
  ]);
});

test("Stop during the focus delay prevents hide, show, and voice start", async () => {
  const { state, run } = setup();
  state.epoch++;
  assert.equal(await run(), false);
  assert.equal(state.hides, 0);
  assert.equal(state.shows, 0);
  assert.deepEqual(state.stopped, []);
  assert.equal(state.visible, true);
});

test("cancellation after hiding prevents showInactive and voice start", async () => {
  const { state, run } = setup({ cancelOnHide: true });
  assert.equal(await run(), false);
  assert.equal(state.hides, 1);
  assert.equal(state.shows, 0);
  assert.equal(state.visible, false);
  assert.deepEqual(state.stopped, []);
});

test("Windows focus restoration continues only for the original foreground target", async () => {
  const { state, run } = setup();
  assert.equal(await run(), true);
  assert.equal(state.hides, 1);
  assert.equal(state.shows, 1);
  assert.deepEqual(state.stopped, []);
  assert.equal(state.focused, false);
});

test("normal blur with a different foreground target stops before touching visibility", async () => {
  const { state, run } = setup({ active: "window B", focused: false });
  assert.equal(await run(), false);
  assert.equal(state.hides, 0);
  assert.equal(state.shows, 0);
  assert.equal(state.visible, true);
  assert.deepEqual(state.stopped, [
    "Paused · Focus the intended window and try voice again.",
  ]);
});

test("normal blur with the original target already foreground continues", async () => {
  const { state, run } = setup({ focused: false });
  assert.equal(await run(), true);
  assert.equal(state.hides, 0);
  assert.equal(state.shows, 0);
  assert.deepEqual(state.stopped, []);
});

test("cancellation triggered by showInactive prevents voice from continuing", async () => {
  const { state, run } = setup({ cancelOnShow: true });
  assert.equal(await run(), false);
  assert.equal(state.hides, 1);
  assert.equal(state.shows, 1);
  assert.equal(state.visible, true);
  assert.deepEqual(state.stopped, []);
});

test("cancellation during the final active-window check prevents voice from continuing", async () => {
  const { state, run } = setup({ cancelOnActive: true });
  assert.equal(await run(), false);
  assert.equal(state.hides, 1);
  assert.equal(state.shows, 1);
  assert.deepEqual(state.stopped, []);
});

test("automatic startup without a handoff target is preserved", async () => {
  const { state, run } = setup({ target: null, active: "anything" });
  assert.equal(await run(), true);
  assert.equal(state.hides, 0);
  assert.equal(state.shows, 0);
  assert.deepEqual(state.stopped, []);
});

test("a hidden bar with a known target refuses a foreground mismatch without changing visibility", async () => {
  const { state, run } = setup({ active: "window B", focused: false });
  state.visible = false;
  assert.equal(await run(), false);
  assert.equal(state.visible, false);
  assert.equal(state.hides, 0);
  assert.equal(state.shows, 0);
  assert.deepEqual(state.stopped, [
    "Paused · Focus the intended window and try voice again.",
  ]);
});

test("a hidden bar still continues when the known target owns the foreground", async () => {
  const { state, run } = setup({ focused: false });
  state.visible = false;
  assert.equal(await run(), true);
  assert.equal(state.visible, false);
  assert.equal(state.hides, 0);
  assert.equal(state.shows, 0);
  assert.deepEqual(state.stopped, []);
});

test("a destroyed bar and missing active-window verification pause for a known target", async () => {
  const destroyed = setup({ active: "window B", destroyed: true });
  assert.equal(await destroyed.run(), false);
  assert.equal(destroyed.state.hides, 0);
  assert.equal(destroyed.state.shows, 0);
  assert.equal(destroyed.state.stopped.length, 1);
  const unavailable = setup({ active: "window B", focused: false });
  unavailable.state.visible = false;
  const result = await restoreWindowsFocus({
    bar: null,
    target: unavailable.state.target,
    driver: {},
    cancelled: () => false,
    stop: (message) => unavailable.state.stopped.push(message),
    tr: (text) => text,
    platform: "win32",
  });
  assert.equal(result, false);
  assert.equal(unavailable.state.hides, 0);
  assert.equal(unavailable.state.shows, 0);
  assert.deepEqual(unavailable.state.stopped, [
    "Paused · Focus the intended window and try voice again.",
  ]);
});

test("a hidden bar without a handoff target preserves automatic startup", async () => {
  const { state, run } = setup({
    target: null,
    active: "anything",
    focused: false,
  });
  state.visible = false;
  assert.equal(await run(), true);
  assert.equal(state.hides, 0);
  assert.equal(state.shows, 0);
  assert.deepEqual(state.stopped, []);
});

test("a manual start without a handoff target pauses even when the bar stayed focused", async () => {
  const { state, run } = setup({
    target: null,
    automatic: false,
    focused: true,
  });
  assert.equal(await run(), false);
  assert.equal(state.hides, 0);
  assert.equal(state.shows, 0);
  assert.equal(state.visible, true);
  assert.equal(state.focused, true);
  assert.deepEqual(state.stopped, [
    "Paused · Focus the intended window and try voice again.",
  ]);
});
