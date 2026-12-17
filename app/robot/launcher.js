// Client for the HTTP API of the unitree_sim_isaaclab launcher. It reaches a
// launcher on this computer only (use an SSH tunnel for another machine) and
// only the simulated robot: the tools below are the only ones it calls, and a
// request for the real robot is refused before anything is sent.

const tools = new Set([
  "sim_status",
  "scene_get_objects",
  "get_ee_pose",
  "check_reach",
  "move_ee",
  "get_goal",
  "cancel_goal",
  "set_gripper",
  "drive_base",
  "emergency_stop",
]);
// Tools that take a target. Each of these gets "sim" on every call.
const targeted = new Set(["move_ee", "get_ee_pose", "check_reach"]);
// Tools that move the robot. None is sent after the simulation was lost.
const commands = new Set(["move_ee", "set_gripper", "drive_base"]);
const cameras = new Set(["head", "left_wrist", "right_wrist"]);
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

function launcherUrl(value) {
  const input = typeof value === "string" ? value.trim() : "";
  const url = URL.parse(input);
  if (
    !url ||
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw Error(
      "Pass the launcher as http://127.0.0.1:<port> without a path, query or credentials.",
    );
  if (!loopback.has(url.hostname))
    throw Error(
      "The launcher must run on this computer. Forward a remote one with ssh -L.",
    );
  return url.origin;
}

function launcherError(name, body, status) {
  const detail = body?.error ?? body?.message ?? `HTTP ${status}`;
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  return Object.assign(
    Error(`${name}: ${body?.code ? body.code + " " : ""}${text}`),
    { code: body?.code },
  );
}

function createLauncher({ url, request = fetch, timeout = 30000 }) {
  const origin = launcherUrl(url);
  const signalFor = (signal, ms = timeout) =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(ms)])
      : AbortSignal.timeout(ms);
  // Why the simulation is gone. Once set, no command is sent again in this
  // session, even if the launcher answers later.
  let lost = null;
  const lose = (why) => (lost ??= why);

  async function send(path, init, signal, ms) {
    try {
      return await request(origin + path, {
        ...init,
        signal: signalFor(signal, ms),
        redirect: "error",
      });
    } catch (e) {
      // No answer at all, as opposed to a cancelled or slow one.
      if (e instanceof TypeError)
        lose(`the launcher can't be reached: ${e.cause?.code ?? e.message}`);
      throw e;
    }
  }

  async function call(name, args = {}, { signal, timeout: ms } = {}) {
    if (!tools.has(name)) throw Error(`${name}: not allowed`);
    if (args.target !== undefined && args.target !== "sim")
      throw Error(`${name}: only the simulator can be controlled`);
    if (lost && commands.has(name))
      throw Error(`${name}: not sent, the simulation was lost (${lost})`);
    // Name the simulator wherever the launcher takes a target, rather than
    // relying on its default.
    const body = targeted.has(name) ? { ...args, target: "sim" } : args;
    const response = await send(
      "/api/agent/call",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, arguments: body }),
      },
      signal,
      ms,
    );
    const answer = await response.json().catch(() => null);
    if (!response.ok || !answer?.ok)
      throw launcherError(name, answer, response.status);
    return answer.data;
  }

  async function camera(name, { signal } = {}) {
    if (!cameras.has(name)) throw Error(`camera ${name}: unknown`);
    const response = await send(
      "/api/camera?camera=" + encodeURIComponent(name),
      {},
      signal,
    );
    const type = response.headers.get("content-type") || "";
    if (!response.ok || !type.startsWith("image/jpeg"))
      throw Error(`camera ${name}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  // The launcher also drives real robots. Before every motion: is the
  // simulation still running?
  async function checkSimulation(options) {
    const { status } = await call("sim_status", { lines: 0 }, options);
    if (!status?.running || status.phase !== "running")
      throw Error(lose("No simulation is running on the launcher."));
    return status;
  }

  // The launcher rejects arguments it doesn't know, so a target can only be
  // named where the tool takes one. Check that it takes one exactly where
  // expected: if that ever changes, a default would decide where commands go.
  async function connect(options) {
    const response = await send("/api/agent/tools", {}, options?.signal);
    const list = (await response.json().catch(() => null))?.data;
    if (!Array.isArray(list)) throw Error("The launcher sent no tool list.");
    for (const name of tools) {
      const tool = list.find((t) => t?.name === name);
      if (!tool) throw Error(`The launcher has no ${name} tool.`);
      const takes = Object.hasOwn(tool.inputSchema?.properties ?? {}, "target");
      if (takes !== targeted.has(name))
        throw Error(
          `The launcher's ${name} ${takes ? "now takes" : "no longer takes"} a target. Update Opensky before using it.`,
        );
    }
    return checkSimulation(options);
  }

  return {
    origin,
    call,
    camera,
    checkSimulation,
    connect,
    get lost() {
      return lost;
    },
  };
}

module.exports = { createLauncher, launcherUrl, tools };
