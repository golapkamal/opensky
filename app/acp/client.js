// A small Agent Client Protocol client.
//
// ACP lets an editor host an agent over stdio. The client owns the screen, the
// session and the prompts; the agent brings the model and its own tools. A
// client may also hand the agent extra tools by listing an MCP server on
// session/new, which is exactly what this one does: the agent gets the OpenSky
// desktop tools from app/acp/mcp.js.
//
// Only the parts a client must implement are here: initialize, session/new,
// session/prompt, session/cancel, update notifications and permission
// requests. File system and terminal capabilities are not advertised, so the
// agent is told no.

const { spawn, execFileSync } = require("node:child_process");
const path = require("node:path");

const PROTOCOL_VERSION = 1;

// On Windows a .cmd or .bat shim cannot start without a shell, and Node 22
// refuses to try. Resolve the real executable first so no shell is involved.
// where.exe lists every name in PATHEXT order, and on Windows that starts with
// the extensionless shim an npm bin folder ships for Git Bash. Node cannot run
// that file, so the order is re-sorted: a real .exe wins, then the .cmd shim.
function executableRank(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".exe") return 0;
  if (ext === ".cmd" || ext === ".bat") return 1;
  if (ext === ".com") return 2;
  if (!ext) return 4;
  return 3;
}

function resolveExecutable(command, env = process.env) {
  if (path.isAbsolute(command)) return command;
  try {
    const finder = process.platform === "win32" ? "where.exe" : "which";
    const out = execFileSync(finder, [command], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const found = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((file, index) => ({ file, index }))
      .sort(
        (a, b) =>
          executableRank(a.file) - executableRank(b.file) || a.index - b.index,
      )
      .map((entry) => entry.file);
    if (found.length) return found[0];
  } catch {
    // Not on PATH. spawn() reports it in a way the caller can show.
  }
  return command;
}

// An agent command written as one string keeps its arguments after the first
// word, so `--agent "opencode acp"` works without quoting rules.
function splitCommand(spec) {
  const parts = String(spec).match(/"[^"]*"|\S+/g) || [];
  const clean = parts.map((part) => part.replace(/^"|"$/g, ""));
  return { command: clean[0], args: clean.slice(1) };
}

function createAgent({
  command = "opencode",
  args = ["acp"],
  cwd = process.cwd(),
  env = process.env,
  onUpdate = () => {},
  onPermission = async () => ({ outcome: "cancelled" }),
  onStderr = () => {},
  onExit = () => {},
  spawn: run = spawn,
} = {}) {
  const exe = resolveExecutable(command, env);
  const shim = process.platform === "win32" && /\.(cmd|bat)$/i.test(exe);
  const child = shim
    ? run("cmd.exe", ["/d", "/s", "/c", exe, ...args], {
        cwd,
        env,
        windowsVerbatimArguments: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    : run(exe, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

  let nextId = 0;
  const pending = new Map();
  let buffered = "";
  let closed = false;
  let sessionId = null;
  const listeners = new Set();

  const write = (message) => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + "\n");
  };

  function settle(id, ok, value) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(value);
    else
      entry.reject(
        Object.assign(Error(value?.message || "Agent error"), { data: value }),
      );
  }

  async function incoming(message) {
    // Agent to client request.
    if (message.id !== undefined && message.method) {
      try {
        if (message.method === "session/request_permission") {
          const answer = await onPermission(message.params);
          write({ jsonrpc: "2.0", id: message.id, result: answer });
          return;
        }
        // Anything else is a capability this client does not have.
        write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Unsupported: " + message.method },
        });
      } catch (e) {
        write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32603, message: e.message },
        });
      }
      return;
    }
    if (message.method === "session/update") {
      const { sessionId: id, update } = message.params || {};
      if (update) for (const fn of listeners) fn(id, update);
      onUpdate(id, update);
      return;
    }
    if (
      message.id !== undefined &&
      ("result" in message || "error" in message)
    ) {
      settle(message.id, !message.error, message.error || message.result);
    }
  }

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    // One JSON object per line, as ACP defines on stdio.
    let index;
    while ((index = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, index).trim();
      buffered = buffered.slice(index + 1);
      if (!line) continue;
      try {
        incoming(JSON.parse(line));
      } catch (e) {
        onStderr("Protocol error: " + e.message + " · " + line.slice(0, 200));
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => onStderr(chunk));
  child.on("error", (e) => {
    closed = true;
    for (const [id] of pending) settle(id, false, { message: e.message });
    onExit(e, null);
  });
  child.on("close", (code, signal) => {
    closed = true;
    for (const [id] of pending)
      settle(id, false, { message: "Agent closed (code " + code + ")" });
    onExit(null, { code, signal });
  });

  function request(method, params) {
    return new Promise((resolve, reject) => {
      if (closed) return reject(Error("Agent is closed"));
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      write({ jsonrpc: "2.0", id, method, params });
    });
  }

  return {
    child,
    get id() {
      return sessionId;
    },
    // Subscribe to session/update for the life of the agent.
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async initialize(capabilities = {}) {
      const result = await request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...capabilities,
        },
      });
      return result;
    },
    async newSession({
      cwd: workdir = cwd,
      mcpServers = [],
      configOptions = [],
    } = {}) {
      const result = await request("session/new", {
        cwd: path.resolve(workdir),
        mcpServers,
        ...(configOptions.length ? { configOptions } : {}),
      });
      sessionId = result?.sessionId || null;
      if (!sessionId) throw Error("Agent returned no session id");
      return result;
    },
    // Pick a value the agent listed on its own configOptions, such as a model.
    async setConfig(configId, value) {
      if (!sessionId) throw Error("Create a session first");
      return request("session/set_config_option", {
        sessionId,
        configId,
        value,
      });
    },
    async loadSession({ sessionId: id, cwd: workdir = cwd, mcpServers = [] }) {
      const result = await request("session/load", {
        sessionId: id,
        cwd: path.resolve(workdir),
        mcpServers,
      });
      sessionId = id;
      return result;
    },
    async prompt(text) {
      if (!sessionId) throw Error("Create a session first");
      const result = await request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      });
      return result;
    },
    cancel() {
      if (!sessionId) return;
      write({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId },
      });
    },
    request,
    close() {
      closed = true;
      try {
        child.stdin.end();
      } catch {
        // Already gone.
      }
      if (!child.killed) child.kill();
    },
  };
}

module.exports = {
  createAgent,
  resolveExecutable,
  splitCommand,
  PROTOCOL_VERSION,
};
