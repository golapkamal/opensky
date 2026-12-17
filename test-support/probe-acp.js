// Manual check: talks to bin/opensky-acp.js the way an ACP client does.
//
//   node test-support/probe-acp.js "what is on screen?"
//   node test-support/probe-acp.js --provider ollama "scroll down"
//
// Prints each protocol message it receives. Anything the agent writes that is
// not JSON is a bug: stdout is reserved for the protocol.

const { spawn } = require("node:child_process");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const args = process.argv.slice(2);
const promptAt = args.findIndex((arg) => !arg.startsWith("-"));
const prompt = promptAt >= 0 ? args[promptAt] : "what is on screen?";
const agentArgs = args.filter((_, index) => index !== promptAt);

const child = spawn(
  process.execPath,
  [path.join(ROOT, "bin", "opensky-acp.js"), ...agentArgs],
  {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "inherit"],
  },
);

let buffer = "";
const waiting = new Map();
let nextId = 0;
let sessionId = null;

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      console.log("NOT JSON:", line.slice(0, 200));
      continue;
    }
    if (message.id != null && waiting.has(message.id)) {
      waiting.get(message.id)(message);
      waiting.delete(message.id);
      continue;
    }
    if (message.method === "session/update") {
      const update = message.params.update;
      if (update.sessionUpdate === "agent_message_chunk")
        console.log("answer:", update.content.text.slice(0, 300));
      else if (update.sessionUpdate === "agent_thought_chunk")
        console.log("thought:", update.content.text.slice(0, 120));
      else if (update.sessionUpdate === "tool_call")
        console.log("call:", update.title, "·", update.status);
      else if (update.sessionUpdate === "tool_call_update")
        console.log("call:", update.toolCallId, "·", update.status);
      continue;
    }
    if (message.method === "session/request_permission") {
      console.log(
        "permission:",
        message.params.toolCall.title,
        "→ reject (probe)",
      );
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { outcome: "selected", optionId: "reject-once" },
        }) + "\n",
      );
      continue;
    }
    console.log("other:", line.slice(0, 200));
  }
});

const send = (method, params) =>
  new Promise((resolve) => {
    const id = ++nextId;
    waiting.set(id, resolve);
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
    );
  });

(async () => {
  const init = await send("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
  });
  console.log(
    "initialize:",
    init.result.agentInfo.name,
    "v" + init.result.protocolVersion,
  );

  const session = await send("session/new", { cwd: ROOT, mcpServers: [] });
  sessionId = session.result.sessionId;
  console.log("session:", sessionId);

  const turn = await send("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: prompt }],
  });
  console.log(
    "stopReason:",
    turn.result?.stopReason || JSON.stringify(turn.error),
  );

  child.stdin.end();
  child.kill();
})();
