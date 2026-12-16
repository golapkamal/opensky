// Global shortcut parsing/registration shared by main and tests.
const modifiers = new Map([
  ["commandorcontrol", "CommandOrControl"],
  ["cmdorctrl", "CommandOrControl"],
  ["command", "Command"],
  ["cmd", "Command"],
  ["control", "Control"],
  ["ctrl", "Control"],
  ["alt", "Alt"],
  ["option", "Alt"],
  ["shift", "Shift"],
  ["super", "Super"],
  ["meta", "Super"],
]);
const namedKeys = new Map([
  ["space", "Space"],
  ["tab", "Tab"],
  ["enter", "Return"],
  ["return", "Return"],
  ["backspace", "Backspace"],
  ["delete", "Delete"],
  ["insert", "Insert"],
  ["home", "Home"],
  ["end", "End"],
  ["pageup", "PageUp"],
  ["pagedown", "PageDown"],
  ["up", "Up"],
  ["down", "Down"],
  ["left", "Left"],
  ["right", "Right"],
  ["comma", "Comma"],
  ["period", "Period"],
  ["slash", "Slash"],
]);
const defaultShortcut = "CommandOrControl+Space";

function normalizeShortcut(value) {
  if (typeof value !== "string" || value.length > 80)
    throw Error("Enter a shortcut such as CommandOrControl+Shift+Space.");
  const parts = value
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2 || parts.length > 4)
    throw Error("Use one modifier plus a key, such as Alt+Space.");
  const mods = [];
  let key = "";
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (modifiers.has(lower)) {
      const mod = modifiers.get(lower);
      if (!mods.includes(mod)) mods.push(mod);
      continue;
    }
    if (key) throw Error("Use only one non-modifier key.");
    if (/^[a-z0-9]$/i.test(part)) key = part.toUpperCase();
    else if (part === ",") key = "Comma";
    else if (part === ".") key = "Period";
    else if (part === "/") key = "Slash";
    else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(part)) key = part.toUpperCase();
    else if (namedKeys.has(lower)) key = namedKeys.get(lower);
    else throw Error("That shortcut key is not supported.");
  }
  if (!mods.length || !key)
    throw Error("Use at least one modifier and one key.");
  return [...mods, key].join("+");
}

function formatShortcut(accelerator, platform = process.platform) {
  if (!accelerator) return "";
  return accelerator
    .replace("CommandOrControl", platform === "darwin" ? "Cmd" : "Ctrl")
    .split("+")
    .join(" + ");
}

// Try the preferred accelerator, then the default, so a taken shortcut never
// leaves the assistant without a keyboard toggle.
function registerToggle(globalShortcut, preferred, toggle) {
  const candidates = [];
  try {
    candidates.push(normalizeShortcut(preferred));
  } catch {
    // Invalid saved values fall back to the default.
  }
  if (!candidates.includes(defaultShortcut)) candidates.push(defaultShortcut);
  if (!candidates.includes("Alt+Space")) candidates.push("Alt+Space");
  for (const accelerator of candidates) {
    try {
      if (globalShortcut.isRegistered?.(accelerator))
        globalShortcut.unregister(accelerator);
      if (globalShortcut.register(accelerator, toggle))
        return { accelerator, requested: preferred || defaultShortcut };
    } catch {
      // Try the next accelerator.
    }
  }
  return { accelerator: "", requested: preferred || defaultShortcut };
}

module.exports = {
  defaultShortcut,
  normalizeShortcut,
  registerToggle,
  formatShortcut,
};
