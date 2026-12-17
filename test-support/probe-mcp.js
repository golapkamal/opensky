// Manual check: speaks MCP to bin/opensky-bridge.js --mcp the way an agent
// would, and prints each answer. Read-only calls only.
//
//   node test-support/probe-mcp.js screen
//   node test-support/probe-mcp.js screenshot --out build/screen.jpg
//   node test-support/probe-mcp.js desktop '{"steps":[{"action":"label","x":500,"y":500,"text":"hi"}],"confirm":true}'

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const [name = "screen", ...rest] = process.argv.slice(2);
const outIndex = rest.indexOf("--out");
const out = outIndex >= 0 ? rest[outIndex + 1] : null;
const raw = rest.filter((_, i) => i !== outIndex && i !== outIndex + 1)[0];

const child = spawn(
  process.execPath,
  [path.join(ROOT, "bin", "opensky-bridge.js"), "--mcp"],
  { cwd: ROOT, stdio: ["pipe", "pipe", "inherit"] },
);
child.on("error", (e) => {
  console.error("spawn failed:", e.message);
  process.exit(1);
});

let buffer = "";
const waiting = new Map();
let nextId = 0;

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (waiting.has(message.id)) {
      waiting.get(message.id)(message);
      waiting.delete(message.id);
      continue;
    }
    console.log("notification:", line.slice(0, 200));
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
    protocolVersion: "2025-06-18",
    clientInfo: { name: "probe", version: "1" },
    capabilities: {},
  });
  console.log(
    "initialize:",
    init.result.serverInfo.name,
    init.result.protocolVersion,
  );

  const list = await send("tools/list", {});
  console.log("tools:", list.result.tools.map((t) => t.name).join(", "));

  const call = await send("tools/call", {
    name,
    arguments: raw ? JSON.parse(raw) : {},
  });
  const blocks = call.result.content;
  for (const block of blocks) {
    if (block.type === "image") {
      console.log("image:", block.mimeType, block.data.length, "base64 chars");
      if (out) {
        fs.writeFileSync(out, Buffer.from(block.data, "base64"));
        console.log("wrote", out, fs.statSync(out).size, "bytes");
      }
    } else {
      console.log(block.text.slice(0, 600));
    }
  }
  if (call.result.isError) process.exitCode = 1;

  child.stdin.end();
  child.kill();
})();
