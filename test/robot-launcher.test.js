const test = require("node:test");
const assert = require("node:assert/strict");
const { createLauncher, launcherUrl } = require("../app/robot/launcher");
const { plan } = require("../app/robot/skills");
const { fakeLauncher, apple } = require("./fixtures/robot");

function recorder(reply = { ok: true, data: {} }) {
  const sent = [];
  const request = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify(reply), {
      headers: { "content-type": "application/json" },
    });
  };
  return { sent, request };
}

test("the launcher must be plain HTTP on this computer", () => {
  assert.equal(launcherUrl("http://127.0.0.1:18090"), "http://127.0.0.1:18090");
  assert.equal(launcherUrl("http://localhost:8090/"), "http://localhost:8090");
  assert.equal(launcherUrl("http://[::1]:8090"), "http://[::1]:8090");
  for (const url of [
    "http://10.1.1.5:8090",
    "http://robot.example.com:8090",
    "https://127.0.0.1:8090",
    "http://user:pw@127.0.0.1:8090",
    "http://127.0.0.1:8090/api",
    "http://127.0.0.1:8090?x=1",
    "http://127.0.0.2:8090",
    "file:///tmp/x",
    "",
    undefined,
  ])
    assert.throws(() => launcherUrl(url), Error, String(url));
});

test("the real robot and tools outside the list are refused before sending", async () => {
  const { sent, request } = recorder();
  const launcher = createLauncher({ url: "http://127.0.0.1:8090", request });
  await assert.rejects(
    launcher.call("get_ee_pose", { target: "real" }),
    /only the simulator/,
  );
  for (const name of ["stop_sim", "launch_sim", "reset_sim", "release_arms"])
    await assert.rejects(launcher.call(name), /not allowed/);
  await assert.rejects(launcher.camera("../etc"), /unknown/);
  assert.equal(sent.length, 0);
});

test("requests go to the launcher only, refuse redirects and can be aborted", async () => {
  const { sent, request } = recorder({ ok: true, data: { id: "ee-1" } });
  const launcher = createLauncher({ url: "http://127.0.0.1:8090", request });
  const controller = new AbortController();
  assert.deepEqual(
    await launcher.call(
      "move_ee",
      { target: "sim" },
      { signal: controller.signal },
    ),
    { id: "ee-1" },
  );
  const [{ url, init }] = sent;
  assert.equal(url, "http://127.0.0.1:8090/api/agent/call");
  assert.equal(init.redirect, "error");
  assert.deepEqual(JSON.parse(init.body), {
    name: "move_ee",
    arguments: { target: "sim" },
  });
  controller.abort();
  assert.equal(init.signal.aborted, true);
});

test("launcher errors keep the tool name and code", async () => {
  const { request } = recorder({
    ok: false,
    code: "NOT_FOUND",
    error: "unknown goal x",
  });
  const launcher = createLauncher({ url: "http://127.0.0.1:8090", request });
  await assert.rejects(
    launcher.call("get_goal", { goal_id: "x" }),
    /get_goal: NOT_FOUND unknown goal x/,
  );
});

test("a launcher without a running simulation is refused", async () => {
  const { request } = recorder({
    ok: true,
    data: { status: { running: false, phase: "stopped" } },
  });
  const launcher = createLauncher({ url: "http://127.0.0.1:8090", request });
  await assert.rejects(launcher.checkSimulation(), /No simulation/);
});

test("pick follows the measured recipe", async () => {
  const launcher = fakeLauncher();
  const p = await plan("pick", { object: "apple" }, { launcher });
  assert.equal(p.arm, "left");
  assert.equal(p.stop, "cancel_goal");
  assert.deepEqual(
    p.steps.map((s) => s.phase),
    ["check", "open", "pregrasp", "approach", "grasp", "close", "lift"],
  );
  const at = (phase) => p.steps.find((s) => s.phase === phase).args.left;
  assert.deepEqual(at("pregrasp").pos, [0.3984, 0.1474, 0.7808]);
  assert.deepEqual(at("grasp").pos, [0.4258, 0.1474, 0.7056]);
  assert.deepEqual(at("lift").pos, [0.4258, 0.1474, 0.8256]);
  const grasp = p.steps.find((s) => s.phase === "grasp").args;
  assert.equal(grasp.right, "hold");
  assert.equal(grasp.wait, false);
  assert.equal(grasp.tcp_offset, 0.008);
  assert.equal(
    (await plan("pick", { object: "orange" }, { launcher })).arm,
    "right",
  );
  // Planning only reads the scene.
  assert.deepEqual(launcher.motions(), []);
});

test("a fruit that moved after planning stops the pick before it moves", async () => {
  const launcher = fakeLauncher();
  const p = await plan("pick", { object: "apple" }, { launcher });
  const check = p.steps[0].check;
  check({ scene_props: [apple] });
  assert.throws(
    () =>
      check({
        scene_props: [{ ...apple, pos_base: [0.45, 0.1474, 0.6696] }],
      }),
    /moved 24 mm/,
  );
  assert.throws(() => check({ scene_props: [] }), /gone/);
});

test("invalid skill arguments are refused while planning", async () => {
  const launcher = fakeLauncher();
  const bad = [
    ["pick", { object: "banana" }],
    ["pick", null],
    ["home", { arm: "both" }],
    ["grip", { arm: "left", action: "squeeze" }],
    ["reach", { arm: "left", pos: [0.4, 0.1], quat_xyzw: [0, 0, 0, 1] }],
    ["reach", { arm: "left", pos: [2, 0.1, 0.9], quat_xyzw: [0, 0, 0, 1] }],
    ["reach", { arm: "left", pos: [0.4, 0.1, 0.9], quat_xyzw: [0, 0, 0, 2] }],
    ["reach", { arm: "left", pos: [0.4, NaN, 0.9], quat_xyzw: [0, 0, 0, 1] }],
    ["drive", { forward: 3 }],
    ["drive", { turn: 4 }],
    ["drive", {}],
    ["fly", {}],
  ];
  for (const [skill, args] of bad)
    await assert.rejects(plan(skill, args, { launcher }), Error, skill);
  await assert.rejects(
    plan(
      "pick",
      { object: "apple" },
      { launcher: fakeLauncher({ props: [] }) },
    ),
    /no apple/,
  );
  assert.deepEqual(launcher.motions(), []);
});
