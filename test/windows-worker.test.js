const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { createWorkerAdapter } = require("../app/controls/windows");

const window = "a".repeat(64);
const control = {
  id: "b".repeat(64),
  role: "button",
  name: "Save",
  x: 10,
  y: 20,
  width: 80,
  height: 30,
};
const target = { window, control };
const snapshot = { window, controls: [control] };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness(options) {
  const children = [];
  const starts = [];
  const start = (file, args, opts) => {
    starts.push({ file, args, options: opts });
    const child = new EventEmitter();
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.lines = [];
    let pending = "";
    child.stdin.on("data", (chunk) => {
      pending += chunk.toString();
      let end;
      while ((end = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, end).replace(/\r$/, "");
        pending = pending.slice(end + 1);
        if (!line) continue;
        child.lines.push(line);
      }
    });
    child.kill = () => {
      child.killed = true;
    };
    child.reply = (value) => child.stdout.write(JSON.stringify(value) + "\r\n");
    child.close = (code = 0) => {
      child.exitCode = code;
      child.emit("close", code);
    };
    children.push(child);
    return child;
  };
  const adapter = createWorkerAdapter(start, options);
  return { adapter, children, starts };
}

test("persistent Windows helper is reused across actions", async () => {
  const { adapter, children, starts } = harness();
  const first = adapter.snapshot();
  await tick();
  assert.equal(starts.length, 1);
  const child = children[0];
  assert.match(starts[0].file, /WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
  assert.equal(starts[0].options.env.OPENAI_API_KEY, undefined);
  assert.match(starts[0].args.at(-1), /while \(\$true\)/);
  assert.deepEqual(JSON.parse(child.lines[0]), { self: process.pid });
  child.reply({ ...snapshot, title: "private" });
  assert.deepEqual(await first, snapshot);

  const second = adapter.matches({ ...target, check: async () => true });
  await tick();
  assert.equal(starts.length, 1, "the same helper serves later actions");
  assert.deepEqual(JSON.parse(child.lines[1]), {
    self: process.pid,
    window,
    x: 50,
    y: 35,
    press: false,
  });
  child.reply(snapshot);
  assert.equal(await second, true);
  assert.equal(child.killed, undefined);
  adapter.close();
  assert.equal(child.killed, true);
});

test("persistent helper keeps the press handshake and takeover checks", async () => {
  const { adapter, children, starts } = harness();
  let checks = 0;
  const result = adapter.press({
    ...target,
    async check() {
      checks++;
      return true;
    },
  });
  await tick();
  const child = children[0];
  assert.equal(checks, 0);
  child.reply(snapshot);
  assert.equal(checks, 0, "check runs only after validating the target");
  await tick();
  assert.equal(checks, 1);
  assert.deepEqual(child.lines.slice(1), ["invoke"]);
  child.reply(true);
  assert.equal(await result, true);
  assert.equal(child.killed, undefined);

  const before = child.lines.length;
  const refused = adapter.press({
    ...target,
    check: async () => {
      throw Error("User took over");
    },
  });
  await tick();
  assert.equal(child.lines.length, before + 1);
  child.reply(snapshot);
  assert.equal(await refused, false);
  assert.equal(child.killed, true);
  assert.equal(child.lines.length, before + 1, "no invoke after takeover");

  const fresh = adapter.snapshot();
  await tick();
  assert.equal(starts.length, 2, "a discarded helper is respawned");
  children[1].reply(snapshot);
  assert.deepEqual(await fresh, snapshot);
  adapter.close();
});

test("persistent helper serializes work and honors queued cancellation", async () => {
  const { adapter, children } = harness();
  const first = adapter.snapshot();
  const controller = new AbortController();
  const second = adapter.press({ ...target, signal: controller.signal });
  await tick();
  const child = children[0];
  assert.equal(child.lines.length, 1, "only one request is in flight");
  controller.abort();
  assert.equal(child.lines.length, 1, "queued abort sends nothing");
  child.reply(snapshot);
  assert.deepEqual(await first, snapshot);
  assert.equal(await second, false);
  assert.equal(
    child.killed,
    undefined,
    "queued abort does not kill the helper",
  );
  const third = adapter.matches({ ...target });
  await tick();
  assert.equal(child.lines.length, 2);
  child.reply(snapshot);
  assert.equal(await third, true);
  adapter.close();
});

test("persistent helper drops timed-out, aborted and malformed exchanges", async () => {
  const { adapter, children, starts } = harness({
    timeout: 25,
    startupTimeout: 25,
  });
  const timedOut = adapter.snapshot();
  await tick();
  assert.equal(await timedOut, null);
  assert.equal(children[0].killed, true);
  const bad = adapter.snapshot();
  await tick();
  assert.equal(starts.length, 2);
  children[1].stdout.write("not json\r\n");
  assert.equal(await bad, null);
  assert.equal(children[1].killed, true);
  const aborted = adapter.press(target);
  await tick();
  assert.equal(starts.length, 3);
  const controller = new AbortController();
  adapter.close();
  assert.equal(children[2].killed, true);
  const late = adapter.snapshot({ signal: controller.signal });
  controller.abort();
  assert.equal(await late, null);
  assert.equal(starts.length, 3, "already-aborted calls never spawn");
  assert.equal(await aborted, false);
});

test(
  "real persistent helper compiles once on Windows",
  { skip: process.platform !== "win32" },
  async () => {
    let starts = 0;
    const adapter = createWorkerAdapter(
      (...args) => {
        starts++;
        return spawn(...args);
      },
      { startupTimeout: 20000, timeout: 5000 },
    );
    try {
      const first = await adapter.snapshot();
      assert.ok(first === null || Array.isArray(first.controls));
      const second = await adapter.snapshot();
      assert.ok(second === null || Array.isArray(second.controls));
      assert.equal(starts, 1, "the compiled worker stays alive between calls");
    } finally {
      adapter.close();
    }
  },
);
