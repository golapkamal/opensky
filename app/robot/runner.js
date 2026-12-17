// Runs one motion plan at a time as a preemptible job. A move_ee goal is
// started without waiting and polled, so stop() can cancel it at any moment
// instead of after the motion. A stopped job sends nothing more except the
// cancel of a goal it learns about too late, never retries, and its late
// result is dropped.

const live = new Set(["accepted", "executing"]);

function createRunner({
  launcher,
  emit = () => {},
  onEnd = () => {},
  poll = 0.25,
}) {
  let job = null;
  // The last job, stopped or not, until it has fully unwound. A new job waits
  // for it, so a command still on its way can never land after the new one.
  let tail = Promise.resolve();

  function cancelled(current) {
    if (current.stopped)
      throw Object.assign(Error("Cancelled"), { stopped: true });
  }

  async function goal(current, step) {
    const started = await launcher.call(step.tool, step.args);
    const id = started?.id ?? started?.goal_id;
    if (!id) throw Error(`${step.phase}: the launcher returned no goal id`);
    if (current.stopped) {
      // stop() may have run before this goal existed.
      await launcher.call("cancel_goal", { goal_id: id }).catch(() => {});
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
    const out = {};
    for (const step of current.plan.steps) {
      cancelled(current);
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
    start(plan) {
      if (job) throw Error(`a ${job.plan.skill} is still running`);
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
    // Hold the robot now. Resolves when the stop command has been answered,
    // without waiting for the job to unwind.
    async stop() {
      const current = job;
      if (!current) return null;
      job = null;
      current.stopped = true;
      current.controller.abort();
      const { plan } = current;
      let summary;
      try {
        const answer = await launcher.call(
          plan.stop,
          plan.stop === "cancel_goal" ? { goal_id: "all" } : {},
          { timeout: 5000 },
        );
        summary = answer?.summary ?? "stopped";
      } catch (e) {
        summary = "stop failed: " + e.message;
      }
      return {
        skill: plan.skill,
        args: plan.args,
        phase: current.phase,
        progress: current.progress,
        stop: summary,
      };
    },
    // Resolves once every job, stopped or not, has fully unwound.
    settled: () => tail,
  };
}

module.exports = { createRunner };
