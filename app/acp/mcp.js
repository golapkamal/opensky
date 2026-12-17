// A Model Context Protocol server over stdio, backed by the desktop tools.
//
// MCP frames messages as one JSON object per line, so a pipe is enough. The
// server advertises tools only; it never asks for permissions because nothing
// in this process can show a prompt. See app/acp/tools.js for the confirm rule.
//
// Run directly: node app/acp/mcp.js

const { createInterface } = require("node:readline");
const { createDesktop } = require("./tools");

// The revisions this server understands. Echo the client's when it is one of
// them, otherwise answer with the newest and let it decide.
const PROTOCOL = "2025-06-18";
const KNOWN = new Set([PROTOCOL, "2025-03-26", "2024-11-05", "2024-10-07"]);

const INSTRUCTIONS = [
  "OpenSky gives you the desktop of this computer.",
  "Call screenshot first, then desktop with 1 to 8 steps. Positions and sizes use 0 to 1000 on each axis, and the pointer is where the last step left it.",
  "Steps that click, type, press a shortcut or open an app change the machine, so ask the user before them and repeat the call with confirm: true.",
  "Built-in commands such as scroll down or open downloads run without a model through the command tool.",
].join(" ");

// MCP content block for a data URL image.
function imageBlock(dataUrl) {
  const match = /^data:(image\/[a-z]+);base64,(.+)$/s.exec(dataUrl || "");
  if (!match) return null;
  return { type: "image", mimeType: match[1], data: match[2] };
}

function createServer({ desktop, output, version = "1.0.0" }) {
  const send = (message) => output.write(JSON.stringify(message) + "\n");
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message, data) =>
    send({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data ? { data } : {}) },
    });

  const handlers = {
    initialize(params = {}) {
      const asked = params.protocolVersion;
      return {
        protocolVersion: KNOWN.has(asked) ? asked : PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: "opensky-desktop",
          title: "OpenSky desktop",
          version,
        },
        instructions: INSTRUCTIONS,
      };
    },
    ping: () => ({}),
    "tools/list": () => ({ tools: desktop.tools }),
    async "tools/call"(params = {}) {
      const { name, arguments: args } = params;
      try {
        const result = await desktop.call(name, args || {});
        const content = [];
        if (result?.image) {
          const block = imageBlock(result.image);
          if (block) content.push(block);
          content.push({
            type: "text",
            text: result.note || "Screen captured.",
          });
          delete result.image;
          content.push({ type: "text", text: JSON.stringify(result) });
          return { content };
        }
        content.push({
          type: "text",
          text: JSON.stringify(result ?? { ok: true }),
        });
        return { content };
      } catch (e) {
        return {
          content: [{ type: "text", text: e.message || String(e) }],
          isError: true,
        };
      }
    },
    "resources/list": () => ({ resources: [] }),
    "prompts/list": () => ({ prompts: [] }),
  };

  async function handle(message) {
    if (!message || typeof message !== "object") return;
    const { id, method, params } = message;
    // Notifications carry no id and never get an answer.
    if (id === undefined || id === null) {
      if (method === "notifications/initialized") return;
      return;
    }
    const handler = handlers[method];
    if (!handler) {
      // Unknown methods, including OpenCode's newer server/discover probe,
      // must end in an error so the client falls back to initialize.
      fail(id, -32601, "Method not found: " + method);
      return;
    }
    try {
      reply(id, await handler(params));
    } catch (e) {
      fail(id, e.rpc ? -32602 : -32603, e.message || String(e));
    }
  }

  return { handle };
}

async function main({ input = process.stdin, output = process.stdout } = {}) {
  const desktop = createDesktop({
    approveAll: process.env.OPENSKY_MCP_APPROVE_ALL === "1",
  });
  const server = createServer({ desktop, output });
  const lines = createInterface({
    input,
    terminal: false,
    crlfDelay: Infinity,
  });
  lines.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      output.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }) + "\n",
      );
      return;
    }
    server.handle(message);
  });
  // The pipe closing is the client saying goodbye, so there is nothing left to
  // serve. Resolving here keeps the caller from exiting while messages stream.
  await new Promise((resolve) => lines.on("close", resolve));
  desktop.close();
}

if (require.main === module) main();

module.exports = { createServer, main, INSTRUCTIONS, PROTOCOL };
