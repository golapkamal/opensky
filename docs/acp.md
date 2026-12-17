# Agents and the desktop

`opensky-bridge` lends this computer's desktop to an agent you already run. It is plain Node: no Electron, no window, no provider of its own. The model, its keys and its rules stay wherever your agent keeps them.

Two shapes exist, because agents meet desktops from two sides:

| Shape            | Who brings the model          | Who asks the person                |
| ---------------- | ----------------------------- | ---------------------------------- |
| MCP server       | Your agent                    | Your agent's own permission prompt |
| `opensky-bridge` | An ACP agent the bridge hosts | The bridge, in the terminal        |

The desktop tools are the same in both, because both call `app/acp/tools.js`, which wraps the app's tested action loop in `app/headless/runner.js`.

## Give an agent the desktop over MCP

The server speaks MCP on stdio and advertises three tools.

```sh
node bin/opensky-bridge.js --print-config   # the snippet, already filled in
node bin/opensky-bridge.js --mcp            # run it yourself
```

In OpenCode, add the printed block to `opencode.jsonc`:

```jsonc
{
  "mcp": {
    "servers": {
      "opensky": {
        "type": "local",
        "command": [
          "C:/Program Files/nodejs/node.exe",
          "C:/path/to/app/acp/mcp.js",
          "--mcp",
        ],
        "codemode": false,
      },
    },
  },
}
```

`codemode: false` keeps the tools native. They still work through Code Mode, but a screenshot then arrives as text and the model loses the image, and Code Mode is OpenCode's default.

This path brings no model of its own, so the agent's model has to support tool calls. Opensky's own default, `openrouter/google/lyria-4`, does not: it fails with "no endpoints found that support tool use" before the desktop is touched. Pick a model that does.

| Tool         | Answers                                                            |
| ------------ | ------------------------------------------------------------------ |
| `screenshot` | A fresh JPEG of the primary screen, plus its size and the pointer. |
| `screen`     | Screen size and pointer position in pixels. No image.              |
| `desktop`    | Runs 1–8 ordered steps, including waits. Positions use 0 to 1000.  |

The `desktop` schema is the app's own, so a model that learned Opensky already knows it. Steps that click, type, press a shortcut or open an app must carry `confirm: true` on the same call. Without it the server answers `needsConfirmation` and sends no input.

### What `confirm` is and is not

`confirm` is a speed bump for an honest model, not a security boundary. The model can set it, so a page that talks the model into clicking will also talk it into confirming. The boundary has to be on your side of the pipe:

- Keep `permission` in your agent's config set to `ask` for these tools, so a person sees each batch.
- On Windows, an elevated window is out of reach. That is the app's rule, not a bug.
- A tool call that changes the desktop is irreversible from the server's side. There is no undo.

The same rule as the app's approval prompt applies: a person decides, before the input, not after.

## Host an ACP agent

`opensky-bridge` starts an [ACP](https://agentclientprotocol.com) agent, creates a session, and hands it the MCP server above. The agent gets the conversation; the bridge keeps the desktop and the permission prompt.

```sh
npm run acp -- "open chrome and read the reviews"
npm run acp                       # one line per request, /exit to quit
npm run acp -- --probe            # handshake only, no prompt
```

| Option           | Meaning                                                             |
| ---------------- | ------------------------------------------------------------------- |
| `--agent <cmd>`  | The ACP agent to host. Default `opencode acp`.                      |
| `--cwd <dir>`    | Working directory for the session.                                  |
| `--model <id>`   | Model the agent should use. `--models` lists what it offers.        |
| `--yes`          | Answer every permission request with allow. For scripted runs only. |
| `--json`         | Print raw ACP updates as NDJSON.                                    |
| `--thoughts`     | Show the agent's thinking chunks.                                   |
| `--probe`        | Initialize, create a session, report, exit.                         |
| `--mcp`          | Run the desktop server on stdio instead of hosting an agent.        |
| `--print-config` | Print the `opencode.jsonc` block above.                             |

`--model` is applied with `session/set_config_option` after the session exists, because an agent may list models it cannot actually reach. The bridge prints the model it ended up with, so a "no endpoints support tool use" error names the culprit.

Inside the loop, <kbd>Ctrl</kbd>+<kbd>C</kbd> cancels the current turn and `/exit` quits. A cancel leaves the next turn alone: a late failure from the cancelled request does not end it.

## Run Opensky as the agent

The other entry point, `opensky-acp`, speaks ACP on stdio and brings the model itself, through the same providers as `npm run cli`. A client that hosts ACP agents, such as Zed's external agent setting, starts it and owns the conversation. Opensky keeps the model connection and the desktop.

```sh
OPENROUTER_API_KEY=... npm run acp:agent -- --provider openrouter
npm run acp:agent -- --provider ollama --model qwen3-vl:2b-instruct
```

| Option       | Meaning                                                  |
| ------------ | -------------------------------------------------------- |
| `--provider` | `openrouter`, `vercel`, `custom`, `ollama` or `chatgpt`. |
| `--model`    | Model ID. Defaults depend on the provider.               |
| `--slow`     | Move the pointer slowly.                                 |
| `--yes`      | Allow every guarded batch without asking the client.     |

Keys come from the environment only, the same ones `npm run cli` reads: an argument would be visible in the process list. With no key, built-in commands still run and a model request answers with what is missing rather than ending the session.

The client sees each thought as a thought chunk, each batch as a tool call, and a guarded batch as `session/request_permission` with allow once, allow always and reject once. Rejecting sends no input and the agent is told why. Stop in the client sends `session/cancel`, which drops the pending approval and ends that turn; the next prompt starts clean. stdout carries protocol frames only, so every log line goes to stderr.

## Which side is which

ACP has an agent (brings the model) and a client (owns the screen and the prompts). OpenCode speaks ACP as an **agent**, so it cannot be the client that hosts another ACP agent. It meets Opensky the other way, as a local MCP server, which is the `opencode.jsonc` block above and needs no bridge at all.

The bridge is for the reverse case: a program that wants to own the loop and still drive the desktop, or an ACP client such as Zed that can host `opensky-bridge` as its agent.

## What leaves your computer

| Path             | Who sees the screen                                                       |
| ---------------- | ------------------------------------------------------------------------- |
| MCP server       | The agent's provider, whenever the agent calls `screenshot` or `desktop`. |
| `opensky-bridge` | The ACP agent's provider, under the same rule.                            |

The bridge adds no provider, no key and no upload of its own. It also cannot make a model cheaper or more private than the one your agent is configured to use; see [What does it cost?](../README.md#what-does-it-cost) and [SECURITY.md](../SECURITY.md).

## Limits

- A graphical session is required. The drivers read the real screen and move the real pointer.
- One desktop, one batch at a time. The action loop refuses a second batch while one is pending.
- If you move the pointer or type during a batch, the batch stops with `Paused · You took control`, the same as the app.
