const { parseArgs } = require("node:util");
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { defaults, takeProviderEnvironment } = require("../providers");
const { terminalApprover, printable } = require("../headless/approve");
const { createLauncher } = require("./launcher");
const { createModel, providers } = require("./model");
const { createSession } = require("./session");

const usageError = (message) => Object.assign(Error(message), { exit: 2 });

const usage = `Usage: opensky-robot [--launcher <url>] [--provider <id>] [--model <id>] [--json] [--script <file>]

Talks to a robot in the unitree_sim_isaaclab simulator while it moves. Reads
one utterance per line from stdin, or from a script. Speaking stops the
running motion at once, then the model replans.

  --launcher <url>   The simulator's launcher on this computer.
                     Default http://127.0.0.1:8090.
  --provider <id>    ${Object.keys(providers).join(", ")}
  --model <id>       Model ID. Defaults to ${defaults.deepseek} for deepseek.
  --json             Print NDJSON events on stdout.
  --script <file>    Read utterances from a JSON file instead of stdin.
  --timeout <s>      End the session after this many seconds.
  --skip-approval    Start motions without asking. Only when you watch the
                     simulator and can press Ctrl+C.
  -h, --help         Show this help.

Each motion needs approval on the terminal first. Ctrl+C stops the robot.
Press it again to exit.
`;

function parse(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        launcher: { type: "string", default: "http://127.0.0.1:8090" },
        provider: { type: "string" },
        model: { type: "string" },
        json: { type: "boolean", default: false },
        script: { type: "string" },
        timeout: { type: "string" },
        "skip-approval": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    throw usageError(e.message);
  }
  const options = parsed.values;
  if (options.timeout !== undefined) {
    const seconds = Number(options.timeout);
    if (!(seconds > 0))
      throw usageError("--timeout must be a positive number.");
    options.timeout = seconds;
  }
  return options;
}

function selectModel(options, env, request) {
  const id =
    options.provider ??
    Object.keys(providers).find((name) => env[providers[name].env]);
  if (!id)
    throw usageError(
      "No provider configured. Set " +
        Object.values(providers)
          .map((p) => p.env)
          .join(" or ") +
        ".",
    );
  const entry = Object.hasOwn(providers, id) ? providers[id] : null;
  if (!entry)
    throw usageError(
      `Unknown provider ${id}. Choose ${Object.keys(providers).join(", ")}.`,
    );
  if (!env[entry.env]) throw usageError(`Set ${entry.env} to use ${id}.`);
  const model = options.model ?? defaults[id] ?? "";
  if (!model) throw usageError("Pass --model with the model ID to use.");
  return createModel({
    provider: id,
    key: env[entry.key ?? entry.env] || "",
    model,
    env,
    request,
  });
}

// A script is a list of {say, after?, when_phase?, running?}: wait `after`
// seconds, or until a motion has been in `when_phase` for `running` seconds,
// then say it. That makes an interruption at a given point repeatable.
function readScript(file) {
  let steps;
  try {
    steps = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw usageError(`Can't read the script: ${e.message}`);
  }
  const valid =
    Array.isArray(steps) &&
    steps.every(
      (s) =>
        s &&
        typeof s.say === "string" &&
        s.say.trim() &&
        (s.after === undefined || s.after >= 0) &&
        (s.running === undefined || s.running >= 0) &&
        (s.when_phase === undefined || typeof s.when_phase === "string"),
    );
  if (!valid)
    throw usageError(
      'A script is a JSON list of {"say": text, "after"?: s, "when_phase"?: name, "running"?: s}.',
    );
  return steps;
}

function phaseClock() {
  let phase = null;
  return {
    seen(event) {
      if (event.type === "phase") phase = { name: event.phase, at: Date.now() };
      else if (
        ["reflex", "hold", "done", "failed", "stale"].includes(event.type)
      )
        phase = null;
    },
    reached: (name, seconds = 1) =>
      phase?.name === name && Date.now() - phase.at >= seconds * 1000,
  };
}

async function* scripted(steps, clock, signal) {
  for (const step of steps) {
    if (step.after) await delay(step.after * 1000, null, { signal });
    while (step.when_phase && !clock.reached(step.when_phase, step.running))
      await delay(50, null, { signal });
    yield step.say;
  }
}

function describe(event) {
  switch (event.type) {
    case "utterance":
      return `You: ${event.text}`;
    case "reflex":
      return event.confirmed
        ? `Stopped ${event.skill} during ${event.phase} in ${event.ms} ms`
        : `NOT CONFIRMED: ${event.skill} may still be moving, ${event.stop}. No motion can start. Press Ctrl+C to try the stop again.`;
    case "hold":
      return event.confirmed
        ? `Holding: ${event.skill} stopped`
        : `NOT CONFIRMED: ${event.skill} may still be moving, ${event.stop}.`;
    case "approval":
      return `Asking to ${event.describe}`;
    case "refused":
      return `Not allowed: ${event.skill}`;
    case "start":
      return `Starting ${event.skill}`;
    case "phase":
      return `  ${event.skill}: ${event.phase}`;
    case "done":
      return `Finished ${event.skill} in ${event.s} s: ${JSON.stringify(event.result)}`;
    case "failed":
      return `Failed ${event.skill} after ${event.s} s: ${event.message}`;
    case "replan":
      return `Replanned in ${event.ms} ms`;
    case "error":
      return event.message;
    default:
      return null;
  }
}

function reporter({ json, stdout, stderr }) {
  // Model text reaches the terminal, so escape what it would interpret.
  return (event) => {
    if (json) return stdout.write(printable(JSON.stringify(event)) + "\n");
    if (event.type === "say" || event.type === "reply")
      return stdout.write(printable(event.text) + "\n");
    const text = describe(event);
    if (text) stderr.write(printable(`[${event.t.toFixed(2)}] ${text}`) + "\n");
  };
}

async function main({
  argv = process.argv.slice(2),
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  signals = process,
  request = fetch,
  approve = terminalApprover({ describe: (plan) => plan.describe }),
} = {}) {
  // Read the key once. Nothing this starts may inherit it.
  const settings = takeProviderEnvironment(env);
  let options, launcher, model, steps;
  try {
    options = parse(argv);
    if (options.help) {
      stdout.write(usage);
      return 0;
    }
    launcher = createLauncher({ url: options.launcher, request });
    model = selectModel(options, settings, request);
    if (options.script) steps = readScript(options.script);
  } catch (e) {
    stderr.write(e.message + "\n");
    return e.exit ?? 1;
  }
  try {
    await launcher.checkSimulation();
  } catch (e) {
    stderr.write(`Launcher: ${e.message}\n`);
    return 1;
  }
  if (options["skip-approval"])
    stderr.write("Approval is off: motions start without asking.\n");

  const clock = phaseClock();
  const emit = reporter({ json: options.json, stdout, stderr });
  const lines =
    steps || !stdin
      ? null
      : createInterface({ input: stdin, terminal: false, crlfDelay: Infinity });
  // When stdin is the terminal, the answer must not also become an utterance.
  const sharesTerminal = !!stdin?.isTTY;
  const session = createSession({
    launcher,
    model,
    skipApproval: options["skip-approval"],
    emit(event) {
      clock.seen(event);
      emit(event);
    },
    async approve(...args) {
      if (sharesTerminal) lines?.pause();
      try {
        return await approve(...args);
      } finally {
        if (sharesTerminal) lines?.resume();
      }
    },
  });

  const ending = new AbortController();
  let code = 0;
  let stoppedAt = -Infinity;
  const finish = (exit) => {
    code = exit;
    ending.abort();
    lines?.close();
  };
  const interrupt = () => {
    if (Date.now() - stoppedAt > 2000) {
      stoppedAt = Date.now();
      session.interrupt();
      return;
    }
    finish(130);
  };
  signals.on("SIGINT", interrupt);
  const timer =
    options.timeout &&
    setTimeout(() => {
      stderr.write("Time is up.\n");
      finish(code || 0);
    }, options.timeout * 1000);

  try {
    const input = steps ? scripted(steps, clock, ending.signal) : lines;
    for await (const line of input) {
      if (ending.signal.aborted) break;
      const text = line.trim();
      if (text) await session.hear(text);
    }
    if (!ending.signal.aborted)
      await Promise.race([
        session.idle(),
        new Promise((resolve) =>
          ending.signal.addEventListener("abort", resolve, { once: true }),
        ),
      ]);
  } catch (e) {
    if (!ending.signal.aborted) {
      stderr.write(e.message + "\n");
      code = 1;
    }
  } finally {
    clearTimeout(timer);
    // Cancels any goal and waits until nothing polls the launcher any more.
    await session.close();
    signals.off("SIGINT", interrupt);
  }
  return code;
}

module.exports = { main, parse, selectModel, readScript, usage };
