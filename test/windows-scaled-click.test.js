const test = require("node:test");
const assert = require("node:assert/strict");
const { alignWindowsPointer } = require("../app/input-guard");

// Electron on Windows rounds DIPs to pixels in dipToScreenPoint but floors
// pixels to DIPs in getCursorScreenPoint (Chromium ui/display/win/screen_win.cc).
function scaledScreen(scale, drift = 0) {
  let cursor = { x: 0, y: 0 };
  const screen = {
    dipToScreenPoint: ({ x, y }) => ({
      x: Math.round(x * scale),
      y: Math.round(y * scale),
    }),
    screenToDipPoint: ({ x, y }) => ({ x: x / scale, y: y / scale }),
    getCursorScreenPoint: () => ({
      x: Math.floor(cursor.x / scale),
      y: Math.floor(cursor.y / scale),
    }),
  };
  const move = (p) => (cursor = { x: p.x + drift, y: p.y });
  return { screen, move, cursor: () => cursor };
}

test("Windows clicks at 125% and 175% scaling when the pointer is untouched", () => {
  for (const [scale, target] of [
    [1.25, { x: 501, y: 301 }],
    [1.75, { x: 503, y: 299 }],
  ]) {
    const { screen, move, cursor } = scaledScreen(scale);
    move(screen.dipToScreenPoint(target));
    for (const mode of ["sensitive", "standard", "controller"])
      assert.doesNotThrow(
        () =>
          alignWindowsPointer(
            target,
            screen.getCursorScreenPoint(),
            screen,
            move,
            mode,
          ),
        scale + " " + mode,
      );
    assert.deepEqual(cursor(), screen.dipToScreenPoint(target));
  }
});

test("every target on a scaled display passes and real drift still pauses", () => {
  for (const scale of [1, 1.25, 1.5, 1.75, 2, 2.25]) {
    const { screen, move } = scaledScreen(scale);
    for (let x = 0; x < 1600; x++) {
      const target = { x, y: x % 900 };
      move(screen.dipToScreenPoint(target));
      alignWindowsPointer(
        target,
        screen.getCursorScreenPoint(),
        screen,
        move,
        "standard",
      );
    }
  }
  const { screen, move } = scaledScreen(1.25, 3);
  const target = { x: 501, y: 301 };
  move(screen.dipToScreenPoint(target));
  assert.throws(
    () =>
      alignWindowsPointer(
        target,
        screen.getCursorScreenPoint(),
        screen,
        move,
        "standard",
      ),
    /off target/,
  );
});
