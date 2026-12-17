// Drives app/acp/client.js against a scripted ACP agent. Proves the framing,
// the mcpServers handoff, update routing and the permission reply path.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {
  createAgent,
  splitCommand,
  resolveExecutable,
} = require("../app/acp/client");
const { parse, applyModel } = require("../bin/opensky-bridge");

const FAKE = path.join(__dirname, "..", "test-support", "fake-acp-agent.js");

function start(options = {}) {
  const updates = [];
  const permissions = [];
  const agent = createAgent({
    command: process.execPath,
    args: [FAKE],
    onUpdate: (_session, update) => updates.push(update),
    onPermission: async (params) => {
      permissions.push(params);
      return { outcome: { outcome: "selected", optionId: "allow-once" } };
    },
    ...options,
  });
  return { agent, updates, permissions };
}

const text = (update) => update?.content?.text || "";

test("splitCommand keeps the arguments of one string", () => {
  assert.deepEqual(splitCommand("opencode acp"), {
    command: "opencode",
    args: ["acp"],
  });
  assert.deepEqual(splitCommand('"/Program Files/a b.exe" --stdio'), {
    command: "/Program Files/a b.exe",
    args: ["--stdio"],
  });
});

test("resolveExecutable leaves an absolute path alone", () => {
  const exe = path.join("C:", "temp", "agent.exe");
  assert.equal(resolveExecutable(exe), exe);
});

test("a name on PATH resolves to something this OS can run", () => {
  const found = resolveExecutable("node");
  assert.ok(path.isAbsolute(found), "expected an absolute path, got " + found);
  // where.exe lists an npm folder's extensionless shim first, which cannot run.
  if (process.platform === "win32")
    assert.match(found, /\.(exe|cmd|bat|com)$/i, "unrunnable shim: " + found);
});

test("--model and --models parse without swallowing the prompt", () => {
  const { options, prompt } = parse([
    "--model",
    "vendor/model",
    "--models",
    "open",
    "chrome",
  ]);
  assert.equal(options.model, "vendor/model");
  assert.equal(options.models, true);
  assert.equal(prompt, "open chrome");
});

test("the model is applied after the session, and an unknown one changes nothing", async () => {
  const { agent } = start();
  try {
    await agent.initialize();
    const session = await agent.newSession({ mcpServers: [] });
    assert.equal(session.configOptions[0].currentValue, "model-a");

    const applied = await applyModel(agent, session, "model-b");
    assert.equal(applied.currentValue, "model-b");

    const kept = await applyModel(agent, session, "no-such-model");
    assert.equal(kept.currentValue, "model-b");
  } finally {
    agent.close();
  }
});

test("no --model leaves the agent's own choice alone", async () => {
  const { agent } = start();
  try {
    await agent.initialize();
    const session = await agent.newSession({ mcpServers: [] });
    const model = await applyModel(agent, session, null);
    assert.equal(model.currentValue, "model-a");
  } finally {
    agent.close();
  }
});

test("initialize, session/new with the desktop server, and a turn", async () => {
  const { agent, updates, permissions } = start();
  try {
    const init = await agent.initialize();
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentCapabilities.loadSession, false);

    const session = await agent.newSession({
      cwd: process.cwd(),
      mcpServers: [
        { name: "opensky", command: "node", args: ["mcp.js"], env: [] },
      ],
    });
    assert.equal(session.sessionId, "sess_fake");

    const result = await agent.prompt("click download");
    assert.equal(result.stopReason, "end_turn");

    const joined = updates.map(text).join("");
    // The agent counted the server the client sent it.
    assert.match(joined, /mcp:1/);
    assert.match(joined, /hello/);
    assert.match(joined, /permitted:allow-once/);

    // The permission request carried what a user needs to decide.
    assert.equal(permissions.length, 1);
    assert.equal(permissions[0].toolCall.title, "Click Download");
    assert.equal(permissions[0].options.length, 2);
  } finally {
    agent.close();
  }
});

test("a refused permission is reported back, not treated as approval", async () => {
  const { agent, updates } = start({
    onPermission: async () => ({
      outcome: { outcome: "selected", optionId: "reject-once" },
    }),
  });
  try {
    await agent.initialize();
    await agent.newSession({ mcpServers: [] });
    await agent.prompt("click");
    const joined = updates.map(text).join("");
    assert.match(joined, /permitted:reject-once/);
  } finally {
    agent.close();
  }
});

test("calling prompt before a session fails instead of hanging", async () => {
  const { agent } = start();
  try {
    await agent.initialize();
    await assert.rejects(() => agent.prompt("hi"), /Create a session first/);
  } finally {
    agent.close();
  }
});
