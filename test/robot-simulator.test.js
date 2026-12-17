const test = require("node:test");
const assert = require("node:assert/strict");
const { createLauncher, tools } = require("../app/robot/launcher");
const { createRunner } = require("../app/robot/runner");
const { createSession } = require("../app/robot/session");
const { plan } = require("../app/robot/skills");
const {
  fakeLauncher,
  fakeRequest,
  fakeModel,
  schemas,
  call,
  until,
} = require("./fixtures/robot");

const url = "http://127.0.0.1:8090";
function setup(options) {
  const fake = fakeLauncher(options);
  const http = fakeRequest(fake);
  const launcher = createLauncher({ url, request: http.request });
  const ended = [];
  const runner = createRunner({
    launcher,
    poll: 0.001,
    onEnd: (job, outcome, value) => ended.push([outcome, value]),
  });
  return { fake, http, launcher, runner, ended };
}
const commands = new Set(["move_ee", "set_gripper", "drive_base"]);

test("startup checks which tools take a target before anything moves", async () => {
  const names = [...tools];
  const check = (list) =>
    createLauncher({
      url,
      request: fakeRequest(fakeLauncher(), list).request,
    }).connect();
  await check(schemas(names));
  const without = schemas(names).map((t) =>
    t.name === "move_ee" ? { ...t, inputSchema: { properties: {} } } : t,
  );
  await assert.rejects(check(without), /move_ee/);
  const gained = schemas(names).map((t) =>
    t.name === "cancel_goal"
      ? { ...t, inputSchema: { properties: { target: {} } } }
      : t,
  );
  await assert.rejects(check(gained), /cancel_goal/);
  await assert.rejects(
    check(schemas(names.filter((n) => n !== "get_goal"))),
    /get_goal/,
  );
  const stopped = fakeLauncher({ running: false });
  await assert.rejects(
    createLauncher({ url, request: fakeRequest(stopped).request }).connect(),
    /No simulation/,
  );
});

test("every goal is sent to the simulator explicitly", async () => {
  const { fake, launcher, runner } = setup();
  runner.start(await plan("pick", { object: "apple" }, { launcher }));
  await runner.settled();
  const moves = fake.calls.filter((c) => c.name === "move_ee");
  assert.equal(moves.length, 4);
  assert.ok(moves.every((c) => c.args.target === "sim"));
  for (const name of ["get_ee_pose", "check_reach"])
    assert.equal((await capture(name)).target, "sim");
  async function capture(name) {
    const seen = [];
    const spy = createLauncher({
      url,
      request: async (u, init) => {
        seen.push(JSON.parse(init.body).arguments);
        return Response.json({ ok: true, data: {} });
      },
    });
    await spy.call(name, {});
    return seen[0];
  }
});

test("a goal that isn't in the simulator is cancelled and blocks motion", async () => {
  const { fake, launcher, runner, ended } = setup({ polls: 1e9 });
  const original = fake.call;
  fake.call = async (name, ...rest) => {
    const answer = await original(name, ...rest);
    return name === "get_goal" ? { ...answer, target: "real" } : answer;
  };
  runner.start(await plan("pick", { object: "apple" }, { launcher }));
  await runner.settled();
  assert.match(ended[0][1], /not in the simulator/);
  assert.ok(
    fake.calls.some(
      (c) => c.name === "cancel_goal" && c.args.goal_id === "ee-1",
    ),
  );
  assert.match(runner.unsafe, /real/);
});

test("a simulation that stopped between motions gets no more commands", async () => {
  const { fake, http, launcher, runner, ended } = setup();
  runner.start(await plan("home", { arm: "left" }));
  await runner.settled();
  const sent = fake.calls.filter((c) => commands.has(c.name)).length;
  fake.running = false;
  runner.start(await plan("home", { arm: "right" }));
  await runner.settled();
  assert.equal(ended.at(-1)[0], "failed");
  assert.match(launcher.lost, /No simulation/);
  assert.equal(fake.calls.filter((c) => commands.has(c.name)).length, sent);
  // It stays lost even if the simulator answers again.
  fake.running = true;
  const before = http.sent.length;
  assert.throws(
    () => runner.start({ skill: "home", plan: {}, steps: [] }),
    /lost/,
  );
  await assert.rejects(launcher.call("set_gripper", { left: "open" }), /lost/);
  assert.equal(http.sent.length, before);
});

test("a launcher that disconnects mid-motion gets no more commands", async () => {
  const { fake, http, launcher, runner, ended } = setup({ polls: 1e9 });
  const job = runner.start(
    await plan("pick", { object: "apple" }, { launcher }),
  );
  await until(() => job.goal);
  http.down = true;
  await runner.settled();
  assert.equal(ended[0][0], "failed");
  assert.match(launcher.lost, /ECONNREFUSED/);
  http.down = false;
  const moves = fake.calls.filter((c) => commands.has(c.name)).length;
  const model = fakeModel([
    { content: "", tool_calls: [call("pick", { object: "tangerine" })] },
    { content: "The simulator is gone." },
  ]);
  const session = createSession({
    launcher,
    model,
    approve: async () => {},
    poll: 0.001,
  });
  await session.hear("Get me a tangerine.");
  await session.idle();
  const answer = model.seen[1].filter((m) => m.role === "tool").at(-1);
  assert.match(answer.content, /^Not run.*lost/);
  assert.equal(fake.calls.filter((c) => commands.has(c.name)).length, moves);
  await session.close();
});
