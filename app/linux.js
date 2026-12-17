// Linux input is deliberately unprivileged. Never interpolate a prompt into a shell.
const { execFile, spawn } = require("node:child_process");
const { homedir } = require("node:os");
const { gnome, isGnomeWayland } = require("./gnome");
const { normalizeShortcut } = require("./commands");
const { waylandCommands, scrollSteps } = require("./wayland");

function run(file, args, stdin, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        encoding: "buffer",
        timeout: 6000,
        maxBuffer: 48 * 1024 * 1024,
        signal,
      },
      (error, out) => {
        // execFile reports an abort before the helper exits. Its key events
        // must finish before the caller can safely release a partial chord.
        if (signal?.aborted && error?.code === "ABORT_ERR")
          return child.once("close", () => reject(signal.reason));
        if (signal?.aborted) return reject(signal.reason);
        if (error)
          return reject(
            Error(
              error.code === "ENOENT"
                ? "Install " + file + " to use this command."
                : file + " failed. Check your desktop session and permissions.",
            ),
          );
        resolve(out);
      },
    );
    // The clipboard owner outlives wl-copy and inherits its stderr pipe.
    if (file === "wl-copy") child.stderr.destroy();
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}
const symbols = {
  enter: "Return",
  tab: "Tab",
  backspace: "BackSpace",
  space: "space",
  escape: "Escape",
  delete: "Delete",
  home: "Home",
  end: "End",
  left: "Left",
  up: "Up",
  down: "Down",
  right: "Right",
  pageup: "Prior",
  pagedown: "Next",
  "-": "minus",
  "=": "equal",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "[": "bracketleft",
  "]": "bracketright",
};
const modifiers = {
  ctrl: "ctrl",
  primary: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "super",
};
function chord(value) {
  const parts = normalizeShortcut(value)
    .split("+")
    .map((s) => s.trim());
  const key = parts.pop();
  if (
    parts.length > 4 ||
    parts.some((k) => !Object.hasOwn(modifiers, k)) ||
    (!/^[a-z0-9]$/.test(key) && !Object.hasOwn(symbols, key))
  )
    throw Error("Unsupported shortcut");
  return { mods: parts.map((k) => modifiers[k]), key: symbols[key] || key };
}
const apps = {
  files: ["xdg-open", homedir()],
  browser: ["xdg-open", "https://www.google.com"],
  mail: ["xdg-email"],
  calculator: ["gnome-calculator"],
  calendar: ["gnome-calendar"],
  notes: ["obsidian"],
  chrome: ["chromium"],
  music: ["spotify"],
  spotify: ["spotify"],
  slack: ["slack"],
  camera: ["snapshot"],
  settings: ["omarchy-menu"],
  textedit: ["gnome-text-editor"],
  notepad: ["gnome-text-editor"],
};
const gnomeApps = { ...apps, settings: ["gnome-control-center"] };
function launch(name, list = apps) {
  if (!Object.hasOwn(list, name)) throw Error("Unknown Linux application");
  const [bin, ...args] = list[name];
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: "ignore", detached: true });
    child.once("error", () =>
      reject(Error("Could not open " + bin + ". Is it installed?")),
    );
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
function hyprMonitor(monitors, pinnedName = null) {
  if (!Array.isArray(monitors)) throw Error("Cannot read Hyprland monitors.");
  const active = monitors.filter((m) => m && !m.disabled);
  let output;
  if (pinnedName != null) {
    const matches = active.filter((m) => m.name === pinnedName);
    if (matches.length !== 1)
      throw Error("The shared Hyprland display is no longer available.");
    output = matches[0];
  } else {
    if (active.length === 0) throw Error("No active Hyprland monitor found.");
    if (active.length === 1) {
      output = active[0];
    } else {
      const focused = active.filter((m) => m.focused === true);
      if (focused.length !== 1)
        throw Error("Cannot determine the focused Hyprland monitor.");
      output = focused[0];
    }
  }
  const { name, x, y, width, height, scale = 1, transform = 0 } = output;
  if (
    typeof name !== "string" ||
    !name ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    width <= 0 ||
    !Number.isFinite(height) ||
    height <= 0 ||
    !Number.isFinite(scale) ||
    scale <= 0
  )
    throw Error("Invalid Hyprland monitor layout.");
  const rotated = transform % 2 === 1;
  return {
    name,
    x,
    y,
    width: Math.round((rotated ? height : width) / scale),
    height: Math.round((rotated ? width : height) / scale),
  };
}

// The output in a label such as “DP-3” or “Dell U2414H (HDMI-A-1)”.
const connectorOf = (label) =>
  /(?:^|\()([A-Za-z]+(?:-[A-Z])?-\d+)\)?$/.exec(label || "")?.[1];
function hyprDisplay(displays, monitor) {
  if (!monitor || !Array.isArray(displays) || displays.length === 0)
    return null;
  const byBounds = displays.filter(
    ({ bounds }) =>
      bounds &&
      ["x", "y", "width", "height"].every(
        (key) => Number.isFinite(monitor[key]) && bounds[key] === monitor[key],
      ),
  );
  // Under XWayland with display scaling (e.g. scaleFactor 2), Electron divides
  // bounds into DIPs and leaves label empty while nativeOrigin + scaled bounds
  // still match Hyprland's monitor rectangle.
  const byNative = displays.filter(({ bounds, scaleFactor, nativeOrigin }) => {
    if (!bounds || !Number.isFinite(scaleFactor) || scaleFactor <= 0)
      return false;
    const x = Number.isFinite(nativeOrigin?.x)
      ? nativeOrigin.x
      : Math.round(bounds.x * scaleFactor);
    const y = Number.isFinite(nativeOrigin?.y)
      ? nativeOrigin.y
      : Math.round(bounds.y * scaleFactor);
    const width = Math.round(bounds.width * scaleFactor);
    const height = Math.round(bounds.height * scaleFactor);
    return (
      x === monitor.x &&
      y === monitor.y &&
      width === monitor.width &&
      height === monitor.height
    );
  });
  const byName =
    typeof monitor.name === "string" && monitor.name
      ? displays.filter(({ label }) => {
          if (typeof label !== "string") return false;
          return (
            label === monitor.name || label.endsWith("(" + monitor.name + ")")
          );
        })
      : [];
  if (byBounds.length > 1 || byNative.length > 1) return null;
  const geometric = [...new Set([...byBounds, ...byNative])];
  if (geometric.length === 1) {
    // A display can be replaced by another with the same bounds.
    const connector = connectorOf(geometric[0].label);
    if (connector && connector !== monitor.name) return null;
    if (byName.length > 0 && !byName.includes(geometric[0])) return null;
    return geometric[0];
  }
  if (
    byName.length === 1 &&
    (geometric.length === 0 || geometric.includes(byName[0]))
  )
    return byName[0];
  return null;
}

function hyprSource(sources, displays, monitor) {
  const display = hyprDisplay(displays, monitor);
  if (!display || !Number.isSafeInteger(display.id) || display.id < 0)
    return null;
  if (!Array.isArray(sources)) return null;
  const matches = sources.filter(
    (s) => s && s.display_id === String(display.id),
  );
  return matches.length === 1 ? matches[0] : null;
}

function linux(env = process.env, exec = run) {
  if (isGnomeWayland(env)) {
    const driver = gnome();
    return {
      ...driver,
      launch: (name) => launch(name, gnomeApps),
      async press(value) {
        const names = normalizeShortcut(value).split("+");
        chord(names.join("+"));
        await driver.press(names);
      },
    };
  }
  const hypr = Boolean(env.HYPRLAND_INSTANCE_SIGNATURE);
  function supported() {
    if (!hypr && env.WAYLAND_DISPLAY)
      throw Error("Input requires GNOME, Hyprland or an X11 session.");
  }
  async function dispatch(expr) {
    const output = await exec("hyprctl", ["dispatch", expr]);
    if (output.toString().trim() !== "ok")
      throw Error("Hyprland rejected the action. Check your Hyprland version.");
  }
  return {
    hypr,
    wayland: waylandCommands(env, exec),
    launch,
    typing: () => false,
    // Ask X for the actual input focus. A window manager's active window
    // can lag behind it, and the focused child may have no WM_CLASS.
    keyboardTarget:
      env.WAYLAND_DISPLAY || hypr
        ? undefined
        : async (signal) => {
            const id = (
              await exec("xdotool", ["getwindowfocus", "-f"], undefined, signal)
            )
              .toString()
              .trim();
            // X11 reserves None (0) and PointerRoot (1) for non-window focus.
            return /^[1-9]\d{0,9}$/.test(id) &&
              Number(id) > 1 &&
              Number(id) <= 0xffffffff
              ? id
              : null;
          },
    async release() {
      if (hypr) await dispatch("hl.dsp.focus({ last = true })");
    },
    async cursor() {
      const { x, y } = JSON.parse(await exec("hyprctl", ["-j", "cursorpos"]));
      if (!Number.isFinite(x) || !Number.isFinite(y))
        throw Error("Cannot read the Hyprland pointer.");
      return { x, y };
    },
    async monitor(pinnedName = null) {
      const monitors = JSON.parse(await exec("hyprctl", ["-j", "monitors"]));
      return hyprMonitor(monitors, pinnedName);
    },
    async screenshot(output) {
      return exec("grim", ["-o", output, "-t", "png", "-l", "1", "-"]);
    },
    async move({ x, y }) {
      supported();
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y))
        throw Error("Invalid pointer coordinates.");
      if (hypr)
        return dispatch("hl.dsp.cursor.move({ x = " + x + ", y = " + y + " })");
      await exec("xdotool", ["mousemove", String(x), String(y)]);
    },
    async click(_, button, count) {
      supported();
      if (hypr) {
        for (let i = 0; i < count; i++)
          await exec("wlrctl", ["pointer", "click", button]);
      } else
        await exec("xdotool", [
          "click",
          "--repeat",
          String(count),
          button === "right" ? "3" : "1",
        ]);
    },
    async scroll(dy) {
      supported();
      if (!dy) return;
      const steps = scrollSteps(dy);
      if (hypr) await exec("wlrctl", ["pointer", "scroll", String(steps), "0"]);
      else
        await exec("xdotool", [
          "click",
          "--repeat",
          String(Math.abs(steps)),
          "--delay",
          "12",
          dy > 0 ? "5" : "4",
        ]);
    },
    async press(value, signal) {
      supported();
      signal?.throwIfAborted();
      const { mods, key } = chord(value);
      if (hypr) {
        const wtypeMods = mods.map((m) => (m === "super" ? "logo" : m));
        await exec("wtype", [
          ...wtypeMods.flatMap((m) => ["-M", m]),
          "-k",
          key,
          ...wtypeMods.reverse().flatMap((m) => ["-m", m]),
        ]);
        return;
      }
      try {
        await exec(
          "xdotool",
          ["key", "--clearmodifiers", [...mods, key].join("+")],
          undefined,
          signal,
        );
      } catch (error) {
        // Stop can land between key down and key up. Only release keys in
        // this shortcut, in reverse order, without the cancelled signal.
        if (signal?.aborted)
          await exec("xdotool", ["keyup", key, ...mods.reverse()]);
        throw error;
      }
    },
    async type(text, signal) {
      supported();
      if (hypr) await exec("wtype", ["-"], text, signal);
      else
        await exec(
          "xdotool",
          ["type", "--delay", "0", "--file", "-"],
          text,
          signal,
        );
    },
  };
}
module.exports = { linux, chord, hyprMonitor, hyprDisplay, hyprSource };
