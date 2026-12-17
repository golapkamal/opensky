const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..", "app");

test("Studio assets keep isolation and a strict content security policy", () => {
  const html = fs.readFileSync(path.join(root, "studio.html"), "utf8");
  const preload = fs.readFileSync(path.join(root, "studio-preload.js"), "utf8");
  const js = fs.readFileSync(path.join(root, "studio.js"), "utf8");
  const main = fs.readFileSync(path.join(root, "main.js"), "utf8");
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /default-src 'self'/);
  assert.match(html, /script-src 'self'/);
  assert.ok(!/unsafe-inline[^"]*script|script-src[^"]*unsafe/.test(html));
  assert.ok(!/<script(?![^>]*src=)/.test(html), "no inline scripts");
  assert.ok(!/\son[a-z]+=/i.test(html), "no inline event handlers");
  assert.match(html, /src="studio\.js"/);
  assert.match(html, /href="studio\.css"/);
  for (const id of [
    "view-assistant",
    "view-tasks",
    "view-workflows",
    "view-memory",
    "view-files",
    "view-providers",
    "view-activity",
    "view-settings",
  ])
    assert.ok(html.includes('id="' + id + '"'), "missing " + id);
  assert.ok(
    !/innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/.test(js),
  );
  assert.match(preload, /contextBridge\.exposeInMainWorld\("studio"/);
  assert.match(preload, /invokeChannels/);
  assert.match(preload, /onChannels/);
  assert.ok(
    !preload.includes("ipcRenderer.send") || /ipc\.invoke/.test(preload),
  );
  const studioBlock = main.slice(
    main.indexOf("function showStudio"),
    main.indexOf('setupHandler("studioOpen"'),
  );
  assert.match(studioBlock, /sandbox: true/);
  assert.match(studioBlock, /contextIsolation: true/);
  assert.match(studioBlock, /nodeIntegration: false/);
  assert.match(studioBlock, /setWindowOpenHandler/);
  assert.match(studioBlock, /will-navigate/);
});
