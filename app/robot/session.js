// A full-duplex session with a simulated robot. The person can speak at any
// moment. Each utterance first ends the model turn in flight, so that turn
// can't start another motion, then stops the running motion without waiting
// for the model, and only then asks the model to replan with what was
// cancelled and where it stopped.
const { plan, skills } = require("./skills");
const { createRunner } = require("./runner");

const instructions = `You control a Unitree G1-D robot (wheeled base, lift, two arms with parallel grippers) in a simulated supermarket. A person talks to you while you work. Reply in the person's language.

How this session works:
- Motions (pick, home, reach, grip, drive) START and return at once. You get a [runtime] message when a motion ends. Only one motion runs at a time, and only one motion may be requested per reply.
- The person approves each motion before it starts. If they don't, nothing moved. Don't propose it again unless they ask.
- The person can speak at any moment, including during a motion or while approval is pending. When they do, the runtime has ALREADY stopped the motion and the arms hold where they are. Read what was cancelled, then follow the newest request. Never resume or resend a cancelled motion unless the person asks for it again.
- Keep turns short: decide, call the next tool, and let the motion run. Use \`say\` for one short sentence when you start a task, when the person changes it, and when you finish or fail.
- Report failures honestly. Never retry a failed motion without telling the person.

Frames: robot base frame in metres, x forward, y left, z up. \`find\` returns where objects rest (their bottom), in this frame.

Skills:
- To fetch a fruit, call \`pick\` with apple or tangerine. It uses the arm on the fruit's side (apple: left, tangerine: right), opens the gripper, approaches from above, grasps and lifts 12 cm, and reports whether it holds the fruit. Prefer \`pick\` over \`reach\` and \`grip\`.
- The robot already stands at the produce counter in front of the apple and tangerine baskets.
- After an interrupted pick, the other arm can start the new pick right away. Bring the stopped arm \`home\` later if it is in the way. \`home\` and opening a gripper drop what the hand holds.
- \`look\` at a camera when you want to check what happened.`;

const object = (properties, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
});
const arm = { type: "string", enum: ["left", "right"] };
const vector = { type: "array", items: { type: "number" } };
const tools = [
  {
    name: "pick",
    description:
      "START picking up a fruit (apple or tangerine) with the arm on its side. Returns at once; a [runtime] message reports whether the hand holds it.",
    parameters: object({
      object: { type: "string", enum: ["apple", "tangerine"] },
    }),
  },
  {
    name: "home",
    description:
      "START opening one gripper (dropping what it holds) and bringing that arm to rest.",
    parameters: object({ arm }),
  },
  {
    name: "reach",
    description:
      "START moving one hand to a pose in the base frame. The other arm holds.",
    parameters: object({ arm, pos: vector, quat_xyzw: vector }),
  },
  {
    name: "grip",
    description: "START opening or closing one gripper.",
    parameters: object({
      arm,
      action: { type: "string", enum: ["open", "close"] },
    }),
  },
  {
    name: "drive",
    description:
      "START driving the base: forward in metres (±0.5) and/or turn in radians (left positive, ±1.57).",
    parameters: object(
      { forward: { type: "number" }, turn: { type: "number" } },
      [],
    ),
  },
  {
    name: "hold",
    description: "Stop the running motion. The arms hold where they are.",
    parameters: object({}),
  },
  {
    name: "look",
    description:
      "Take a picture: head (stereo pair side by side), left_wrist or right_wrist. The image follows the tool results.",
    parameters: object({
      camera: { type: "string", enum: ["head", "left_wrist", "right_wrist"] },
    }),
  },
  {
    name: "find",
    description:
      "Where scene objects matching a word rest (apple, tangerine, basket), from the simulator.",
    parameters: object({ query: { type: "string" } }),
  },
  {
    name: "state",
    description: "Hand poses, lift height and waist angles now.",
    parameters: object({}),
  },
  {
    name: "say",
    description: "Say one short sentence to the person.",
    parameters: object({ text: { type: "string" } }),
  },
];

// A turn that was cut off can leave tool calls without an answer, which the
// API rejects. Answer them right after their call.
function repair(messages) {
  const answered = new Set(
    messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id),
  );
  for (let i = 0; i < messages.length; i++) {
    const missing = (messages[i].tool_calls ?? []).filter(
      (c) => !answered.has(c.id),
    );
    if (!missing.length) continue;
    let at = i + 1;
    while (messages[at]?.role === "tool") at++;
    messages.splice(
      at,
      0,
      ...missing.map((c) => ({
        role: "tool",
        tool_call_id: c.id,
        content: "Not run: the person spoke before it ran.",
      })),
    );
    missing.forEach((c) => answered.add(c.id));
  }
  return messages;
}

const json = (value) => JSON.stringify(value);
const stopNote = (stopped) =>
  stopped.confirmed
    ? `Your ${stopped.skill} was stopped; the launcher confirmed that nothing moves and the arms hold. Cancelled: ${json(stopped)}`
    : `Your ${stopped.skill} was told to stop, but the stop was NOT confirmed. The robot may still be moving and no motion can start until a stop is confirmed. Tell the person. Details: ${json(stopped)}`;
const short = (name) => String(name).split("/").at(-1);

function createSession({
  launcher,
  model,
  approve,
  emit: send = () => {},
  skipApproval = false,
  now = () => performance.now(),
  poll,
  turns = 8,
}) {
  const t0 = now();
  const since = (t) => Math.round(now() - t);
  const emit = (event) => send({ t: Math.round(now() - t0) / 1000, ...event });
  const messages = [{ role: "system", content: instructions }];
  let turn = null;
  let thinking = Promise.resolve();
  // When the person last spoke, until the model answered / a motion started.
  let heard = null;
  let redirected = null;
  let closed = false;
  let stopping = null;
  // Bumped by every utterance and Ctrl+C. A continuation that finds it
  // changed after a wait was superseded and must not wake the model.
  let epoch = 0;
  const waiters = [];

  const runner = createRunner({ launcher, emit, onEnd: ended, poll });
  const stale = (t) => t !== turn || t.controller.signal.aborted;
  const busy = () => !!turn || !!runner.job;
  function notify() {
    if (busy()) return;
    waiters.splice(0).forEach((resolve) => resolve());
  }

  function ended(job, outcome, value) {
    const { skill } = job.plan;
    const s = Math.round((Date.now() - job.started) / 100) / 10;
    emit({
      type: outcome,
      skill,
      s,
      [outcome === "done" ? "result" : "message"]: value,
    });
    messages.push({
      role: "user",
      content: `[runtime] ${skill} ${outcome === "done" ? "finished" : "failed"} after ${s} s: ${json(value)}`,
    });
    if (closed) return notify();
    wake();
  }

  function end() {
    turn?.controller.abort();
    turn = null;
  }

  function wake() {
    end();
    repair(messages);
    const current = (turn = { controller: new AbortController() });
    thinking = think(current)
      .catch((e) => {
        if (!stale(current)) emit({ type: "error", message: e.message });
      })
      .finally(() => {
        if (turn === current) turn = null;
        notify();
      });
  }

  async function think(current) {
    const { signal } = current.controller;
    for (let i = 0; i < turns; i++) {
      const started = now();
      const message = await model.chat(messages, tools, signal);
      if (stale(current)) return;
      const calls = message.tool_calls ?? [];
      emit({
        type: "model",
        ms: since(started),
        text: message.content || "",
        calls: calls.map((c) => [c.function?.name, c.function?.arguments]),
      });
      if (heard !== null) {
        emit({ type: "replan", ms: since(heard) });
        heard = null;
      }
      messages.push({
        role: "assistant",
        content: message.content ?? "",
        ...(calls.length && { tool_calls: calls }),
      });
      if (!calls.length) {
        if (message.content) emit({ type: "reply", text: message.content });
        return;
      }
      const results = await batch(current, calls);
      if (!results) return;
      messages.push(...results.answers, ...results.images);
      if (runner.job) return;
    }
  }

  // The whole reply is checked before any of it runs: arguments parse, at
  // most one motion, and that motion's full plan is valid.
  async function batch(current, calls) {
    const parsed = calls.map((c) => {
      try {
        const args = JSON.parse(c.function?.arguments || "{}");
        if (!args || typeof args !== "object") throw Error();
        return { id: c.id, name: c.function?.name, args };
      } catch {
        return {
          id: c.id,
          name: c.function?.name,
          error: "arguments are not a JSON object",
        };
      }
    });
    const refuse = (why) => ({
      answers: parsed.map((c) => ({
        role: "tool",
        tool_call_id: c.id,
        content: "Not run, nothing in this reply ran: " + why,
      })),
      images: [],
    });
    const bad = parsed.find((c) => c.error);
    if (bad) return refuse(`${bad.name}: ${bad.error}`);
    const unknown = parsed.find(
      (c) => !Object.hasOwn(skills, c.name) && !local[c.name],
    );
    if (unknown) return refuse(`unknown tool ${unknown.name}`);
    const motions = parsed.filter((c) => Object.hasOwn(skills, c.name));
    if (motions.length > 1) return refuse("request one motion per reply");
    let motion;
    if (motions.length) {
      if (launcher.lost)
        return refuse(
          `the simulation was lost (${launcher.lost}). Nothing more will be sent`,
        );
      if (runner.unsafe)
        return refuse(
          `${runner.unsafe}. The robot may still be moving. Tell the person; only their Stop (Ctrl+C) can confirm it`,
        );
      if (runner.job)
        return refuse(
          `a ${runner.job.plan.skill} is still running; call hold first`,
        );
      try {
        motion = await plan(motions[0].name, motions[0].args, {
          launcher,
          signal: current.controller.signal,
        });
      } catch (e) {
        if (stale(current)) return null;
        return refuse(`${motions[0].name}: ${e.message}`);
      }
      if (stale(current)) return null;
    }
    const answers = [];
    const images = [];
    for (const call of parsed) {
      let content;
      try {
        content = Object.hasOwn(skills, call.name)
          ? await begin(current, motion)
          : await local[call.name](call.args, { current, images });
      } catch (e) {
        content = "Error: " + e.message;
      }
      if (stale(current)) return null;
      answers.push({ role: "tool", tool_call_id: call.id, content });
    }
    return { answers, images };
  }

  async function begin(current, motion) {
    if (!skipApproval) {
      emit({
        type: "approval",
        skill: motion.skill,
        describe: motion.describe,
      });
      try {
        await approve([motion], current.controller.signal);
      } catch {
        if (stale(current)) return "Not run: the person spoke.";
        emit({ type: "refused", skill: motion.skill });
        return "Not run: the person did not allow it. Nothing moved.";
      }
      emit({ type: "allowed", skill: motion.skill });
    }
    // Recheck after the wait: a cancelled turn must not start anything.
    if (stale(current) || closed) return "Not run: the person spoke.";
    runner.start(motion);
    emit({
      type: "start",
      skill: motion.skill,
      args: motion.args,
      ...(redirected !== null && { since_utterance_ms: since(redirected) }),
    });
    redirected = null;
    return `Started: ${motion.describe}.`;
  }

  const local = {
    async hold() {
      const stopped = await runner.stop();
      if (stopped) emit({ type: "hold", ...stopped });
      return stopped ? `Stopped: ${json(stopped)}` : "Nothing was moving.";
    },
    async say({ text }) {
      emit({ type: "say", text: String(text ?? "") });
      return "Said.";
    },
    async look({ camera = "head" }, { current, images }) {
      const jpeg = await launcher.camera(camera, {
        signal: current.controller.signal,
      });
      images.push({
        role: "user",
        content: [
          { type: "text", text: `[runtime] ${camera} camera` },
          {
            type: "image_url",
            image_url: {
              url: "data:image/jpeg;base64," + jpeg.toString("base64"),
            },
          },
        ],
      });
      return "The image follows.";
    },
    async find({ query }, { current }) {
      const data = await launcher.call(
        "scene_get_objects",
        { query: String(query ?? ""), limit: 6 },
        { signal: current.controller.signal },
      );
      return json(
        (data?.scene_props ?? []).map((p) => ({
          name: short(p.name),
          pos_base: p.pos_base?.map((v) => Math.round(v * 1000) / 1000),
        })),
      );
    },
    async state(_, { current }) {
      const d = await launcher.call(
        "get_ee_pose",
        {},
        { signal: current.controller.signal },
      );
      const { left, right, lift, waist_pitch, waist_yaw } = d ?? {};
      return json({ left, right, lift, waist_pitch, waist_yaw });
    },
  };

  // One stop at a time. Whoever arrives while it is pending waits for the
  // same answer; the cancelled motion is reported to the one who started it.
  function stop(reason, started, report) {
    end();
    if (stopping) return stopping.then(() => null);
    stopping = runner.stop().then((stopped) => {
      stopping = null;
      if (stopped) {
        emit({ type: "reflex", reason, ms: since(started), ...stopped });
        report?.(stopped);
      }
      return stopped;
    });
    return stopping;
  }

  return {
    get busy() {
      return busy();
    },
    get messages() {
      return messages;
    },
    async hear(text) {
      if (closed) return;
      const started = now();
      emit({ type: "utterance", text });
      heard = redirected = started;
      // Keep the order things were said in: a second utterance can arrive
      // while this one still waits for the stop to be answered.
      const message = { role: "user", content: `[person] ${text}` };
      messages.push(message);
      const ticket = ++epoch;
      await stop("person spoke", started, (stopped) => {
        message.content += `\n[runtime] ${stopNote(stopped)}`;
      });
      if (closed || ticket !== epoch) return;
      wake();
    },
    // Ctrl+C: stop everything and wait for the person.
    async interrupt() {
      epoch++;
      let stopped = await stop("interrupted", now());
      // Waited for someone else's stop. If it wasn't confirmed, try again:
      // the person asked for it.
      if (runner.unsafe) stopped = await stop("interrupted", now());
      messages.push({
        role: "user",
        content:
          "[runtime] The person pressed Stop." +
          (stopped ? " " + stopNote(stopped) : ""),
      });
      notify();
      return stopped;
    },
    idle() {
      return new Promise((resolve) => {
        waiters.push(resolve);
        notify();
      });
    },
    async close() {
      closed = true;
      await stop("session ended", now());
      await Promise.allSettled([thinking, runner.settled()]);
      notify();
    },
  };
}

module.exports = { createSession, instructions, tools, repair };
