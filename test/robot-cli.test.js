const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");
const { main, parse, readScript } = require("../app/robot/cli");
const { fakeLauncher, call, until, schemas } = require("./fixtures/robot");
const { tools } = require("../app/robot/launcher");

const key = "sk-test-not-a-real-key";
const reply = (...calls) => ({ content: "", tool_calls: calls });

// Routes the launcher API to a fake launcher and DeepSeek to scripted replies.
function network(launcher, replies) {
  const models = [];
  const request = async (url, init) => {
    if (url === "http://127.0.0.1:8090/api/agent/tools")
      return Response.json({ ok: true, data: schemas([...tools]) });
    if (url.startsWith("http://127.0.0.1:8090/api/agent/call")) {
      const { name, arguments: args } = JSON.parse(init.body);
      try {
        const data = await launcher.call(name, args, { signal: init.signal });
        return Response.json({ ok: true, data });
      } catch (e) {
        if (init.signal?.aborted) throw e;
        return Response.json({ ok: false, error: e.message });
      }
    }
    if (url === "https://api.deepseek.com/chat/completions") {
      models.push({ headers: init.headers, body: JSON.parse(init.body) });
      const message = replies.shift() ?? { content: "Done." };
      const finish_reason = message.tool_calls ? "tool_calls" : "stop";
      return Response.json({ choices: [{ message, finish_reason }] });
    }
    throw Error("unexpected destination " + url);
  };
  return { request, models };
}

function capture() {
  let text = "";
  const stream = new PassThrough();
  stream.on("data", (d) => (text += d));
  return { stream, text: () => text };
}

function script(steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-robot-"));
  const file = path.join(dir, "script.json");
  fs.writeFileSync(file, JSON.stringify(steps));
  return file;
}

test("options parse and approval stays on by default", () => {
  const options = parse([]);
  assert.equal(options.launcher, "http://127.0.0.1:8090");
  assert.equal(options["skip-approval"], false);
  assert.equal(parse(["--timeout", "5"]).timeout, 5);
  assert.throws(() => parse(["--timeout", "0"]), /positive/);
  assert.throws(() => parse(["--yes"]), /Unknown option/);
  assert.throws(() => parse(["stray"]), /Unexpected argument/);
});

test("scripts must be a list of utterances", () => {
  assert.deepEqual(readScript(script([{ say: "hi", after: 1 }])), [
    { say: "hi", after: 1 },
  ]);
  for (const bad of [{}, [{}], [{ say: "" }], [{ say: "x", after: -1 }]])
    assert.throws(() => readScript(script(bad)), /JSON list/);
});

test("a remote launcher or a missing key stops before any request", async () => {
  const sent = [];
  const request = async (url) => sent.push(url);
  const out = capture();
  const err = capture();
  const io = { stdout: out.stream, stderr: err.stream, request };
  assert.equal(
    await main({
      argv: ["--launcher", "http://10.1.1.5:8090"],
      env: { DEEPSEEK_API_KEY: key },
      ...io,
    }),
    1,
  );
  assert.match(err.text(), /must run on this computer/);
  assert.equal(await main({ argv: [], env: {}, ...io }), 2);
  assert.match(err.text(), /DEEPSEEK_API_KEY/);
  assert.deepEqual(sent, []);
});

test("a scripted interruption mid-reach stops, replans and keeps the key private", async () => {
  const launcher = fakeLauncher({ polls: 40 });
  const { request, models } = network(launcher, [
    reply(call("pick", { object: "apple" })),
    reply(
      call("say", { text: "Tangerine, then." }),
      call("pick", { object: "tangerine" }),
    ),
    { content: "Here is your tangerine." },
  ]);
  const env = { DEEPSEEK_API_KEY: key, PATH: "/usr/bin" };
  const out = capture();
  const err = capture();
  const code = await main({
    argv: [
      "--json",
      "--skip-approval",
      "--script",
      script([
        { say: "Get me an apple." },
        { when_phase: "pregrasp", running: 0.05, say: "No, the tangerine." },
      ]),
    ],
    env,
    stdout: out.stream,
    stderr: err.stream,
    request,
    signals: new EventEmitter(),
  });
  assert.equal(code, 0);
  // The key left the environment that children would inherit.
  assert.deepEqual(env, { PATH: "/usr/bin" });
  assert.equal(models[0].headers.authorization, "Bearer " + key);
  assert.equal(models[0].body.model, "deepseek-flash");
  assert.ok(!out.text().includes(key) && !err.text().includes(key));
  const events = out
    .text()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const types = events.map((e) => e.type);
  for (const type of ["utterance", "reflex", "replan", "say", "done", "reply"])
    assert.ok(types.includes(type), type);
  const reflex = events.find((e) => e.type === "reflex");
  assert.equal(reflex.phase, "pregrasp");
  assert.ok(events.every((e) => typeof e.t === "number"));
  const restart = events.filter((e) => e.type === "start")[1];
  assert.equal(typeof restart.since_utterance_ms, "number");
  const done = events.find((e) => e.type === "done");
  assert.equal(done.result.arm, "right");
  // After the cancel, the left arm never moved again.
  const cancel = launcher.calls.findIndex((c) => c.name === "cancel_goal");
  assert.ok(
    launcher
      .after(cancel)
      .every((c) => c.args.left === undefined || c.args.left === "hold"),
  );
  assert.match(err.text(), /Approval is off/);
});

test("Ctrl+C stops the robot, a second one exits and leaves nothing polling", async () => {
  const launcher = fakeLauncher({ polls: 1e9 });
  const { request } = network(launcher, [
    reply(call("pick", { object: "apple" })),
  ]);
  const signals = new EventEmitter();
  const stdin = new PassThrough();
  const running = main({
    argv: ["--skip-approval"],
    env: { DEEPSEEK_API_KEY: key },
    stdin,
    stdout: capture().stream,
    stderr: capture().stream,
    request,
    signals,
  });
  stdin.write("Get me an apple.\n");
  await until(() => launcher.goals.size === 1);
  signals.emit("SIGINT");
  await until(() => launcher.calls.some((c) => c.name === "cancel_goal"));
  assert.equal([...launcher.goals.values()][0].status, "canceled");
  signals.emit("SIGINT");
  assert.equal(await running, 130);
  const after = launcher.calls.length;
  await delay(20);
  assert.equal(launcher.calls.length, after);
  assert.equal(signals.listenerCount("SIGINT"), 0);
});

test("without a terminal, approval refuses and nothing moves", async () => {
  const launcher = fakeLauncher();
  const { request } = network(launcher, [
    reply(call("pick", { object: "apple" })),
    { content: "I wasn't allowed to." },
  ]);
  const out = capture();
  const code = await main({
    argv: ["--script", script([{ say: "Get me an apple." }])],
    env: { DEEPSEEK_API_KEY: key },
    stdout: out.stream,
    stderr: capture().stream,
    request,
    signals: new EventEmitter(),
    approve: async () => {
      throw Error("Paused · no terminal");
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(launcher.motions(), []);
  assert.match(out.text(), /I wasn't allowed to\./);
});
