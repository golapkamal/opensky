// The desktop MCP server speaks to an agent over a pipe. These tests drive it
// the way a client would and check the two rules that must never slip: a
// guarded step needs confirmation, and a bad call fails without input.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ENTRY = path.join(__dirname, "..", "app", "acp", "mcp.js");

function connect() {
  const child = spawn(process.execPath, [ENTRY], {
    cwd: path.join(__dirname, ".."),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  const waiting = new Map();
  const events = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id != null && waiting.has(message.id)) {
        waiting.get(message.id)(message);
        waiting.delete(message.id);
      } else {
        events.push(message);
      }
    }
  });
  let id = 0;
  const send = (method, params) =>
    new Promise((resolve) => {
      const mine = ++id;
      waiting.set(mine, resolve);
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: mine, method, params }) + "\n",
      );
    });
  return {
    send,
    events,
    child,
    notify(method, params) {
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n",
      );
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

test("initialize echoes a known protocol and lists instructions", async () => {
  const client = connect();
  try {
    const reply = await client.send("initialize", {
      protocolVersion: "2025-06-18",
      clientInfo: { name: "test" },
      capabilities: {},
    });
    assert.equal(reply.result.protocolVersion, "2025-06-18");
    assert.equal(reply.result.serverInfo.name, "opensky-desktop");
    assert.match(reply.result.instructions, /screenshot/i);
    assert.ok(reply.result.capabilities.tools);
  } finally {
    client.close();
  }
});

test("an unknown protocol gets the newest one", async () => {
  const client = connect();
  try {
    const reply = await client.send("initialize", {
      protocolVersion: "2099-01-01",
      capabilities: {},
    });
    assert.equal(reply.result.protocolVersion, "2025-06-18");
  } finally {
    client.close();
  }
});

test("tools/list advertises the app's own desktop schema", async () => {
  const client = connect();
  try {
    await client.send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
    });
    const reply = await client.send("tools/list", {});
    const names = reply.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ["desktop", "screen", "screenshot"]);
    const desktop = reply.result.tools.find((tool) => tool.name === "desktop");
    assert.equal(desktop.inputSchema.properties.steps.maxItems, 8);
    assert.equal(desktop.inputSchema.properties.confirm.type, "boolean");
    assert.ok(desktop.inputSchema.required.includes("steps"));
  } finally {
    client.close();
  }
});

test("a click without confirm is refused before any input", async () => {
  const client = connect();
  try {
    await client.send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
    });
    const reply = await client.send("tools/call", {
      name: "desktop",
      arguments: { steps: [{ action: "click", x: 500, y: 500 }] },
    });
    assert.equal(reply.result.isError, undefined);
    const payload = JSON.parse(reply.result.content[0].text);
    assert.deepEqual(payload.needsConfirmation, ["click"]);
    assert.match(payload.message, /confirm: true/);
  } finally {
    client.close();
  }
});

test("a malformed batch fails without touching the desktop", async () => {
  const client = connect();
  try {
    await client.send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
    });
    const reply = await client.send("tools/call", {
      name: "desktop",
      arguments: { steps: [{ action: "explode" }] },
    });
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /Unsupported action/);
  } finally {
    client.close();
  }
});

test("an unknown tool is an error, not a crash", async () => {
  const client = connect();
  try {
    await client.send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
    });
    const reply = await client.send("tools/call", {
      name: "rm_rf",
      arguments: {},
    });
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /Unknown tool/);
  } finally {
    client.close();
  }
});

test("an unknown method answers -32601 so a probing client falls back", async () => {
  const client = connect();
  try {
    const reply = await client.send("server/discover", {});
    assert.equal(reply.error.code, -32601);
  } finally {
    client.close();
  }
});
