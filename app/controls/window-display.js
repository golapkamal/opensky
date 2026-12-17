function displayForWindow(screen, rect) {
  if (!rect || !(rect.width > 0 && rect.height > 0)) return;
  let best,
    largest = 0;
  for (const display of screen.getAllDisplays()) {
    const bounds = screen.dipToScreenRect(null, display.bounds);
    const width =
      Math.min(rect.x + rect.width, bounds.x + bounds.width) -
      Math.max(rect.x, bounds.x);
    const height =
      Math.min(rect.y + rect.height, bounds.y + bounds.height) -
      Math.max(rect.y, bounds.y);
    if (width <= 0 || height <= 0) continue;
    const area = width * height;
    if (area === largest) best = undefined;
    if (area > largest) {
      largest = area;
      best = display;
    }
  }
  return best;
}

function pinWindowDisplay(screen, driver, window, owner, focused, message) {
  if (!window || !owner) throw Error(message);
  let pinned;
  function check() {
    if (
      focused() ||
      window !== driver.active() ||
      driver.windowOwner(window) !== owner
    )
      throw Error(message);
    const display = displayForWindow(screen, driver.windowBounds(window));
    if (!display || display.id === -1 || display.id === -10)
      throw Error(message);
    const geometry = JSON.stringify([
      display.id,
      display.bounds,
      display.scaleFactor,
      display.rotation,
    ]);
    if (pinned && pinned !== geometry) throw Error(message);
    pinned = geometry;
    return display;
  }
  check();
  return {
    identity: { handle: String(window), owner },
    check,
    source(sources) {
      const id = String(check().id);
      const matching = sources.filter((source) => source.display_id === id);
      if (matching.length === 1) return matching[0];
      if (
        sources.length === 1 &&
        !sources[0].display_id &&
        screen.getAllDisplays().length === 1
      )
        return sources[0];
    },
  };
}

module.exports = { displayForWindow, pinWindowDisplay };
