// Runs one motion plan at a time as a preemptible job. A move_ee goal is
// started without waiting and polled, so stop() can cancel it at any moment
// instead of after the motion. A stopped job sends nothing more except the
// cancel of a goal it learns about too late, never retries, and its late
// result is dropped.
//
// A stop counts only once the launcher confirms that no goal is still
// running. Until then the robot's state is unknown, and no motion may start.

const live = new Set(["accepted", "executing"]);

function createRunner({
  launcher,
  emit = () => {},
  onEnd = () => {},
  poll = 0.25,
  stopTimeout = 5000,
}) {
  let job = null;
  // The last job, stopped or not, until it has fully unwound. A new job waits
  // for it, so a command still on its way can never land after the new one.
  let tail = Promise.resolve();
  // Why the robot may still be moving, or null once a stop was confirmed.
  let unsafe = null;
  // The stopped job a later stop() reports on while the state is unknown.
  let held = null;

  function cancelled(current) {
    if (current.stopped)
      throw Object.assign(Error("Cancelled"), { stopped: true });
  }
  function blocked() {
    if (unsafe) throw Error(`No motion can start: ${unsafe}`);
    if (launcher.lost)
      throw Error(
        `No motion can start: the simulation was lost (${launcher.lost})`,
      );
  }

  // Ask the launcher whether a goal is still running: the given one, or the
  // latest. A launcher that has never had a goal has none running.
  async function running(id) {
    try {
      const g = await launcher.call("get_goal", id ? { goal_id: id } : {}, {
        timeout: stopTimeout,
      });
      return live.has(g?.status) ? (g.id ?? id ?? "the latest goal") : null;
    } catch (e) {
      if (!id && e.code === "NOT_FOUND") return null;
      throw e;
    }
  }

  // Send a stop and confirm it. Returns null, or why it wasn't confirmed.
  async function secure(kind, id) {
    try {
      await launcher.call(
        kind,
        kind === "cancel_goal" ? { goal_id: id ?? "all" } : {},
        { timeout: stopTimeout },
      );
      const still = kind === "cancel_goal" && (await running(id));
      if (still) throw Error(`${still} is still moving after the cancel`);
      return null;
    } catch (e) {
      return `the stop was not confirmed (${e.message})`;
    }
  }

  async function goal(current, step) {
    const started = await launcher.call(step.tool, step.args);
    const id = started?.id ?? started?.goal_id;
    if (!id) throw Error(`${step.phase}: the launcher returned no goal id`);
    if (current.stopped) {
      // stop() may have run before this goal existed.
      const problem = await secure("cancel_goal", id);
      if (problem) {
        unsafe = `${id}: ${problem}`;
        held = current;
      }
      cancelled(current);
    }
    current.goal = id;
    for (;;) {
      const g = await launcher.call(
        "get_goal",
        { goal_id: id, wait: poll },
        { signal: current.controller.signal },
      );
      cancelled(current);
      if (g?.target !== "sim") {
        // Never expected. Stop it and trust nothing until a stop is confirmed.
        const problem = await secure("cancel_goal", id);
        unsafe = `goal ${id} reports target ${g?.target}${problem ? `, and ${problem}` : ""}`;
        held = current;
        throw Error(`${step.phase}: goal ${id} is not in the simulator`);
      }
      current.progress = {
        phase: step.phase,
        status: g?.status,
        pos_err_mm: g?.feedback?.pos_err_mm ?? null,
      };
      if (live.has(g?.status)) continue;
      if (g?.status === "succeeded") return g;
      const why = g?.result?.message ?? g?.summary ?? "";
      throw Error(`${step.phase}: ${g?.status} ${why}`.trim());
    }
  }

  async function execute(current, previous) {
    await previous;
    try {
      cancelled(current);
      blocked();
      await launcher.checkSimulation();
      return await steps(current);
    } catch (e) {
      // Was the simulation lost? Then nothing more may be sent.
      if (!current.stopped) await launcher.checkSimulation().catch(() => {});
      throw e;
    }
  }

  async function steps(current) {
    const out = {};
    for (const step of current.plan.steps) {
      cancelled(current);
      blocked();
      current.phase = step.phase;
      current.progress = { phase: step.phase };
      emit({ type: "phase", skill: current.plan.skill, phase: step.phase });
      if (step.tool === "move_ee") out[step.phase] = await goal(current, step);
      else {
        out[step.phase] = await launcher.call(step.tool, step.args, {
          timeout: step.timeout,
          // Reads may be abandoned. Commands finish so their outcome is known.
          signal: step.check ? current.controller.signal : undefined,
        });
        cancelled(current);
        step.check?.(out[step.phase]);
      }
    }
    return current.plan.result(out);
  }

  function finish(current, outcome, value) {
    if (current.stopped || job !== current) {
      emit({ type: "stale", skill: current.plan.skill, outcome });
      return;
    }
    job = null;
    onEnd(current, outcome, value);
  }

  return {
    get job() {
      return job;
    },
    get unsafe() {
      return unsafe;
    },
    start(plan) {
      if (job) throw Error(`a ${job.plan.skill} is still running`);
      blocked();
      const current = {
        plan,
        controller: new AbortController(),
        phase: null,
        progress: null,
        goal: null,
        stopped: false,
        started: Date.now(),
      };
      job = current;
      current.done = execute(current, tail).then(
        (result) => finish(current, "done", result),
        (e) => finish(current, "failed", e.message),
      );
      tail = current.done;
      return current;
    },
    // Hold the robot now. Resolves when the stop is confirmed or known to be
    // unconfirmed, without waiting for the job to unwind. While the state is
    // unknown, another stop() tries again.
    async stop() {
      const current = job ?? (unsafe && held);
      if (!current) return null;
      if (job) {
        job = null;
        current.stopped = true;
        current.controller.abort();
      }
      const { plan } = current;
      const problem = await secure(plan.stop);
      unsafe = problem;
      held = problem ? current : null;
      return {
        skill: plan.skill,
        args: plan.args,
        phase: current.phase,
        progress: current.progress,
        stop: problem ?? "confirmed: no goal is running",
        confirmed: !problem,
      };
    },
    // Resolves once every job, stopped or not, has fully unwound.
    settled: () => tail,
  };
}

module.exports = { createRunner };
