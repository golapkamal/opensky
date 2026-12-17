#!/usr/bin/env node
// Opensky as an Agent Client Protocol agent.
//
//   opensky-acp --provider openrouter
//   opensky-acp --provider ollama --model qwen3-vl:2b-instruct
//   opensky-acp --provider custom --model vendor/model --yes
//
// The client owns the conversation and shows the approval prompt; Opensky
// keeps the model connection and the desktop. stdout carries protocol messages
// only, so every log line goes to stderr.

const { createInterface } = require("node:readline");
const { takeProviderEnvironment } = require("../app/providers");
const { selectProvider, providers } = require("../app/headless/cli");
const { createServer } = require("../app/acp/server");
const VERSION = require("../package.json").version;

function usage() {
  return `Opensky ACP agent ${VERSION}

Usage: opensky-acp [options]

Runs an Agent Client Protocol server on stdin and stdout. The client starts it
and never types into a terminal.

  --provider <id>  ${Object.keys(providers).join(", ")}
  --model <id>     Model ID. Defaults depend on the provider.
  --slow           Move the pointer slowly.
  --yes            Allow every guarded batch without asking the client
  -h, --help       Show this help.

Keys come from the environment, the same ones bin/opensky-cli.js reads:
${Object.values(providers)
  .filter((entry) => entry.env)
  .map(
    (entry) => "  " + entry.env + (entry.key ? " (+ " + entry.key + ")" : ""),
  )
  .join("\n")}

Choose a provider for a model this machine can reach. Built-in commands such
as "scroll down" work with no provider at all.
`;
}

function parse(argv) {
  const options = { slow: false, yes: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--provider" || arg === "--model") {
      const value = argv[++i];
      if (value === undefined) throw Error(arg + " needs a value");
      options[arg.slice(2)] = value;
    } else if (arg === "--slow") options.slow = true;
    else if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw Error("Unknown option " + arg);
  }
  return options;
}

// A provider failure is not fatal: a built-in command still runs, and the
// client learns why a model request failed when it sends one.
function resolveProvider(options, env) {
  const settings = takeProviderEnvironment(env);
  try {
    return { provider: selectProvider(options, settings), settings };
  } catch (e) {
    if (e.unconfigured) return { provider: { missing: e }, settings };
    throw e;
  }
}

async function main({ argv = process.argv.slice(2), env = process.env } = {}) {
  let options;
  try {
    options = parse(argv);
  } catch (e) {
    process.stderr.write(e.message + "\n\n" + usage());
    return 2;
  }
  if (options.help) {
    process.stdout.write(usage());
    return 0;
  }

  const { provider } = resolveProvider(options, env);
  process.stderr.write(
    "opensky acp · " +
      (provider.missing
        ? "no provider configured · built-in commands only"
        : provider.id + " · " + provider.model) +
      "\n",
  );

  const send = (message) =>
    process.stdout.write(JSON.stringify(message) + "\n");
  const server = createServer({
    provider,
    send,
    allowAll: options.yes,
    engine: { slow: options.slow },
  });

  const lines = createInterface({
    input: process.stdin,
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
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    server.handle(message).catch((e) =>
      send({
        jsonrpc: "2.0",
        id: message?.id ?? null,
        error: { code: -32603, message: e.message || String(e) },
      }),
    );
  });

  // The pipe closing is the client saying goodbye.
  await new Promise((resolve) => lines.on("close", resolve));
  server.close();
  return 0;
}

if (require.main === module)
  main().then(
    (code) => process.exit(code || 0),
    (e) => {
      process.stderr.write("acp failed · " + (e.message || e) + "\n");
      process.exit(1);
    },
  );

module.exports = { parse, resolveProvider, usage, main };
