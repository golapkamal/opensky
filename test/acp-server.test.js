// Drives app/acp/server.js the way a client would: initialize, open a session,
// send a prompt, answer the permission request.
//
// Most tests replace the engine with a stub, because what is under test is the
// protocol mapping: updates out, permission requests out, answers in. One test
// runs the real engine end to end, with a flat screen and a runner that only
// reports, so no window is touched and no model is called.

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createServer,
  stepTitle,
  batchTitle,
  OPTIONS,
} = require("../app/acp/server");
const { createSession } = require("../app/headless/cli");

const updates = (sent) =>
  sent
    .filter((message) => message.method === "session/update")
    .map((message) => message.params.update);

const requests = (sent) =>
  sent.filter((message) => message.method === "session/request_permission");

const kinds = (sent) => updates(sent).map((update) => update.sessionUpdate);

// Waits for the first permission request instead of guessing a delay.
const nextPermission = (sent) =>
  new Promise((resolve) => {
    const tick = () => {
      const found = requests(sent)[0];
      if (found) resolve(found);
      else setTimeout(tick, 2);
    };
    tick();
  });

// A stand-in for the app's engine: a prompt reports progress, optionally asks
// for approval, then answers. The real engine has its own tests.
function stubEngine() {
  return ({ emit, approve }) => {
    let stopped = false;
    return {
      async run(text) {
        if (stopped)
          return { ok: false, cancelled: true, message: "Cancelled" };
        emit({ type: "status", text: "Thinking about " + text });
        if (text.includes("click")) {
          try {
            await approve([{ action: "click", x: 500, y: 500 }]);
          } catch (e) {
            emit({ type: "error", message: e.message });
            return {
              ok: false,
              message: e.message,
              cancelled: e.message === "Cancelled",
            };
          }
          emit({
            type: "action",
            steps: [{ action: "click", x: 500, y: 500 }],
          });
        }
        emit({ type: "done", text: "answer to " + text });
        return { ok: true, text: "answer to " + text };
      },
      cancel() {
        stopped = true;
      },
      close() {
        stopped = true;
      },
    };
  };
}

const flatScreen = {
  bounds: async () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
  cursor: async () => ({ x: 0, y: 0 }),
  frame: async () => "",
  crop: async () => "",
};
const flatRunner = { act: async () => "Done" };

function start(overrides = {}) {
  const sent = [];
  const server = createServer({
    provider: { id: "fake", model: "fake-1", key: "" },
    createSession: stubEngine(),
    send: (message) => sent.push(message),
    ...overrides,
  });
  return { server, sent };
}

async function open(server) {
  await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 1 },
  });
  await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "session/new",
    params: { cwd: process.cwd(), mcpServers: [] },
  });
  return [...server.sessions.keys()].pop();
}

const prompt = (server, id, sessionId, text) =>
  server.handle({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text }] },
  });

test("initialize answers protocol 1 with no auth and no load", async () => {
  const { server, sent } = start();
  await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 1, clientCapabilities: {} },
  });
  const result = sent[0].result;
  assert.equal(result.protocolVersion, 1);
  assert.equal(result.agentCapabilities.loadSession, false);
  assert.deepEqual(result.authMethods, []);
  assert.equal(result.agentInfo.name, "opensky");
});

test("a relative cwd is refused, an absolute one opens a session", async () => {
  const { server, sent } = start();
  await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "session/new",
    params: { cwd: "relative/path" },
  });
  assert.equal(sent[0].error.code, -32602);

  await server.handle({
    jsonrpc: "2.0",
    id: 2,
    method: "session/new",
    params: { cwd: process.cwd() },
  });
  assert.match(sent[1].result.sessionId, /^sess_/);
});

test("a prompt streams a thought, the answer, and ends the turn", async () => {
  const { server, sent } = start();
  const sessionId = await open(server);
  sent.length = 0;
  await prompt(server, 3, sessionId, "hi");
  assert.deepEqual(kinds(sent), ["agent_thought_chunk", "agent_message_chunk"]);
  assert.equal(updates(sent)[0].content.text, "Thinking about hi");
  assert.equal(updates(sent)[1].content.text, "answer to hi");
  assert.equal(sent.find((m) => m.id === 3).result.stopReason, "end_turn");
});

test("a guarded batch asks first, and allow-once runs it", async () => {
  const { server, sent } = start();
  const sessionId = await open(server);
  sent.length = 0;

  const turn = prompt(server, 4, sessionId, "click it");
  const permission = await nextPermission(sent);
  assert.deepEqual(
    permission.params.options.map((o) => o.kind),
    ["allow_once", "allow_always", "reject_once"],
  );
  assert.match(permission.params.toolCall.title, /click/i);
  assert.deepEqual(permission.params.toolCall.rawInput.steps[0], {
    action: "click",
    x: 500,
    y: 500,
  });

  await server.handle({
    jsonrpc: "2.0",
    id: permission.id,
    result: { outcome: "selected", optionId: "allow-once" },
  });
  await turn;

  const call = updates(sent).find((u) => u.sessionUpdate === "tool_call");
  assert.equal(call.status, "in_progress");
  assert.equal(call.title, "click 500, 500");
  const answer = updates(sent).find(
    (u) => u.sessionUpdate === "agent_message_chunk",
  );
  assert.equal(answer.content.text, "answer to click it");
});

test("a refusal stops the batch before any input", async () => {
  const { server, sent } = start();
  const sessionId = await open(server);
  sent.length = 0;

  const turn = prompt(server, 5, sessionId, "click it");
  const permission = await nextPermission(sent);
  await server.handle({
    jsonrpc: "2.0",
    id: permission.id,
    result: { outcome: "selected", optionId: "reject-once" },
  });
  await turn;

  const answer = updates(sent).find(
    (u) => u.sessionUpdate === "agent_message_chunk",
  );
  assert.match(answer.content.text, /refused/);
  assert.equal(
    updates(sent).find((u) => u.sessionUpdate === "tool_call"),
    undefined,
  );
});

test("allow-always covers the session and nothing else", async () => {
  const { server, sent } = start();
  const sessionId = await open(server);
  sent.length = 0;

  const turn = prompt(server, 6, sessionId, "click it");
  const permission = await nextPermission(sent);
  await server.handle({
    jsonrpc: "2.0",
    id: permission.id,
    result: { outcome: "selected", optionId: "allow-always" },
  });
  await turn;
  assert.equal(server.sessions.get(sessionId).allowAll, true);

  sent.length = 0;
  await prompt(server, 7, sessionId, "click again");
  assert.equal(requests(sent).length, 0);

  // A second session starts closed again.
  const other = await open(server);
  assert.equal(server.sessions.get(other).allowAll, false);
});

test("cancel ends a turn that is waiting on a person", async () => {
  const { server, sent } = start();
  const sessionId = await open(server);
  sent.length = 0;

  const turn = prompt(server, 8, sessionId, "click it");
  await nextPermission(sent);
  await server.handle({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId },
  });
  await turn;
  assert.equal(sent.find((m) => m.id === 8).result.stopReason, "cancelled");
});

test("a second prompt in one session is refused, not queued", async () => {
  const { server, sent } = start();
  const sessionId = await open(server);
  server.sessions.get(sessionId).session.run = (text) =>
    new Promise((resolve) => setTimeout(() => resolve({ ok: true, text }), 60));
  sent.length = 0;
  const first = prompt(server, 9, sessionId, "one");
  await prompt(server, 10, sessionId, "two");
  assert.equal(sent.find((m) => m.id === 10).error.code, -32000);
  await first;
});

test("an unknown session and an unknown method both answer", async () => {
  const { server, sent } = start();
  await prompt(server, 11, "sess_missing", "hi");
  assert.equal(sent[0].error.code, -32002);

  await server.handle({
    jsonrpc: "2.0",
    id: 12,
    method: "fs/read_text_file",
    params: {},
  });
  assert.equal(sent[1].error.code, -32601);
});

test("the real engine runs a built-in command with no model and no approval", async () => {
  const { server, sent } = start({
    provider: { missing: Error("no provider") },
    createSession,
    engine: {
      createScreen: () => flatScreen,
      createRunner: () => flatRunner,
      driver: { typing: () => false, active: () => null, enterHeld: false },
    },
  });
  const sessionId = await open(server);
  sent.length = 0;
  await prompt(server, 13, sessionId, "scroll down");
  const call = updates(sent).find((u) => u.sessionUpdate === "tool_call");
  assert.equal(call.rawInput.steps[0].action, "scroll");
  assert.equal(requests(sent).length, 0);
  const answer = updates(sent).find(
    (u) => u.sessionUpdate === "agent_message_chunk",
  );
  assert.match(answer.content.text, /Done|scroll/i);
  assert.equal(sent.find((m) => m.id === 13).result.stopReason, "end_turn");
});

test("a title names the action and what it touches", () => {
  assert.equal(
    stepTitle({ action: "click", x: 500.4, y: 99.6 }),
    "click 500, 100",
  );
  assert.equal(stepTitle({ action: "type", text: "hello" }), 'type "hello"');
  assert.equal(stepTitle({ action: "scroll", dy: -400 }), "scroll -400");
  assert.equal(
    stepTitle({ action: "double_click", x: 1, y: 2 }),
    "double click 1, 2",
  );
  assert.equal(
    batchTitle([
      { action: "open", text: "chrome" },
      { action: "press", text: "ctrl+l" },
    ]),
    'open "chrome" → press "ctrl+l"',
  );
  assert.equal(OPTIONS.length, 3);
});
