// Desktop tools for an outside agent.
//
// The app already has a tested action loop (headless/runner.js) and one tool
// schema the models use (commands.js → tool). This module turns both into a
// small, dependency-free surface that another agent can call: MCP over stdio,
// or an ACP client that hands the MCP server to whatever agent it hosts.
//
// Nothing here talks to a model, and nothing is drawn by Electron, so the
// whole file runs in plain Node.

const { createScreen } = require("../headless/capture");
const { createRunner } = require("../headless/runner");
const { needsReview } = require("../controls/guard");
const { tool, validate, LocalCommands } = require("../commands");
const { languageCode } = require("../languages");

const MAX_STEPS = tool.parameters.properties.steps.maxItems;

// The one schema the app's own models get, plus the confirmation switch this
// server needs because no overlay here can ask a person.
function desktopSchema() {
  const copy = JSON.parse(JSON.stringify(tool));
  const parameters = copy.parameters;
  parameters.properties.confirm = {
    type: "boolean",
    description:
      "Set true only after the user agreed to the click, typing, shortcut or app step you listed.",
  };
  return {
    name: "desktop",
    description:
      copy.description +
      " Steps that click, type, press a shortcut or open an app need confirm: true on the same call.",
    inputSchema: parameters,
  };
}

const SCREENSHOT = {
  name: "screenshot",
  description:
    "A fresh JPEG of the primary screen. Look at it before choosing positions for the desktop tool. Positions use 0 to 1000 on each axis.",
  inputSchema: { type: "object", properties: {} },
};

const SCREEN = {
  name: "screen",
  description:
    "Screen size and current pointer position, in pixels. Cheaper than a screenshot when you only need geometry.",
  inputSchema: { type: "object", properties: {} },
};

const TOOLS = [desktopSchema(), SCREENSHOT, SCREEN];

// Opensky pauses before a guarded step and asks a person. Here the asker is
// the agent, so a guarded batch must carry confirm: true. Automatic approval is
// a deliberate choice (`approveAll`), never a default.
function createDesktop({
  platform = process.platform,
  approveAll = false,
  driver,
  screen,
  approve,
} = {}) {
  let ready;
  let marks = [];
  const shortcuts = new LocalCommands();
  const language = languageCode();

  function build() {
    const input =
      driver ||
      (platform === "linux"
        ? require("../linux").linux()
        : require("../native"));
    const captured = screen || createScreen();
    const runner = createRunner({
      driver: input,
      screen: captured,
      slow: false,
      onMark: (mark) => marks.push(mark),
    });
    return { driver: input, screen: captured, runner };
  }

  const ready_ = () => (ready ||= build());

  async function desktop(args = {}, { signal } = {}) {
    const steps = args.steps;
    // validate() throws a short message the agent can act on.
    validate(steps);
    const guarded = steps.filter((s) => needsReview(s));
    if (guarded.length && !approveAll && args.confirm !== true) {
      return {
        needsConfirmation: guarded.map((s) => s.action),
        message:
          "Not sent. These steps change the desktop: " +
          guarded.map((s) => s.action).join(", ") +
          ". Ask the user, then repeat the whole call with confirm: true.",
      };
    }
    if (guarded.length && approve) await approve(steps, signal);
    marks = [];
    const session = ready_();
    const before = await session.screen.cursor();
    const result = await session.runner.act(steps, { signal });
    const after = await session.screen.cursor();
    return {
      done: steps.map((s) => s.action),
      marks,
      pointerBefore: before,
      pointerAfter: after,
      result: typeof result === "string" ? result : undefined,
    };
  }

  async function screenshot(_args = {}, { signal } = {}) {
    const { screen: shot, driver: input } = ready_();
    const bounds = await shot.bounds();
    const image = await shot.frame(signal);
    const cursor = await shot.cursor();
    return {
      image,
      bounds,
      cursor,
      note: `Screen is ${bounds.width}x${bounds.height}. Pointer at ${cursor.x}, ${cursor.y}. Positions use 0 to 1000.`,
    };
  }

  async function screenInfo() {
    const { screen: shot } = ready_();
    return { bounds: await shot.bounds(), cursor: await shot.cursor() };
  }

  // Opensky's own fast path: phrases like "scroll down" never reach a model.
  async function command(args = {}, { signal } = {}) {
    const text = String(args.text || "").trim();
    if (!text) throw Error("Expected text");
    const step = shortcuts.match(text, language);
    if (!step) throw Error("Not a built-in command");
    const session = ready_();
    const result = await session.runner.act([step], { signal });
    return {
      command: text,
      step,
      result: typeof result === "string" ? result : undefined,
    };
  }

  const calls = { desktop, screenshot, screen: screenInfo, command };

  return {
    tools: TOOLS,
    names: [...TOOLS.map((t) => t.name), "command"],
    async call(name, args, options = {}) {
      const run = calls[name];
      if (!run) throw Error("Unknown tool " + name);
      return run(args, options);
    },
    close() {
      ready = null;
      marks = [];
    },
  };
}

module.exports = { createDesktop, TOOLS, MAX_STEPS };
