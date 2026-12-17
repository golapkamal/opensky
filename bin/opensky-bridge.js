#!/usr/bin/env node
// OpenSky bridge · host an ACP agent and lend it this computer's desktop.
//
//   opensky-bridge "open chrome and check the reviews"     one prompt
//   opensky-bridge                                         talk in a loop
//   opensky-bridge --probe                                 handshake only
//   opensky-bridge --mcp                                   MCP server on stdio
//   opensky-bridge --print-config                          opencode.jsonc snippet
//
// The agent is `opencode acp` unless --agent says otherwise. Any ACP agent
// works, because the desktop arrives over MCP and ACP is what carries the
// conversation.

const path = require("node:path");
const readline = require("node:readline");
const { createAgent, splitCommand } = require("../app/acp/client");

const ROOT = path.join(__dirname, "..");
const MCP_ENTRY = path.join(ROOT, "app", "acp", "mcp.js");
const VERSION = require("../package.json").version;

const dim = (text) => "\u001b[2m" + text + "\u001b[0m";
const bold = (text) => "\u001b[1m" + text + "\u001b[0m";

function usage() {
  return `OpenSky bridge ${VERSION}

Usage: opensky-bridge [options] [prompt ...]

  --agent <cmd>   ACP agent to host. Default: "opencode acp"
  --cwd <dir>     Working directory for the session. Default: this folder
  --model <id>    Model the agent should use for this session
  --models        List the models the agent offers, then exit
  --yes           Allow every permission request without asking
  --json          Print raw ACP updates as NDJSON
  --thoughts      Show the agent's thinking chunks
  --probe         Initialize, create a session, report, exit
  --mcp           Run the desktop MCP server on stdio
  --print-config  Print the opencode.jsonc snippet for a direct connection
  -h, --help      This text

Inside the loop: Ctrl+C cancels the current turn, /exit quits.
`;
}

function parse(argv) {
  const options = {
    agent: process.env.OPENSKY_AGENT || "opencode acp",
    cwd: process.cwd(),
    model: process.env.OPENSKY_MODEL || null,
    models: false,
    yes: false,
    json: false,
    thoughts: false,
    probe: false,
    mcp: false,
    config: false,
    help: false,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw Error(arg + " needs a value");
      return value;
    };
    if (arg === "--agent") options.agent = next();
    else if (arg === "--cwd") options.cwd = path.resolve(next());
    else if (arg === "--model") options.model = next();
    else if (arg === "--models") options.models = true;
    else if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--thoughts") options.thoughts = true;
    else if (arg === "--probe") options.probe = true;
    else if (arg === "--mcp") options.mcp = true;
    else if (arg === "--print-config") options.config = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("-")) throw Error("Unknown option " + arg);
    else rest.push(arg);
  }
  return { options, prompt: rest.join(" ").trim() };
}

function mcpServerEntry() {
  return {
    name: "opensky",
    command: process.execPath,
    args: [MCP_ENTRY],
    env: [{ name: "OPENSKY_MCP", value: "1" }],
  };
}

function printConfig() {
  const command = process.execPath.replaceAll("\\", "/");
  const entry = MCP_ENTRY.replaceAll("\\", "/");
  console.log(`# direct connection: OpenCode starts the desktop server itself
# add to opencode.jsonc (project) or ~/.config/opencode/opencode.jsonc (global)
{
  "mcp": {
    "servers": {
      "opensky": {
        "type": "local",
        "command": [${JSON.stringify(command)}, ${JSON.stringify(entry)}, "--mcp"],
        "codemode": false
      }
    }
  }
}

# codemode stays false so the tools are native and a screenshot reaches the
# model as an image. The default model in OpenCode may not support tools; pick
# one that does, or every call fails with "no endpoints support tool use".

# handoff: let the bridge host OpenCode instead, so clicks ask you first
opensky-bridge "open chrome and scroll down a bit"
opensky-bridge --agent "opencode acp" --yes "screenshot the reviews page"`);
}

function describeTool(update) {
  const kind = update.kind ? dim(" · " + update.kind) : "";
  return "\n" + bold("▸ " + (update.title || update.name || "tool")) + kind;
}

function textOf(content) {
  if (!content) return "";
  if (content.type === "text") return content.text;
  return "";
}

function render(client, options) {
  return (sessionId, update) => {
    if (!update) return;
    if (options.json) {
      process.stdout.write(
        JSON.stringify({ type: "update", sessionId, update }) + "\n",
      );
      return;
    }
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      process.stdout.write(textOf(update.content));
    } else if (kind === "agent_thought_chunk") {
      if (options.thoughts) process.stdout.write(dim(textOf(update.content)));
    } else if (kind === "user_message_chunk") {
      // The agent echoes the prompt; the UI already showed it.
    } else if (kind === "tool_call") {
      process.stdout.write(describeTool(update) + "\n");
    } else if (kind === "tool_call_update") {
      if (update.status && update.status !== "in_progress") {
        const content = (update.content || [])
          .map((c) => c.content)
          .filter(Boolean);
        const text = content.map(textOf).filter(Boolean).join(" ");
        process.stdout.write(
          dim("  " + update.status + (text ? " · " + text.slice(0, 160) : "")) +
            "\n",
        );
      }
    } else if (kind === "plan") {
      const entries = update.entries || [];
      if (entries.length) {
        process.stdout.write(
          "\n" +
            dim(
              entries
                .map((e) => "  " + e.status + " · " + e.content)
                .join("\n"),
            ) +
            "\n",
        );
      }
    }
    // usage_update, session_info_update, available_commands_update and the
    // rest are metadata for a full UI. They stay out of a terminal.
  };
}

// A model the caller named is applied with session/set_config_option after the
// session exists. OpenCode does not advertise session/options, and a client
// must not put initial values on session/new for an agent without it.
async function applyModel(agent, session, wanted) {
  const read = (state) =>
    (state?.configOptions || []).find((option) => option.id === "model");
  let model = read(session);
  if (!model) return null;
  if (!wanted || wanted === model.currentValue) return model;
  try {
    model = read(await agent.setConfig("model", wanted)) || model;
  } catch (e) {
    process.stderr.write(dim("model not set · " + (e.message || e) + "\n"));
  }
  if (model.currentValue !== wanted)
    process.stderr.write(
      dim(
        "model " + wanted + " unavailable · using " + model.currentValue + "\n",
      ),
    );
  return model;
}

async function probe({ options }) {
  const { command, args } = splitCommand(options.agent);
  const agent = createAgent({
    command,
    args,
    cwd: options.cwd,
    onStderr: (text) => process.stderr.write(dim(text)),
    onExit: (error, info) => {
      if (error) process.stderr.write("agent error: " + error.message + "\n");
      else if (info?.code !== 0)
        process.stderr.write("agent exited with code " + info.code + "\n");
    },
  });
  try {
    const init = await agent.initialize();
    console.log("protocol  ", init?.protocolVersion);
    console.log("capabilities", JSON.stringify(init?.agentCapabilities || {}));
    const session = await agent.newSession({
      cwd: options.cwd,
      mcpServers: [mcpServerEntry()],
    });
    console.log("session   ", session.sessionId);
    console.log("agent     ", command + " " + args.join(" "));
    console.log("mcp       ", "opensky → " + MCP_ENTRY);
    const model = await applyModel(agent, session, options.model);
    if (session.configOptions) {
      console.log(
        "options   ",
        session.configOptions.map((o) => o.id).join(", "),
      );
    }
    if (model) console.log("model     ", model.currentValue);
    console.log("\nhandshake ok · the agent accepted the desktop server");
  } finally {
    agent.close();
  }
}

// The agent is the only one that knows which models it can reach, so the list
// comes from a throwaway session rather than a hardcoded guess.
async function listModels({ options }) {
  const { command, args } = splitCommand(options.agent);
  const agent = createAgent({
    command,
    args,
    cwd: options.cwd,
    onStderr: () => {},
  });
  try {
    await agent.initialize();
    const session = await agent.newSession({
      cwd: options.cwd,
      mcpServers: [],
    });
    const model = (session.configOptions || []).find((o) => o.id === "model");
    if (!model) {
      process.stderr.write("this agent does not expose a model selector\n");
      return 1;
    }
    process.stdout.write(model.currentValue + "\n");
    for (const entry of model.options || []) {
      if (entry.options)
        for (const value of entry.options)
          process.stdout.write(value.value + "\n");
      else process.stdout.write(entry.value + "\n");
    }
    return 0;
  } finally {
    agent.close();
  }
}

async function main() {
  let argv;
  try {
    argv = parse(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(e.message + "\n\n" + usage());
    return 2;
  }
  const { options, prompt } = argv;
  if (options.help) {
    process.stdout.write(usage());
    return 0;
  }
  if (options.mcp) {
    await require("../app/acp/mcp").main();
    return 0;
  }
  if (options.config) {
    printConfig();
    return 0;
  }
  if (options.probe) {
    await probe({ options });
    return 0;
  }
  if (options.models) {
    return listModels({ options });
  }

  const lines = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const ask = (question) =>
    new Promise((resolve) =>
      lines.question(question, (answer) => resolve(answer)),
    );

  const { command, args } = splitCommand(options.agent);
  let busy = false;
  // The permission handler is assigned once the readline prompt exists.
  let permissionHandler = async () => ({ outcome: { outcome: "cancelled" } });
  const agent = createAgent({
    command,
    args,
    cwd: options.cwd,
    onPermission: (params) => permissionHandler(params),
    onStderr: (text) => {
      if (!options.json) process.stderr.write(dim(text));
    },
    onExit: (error, info) => {
      if (error) process.stderr.write("agent error: " + error.message + "\n");
      else if (info?.code)
        process.stderr.write("agent exited · code " + info.code + "\n");
      if (busy) {
        busy = false;
        lines.prompt();
      }
    },
  });

  // One listener for the whole session; each turn streams into it.
  agent.on(render(agent, options));

  const permission = async (params) => {
    const view = params?.toolCall || {};
    const options_ = params?.options || [];
    const allow =
      options_.find((o) => o.kind === "allow_once") ||
      options_.find((o) => o.kind === "allow_always");
    const reject =
      options_.find((o) => o.kind === "reject_once") ||
      options_.find((o) => o.kind === "reject_always");
    if (options.yes && allow)
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    process.stdout.write(
      "\n" + bold("Allow? " + (view.title || view.name || "action")) + "\n",
    );
    if (view.rawInput)
      process.stdout.write(
        dim("  " + JSON.stringify(view.rawInput).slice(0, 300)) + "\n",
      );
    options_.forEach((option, index) =>
      process.stdout.write(
        "  " + (index + 1) + ". " + option.name + " · " + option.kind + "\n",
      ),
    );
    const answer = (await ask("Choose a number, Enter to refuse: ")).trim();
    const picked = options_[Number(answer) - 1];
    if (picked)
      return { outcome: { outcome: "selected", optionId: picked.optionId } };
    const fallback =
      reject || options_.find((o) => o.kind.startsWith("reject"));
    return fallback
      ? { outcome: { outcome: "selected", optionId: fallback.optionId } }
      : { outcome: { outcome: "cancelled" } };
  };
  permissionHandler = permission;

  process.stdout.write(
    dim(
      "OpenSky bridge · desktop tools to " +
        command +
        " " +
        args.join(" ") +
        "\n",
    ),
  );

  try {
    await agent.initialize();
    const session = await agent.newSession({
      cwd: options.cwd,
      mcpServers: [mcpServerEntry()],
    });
    process.stdout.write(
      dim("session " + agent.id + " · ctrl+c cancels a turn\n\n"),
    );
    // The agent ignores a model it cannot reach. Saying which one is in use
    // saves a confusing "no tool support" error from a model picked for you.
    const model = await applyModel(agent, session, options.model);
    if (model && !options.json)
      process.stderr.write(dim("model " + model.currentValue + "\n"));

    const send = async (text) => {
      busy = true;
      try {
        const result = await agent.prompt(text);
        const reason = result?.stopReason || "end_turn";
        if (!options.json)
          process.stdout.write("\n" + dim("[" + reason + "]") + "\n");
      } catch (e) {
        // A provider without credentials answers here, not on startup.
        process.stderr.write("turn failed · " + e.message + "\n");
      } finally {
        busy = false;
      }
    };

    if (prompt) {
      await send(prompt);
      return 0;
    }

    lines.on("SIGINT", () => {
      if (busy) agent.cancel();
    });
    for (;;) {
      const text = (await ask("› ")).trim();
      if (!text) continue;
      if (text === "/exit" || text === "exit") break;
      await send(text);
    }
    return 0;
  } finally {
    agent.close();
    lines.close();
  }
}

if (require.main === module)
  main().then(
    (code) => process.exit(code || 0),
    (e) => {
      process.stderr.write("bridge failed · " + (e.message || e) + "\n");
      process.exit(1);
    },
  );

module.exports = { parse, mcpServerEntry, usage, applyModel };
