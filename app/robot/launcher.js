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

  async function call(name, args = {}, { signal, timeout: ms } = {}) {
    if (!tools.has(name)) throw Error(`${name}: not allowed`);
    if (args.target !== undefined && args.target !== "sim")
      throw Error(`${name}: only the simulator can be controlled`);
    const response = await request(origin + "/api/agent/call", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, arguments: args }),
      signal: signalFor(signal, ms),
      redirect: "error",
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.ok)
      throw launcherError(name, body, response.status);
    return body.data;
  }

  async function camera(name, { signal } = {}) {
    if (!cameras.has(name)) throw Error(`camera ${name}: unknown`);
    const response = await request(
      origin + "/api/camera?camera=" + encodeURIComponent(name),
      { signal: signalFor(signal), redirect: "error" },
    );
    const type = response.headers.get("content-type") || "";
    if (!response.ok || !type.startsWith("image/jpeg"))
      throw Error(`camera ${name}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  // The launcher also drives real robots. Refuse to start unless it reports a
  // running simulation.
  async function checkSimulation(options) {
    const { status } = await call("sim_status", { lines: 0 }, options);
    if (!status?.running || status.phase !== "running")
      throw Error("No simulation is running on the launcher.");
    return status;
  }

  return { origin, call, camera, checkSimulation };
}

module.exports = { createLauncher, launcherUrl, tools };
