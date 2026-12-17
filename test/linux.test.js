const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  linux,
  chord,
  hyprMonitor,
  hyprDisplay,
  hyprSource,
} = require("../app/linux");
const hypr = {
  HYPRLAND_INSTANCE_SIGNATURE: "test",
  WAYLAND_DISPLAY: "wayland-1",
};
test("X11 reads the actual keyboard focus and rejects ambiguous window IDs", async () => {
  const controller = new AbortController();
  let output = "6291463\n";
  const driver = linux({}, async (file, args, input, signal) => {
    assert.equal(file, "xdotool");
    assert.deepEqual(args, ["getwindowfocus", "-f"]);
    assert.equal(input, undefined);
    assert.equal(signal, controller.signal);
    return Buffer.from(output);
  });
  assert.equal(await driver.keyboardTarget(controller.signal), "6291463");
  for (output of ["", "0", "1", "11\n22", "-42", "4294967296", "unknown"])
    assert.equal(await driver.keyboardTarget(controller.signal), null);
});
test("map a rotated, fractional-scale Hyprland monitor to logical coordinates", async () => {
  const output = {
    name: "DP-2",
    x: 12,
    y: 34,
    width: 2400,
    height: 1800,
    scale: 1.5,
    transform: 1,
  };
  const driver = linux(hypr, async () => JSON.stringify([output]));
  assert.deepEqual(await driver.monitor(), {
    name: "DP-2",
    x: 12,
    y: 34,
    width: 1200,
    height: 1600,
  });
  await assert.rejects(
    linux(hypr, async () => "[{},{}]").monitor(),
    /focused Hyprland monitor/,
  );
});
test("select the focused active Hyprland monitor across multi-monitor layouts", async () => {
  const left = {
    name: "HDMI-A-1",
    x: -1920,
    y: 0,
    width: 1920,
    height: 1080,
    scale: 1,
    transform: 0,
    focused: false,
    disabled: false,
  };
  const right = {
    name: "DP-3",
    x: 0,
    y: 0,
    width: 2560,
    height: 1440,
    scale: 1,
    transform: 0,
    focused: true,
    disabled: false,
  };
  const off = {
    name: "eDP-1",
    x: 0,
    y: 1440,
    width: 1920,
    height: 1200,
    scale: 1,
    transform: 0,
    focused: false,
    disabled: true,
  };
  assert.deepEqual(
    await linux(hypr, async () => JSON.stringify([left, right, off])).monitor(),
    { name: "DP-3", x: 0, y: 0, width: 2560, height: 1440 },
  );
  assert.deepEqual(
    hyprMonitor([
      { ...left, focused: true },
      { ...right, focused: false },
    ]),
    { name: "HDMI-A-1", x: -1920, y: 0, width: 1920, height: 1080 },
  );
  // A single active monitor works even when disabled outputs are also listed.
  assert.deepEqual(hyprMonitor([{ ...left, focused: false }, off]), {
    name: "HDMI-A-1",
    x: -1920,
    y: 0,
    width: 1920,
    height: 1080,
  });
  // A pinned monitor ignores focus changes to another monitor and fails closed if it disappears.
  assert.deepEqual(
    await linux(hypr, async () =>
      JSON.stringify([
        { ...left, focused: true },
        { ...right, focused: false },
      ]),
    ).monitor("DP-3"),
    { name: "DP-3", x: 0, y: 0, width: 2560, height: 1440 },
  );
  assert.throws(
    () => hyprMonitor([{ ...left, focused: true }, off], "DP-3"),
    /no longer available/,
  );
  assert.throws(
    () => hyprMonitor([{ ...left, focused: true }, off], "eDP-1"),
    /no longer available/,
  );
  // Fail closed when multiple outputs are active without one focused output, or none are active.
  assert.throws(() => hyprMonitor([]), /No active Hyprland monitor/);
  assert.throws(() => hyprMonitor([off]), /No active Hyprland monitor/);
  assert.throws(
    () =>
      hyprMonitor([
        { ...left, focused: false },
        { ...right, focused: false },
      ]),
    /focused Hyprland monitor/,
  );
  assert.throws(
    () =>
      hyprMonitor([
        { ...left, focused: true },
        { ...right, focused: true },
      ]),
    /focused Hyprland monitor/,
  );
  assert.throws(
    () => hyprMonitor([{ ...right, scale: 0 }]),
    /Invalid Hyprland monitor layout/,
  );
});
test("match the selected Hyprland monitor to Electron displays by bounds or connector name", () => {
  const displays = [
    {
      id: 1,
      label: "Dell Inc. DELL U2414H (HDMI-A-1)",
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    },
    {
      id: 2,
      label: "Dell Inc. DELL U2414H (DP-3)",
      bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
    },
  ];
  assert.equal(
    hyprDisplay(displays, {
      name: "DP-3",
      x: 1920,
      y: 0,
      width: 1920,
      height: 1080,
    }),
    displays[1],
  );
  // Fractional-scale XWayland layouts may report physical bounds; match unique connector suffix.
  assert.equal(
    hyprDisplay(displays, {
      name: "HDMI-A-1",
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    }),
    displays[0],
  );
  // Fail closed when neither bounds nor connector name matches uniquely — even with one unrelated display.
  assert.equal(
    hyprDisplay(displays, {
      name: "DP-9",
      x: 3840,
      y: 0,
      width: 1920,
      height: 1080,
    }),
    null,
  );
  assert.equal(
    hyprDisplay([displays[0]], {
      name: "DP-9",
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    }),
    null,
  );
  // XWayland with scaleFactor 2 reports halved DIP bounds and empty labels; match nativeOrigin + scaled size.
  const scaled = [
    {
      id: 0,
      label: "",
      scaleFactor: 2,
      nativeOrigin: { x: 0, y: 0 },
      bounds: { x: 0, y: 0, width: 960, height: 540 },
    },
    {
      id: 1,
      label: "",
      scaleFactor: 2,
      nativeOrigin: { x: 1920, y: 0 },
      bounds: { x: 960, y: 0, width: 960, height: 540 },
    },
  ];
  assert.equal(
    hyprDisplay(scaled, {
      name: "DP-3",
      x: 1920,
      y: 0,
      width: 1920,
      height: 1080,
    }),
    scaled[1],
  );
  assert.equal(
    hyprDisplay(scaled, {
      name: "HDMI-A-1",
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
    }),
    scaled[0],
  );
  assert.equal(
    hyprDisplay([scaled[0]], {
      name: "DP-3",
      x: 1920,
      y: 0,
      width: 1920,
      height: 1080,
    }),
    null,
  );
  // Conflicting logical vs native matches with empty labels must fail closed.
  const threeScaled = [
    {
      id: 1,
      label: "",
      scaleFactor: 2,
      nativeOrigin: { x: 0, y: 0 },
      bounds: { x: 0, y: 0, width: 960, height: 540 },
    },
    {
      id: 2,
      label: "",
      scaleFactor: 2,
      nativeOrigin: { x: 1920, y: 0 },
      bounds: { x: 960, y: 0, width: 960, height: 540 },
    },
    {
      id: 3,
      label: "",
      scaleFactor: 2,
      nativeOrigin: { x: 3840, y: 0 },
      bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
    },
  ];
  const middle = { name: "DP-2", x: 1920, y: 0, width: 1920, height: 1080 };
  assert.equal(hyprDisplay(threeScaled, middle), null);
  assert.equal(
    hyprSource(
      [{ display_id: "1" }, { display_id: "2" }, { display_id: "3" }],
      threeScaled,
      middle,
    ),
    null,
  );
  // Recording source selection requires a single matching source for the pinned display.
  const sources = [{ display_id: "1" }, { display_id: "2" }];
  const dp3 = { name: "DP-3", x: 1920, y: 0, width: 1920, height: 1080 };
  assert.equal(hyprSource(sources, displays, dp3), sources[1]);
  assert.equal(hyprSource([sources[0]], displays, dp3), null);
  assert.equal(hyprSource(sources, [displays[0]], dp3), null);
  assert.equal(hyprSource([sources[1], sources[1]], displays, dp3), null);
  assert.equal(hyprSource([{ display_id: "" }], displays, dp3), null);
  assert.equal(hyprSource(sources, displays, null), null);
});
test("Hyprland dispatch accepts integer coordinates only and keeps text on stdin", async () => {
  const calls = [];
  const driver = linux(hypr, async (...args) => {
    calls.push(args);
    return "ok";
  });
  const { signal } = new AbortController();
  await driver.move({ x: -42, y: 55 });
  await driver.type("--help $(id)", signal);
  await driver.press("primary+shift+v");
  await driver.click({}, "left", 2);
  await driver.scroll(-600);
  await assert.rejects(driver.move({ x: "0);", y: 20 }));
  assert.deepEqual(calls, [
    ["hyprctl", ["dispatch", "hl.dsp.cursor.move({ x = -42, y = 55 })"]],
    ["wtype", ["-"], "--help $(id)", signal],
    [
      "wtype",
      ["-M", "ctrl", "-M", "shift", "-k", "v", "-m", "shift", "-m", "ctrl"],
    ],
    ["wlrctl", ["pointer", "click", "left"]],
    ["wlrctl", ["pointer", "click", "left"]],
    ["wlrctl", ["pointer", "scroll", "-6", "0"]],
  ]);
});
test("X11 uses xdotool, other Wayland compositors never fall through to X11 input", async () => {
  const calls = [];
  const exec = async (...args) => calls.push(args);
  const driver = linux({}, exec);
  const { signal } = new AbortController();
  await driver.press("alt+tab", signal);
  await driver.type("hello", signal);
  await assert.rejects(
    linux({ WAYLAND_DISPLAY: "wayland-0" }, exec).type("no"),
    /Hyprland/,
  );
  assert.deepEqual(calls, [
    ["xdotool", ["key", "--clearmodifiers", "alt+Tab"], undefined, signal],
    ["xdotool", ["type", "--delay", "0", "--file", "-"], "hello", signal],
  ]);
  for (const name of ["ctrl+--help", "__proto__", "a+b", "alt+"])
    assert.throws(() => chord(name));
});
test("X11 never starts a cancelled shortcut or retries a failed key", async () => {
  const driver = linux({}, assert.fail);
  await assert.rejects(driver.press("alt+tab", AbortSignal.abort()), /aborted/);
  const calls = [];
  const broken = linux({}, async (_, args) => {
    calls.push(args);
    throw Error("Helper failed");
  });
  await assert.rejects(
    broken.press("enter", new AbortController().signal),
    /Helper failed/,
  );
  assert.deepEqual(calls, [["key", "--clearmodifiers", "Return"]]);
});
test("meta maps to logo for wtype on Hyprland and stays super for xdotool on X11", async () => {
  const hyprCalls = [];
  const hyprDriver = linux(hypr, async (...args) => {
    hyprCalls.push(args);
    return "ok";
  });
  await hyprDriver.press("meta+shift+enter");
  assert.deepEqual(hyprCalls, [
    [
      "wtype",
      [
        "-M",
        "logo",
        "-M",
        "shift",
        "-k",
        "Return",
        "-m",
        "shift",
        "-m",
        "logo",
      ],
    ],
  ]);

  const x11Calls = [];
  const x11Driver = linux({}, async (...args) => x11Calls.push(args));
  await x11Driver.press("meta+d");
  assert.deepEqual(x11Calls, [
    ["xdotool", ["key", "--clearmodifiers", "super+d"], undefined, undefined],
  ]);
});
