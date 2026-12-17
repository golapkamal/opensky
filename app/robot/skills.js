// Robot skills as plans: every command a skill will send is computed and
// checked before the first one goes out. The runner only executes plans.
//
// Numbers are for a Unitree G1-D with Dex1 grippers in the simulator's
// supermarket scene, standing in front of the produce baskets. They were
// measured there: approach 70° about y from above, TCP offset 8 mm onto the
// pad centre, grasp at the fruit's centre (the scene reports its bottom), lift
// 12 cm while the wrist turns back to 60°.

const arms = ["left", "right"];
const tcpOffset = 0.008;
const homePose = {
  left: [0.42, 0.15, 0.87],
  right: [0.42, -0.15, 0.87],
};
const level = [0, 0.031, 0, 0.9995];
const tilt70 = [0, 0.5736, 0, 0.8192];
const tilt60 = [0, 0.5, 0, 0.866];
const approach = [0.342, 0, -0.94];
// Half heights: the scene reports where an object rests, not its centre.
const fruit = { apple: 0.036, tangerine: 0.03, orange: 0.03 };
const names = { orange: "tangerine" };
// Base frame, metres. Anything outside is a mistake, not a reach.
const workspace = [
  [0.15, 0.75],
  [-0.5, 0.5],
  [0.55, 1.2],
];
const limits = { forward: 0.5, turn: Math.PI / 2 };
const moved = 0.01;

const round = (v) => Math.round(v * 1e4) / 1e4;
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const oneOf = (value, list, name) => {
  if (!list.includes(value))
    throw Error(`${name} must be ${list.join(" or ")}`);
  return value;
};

function position(pos) {
  if (!Array.isArray(pos) || pos.length !== 3 || !pos.every(finite))
    throw Error("pos must be three numbers [x, y, z] in metres");
  pos.forEach((v, i) => {
    const [low, high] = workspace[i];
    if (v < low || v > high)
      throw Error(`pos ${"xyz"[i]}=${v} is outside ${low}…${high} m`);
  });
  return pos.map(round);
}

function rotation(quat) {
  if (!Array.isArray(quat) || quat.length !== 4 || !quat.every(finite))
    throw Error("quat_xyzw must be four numbers");
  if (Math.abs(Math.hypot(...quat) - 1) > 0.02)
    throw Error("quat_xyzw must be a unit quaternion");
  return quat;
}

const pose = (arm, pos, quat) => ({
  [arm]: { pos: position(pos), quat_xyzw: rotation(quat) },
  [arm === "left" ? "right" : "left"]: "hold",
  wait: false,
  tcp_offset: tcpOffset,
});
const move = (phase, arm, pos, quat) => ({
  phase,
  tool: "move_ee",
  args: pose(arm, pos, quat),
});
const grip = (phase, arm, action) => ({
  phase,
  tool: "set_gripper",
  args: { [arm]: action, wait: true },
});
const hand = (out, arm) => out?.grippers?.[arm] ?? {};
const shortName = (name) => String(name).split("/").at(-1);

async function nearest(launcher, query, signal) {
  const data = await launcher.call(
    "scene_get_objects",
    { query, limit: 6 },
    { signal },
  );
  const props = (data?.scene_props ?? []).filter(
    (p) =>
      !/basket/i.test(p.name) &&
      Array.isArray(p.pos_base) &&
      p.pos_base.length === 3 &&
      p.pos_base.every(finite),
  );
  // The near one. The far row is out of reach from the counter.
  return props.sort((a, b) => a.pos_base[0] - b.pos_base[0])[0];
}

const skills = {
  async pick({ object }, { launcher, signal }) {
    const kind = oneOf(
      String(object ?? "").toLowerCase(),
      Object.keys(fruit),
      "object",
    );
    const query = names[kind] ?? kind;
    const found = await nearest(launcher, query, signal);
    if (!found) throw Error(`no ${query} in the scene`);
    const bottom = found.pos_base;
    const arm = bottom[1] > 0 ? "left" : "right";
    const g = [bottom[0], bottom[1], bottom[2] + fruit[kind]];
    const back = (k) => g.map((v, i) => v - k * approach[i]);
    const check = (data) => {
      const now = (data?.scene_props ?? []).find((p) => p.name === found.name);
      if (!now) throw Error(`the ${query} is gone`);
      const shift = Math.hypot(...now.pos_base.map((v, i) => v - bottom[i]));
      if (shift > moved)
        throw Error(
          `the ${query} moved ${Math.round(shift * 1000)} mm since it was planned`,
        );
    };
    return {
      arm,
      describe: `pick the ${query} with the ${arm} arm (open, reach, grasp, lift 12 cm)`,
      steps: [
        {
          phase: "check",
          tool: "scene_get_objects",
          args: { query, limit: 6 },
          check,
        },
        grip("open", arm, "open"),
        move("pregrasp", arm, back(0.08), tilt70),
        move("approach", arm, back(0.04), tilt70),
        move("grasp", arm, g, tilt70),
        grip("close", arm, "close"),
        move("lift", arm, [g[0], g[1], g[2] + 0.12], tilt60),
      ],
      result: (out) => ({
        object: shortName(found.name),
        arm,
        holding: hand(out.close, arm).holding ?? null,
        opening_m: hand(out.close, arm).measured_m ?? null,
      }),
    };
  },

  home({ arm }) {
    oneOf(arm, arms, "arm");
    return {
      arm,
      describe: `open the ${arm} gripper (it drops what it holds) and bring the ${arm} arm to rest`,
      steps: [
        grip("open", arm, "open"),
        move("home", arm, homePose[arm], level),
      ],
      result: () => ({ arm, at: "home" }),
    };
  },

  reach({ arm, pos, quat_xyzw }) {
    oneOf(arm, arms, "arm");
    const step = move("reach", arm, pos, quat_xyzw);
    return {
      arm,
      describe: `move the ${arm} hand to [${step.args[arm].pos.join(", ")}]`,
      steps: [step],
      result: () => ({ arm, at: step.args[arm].pos }),
    };
  },

  grip({ arm, action }) {
    oneOf(arm, arms, "arm");
    oneOf(action, ["open", "close"], "action");
    return {
      arm,
      describe:
        `${action} the ${arm} gripper` +
        (action === "open" ? " (it drops what it holds)" : ""),
      steps: [grip(action, arm, action)],
      result: (out) => ({
        arm,
        holding: hand(out[action], arm).holding ?? null,
        opening_m: hand(out[action], arm).measured_m ?? null,
      }),
    };
  },

  drive({ forward = 0, turn = 0 }) {
    if (!finite(forward) || Math.abs(forward) > limits.forward)
      throw Error(`forward must be within ±${limits.forward} m`);
    if (!finite(turn) || Math.abs(turn) > limits.turn)
      throw Error(`turn must be within ±${round(limits.turn)} rad`);
    if (!forward && !turn) throw Error("pass forward or turn");
    const args = {};
    if (turn) args.turn = round(turn);
    if (forward) args.forward = round(forward);
    return {
      base: true,
      describe:
        "drive the base" +
        (turn ? ` turning ${args.turn} rad` : "") +
        (forward ? ` ${args.forward} m forward` : ""),
      steps: [{ phase: "drive", tool: "drive_base", args, timeout: 120000 }],
      result: (out) => out.drive,
    };
  },
};

// Check a skill's arguments and resolve everything it will send. Throws
// before any command when anything is wrong.
async function plan(skill, args, context) {
  if (!Object.hasOwn(skills, skill)) throw Error(`unknown skill ${skill}`);
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw Error("arguments must be an object");
  const result = await skills[skill](args, context);
  return {
    skill,
    args,
    stop: result.base ? "emergency_stop" : "cancel_goal",
    ...result,
  };
}

module.exports = { plan, skills, homePose, level, tcpOffset };
