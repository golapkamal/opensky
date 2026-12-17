// A simulated launcher and model for the robot tests. Nothing here touches
// the network.
const { setTimeout: delay } = require("node:timers/promises");

const motionTools = new Set(["move_ee", "set_gripper", "drive_base"]);
const apple = {
  name: "/World/Scene/food_produce_apple_b01_00",
  pos_base: [0.4258, 0.1474, 0.6696],
};
const tangerine = {
  name: "/World/Scene/food_produce_tangerine_b01_00",
  pos_base: [0.4288, -0.1316, 0.6694],
};

function fakeLauncher({
  polls = 4,
  gripMs = 5,
  props = [apple, tangerine],
  running = true,
  // "reject": cancel_goal fails; "ignore": it answers but the goal keeps going.
  cancel = "ok",
} = {}) {
  const calls = [];
  const goals = new Map();
  let count = 0;
  const launcher = {
    running,
    cancel,
    calls,
    goals,
    props,
    motions: () => calls.filter((c) => motionTools.has(c.name)),
    after: (index) => calls.slice(index).filter((c) => motionTools.has(c.name)),
    async call(name, args = {}, { signal } = {}) {
      signal?.throwIfAborted();
      calls.push({ name, args, at: Date.now() });
      switch (name) {
        case "sim_status":
          return {
            status: {
              running: launcher.running,
              phase: launcher.running ? "running" : "stopped",
            },
          };
        case "scene_get_objects":
          return {
            scene_props: launcher.props.filter((p) =>
              p.name.includes(args.query),
            ),
          };
        case "move_ee": {
          for (const g of goals.values())
            if (g.status === "executing") g.status = "preempted";
          const id = `ee-${++count}`;
          goals.set(id, { status: "executing", polls: 0 });
          return { id, status: "accepted" };
        }
        case "get_goal": {
          await delay(Math.min((args.wait ?? 0) * 1000, 5), null, { signal });
          const id = args.goal_id ?? [...goals.keys()].at(-1);
          const g = goals.get(id);
          if (!g)
            throw Object.assign(Error("get_goal: NOT_FOUND unknown goal"), {
              code: "NOT_FOUND",
            });
          if (g.status === "executing" && ++g.polls >= polls)
            g.status = "succeeded";
          return {
            id,
            target: "sim",
            status: g.status,
            feedback: { pos_err_mm: { left: 50 } },
            result: g.status === "executing" ? null : { status: g.status },
          };
        }
        case "cancel_goal": {
          if (launcher.cancel === "reject")
            throw Error("cancel_goal: UNAVAILABLE session busy");
          if (launcher.cancel !== "ignore")
            for (const [id, g] of goals)
              if (
                g.status === "executing" &&
                (args.goal_id === "all" || args.goal_id === id)
              )
                g.status = "canceled";
          return { summary: "canceled" };
        }
        case "set_gripper": {
          await delay(gripMs);
          const arm = args.left ? "left" : "right";
          return { grippers: { [arm]: { holding: true, measured_m: 0.067 } } };
        }
        case "drive_base":
          await delay(gripMs);
          return { reached: true };
        case "emergency_stop":
          return { summary: "stopped" };
        case "get_ee_pose":
          return { left: {}, right: {}, lift: 0.11 };
        default:
          throw Error(`${name}: not faked`);
      }
    },
    async camera() {
      return Buffer.from("jpeg");
    },
    async checkSimulation() {
      const { status } = await launcher.call("sim_status", { lines: 0 });
      if (!status.running) throw Error("No simulation is running.");
    },
  };
  return launcher;
}

// The launcher's tool list as /api/agent/tools serves it: only these three
// take a target.
const targeted = new Set(["move_ee", "get_ee_pose", "check_reach"]);
const schemas = (names) =>
  names.map((name) => ({
    name,
    inputSchema: {
      type: "object",
      properties: targeted.has(name)
        ? { target: { type: "string", enum: ["sim", "real"] } }
        : {},
    },
  }));

// HTTP in front of a fake launcher, for tests of the real client. Set
// `down` to refuse connections.
function fakeRequest(
  fake,
  tools = schemas([...require("../../app/robot/launcher").tools]),
) {
  const http = {
    down: false,
    sent: [],
    async request(url, init = {}) {
      http.sent.push(url);
      if (http.down)
        throw new TypeError("fetch failed", {
          cause: { code: "ECONNREFUSED" },
        });
      if (url.endsWith("/api/agent/tools"))
        return Response.json({ ok: true, data: tools });
      const { name, arguments: args } = JSON.parse(init.body);
      try {
        const data = await fake.call(name, args, { signal: init.signal });
        return Response.json({ ok: true, data });
      } catch (e) {
        if (init.signal?.aborted) throw e;
        return Response.json({ ok: false, code: e.code, error: e.message });
      }
    },
  };
  return http;
}

const call = (
  name,
  args,
  id = name + "-" + Math.random().toString(36).slice(2),
) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

// Each chat() takes the next reply. A reply is a message, or a function of
// (messages, signal) that returns one.
function fakeModel(replies) {
  const seen = [];
  return {
    seen,
    replies,
    async chat(messages, tools, signal) {
      seen.push(structuredClone(messages));
      const next = replies.shift() ?? { content: "Done." };
      const message =
        typeof next === "function" ? await next(messages, signal) : next;
      signal.throwIfAborted();
      return message;
    },
  };
}

// Resolves when the predicate holds, polling a fake clock-free loop.
async function until(predicate, ms = 2000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw Error("timed out waiting");
    await delay(2);
  }
}

module.exports = {
  fakeRequest,
  schemas,
  fakeLauncher,
  fakeModel,
  call,
  until,
  apple,
  tangerine,
};
