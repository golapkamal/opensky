const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { createRunner } = require("../app/robot/runner");
const { createLauncher } = require("../app/robot/launcher");
const { plan } = require("../app/robot/skills");
const { fakeLauncher, until } = require("./fixtures/robot");

function setup(options) {
  const launcher = fakeLauncher(options);
  const events = [];
  const ended = [];
  const runner = createRunner({
    launcher,
    emit: (e) => events.push(e),
    onEnd: (job, outcome, value) => ended.push({ outcome, value }),
    poll: 0.001,
  });
  return { launcher, events, ended, runner };
}
const pick = (launcher, object = "apple") =>
  plan("pick", { object }, { launcher });

test("a pick runs every step and reports what the hand holds", async () => {
  const { launcher, runner, ended } = setup();
  runner.start(await pick(launcher));
  await runner.settled();
  assert.deepEqual(ended, [
    {
      outcome: "done",
      value: {
        object: "food_produce_apple_b01_00",
        arm: "left",
        holding: true,
        opening_m: 0.067,
      },
    },
  ]);
  assert.deepEqual(
    launcher.motions().map((c) => c.name),
    ["set_gripper", "move_ee", "move_ee", "move_ee", "set_gripper", "move_ee"],
  );
  assert.equal(runner.job, null);
});

test("stop during a reach cancels within one poll and nothing moves after", async () => {
  const { launcher, runner, ended, events } = setup({ polls: 1e9 });
  const job = runner.start(await pick(launcher));
  await until(() => job.phase === "pregrasp" && job.goal);
  const before = launcher.calls.length;
  const stopped = await runner.stop();
  assert.equal(launcher.calls[before].name, "cancel_goal");
  assert.deepEqual(launcher.calls[before].args, { goal_id: "all" });
  assert.equal(stopped.skill, "pick");
  assert.equal(stopped.phase, "pregrasp");
  assert.equal(stopped.confirmed, true);
  assert.equal(launcher.goals.get(job.goal).status, "canceled");
  await runner.settled();
  await delay(20);
  assert.deepEqual(launcher.after(before), []);
  // The polling ended with the job.
  const calls = launcher.calls.length;
  await delay(20);
  assert.equal(launcher.calls.length, calls);
  assert.deepEqual(ended, []);
  assert.equal(events.at(-1).type, "stale");
});

test("only one motion runs at a time", async () => {
  const { launcher, runner } = setup({ polls: 1e9 });
  runner.start(await pick(launcher));
  assert.throws(
    () => runner.start({ skill: "home", steps: [] }),
    /pick is still running/,
  );
  await runner.stop();
});

test("a stopped job's late result is dropped", async () => {
  const { launcher, runner, ended, events } = setup({ gripMs: 40 });
  const job = runner.start(await pick(launcher));
  await until(() => job.phase === "open");
  await runner.stop();
  await runner.settled();
  assert.deepEqual(ended, []);
  assert.deepEqual(events.at(-1), {
    type: "stale",
    skill: "pick",
    outcome: "failed",
  });
  // The gripper finished opening, then the job sent nothing more.
  assert.deepEqual(
    launcher.motions().map((c) => c.name),
    ["set_gripper"],
  );
});

test("a goal created after stop is cancelled by its own id", async () => {
  const launcher = fakeLauncher({ polls: 1e9 });
  const call = launcher.call;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  // Hold the move_ee answer until stop() has already sent cancel_goal(all).
  launcher.call = async (name, ...rest) => {
    if (name === "move_ee") await gate;
    return call(name, ...rest);
  };
  const runner = createRunner({ launcher, poll: 0.001 });
  const job = runner.start(
    await plan("reach", {
      arm: "left",
      pos: [0.4, 0.15, 0.9],
      quat_xyzw: [0, 0, 0, 1],
    }),
  );
  await until(() => job.phase === "reach");
  await runner.stop();
  release();
  await runner.settled();
  const names = launcher.calls.map((c) => [c.name, c.args.goal_id]);
  assert.deepEqual(names, [
    ["sim_status", undefined],
    ["cancel_goal", "all"],
    ["get_goal", undefined],
    ["move_ee", undefined],
    ["cancel_goal", "ee-1"],
    ["get_goal", "ee-1"],
  ]);
  assert.equal(launcher.goals.get("ee-1").status, "canceled");
});

test("a new job waits until the stopped one has unwound", async () => {
  const { launcher, runner, ended } = setup({ gripMs: 40 });
  const first = runner.start(await pick(launcher));
  await until(() => first.phase === "open");
  await runner.stop();
  const second = runner.start(await pick(launcher, "tangerine"));
  await runner.settled();
  await second.done;
  const order = launcher.motions().map((c) => Object.keys(c.args)[0]);
  // The first gripper command ends before the second job sends anything.
  assert.equal(order[0], "left");
  assert.ok(
    order.slice(1).every((arm) => arm === "right"),
    order.join(),
  );
  assert.equal(ended.at(-1).outcome, "done");
});

test("a failed goal is reported once and never retried", async () => {
  const launcher = fakeLauncher();
  const call = launcher.call;
  launcher.call = async (name, args, options) => {
    const answer = await call(name, args, options);
    if (name === "get_goal")
      return {
        target: "sim",
        status: "aborted",
        result: { status: "aborted", message: "stalled: contact" },
      };
    return answer;
  };
  const ended = [];
  const runner = createRunner({
    launcher,
    poll: 0.001,
    onEnd: (job, outcome, value) => ended.push([outcome, value]),
  });
  runner.start(await pick(launcher));
  await runner.settled();
  assert.deepEqual(ended, [["failed", "pregrasp: aborted stalled: contact"]]);
  assert.equal(launcher.calls.filter((c) => c.name === "move_ee").length, 1);
});

test("stopping a drive uses the emergency stop", async () => {
  const { launcher, runner } = setup({ gripMs: 50 });
  runner.start(await plan("drive", { forward: 0.2 }));
  await delay(5);
  const stopped = await runner.stop();
  assert.equal(stopped.confirmed, true);
  assert.ok(launcher.calls.some((c) => c.name === "emergency_stop"));
  assert.equal(await runner.stop(), null);
});

const reach = () =>
  plan("reach", {
    arm: "left",
    pos: [0.4, 0.15, 0.9],
    quat_xyzw: [0, 0, 0, 1],
  });

for (const [name, cancel] of [
  ["rejected", "reject"],
  ["answered while the goal keeps going", "ignore"],
])
  test(`a stop that was ${name} blocks every new motion`, async () => {
    const { launcher, runner } = setup({ polls: 1e9, cancel });
    const job = runner.start(await pick(launcher));
    await until(() => job.goal);
    const stopped = await runner.stop();
    assert.equal(stopped.confirmed, false);
    assert.match(stopped.stop, /not confirmed/i);
    assert.match(runner.unsafe, /not confirmed/i);
    const before = launcher.calls.length;
    assert.throws(
      () => runner.start({ skill: "home", steps: [] }),
      /not confirmed/i,
    );
    await runner.settled();
    assert.deepEqual(launcher.after(before), []);
    // A later stop that is confirmed clears it.
    launcher.cancel = "ok";
    assert.equal((await runner.stop()).confirmed, true);
    assert.equal(runner.unsafe, null);
  });

test("a stop that times out blocks every new motion", async () => {
  const fake = fakeLauncher({ polls: 1e9 });
  // Through the real client, so its timeout is what ends the wait.
  const request = async (url, init) => {
    const { name, arguments: args } = JSON.parse(init.body);
    if (name === "cancel_goal")
      return new Promise((resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason)),
      );
    return Response.json({ ok: true, data: await fake.call(name, args) });
  };
  const launcher = createLauncher({ url: "http://127.0.0.1:8090", request });
  const runner = createRunner({ launcher, poll: 0.001, stopTimeout: 30 });
  const job = runner.start(await reach());
  await until(() => job.goal);
  const stopped = await runner.stop();
  assert.equal(stopped.confirmed, false);
  assert.ok(runner.unsafe);
  assert.throws(() => runner.start({ skill: "home", steps: [] }));
  await runner.settled();
});

test("a late goal whose own cancel fails blocks the next motion", async () => {
  const launcher = fakeLauncher({ polls: 1e9 });
  const original = launcher.call;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  launcher.call = async (name, ...rest) => {
    if (name === "move_ee") await gate;
    return original(name, ...rest);
  };
  const runner = createRunner({ launcher, poll: 0.001 });
  const job = runner.start(await reach());
  await until(() => job.phase === "reach");
  // Nothing was active yet, so this stop is confirmed.
  assert.equal((await runner.stop()).confirmed, true);
  const next = runner.start(await reach());
  launcher.cancel = "reject";
  release();
  await runner.settled();
  await next.done;
  assert.match(runner.unsafe, /ee-1/);
  // The second job never sent its goal.
  assert.equal(launcher.calls.filter((c) => c.name === "move_ee").length, 1);
});
