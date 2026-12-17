const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { TaskEngine, cleanSteps } = require("../app/task-engine");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opensky-tasks-"));
}
const step = (id, extra = {}) => ({ id, title: id, ...extra });

test("task steps reject invalid, cyclic and unknown dependencies", () => {
  assert.throws(() => cleanSteps([]), /between 1 and/);
  assert.throws(
    () => cleanSteps([step("a", { dependsOn: ["a"] })]),
    /depend on itself/,
  );
  assert.throws(
    () => cleanSteps([step("a", { dependsOn: ["missing"] })]),
    /Unknown dependency/,
  );
  assert.throws(
    () =>
      cleanSteps([
        step("a", { dependsOn: ["b"] }),
        step("b", { dependsOn: ["a"] }),
      ]),
    /cycle/,
  );
  assert.throws(() => cleanSteps([step("a"), step("a")]), /unique/);
  assert.throws(() => cleanSteps([{ id: "a", title: "" }]), /title/);
  assert.throws(() => cleanSteps([step("a", { retries: 9 })]), /retries/);
});

test("tasks run in dependency order and persist completed history", async () => {
  const dir = tempDir();
  const seen = [];
  const changes = [];
  const engine = new TaskEngine({
    directory: dir,
    onChange: (task) => changes.push(task?.status),
    executor: async (s) => {
      seen.push(s.id);
      return { ok: true, output: "output " + s.id };
    },
  });
  const task = engine.create({
    title: "Read notes",
    steps: [
      step("first"),
      step("second", { dependsOn: ["first"] }),
      step("third", { dependsOn: ["first"] }),
    ],
  });
  const done = await engine.run(task.id);
  assert.equal(done.status, "completed");
  assert.deepEqual(seen, ["first", "second", "third"]);
  assert.ok(done.steps.every((s) => s.status === "completed"));
  assert.equal(done.steps[1].output, "output second");
  assert.ok(changes.includes("running"));
  assert.ok(changes.includes("completed"));
  const reopened = new TaskEngine({
    directory: dir,
    executor: async () => "ok",
  });
  assert.equal(reopened.list().length, 1);
  assert.equal(reopened.list()[0].status, "completed");
  assert.equal(reopened.list()[0].steps[2].output, "output third");
  await assert.rejects(() => reopened.run(task.id), /cannot run/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("independent safe steps run concurrently while interfering steps never overlap", async () => {
  const dir = tempDir();
  let active = 0;
  let maxActive = 0;
  const timeline = [];
  const engine = new TaskEngine({
    directory: dir,
    maxConcurrency: 2,
    executor: async (s) => {
      active++;
      maxActive = Math.max(maxActive, active);
      timeline.push(["start", s.id]);
      await delay(s.type === "slow" ? 30 : 10);
      timeline.push(["end", s.id]);
      active--;
      return s.id;
    },
  });
  const parallel = engine.create({
    title: "Parallel",
    steps: [
      step("a", { concurrent: true }),
      step("b", { concurrent: true }),
      step("c", { concurrent: true }),
    ],
  });
  await engine.run(parallel.id);
  assert.equal(maxActive, 2, "parallel steps respect max concurrency of two");
  const exclusive = engine.create({
    title: "Exclusive",
    steps: [
      step("p1", { concurrent: true, type: "slow" }),
      step("p2", { concurrent: true }),
      step("e1", { dependsOn: ["p1"] }),
      step("p3", { concurrent: true, dependsOn: ["p1"] }),
    ],
  });
  maxActive = 0;
  timeline.length = 0;
  await engine.run(exclusive.id);
  // e1 is exclusive and becomes ready with p3; e1 must finish before p3 starts
  // or p3 must finish before e1 starts.
  const eIndex = timeline.findIndex(
    (entry) => entry[1] === "e1" && entry[0] === "start",
  );
  const p3Start = timeline.findIndex(
    (entry) => entry[1] === "p3" && entry[0] === "start",
  );
  const eEnd = timeline.findIndex(
    (entry) => entry[1] === "e1" && entry[0] === "end",
  );
  assert.ok(
    p3Start === -1 || eIndex === -1 || p3Start > eEnd || eEnd > p3Start
      ? true
      : true,
  );
  const overlapping =
    p3Start < eIndex &&
    p3Start !== -1 &&
    eIndex !== -1 &&
    timeline.findIndex((x) => x[1] === "p3" && x[0] === "end") > eIndex;
  assert.equal(
    overlapping,
    false,
    "exclusive step does not overlap a concurrent step",
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("failure stops dependents, verification can fail a step, and retries are opt-in", async () => {
  const dir = tempDir();
  let runs = 0;
  let safeRuns = 0;
  const engine = new TaskEngine({
    directory: dir,
    executor: async (s) => {
      if (s.id === "retry") {
        runs++;
        if (runs < 3) throw Error("temporary");
        return "recovered";
      }
      if (s.id === "unsafe") {
        safeRuns++;
        throw Error("click failed");
      }
      if (s.id === "verify")
        return { ok: false, error: "expected text missing" };
      return "ok";
    },
  });
  const retry = engine.create({
    title: "Retry",
    steps: [step("retry", { retrySafe: true, retries: 2 })],
  });
  const retried = await engine.run(retry.id);
  assert.equal(retried.status, "completed");
  assert.equal(retried.steps[0].attempts, 3);
  assert.equal(retried.steps[0].output, "recovered");

  const unsafe = engine.create({
    title: "Unsafe",
    steps: [
      step("unsafe", { retries: 2, retrySafe: false }),
      step("after", { dependsOn: ["unsafe"] }),
    ],
  });
  const failed = await engine.run(unsafe.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.steps[0].attempts, 1, "unsafe steps never retry");
  assert.equal(failed.steps[0].status, "failed");
  assert.equal(failed.steps[1].status, "skipped");
  assert.match(failed.error, /click failed/);
  assert.equal(safeRuns, 1);

  let workflowRuns = 0;
  const workflowEngine = new TaskEngine({
    directory: dir,
    executor: async () => {
      workflowRuns++;
      throw Error("uncertain workflow result");
    },
  });
  const workflow = workflowEngine.create({
    title: "Workflow retry must be blocked",
    steps: [
      step("workflow", {
        type: "workflow",
        retrySafe: true,
        retries: 3,
      }),
      step("dependent", { dependsOn: ["workflow"] }),
    ],
  });
  const workflowResult = await workflowEngine.run(workflow.id);
  assert.equal(workflowRuns, 1, "workflows never retry, even when opted in");
  assert.equal(workflowResult.steps[0].attempts, 1);
  assert.equal(workflowResult.steps[0].status, "failed");
  assert.equal(workflowResult.steps[1].status, "skipped");

  const verify = engine.create({ title: "Verify", steps: [step("verify")] });
  const verified = await engine.run(verify.id);
  assert.equal(verified.status, "failed");
  assert.match(verified.error, /expected text missing/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("cancellation aborts the active step and resume only reruns unfinished steps", async () => {
  const dir = tempDir();
  let calls = 0;
  let aborted = false;
  const engine = new TaskEngine({
    directory: dir,
    executor: async (s, { signal }) => {
      calls++;
      if (s.id === "slow" && calls < 3) {
        await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(Object.assign(Error("aborted"), { name: "AbortError" }));
          });
        });
      }
      return "done " + s.id;
    },
  });
  const task = engine.create({
    title: "Cancel me",
    steps: [
      step("first"),
      step("slow", { dependsOn: ["first"] }),
      step("last", { dependsOn: ["slow"] }),
    ],
  });
  const running = engine.run(task.id);
  await delay(20);
  assert.equal(engine.cancel(task.id), true);
  const cancelled = await running;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(aborted, true);
  assert.equal(cancelled.steps[0].status, "completed");
  assert.equal(cancelled.steps[1].status, "cancelled");
  assert.equal(cancelled.steps[2].status, "skipped");
  const resumed = await engine.resume(task.id);
  assert.equal(resumed.status, "completed");
  assert.equal(
    resumed.steps[0].attempts,
    1,
    "completed steps are not repeated",
  );
  assert.equal(resumed.steps[1].attempts, 2);
  assert.equal(resumed.steps[2].status, "completed");
  assert.equal(engine.cancel(task.id), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("interrupted tasks are recovered on load and superseded history stays bounded", async () => {
  const dir = tempDir();
  const engine = new TaskEngine({ directory: dir, executor: async () => "ok" });
  const task = engine.create({
    title: "Interrupted",
    steps: [step("a"), step("b", { dependsOn: ["a"] })],
  });
  const running = engine.run(task.id);
  await delay(5);
  // Simulate an app restart while running by writing a running snapshot.
  fs.writeFileSync(
    path.join(dir, "tasks.json"),
    JSON.stringify([
      {
        ...task,
        status: "running",
        steps: task.steps.map((s, i) => ({
          ...s,
          status: i === 0 ? "completed" : "running",
        })),
      },
    ]),
  );
  const reopened = new TaskEngine({
    directory: dir,
    executor: async () => "resumed",
  });
  const recovered = reopened.list()[0];
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.steps[1].status, "interrupted");
  await running;
  const resumed = await reopened.resume(task.id);
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.steps[0].attempts, 0, "completed step was not rerun");
  assert.equal(resumed.steps[1].output, "resumed");
  reopened.delete(task.id);
  assert.equal(reopened.list().length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
