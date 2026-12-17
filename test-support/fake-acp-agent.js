// A tiny ACP agent used by test/acp-client.test.js. It answers the three
// methods a client needs, streams two chunks and asks for permission once, so
// the client's framing, update routing and permission reply all get exercised
// without a model or a network.

const readline = require("node:readline");

const out = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

const PERMISSION_ID = 4242;
let promptId = null;
let model = "model-a";

const MODEL_OPTION = () => ({
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: model,
  options: [
    { value: "model-a", name: "Model A" },
    { value: "model-b", name: "Model B" },
  ],
});

const chunk = (text) =>
  out({
    method: "session/update",
    params: {
      sessionId: "sess_fake",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });

const lines = readline.createInterface({
  input: process.stdin,
  terminal: false,
});

lines.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);

  // The client's answer to the permission request this agent sent.
  if (message.id === PERMISSION_ID) {
    const chosen = message.result?.outcome?.optionId || "none";
    chunk(" permitted:" + chosen);
    if (promptId != null)
      out({ id: promptId, result: { stopReason: "end_turn" } });
    promptId = null;
    return;
  }

  if (message.method === "initialize") {
    out({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: true },
        },
        authMethods: [],
      },
    });
    return;
  }

  if (message.method === "session/new") {
    const count = (message.params?.mcpServers || []).length;
    out({
      id: message.id,
      result: { sessionId: "sess_fake", configOptions: [MODEL_OPTION()] },
    });
    chunk("mcp:" + count + " ");
    return;
  }

  if (message.method === "session/set_config_option") {
    const { configId, value } = message.params || {};
    // An agent keeps the value it had when the new one makes no sense.
    if (configId === "model" && ["model-a", "model-b"].includes(value))
      model = value;
    out({ id: message.id, result: { configOptions: [MODEL_OPTION()] } });
    return;
  }

  if (message.method === "session/prompt") {
    promptId = message.id;
    chunk("hello");
    out({
      id: PERMISSION_ID,
      method: "session/request_permission",
      params: {
        sessionId: "sess_fake",
        toolCall: { toolCallId: "call_1", title: "Click Download" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return;
  }

  if (message.method === "session/cancel") return;
});
