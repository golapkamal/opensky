const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { join } = require("node:path");
const { PassThrough } = require("node:stream");
const { createInterface } = require("node:readline");
const { setImmediate: tick } = require("node:timers/promises");
const {
  ClaudeCode,
  Session,
  claudePlan,
  command,
  environment,
  normalize,
} = require("../app/claude-code");
const { validate } = require("../app/commands");
const { availableKey, defaults, saveConfig } = require("../app/providers");
const { hints } = require("../app/controls/map");
const { translate } = require("../app/i18n");

// A PNG header with a size and some bytes to tell frames apart.
function screen(name, width = 1440, height = 900) {
  const data = Buffer.alloc(30 + name.length);
  data.writeUInt32BE(0x89504e47, 0);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  data.write(name, 30);
  return "data:image/png;base64," + data.toString("base64");
}
const plan = {
  subscriptionType: "Claude Pro",
  apiProvider: "firstParty",
  email: "first@example.com",
  organization: "Example",
};
const desktop = "mcp__opensky__desktop";
const init = {
  tools: [desktop],
  mcp_servers: [{ name: "opensky", status: "connected" }],
  plugins: [],
  apiKeySource: "none",
};

// Speaks the line protocol recorded from Claude Code 2.1.349. No process,
// network, sign-in or model is involved.
class FakeCli extends EventEmitter {
  constructor(
    args,
    script,
    { account = plan, report, subtype = "success" } = {},
  ) {
    super();
    Object.assign(this, { args, sent: [], replies: new Map(), seq: 0 });
    this.killed = false;
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    createInterface({ input: this.stdin }).on("line", async (line) => {
      const message = JSON.parse(line);
      this.sent.push(message);
      if (message.type === "control_request")
        this.out({
          type: "control_response",
          response: {
            subtype,
            request_id: message.request_id,
            response: { account },
          },
        });
      if (message.type === "control_response")
        this.replies.get(message.response.request_id)?.(message.response);
      if (message.type !== "user") return;
      const tools = this.args.includes("--mcp-config")
        ? {}
        : { tools: [], mcp_servers: [] };
      this.out({
        type: "system",
        subtype: "init",
        ...init,
        ...tools,
        ...report,
      });
      try {
        await script?.(this, message.message.content);
      } catch (error) {
        // End the request, otherwise a failed check would hang the test.
        this.problem = error;
        this.emit("exit", 1);
      }
    });
  }
  get prompt() {
    return this.sent.find((m) => m.type === "user")?.message.content;
  }
  out(message) {
    if (!this.killed) this.stdout.write(JSON.stringify(message) + "\n");
  }
  event(event) {
    this.out({ type: "stream_event", parent_tool_use_id: null, event });
  }
  kill() {
    this.killed = true;
    setImmediate(() => this.emit("exit", null));
  }
  mcp(method, params) {
    const request_id = "r" + ++this.seq;
    // Register first, an in-memory reply can arrive at once.
    const reply = new Promise((resolve) =>
      this.replies.set(request_id, resolve),
    );
    this.out({
      type: "control_request",
      request_id,
      request: {
        subtype: "mcp_message",
        server_name: "opensky",
        message: { jsonrpc: "2.0", id: this.seq, method, params },
      },
    });
    return reply.then((r) => r.response.mcp_response.result);
  }
  begin(...calls) {
    this.event({ type: "message_start", message: {} });
    calls.forEach((id, index) =>
      this.event({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id },
      }),
    );
  }
  stop(stop_reason = "tool_use") {
    this.event({ type: "message_delta", delta: { stop_reason } });
    this.event({ type: "message_stop" });
  }
  call(id, steps, name = "desktop") {
    return this.mcp("tools/call", {
      name,
      arguments: { steps },
      _meta: { "claudecode/toolUseId": id },
    });
  }
  // One complete message with one call.
  turn(id, steps) {
    this.begin(id);
    this.stop();
    return this.call(id, steps);
  }
  answer(text) {
    this.begin();
    this.stop("end_turn");
    this.out({ type: "result", subtype: "success", result: text });
  }
}

function client(script, { cli, ...overrides } = {}) {
  const log = { clis: [], acts: [], done: [], errors: [], status: [] };
  log.frames = 0;
  const bot = new ClaudeCode(
    null,
    {
      model: defaults.claude,
      preferences: "Keep it short",
      arm() {},
      cancel() {},
      status: (text) => log.status.push(text),
      frame: async () => screen("f" + ++log.frames),
      act: async (steps) => void log.acts.push(structuredClone(steps)),
      done: (message) => log.done.push(message),
      error: (message) => log.errors.push(message),
      ...overrides,
    },
    {
      start: (args) => {
        const child = new FakeCli(args, script, cli);
        log.clis.push(child);
        return child;
      },
    },
  );
  return { bot, log };
}
const click = [{ action: "click", x: 720, y: 450 }];
const until = async (check) => {
  for (let i = 0; i < 500 && !check(); i++) await tick();
  assert(check());
};

test("Claude Code gets one tool and runs several steps in one process", async () => {
  const results = [];
  let listed;
  const { bot, log } = client(async (cli) => {
    if (log.clis.length > 1) return cli.answer("Second");
    const hello = await cli.mcp("initialize", {
      protocolVersion: "2025-11-25",
    });
    assert.equal(hello.protocolVersion, "2025-11-25");
    listed = (await cli.mcp("tools/list")).tools;
    results.push(await cli.turn("t1", click));
    results.push(await cli.turn("t2", [{ action: "press", text: "enter" }]));
    cli.answer("Saved");
  });
  await bot.ask("Save the form");
  assert.ifError(log.clis[0].problem);
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.done, ["Saved"]);
  // Pixels from the model, 0 to 1000 for the rest of the app.
  assert.deepEqual(log.acts, [
    [{ action: "click", x: 500, y: 500 }],
    [{ action: "press", text: "enter" }],
  ]);
  assert.equal(log.clis.length, 1);
  const [cli] = log.clis;
  const value = (name) => cli.args[cli.args.indexOf(name) + 1];
  assert.equal(value("--tools"), "");
  assert.equal(value("--setting-sources"), "");
  assert.equal(value("--allowedTools"), desktop);
  assert.equal(value("--permission-mode"), "dontAsk");
  for (const flag of [
    "--strict-mcp-config",
    "--no-session-persistence",
    "--disable-slash-commands",
  ])
    assert(cli.args.includes(flag));
  // Other programs can read the command line.
  assert.doesNotMatch(cli.args.join(" "), /Keep it short|Save the form/);
  assert.match(value("--system-prompt"), /absolute pixels in the latest/);
  assert.doesNotMatch(value("--system-prompt"), /normalized/);
  assert.deepEqual(
    listed.map((t) => t.name),
    ["desktop"],
  );
  assert.match(listed[0].description, /pixels in the latest screenshot/);
  assert.equal(cli.prompt[0].source.data, screen("f1").split(",")[1]);
  assert.match(JSON.stringify(cli.prompt), /1440 x 900.*Keep it short/);
  const image = results[0].content.find((c) => c.type === "image");
  assert.equal(image.data, screen("f2").split(",")[1]);
  assert.equal(image.mimeType, "image/png");
  assert.equal(cli.killed, true);

  await bot.ask("And now?");
  const next = log.clis[1].prompt;
  assert.match(JSON.stringify(next), /User: Save the form\\nYou: Saved/);
  assert.equal(next.filter((c) => c.type === "image").length, 1);
});

test("without a Claude plan no screenshot is taken and nothing is sent", async () => {
  for (const account of [
    null,
    {},
    { apiProvider: "firstParty" },
    { apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" },
    { ...plan, apiKeySource: "/login managed key" },
    { ...plan, apiProvider: "bedrock" },
    { subscriptionType: "Claude Pro" },
    { ...plan, subscriptionType: { private: "value" } },
    { ...plan, subscriptionType: ["Claude Pro"] },
    { ...plan, subscriptionType: " " },
    { ...plan, subscriptionType: "Claude API" },
    { ...plan, subscriptionType: "Claude Pro trial" },
    "error",
  ]) {
    // A failed response doesn't count, even if it describes a plan.
    const cli = account === "error" ? { subtype: "error" } : { account };
    const { bot, log } = client(null, { cli });
    await bot.ask("Click Save");
    assert.match(log.errors[0], /claude auth login/);
    assert.equal(log.frames, 0);
    assert.equal(log.clis[0].prompt, undefined);
    assert.equal(log.clis[0].killed, true);
  }
  const start = (account) => (args) => new FakeCli(args, null, { account });
  for (const name of ["Pro", "Max", "Team", "Enterprise"])
    await claudePlan(start({ ...plan, subscriptionType: "Claude " + name }));
  await assert.rejects(claudePlan(start({})), /isn’t signed in/);
});

test("the account is checked again for every request", async () => {
  const cli = {};
  const { bot, log } = client((cli) => cli.answer("Done"), { cli });
  await bot.ask("First");
  cli.account = {};
  await bot.ask("Second");
  assert.equal(log.frames, 1);
  assert.deepEqual(log.done, ["Done"]);
  assert.match(log.errors[0], /isn’t signed in/);
});

test("earlier requests stay with the account that made them", async () => {
  const other = { ...plan, email: "second@example.com" };
  const padded = { ...plan, email: " first@example.com " };
  const unknown = [
    { email: undefined },
    { email: null },
    { email: "" },
    { email: " \t\n" },
    { organization: undefined },
    { organization: "" },
    { organization: "  " },
  ].map((names) => ({ ...plan, ...names }));
  for (const [first, second, kept] of [
    [plan, plan, true],
    [plan, padded, true],
    [plan, other, false],
    [plan, { ...plan, organization: "Other" }, false],
    ...unknown.flatMap((account) => [
      [account, account, false],
      [plan, account, false],
      [account, plan, false],
    ]),
  ]) {
    const cli = { account: first };
    const { bot, log } = client((cli) => cli.answer("Saved"), { cli });
    await bot.ask("Save the private form");
    cli.account = second;
    await bot.ask("Click Next");
    assert.deepEqual(log.errors, []);
    const sent = JSON.stringify(log.clis[1].prompt);
    assert.equal(/private form/.test(sent), kept);
    assert.equal(/Saved/.test(sent), kept);
    assert.doesNotMatch(sent, /example\.com/);
    assert.equal(log.frames, 2);
  }
});

test("a follow-up stays text-only when the account changes", async () => {
  const other = { ...plan, email: "second@example.com" };
  const unknown = { ...plan, email: undefined };
  const blank = { ...plan, email: " " };
  for (const [first, second] of [
    [plan, other],
    [plan, unknown],
    [plan, blank],
    [unknown, unknown],
    [blank, blank],
  ]) {
    const calls = { frame: 0, observe: 0, act: 0 };
    const cli = { account: first };
    const { bot, log } = client((cli) => cli.answer("Saved"), {
      cli,
      frame: async () => screen("f" + ++calls.frame),
      observe: async () => (calls.observe++, ""),
      act: async () => void calls.act++,
      tr: (text) => "tr: " + text,
    });
    await bot.ask("Save the private form");
    assert.deepEqual(calls, { frame: 1, observe: 1, act: 0 });
    cli.account = second;
    await bot.ask("What did I just ask?");
    // Nothing was looked at, sent or done. The app asks for the details itself.
    assert.deepEqual(calls, { frame: 1, observe: 1, act: 0 });
    assert.equal(log.clis.length, 2);
    for (const flag of ["--mcp-config", "--allowedTools"])
      assert.equal(log.clis[1].args.includes(flag), false);
    assert.equal(log.clis[1].prompt, undefined);
    assert.equal(log.clis[1].killed, true);
    assert.match(log.done[1], /^tr: The earlier conversation is no longer/);
    assert.deepEqual(log.errors, []);
    assert.deepEqual(bot.history, []);

    // An explicit request about the screen starts over with a fresh frame.
    await bot.ask("Read the page heading.");
    assert.deepEqual(calls, { frame: 2, observe: 2, act: 0 });
    assert(log.clis[2].args.includes("--mcp-config"));
    assert.doesNotMatch(JSON.stringify(log.clis[2].prompt), /private form/);
    assert.deepEqual(log.errors, []);
  }
});

test("a question about the conversation stays text-only for the whole turn", async () => {
  let hints = 0;
  const { bot, log } = client(
    (cli) => cli.answer(["The train.", "The train.", "Tours"][log.frames]),
    { observe: async () => (hints++, "") },
  );
  bot.history = [
    { role: "user", content: "Compare a ferry and a train." },
    { role: "assistant", content: "The train is faster." },
  ];
  bot.account = JSON.stringify([plan.email, plan.organization]);
  const question = "Which one did you recommend?";
  await bot.ask(question);
  const [cli] = log.clis;
  assert.deepEqual([log.frames, hints, log.acts], [0, 0, []]);
  assert.deepEqual(log.errors, []);
  for (const flag of ["--mcp-config", "--allowedTools"])
    assert.equal(cli.args.includes(flag), false);
  assert.match(cli.args.at(-1), /No current screen or desktop actions/);
  // Other programs can read the command line.
  assert.doesNotMatch(cli.args.join(" "), /Keep it short|ferry/);
  assert(cli.prompt.every((part) => part.type === "text"));
  assert.match(JSON.stringify(cli.prompt), /ferry.*Keep it short|Keep.*ferry/);

  await bot.ask("Read the page heading.");
  assert.deepEqual([log.frames, hints], [1, 1]);
  assert(log.clis[1].args.includes("--mcp-config"));
  assert.equal(log.clis[1].prompt[0].type, "image");

  for (const script of [
    (cli) => cli.begin("t1"),
    (cli) => void cli.call("t1", click),
    (cli) => void cli.turn("t1", click),
  ]) {
    const { bot, log } = client(script, {
      observe: async () => assert.fail("No controls for a discussion"),
    });
    bot.history = [{ role: "user", content: "Compare them." }];
    bot.account = JSON.stringify([plan.email, plan.organization]);
    await bot.ask(question);
    assert.deepEqual(log.errors, ["Unsupported tool request."]);
    assert.deepEqual([log.frames, log.acts, log.done], [0, [], []]);
  }
});

test("a call from an older message never runs", async () => {
  for (const script of [
    // The newer message has finished.
    (cli) => {
      cli.begin("t1");
      cli.stop();
      cli.begin("t2");
      cli.stop();
      cli.call("t1", click);
    },
    // The newer message starts before the waiting call can go on.
    (cli) => {
      cli.begin("t1");
      cli.call("t1", click);
      cli.stop();
      cli.begin("t2");
    },
    // The older message never finished.
    (cli) => {
      cli.begin("t1");
      cli.call("t1", click);
      cli.begin("t2");
      cli.stop();
    },
  ]) {
    const { bot, log } = client(script);
    await bot.ask("Click Save");
    assert.deepEqual(log.acts, []);
    assert.deepEqual(log.done, []);
    assert.match(log.errors[0], /couldn’t finish/);
  }
  // A message that starts during an action ends the request.
  let release;
  const { bot, log } = client(
    async (cli) => {
      cli.turn("t1", click);
      await until(() => release);
      cli.begin("t2");
    },
    { act: () => new Promise((resolve) => (release = resolve)) },
  );
  await bot.ask("Click Save");
  release();
  assert.match(log.errors[0], /couldn’t finish/);
  assert.equal(log.frames, 1);
});

test("two calls run in the order of the message, not of their arrival", async () => {
  let replies;
  const { bot, log } = client(async (cli) => {
    cli.begin("t1", "t2");
    cli.stop();
    const second = cli.call("t2", [{ action: "press", text: "enter" }]);
    const first = cli.call("t1", click);
    replies = await Promise.all([first, second]);
    cli.answer("Done");
  });
  await bot.ask("Click Save and press enter");
  assert.deepEqual(log.errors, []);
  assert.deepEqual(
    log.acts.flat().map((step) => step.action),
    ["click"],
  );
  assert.equal(replies[0].isError, undefined);
  assert.equal(replies[1].isError, true);
});

test("nothing starts after a result or an assistant error", async () => {
  const success = { type: "result", subtype: "success", result: "Done" };
  const error = { type: "assistant", error: "server_error" };
  // The call arrives in the same turn as the result.
  const late = client((cli) => {
    cli.begin("t1");
    cli.stop("end_turn");
    cli.out(success);
    cli.call("t1", [{ action: "label", text: "Here", x: 1, y: 1 }]);
    cli.turn("t2", click);
  });
  await late.bot.ask("Click Save");
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual(late.log.acts, []);
  assert.deepEqual(late.log.done, ["Done"]);

  for (const script of [
    // A failed turn never becomes successful.
    (cli) => {
      cli.out(error);
      cli.turn("t1", click);
      cli.out(success);
    },
    // Waiting calls are released and don't run.
    (cli) => {
      cli.begin("t1");
      cli.call("t1", click);
      cli.out(error);
      cli.stop();
      cli.out(success);
    },
    (cli) => {
      cli.begin("t1");
      cli.call("t1", click);
      cli.out(success);
      cli.stop();
    },
    // The tool call of a finished message was never answered.
    (cli) => {
      cli.begin("t1");
      cli.stop();
      cli.out(success);
      cli.call("t1", click);
    },
  ]) {
    const { bot, log } = client(script);
    await bot.ask("Click Save");
    for (let i = 0; i < 20; i++) await tick();
    assert.deepEqual([log.acts, log.done], [[], []]);
    assert.equal(log.errors.length, 1);
    assert.match(log.errors[0], /couldn’t finish/);
  }
});

test("extra tools, servers, plugins or an API key end the run before any action", async () => {
  for (const [report, expected] of [
    [{ tools: [desktop, "Bash"] }, /can’t allow/],
    [{ tools: ["Bash"] }, /can’t allow/],
    [{ tools: undefined }, /can’t allow/],
    [{ mcp_servers: [{ name: "mail" }] }, /can’t allow/],
    [{ mcp_servers: undefined }, /can’t allow/],
    [{ plugins: [{ name: "x", path: "/home/x" }] }, /can’t allow/],
    [{ apiKeySource: "user" }, /isn’t signed in/],
    [{ apiKeySource: undefined }, /isn’t signed in/],
  ]) {
    const { bot, log } = client((cli) => void cli.turn("t1", click), {
      cli: { report },
    });
    await bot.ask("Click Save");
    assert.match(log.errors[0], expected);
    assert.deepEqual(log.acts, []);
    assert.equal(log.clis[0].killed, true);
  }
  // A call that arrives before the tool report is never run.
  const { bot, log } = client(() => {}, { cli: { report: { subtype: "x" } } });
  const request = bot.ask("Click Save");
  await until(() => log.clis[0]?.prompt);
  log.clis[0].turn("t1", click);
  await request;
  assert.deepEqual(log.acts, []);
  assert.equal(log.errors.length, 1);
});

test("an action waits for the complete message and never follows a declined one", async () => {
  for (const [reason, expected] of [
    ["refusal", /declined/],
    ["max_tokens", /cut off/],
    ["end_turn", /couldn’t finish/],
  ]) {
    const { bot, log } = client(async (cli) => {
      cli.begin("t1");
      cli.call("t1", click);
      for (let i = 0; i < 20; i++) await tick();
      assert.deepEqual(log.acts, []);
      cli.stop(reason);
    });
    await bot.ask("Click Save");
    assert.ifError(log.clis[0].problem);
    assert.deepEqual(log.acts, []);
    assert.match(log.errors[0], expected);
    assert.equal(log.clis[0].killed, true);
  }
});

test("only the first call of a message runs and a repeated one stops", async () => {
  let second;
  const { bot, log } = client(async (cli) => {
    cli.begin("t1", "t2");
    cli.stop();
    await cli.call("t1", click);
    second = await cli.call("t2", click);
    cli.answer("Done");
  });
  await bot.ask("Click Save");
  assert.equal(log.acts.length, 1);
  assert.equal(second.isError, true);
  assert.match(second.content[0].text, /Nothing ran/);

  const again = client(async (cli) => {
    await cli.turn("t1", click);
    cli.turn("t1", click);
  });
  await again.bot.ask("Click Save");
  assert.equal(again.log.acts.length, 1);
  assert.match(again.log.errors[0], /Duplicate/);
});

test("an invalid batch runs nothing and can be corrected twice", async () => {
  const bad = [...click, { action: "click", x: 5000, y: 10 }];
  const replies = [];
  const { bot, log } = client(async (cli) => {
    replies.push(await cli.turn("t1", bad));
    await cli.turn("t2", click);
    cli.answer("Done");
  });
  await bot.ask("Click Save");
  assert.equal(replies[0].isError, true);
  assert.match(replies[0].content[0].text, /Nothing ran/);
  assert.equal(log.acts.length, 1);

  const stuck = client(async (cli) => {
    for (const id of ["t1", "t2", "t3"]) await cli.turn(id, bad);
  });
  await stuck.bot.ask("Click Save");
  assert.deepEqual(stuck.log.acts, []);
  assert.equal(stuck.log.errors.length, 1);
});

test("a cancelled approval ends the request", async () => {
  const { bot, log } = client((cli) => void cli.turn("t1", click), {
    act: async () => {
      throw Error("Action cancelled");
    },
  });
  await bot.ask("Click Save");
  assert.deepEqual(log.errors, ["Action cancelled"]);
  assert.equal(log.frames, 1);
  assert.equal(log.clis[0].killed, true);
});

test("Stop ends the process and no result or screenshot follows", async () => {
  let release;
  const { bot, log } = client((cli) => void cli.turn("t1", click), {
    act: () => new Promise((resolve) => (release = resolve)),
  });
  const request = bot.ask("Click Save");
  await until(() => release);
  bot.interrupt();
  assert.equal(log.clis[0].killed, true);
  release();
  await request;
  assert.deepEqual(log.done, []);
  assert.deepEqual(log.errors, []);
  assert.equal(log.frames, 1);
  assert.doesNotMatch(JSON.stringify(log.clis[0].sent), /Executed/);
});

test("Stop before or during startup sends nothing", async () => {
  const early = client((cli) => cli.answer("Done"));
  const request = early.bot.ask("Click Save");
  early.bot.interrupt();
  await request;
  assert.equal(early.log.frames, 0);
  assert.equal(early.log.clis[0].prompt, undefined);
  assert.equal(early.log.clis[0].killed, true);

  const controller = new AbortController();
  controller.abort();
  const aborted = client((cli) => cli.answer("Done"));
  await aborted.bot.ask("Click Save", null, { controller });
  assert.equal(aborted.log.clis.length, 0);
  assert.deepEqual([...aborted.log.done, ...aborted.log.errors], []);
});

test("failures show a fixed message and never repeat CLI output", async () => {
  const secret = "C:\\Users\\someone\\private.txt";
  const result = (text, extra) => (cli) =>
    cli.out({ type: "result", subtype: "success", result: text, ...extra });
  for (const [script, expected] of [
    [
      result("You've hit your session limit", { is_error: true }),
      /usage limit/,
    ],
    [result("Failed at " + secret, { is_error: true }), /couldn’t finish/],
    [result(secret, { subtype: "error_during_execution" }), /couldn’t finish/],
    [result({ secret }), /couldn’t finish/],
    [
      (cli) => {
        cli.out({ type: "assistant", error: "authentication_failed" });
        result(secret, { is_error: true })(cli);
      },
      /claude auth login/,
    ],
    [(cli) => cli.emit("exit", 1), /couldn’t finish/],
    [(cli) => cli.emit("error", Error(secret)), /couldn’t finish/],
    [
      (cli) =>
        cli.emit("error", Object.assign(Error(secret), { code: "ENOENT" })),
      /Install Claude Code/,
    ],
  ]) {
    const { bot, log } = client(script);
    await bot.ask("Click Save");
    assert.equal(log.errors.length, 1);
    assert.match(log.errors[0], expected);
    assert.doesNotMatch(JSON.stringify([log.errors, log.status]), /someone/);
  }
  for (const locale of ["ko", "zh-Hans", "zh-Hant"]) {
    const { bot, log } = client((cli) => cli.emit("exit", 1), {
      tr: (text) => translate(locale, text),
    });
    await bot.ask("Click Save");
    assert.match(log.errors[0], /Claude Code/);
    assert.doesNotMatch(log.errors[0], /couldn’t/);
  }
  const failed = new Session("opus", {
    start: () => {
      throw Error(secret);
    },
  });
  await assert.rejects(failed.ready, /couldn’t finish/);
});

test("silence ends the request, but a slow approval does not", async () => {
  const silent = new Session("opus", {
    timeout: 20,
    start: (args) => {
      const child = new FakeCli(args);
      child.stdin = new PassThrough();
      return child;
    },
  });
  await assert.rejects(silent.ready, /too long/);
  assert.equal(silent.child.killed, true);

  const slow = new Session("opus", {
    timeout: 40,
    start: (args) =>
      new FakeCli(args, async (cli) => {
        await cli.turn("t1", click);
        cli.answer("Done");
      }),
  });
  await slow.ready;
  const answer = await slow.ask([], {
    onCall: async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { content: [] };
    },
  });
  assert.equal(answer, "Done");
  slow.close();
});

test("an unchanged screen is described instead of sent twice", async () => {
  let reply;
  const { bot } = client(
    async (cli) => {
      reply = await cli.turn("t1", click);
      cli.answer("Done");
    },
    { frame: async () => screen("same") },
  );
  await bot.ask("Click Save");
  assert.equal(
    reply.content.some((c) => c.type === "image"),
    false,
  );
  assert.match(JSON.stringify(reply.content), /unchanged/);
});

test("exact spoken commands stay local", async () => {
  const { bot, log } = client(null);
  bot.speech.transcript = async () => "scroll down";
  await bot.ask(null, "synthetic audio");
  assert.equal(log.acts[0][0].action, "scroll");
  assert.equal(log.clis.length, 0);
  assert.equal(log.frames, 0);
});

test("keys and other Claude settings never reach the CLI", () => {
  const env = environment({
    Path: "p",
    HTTPS_PROXY: "http://127.0.0.1:1",
    CLAUDE_CONFIG_DIR: "dir",
    ANTHROPIC_API_KEY: "a",
    ANTHROPIC_AUTH_TOKEN: "b",
    ANTHROPIC_BASE_URL: "c",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_OAUTH_TOKEN: "d",
    CLAUDECODE: "1",
    OPENAI_API_KEY: "e",
    GITHUB_TOKEN: "f",
  });
  assert.equal(env.Path, "p");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:1");
  assert.equal(env.CLAUDE_CONFIG_DIR, "dir");
  for (const name of Object.keys(env))
    assert.doesNotMatch(name, /^ANTHROPIC|_KEY$|TOKEN$|BEDROCK|^CLAUDECODE$/);

  const own = join("x", process.platform === "win32" ? "claude.exe" : "claude");
  assert.equal(
    command({ PATH: "x" }, (file) => file === own),
    own,
  );
  assert.throws(() => command({ PATH: "x" }, () => false), /Install Claude/);
});

test("positions outside the screenshot stay invalid", () => {
  const size = { width: 1440, height: 900 };
  const [edge] = normalize([{ action: "click", x: 1441, y: 900 }], size);
  assert.deepEqual([edge.x, edge.y], [1000, 1000]);
  const [outside] = normalize([{ action: "click", x: 1500, y: 10 }], size);
  assert(outside.x > 1000);
  assert.equal(normalize("steps", size), "steps");
  // The tolerance is two pixels of the frame, whatever its size.
  for (const [width, height] of [
    [640, 400],
    [1440, 900],
    [3840, 2160],
  ])
    for (const [x, y] of [
      [0, 0],
      [7, 13],
      [width - 9, height - 11],
    ])
      for (const extra of [0, 1, 2, 3, 4]) {
        const run = (dx, dy) =>
          validate(
            normalize(
              [
                {
                  action: "box",
                  x,
                  y,
                  w: width - x + dx,
                  h: height - y + dy,
                },
              ],
              { width, height },
            ),
          );
        for (const region of [
          [extra, 0],
          [0, extra],
        ])
          if (extra > 2) assert.throws(() => run(...region), /Invalid/);
          else {
            const [box] = run(...region);
            assert(Math.abs(box.x + box.w - 1000) < 1e-9);
            assert(Math.abs(box.y + box.h - 1000) < 1e-9);
          }
      }
  const [text] = normalize([{ action: "box", x: 14, w: "40" }], size);
  assert.equal(typeof text.w, "string");
  const item = { role: "button", name: "Save", x: 500, y: 500 };
  assert.match(hints([item]), /\["button","Save",500,500\]/);
  assert.match(hints([item], size), /\["button","Save",720,450\]/);
});

test("the Claude plan needs no key and is never chosen by itself", () => {
  const prefs = { provider: "claude", model: "sonnet", preferences: "" };
  const saved = saveConfig(
    { provider: "chatgpt", reviewMode: "never" },
    { ...prefs, reviewMode: "never" },
    {},
    {},
  );
  assert.equal(saved.models.claude, "sonnet");
  assert.equal(saved.reviewMode, "all");
  assert.equal(availableKey({}, { ANTHROPIC_API_KEY: "a" }), undefined);
});
