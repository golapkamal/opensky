// An Agent Client Protocol server that puts Opensky on the agent side.
//
// This is the opposite direction from app/acp/tools.js: the client owns the
// conversation, and Opensky keeps the model connection, the batch review and
// the desktop. A prompt becomes one session.run(), every emit() becomes a
// session/update notification, and a guarded batch becomes a
// session/request_permission round trip.
//
// The engine is the same one the app and bin/opensky-cli.js use, so there is no
// second action loop here and no Electron.

const { createSession: realSession } = require("../headless/cli");
const path = require("node:path");

const PROTOCOL_VERSION = 1;

// The three answers a permission request needs. `allow_always` lasts for the
// session, never for the process, and never for another session.
const OPTIONS = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  {
    optionId: "allow-always",
    name: "Always allow this session",
    kind: "allow_always",
  },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

const CAPABILITIES = {
  loadSession: false,
  promptCapabilities: { image: false, audio: false, embeddedContext: false },
};

// What a person needs to recognise the batch: the action, then the thing it
// touches. Coordinates are on the same 0 to 1000 scale the app uses.
function stepTitle({ action, x, y, w, h, text, dy }) {
  const name = String(action).replaceAll("_", " ");
  if (text && ["open", "type", "press", "label"].includes(action))
    return name + " " + JSON.stringify(text).slice(0, 60);
  if (action === "scroll" && dy != null) return name + " " + dy;
  if (x != null)
    return (
      name +
      " " +
      Math.round(x) +
      ", " +
      Math.round(y) +
      (w != null ? " " + Math.round(w) + "×" + Math.round(h) : "")
    );
  return name;
}

const batchTitle = (steps) => steps.map(stepTitle).join(" → ").slice(0, 160);

function createServer({
  provider,
  send,
  allowAll = false,
  createSession = realSession,
  engine = {},
} = {}) {
  const sessions = new Map();
  const permissions = new Map();
  let nextSession = 0;
  let nextRequest = 0;

  const notify = (entry, update) =>
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: entry.id, update },
    });

  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) =>
    send({ jsonrpc: "2.0", id, error: { code, message } });

  // One tool call per batch. The first event after it closes it, because the
  // engine reports a batch as a whole and has no per-step result.
  function settleCall(entry, status) {
    const call = entry.call;
    if (!call) return;
    entry.call = null;
    notify(entry, {
      sessionUpdate: "tool_call_update",
      toolCallId: call.id,
      status,
    });
  }

  function onEvent(entry, event) {
    if (!event) return;
    if (event.type === "action") {
      settleCall(entry, "completed");
      const id = entry.id + ":call-" + ++entry.calls;
      entry.call = { id };
      notify(entry, {
        sessionUpdate: "tool_call",
        toolCallId: id,
        title: batchTitle(event.steps),
        kind: "other",
        status: "in_progress",
        rawInput: { steps: event.steps },
      });
      return;
    }
    if (event.type === "mark") {
      notify(entry, {
        sessionUpdate: "tool_call",
        toolCallId: entry.id + ":mark-" + ++entry.calls,
        title: stepTitle(event) + (event.text ? " “" + event.text + "”" : ""),
        kind: "other",
        status: "completed",
        rawInput: { x: event.x, y: event.y, text: event.text },
      });
      return;
    }
    if (event.type === "status") {
      // Progress, not the answer: a thought chunk keeps it out of the reply.
      notify(entry, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: event.text },
      });
      return;
    }
    if (event.type === "done") {
      settleCall(entry, "completed");
      if (event.text)
        notify(entry, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: event.text },
        });
      return;
    }
    if (event.type === "error") {
      settleCall(entry, "failed");
      notify(entry, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: event.message || "Failed." },
      });
    }
  }

  // The engine asks before a batch that changes the desktop. The answer comes
  // from the client, so the person sees the same gate the app shows.
  function ask(entry, steps) {
    if (entry.allowAll) return Promise.resolve();
    const id = "perm-" + ++nextRequest;
    const toolCallId = entry.call?.id || entry.id + ":call-pending";
    return new Promise((resolve, reject) => {
      permissions.set(id, { entry, resolve, reject });
      entry.pending = id;
      send({
        jsonrpc: "2.0",
        id,
        method: "session/request_permission",
        params: {
          sessionId: entry.id,
          toolCall: {
            toolCallId,
            title: "Approve: " + batchTitle(steps),
            kind: "other",
            rawInput: { steps },
          },
          options: OPTIONS,
        },
      });
    }).then((outcome) => {
      if (outcome?.outcome === "cancelled") throw Error("Cancelled");
      if (outcome?.optionId === "allow-always") entry.allowAll = true;
      if (outcome?.optionId === "reject-once" || !outcome?.optionId)
        throw Error("The person refused this step.");
    });
  }

  function openSession(id, cwd) {
    const entry = {
      id,
      cwd,
      call: null,
      calls: 0,
      allowAll,
      pending: null,
      session: null,
    };
    entry.session = createSession({
      provider,
      emit: (event) => onEvent(entry, event),
      approve: (steps) => ask(entry, steps),
      ...engine,
    });
    sessions.set(id, entry);
    return entry;
  }

  function cancel(entry) {
    // A prompt waiting on a person must not hold the turn open.
    if (entry.pending) {
      const waiting = permissions.get(entry.pending);
      if (waiting) {
        permissions.delete(entry.pending);
        waiting.resolve({ outcome: "cancelled" });
      }
      entry.pending = null;
    }
    entry.session.cancel();
  }

  async function prompt(entry, params, id) {
    if (entry.running)
      return fail(id, -32000, "This session is already answering a prompt.");
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const text = blocks
      .filter((block) => block && block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (!text) return fail(id, -32602, "Expected a text prompt.");
    entry.running = true;
    try {
      const result = await entry.session.run(text);
      reply(id, {
        stopReason:
          result?.ok === false && result.cancelled ? "cancelled" : "end_turn",
      });
    } catch (e) {
      fail(id, -32603, e.message || String(e));
    } finally {
      entry.running = false;
      settleCall(entry, "completed");
    }
  }

  const handlers = {
    initialize(params = {}) {
      // This server speaks v1 only, so a client asking for another version
      // learns that from the answer and decides whether it can continue.
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: CAPABILITIES,
        authMethods: [],
        agentInfo: {
          name: "opensky",
          title: "Opensky",
          version: describeVersion(),
        },
      };
    },
    authenticate: () => ({}),
    "session/new"(params = {}) {
      const cwd = params.cwd;
      if (typeof cwd !== "string" || !path.isAbsolute(cwd))
        throw invalid("cwd must be an absolute path.");
      const id = "sess_" + ++nextSession;
      openSession(id, cwd);
      return { sessionId: id };
    },
  };

  async function handle(message) {
    if (!message || typeof message !== "object") return;
    const { id, method, params } = message;

    // A response to one of our permission requests.
    if (method === undefined && id !== undefined) {
      const waiting = permissions.get(id);
      if (!waiting) return;
      permissions.delete(id);
      waiting.entry.pending = null;
      const result = message.result;
      const outcome = result?.outcome;
      waiting.resolve(
        outcome === "selected"
          ? { outcome: "selected", optionId: result.optionId }
          : outcome === "cancelled"
            ? { outcome: "cancelled" }
            : { outcome: "cancelled" },
      );
      return;
    }

    if (id === undefined || id === null) {
      if (method === "session/cancel") {
        const entry = sessions.get(params?.sessionId);
        if (entry) cancel(entry);
      }
      return;
    }

    if (method === "session/prompt") {
      const entry = sessions.get(params?.sessionId);
      if (!entry) return fail(id, -32002, "Unknown session.");
      return prompt(entry, params, id);
    }

    const handler = handlers[method];
    if (!handler) return fail(id, -32601, "Method not found: " + method);
    try {
      reply(id, await handler(params));
    } catch (e) {
      fail(id, e.rpc ?? -32603, e.message || String(e));
    }
  }

  return {
    handle,
    sessions,
    close() {
      for (const entry of sessions.values()) entry.session.close();
      sessions.clear();
    },
  };
}

const invalid = (message) => Object.assign(Error(message), { rpc: -32602 });
const describeVersion = () => require("../../package.json").version;

module.exports = {
  createServer,
  stepTitle,
  batchTitle,
  OPTIONS,
  PROTOCOL_VERSION,
};
