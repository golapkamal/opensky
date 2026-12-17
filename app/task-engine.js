// Structured multi-step task engine with dependency ordering, safe concurrent
// steps, cancellation, opt-in retries, verification and persisted history.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

const maxSteps = 20;
const maxHistory = 60;
// Only idempotent, non-interactive task types may opt into automatic retries.
// Workflows can send desktop input and are never retryable.
const retryableTypes = new Set(["note", "wait", "file-search", "file-read"]);

function atomicWrite(file, value) {
  const next = file + "." + randomUUID();
  try {
    fs.writeFileSync(next, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    fs.renameSync(next, file);
  } finally {
    fs.rmSync(next, { force: true });
  }
}

function summarize(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.slice(0, 2000);
  try {
    return JSON.stringify(value).slice(0, 2000);
  } catch {
    return String(value).slice(0, 2000);
  }
}

function cleanSteps(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > maxSteps)
    throw Error("Add between 1 and " + maxSteps + " task steps.");
  const ids = new Set();
  const clean = steps.map((raw, index) => {
    if (!raw || typeof raw !== "object") throw Error("Invalid task step.");
    const id = raw.id ? String(raw.id) : "step-" + (index + 1);
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(id) || ids.has(id))
      throw Error("Task step IDs must be unique letters, numbers, - or _.");
    ids.add(id);
    const title =
      typeof raw.title === "string" ? raw.title.trim().slice(0, 160) : "";
    if (!title) throw Error("Every task step needs a title.");
    const dependsOn = raw.dependsOn == null ? [] : raw.dependsOn;
    if (
      !Array.isArray(dependsOn) ||
      dependsOn.some((d) => typeof d !== "string")
    )
      throw Error("Step dependencies must be step IDs.");
    const retries = Number.isInteger(raw.retries) ? raw.retries : 0;
    if (retries < 0 || retries > 3) throw Error("Use between 0 and 3 retries.");
    return {
      id,
      title,
      type: typeof raw.type === "string" ? raw.type.slice(0, 40) : "note",
      payload: raw.payload ?? null,
      dependsOn: [...new Set(dependsOn)],
      concurrent: raw.concurrent === true,
      retrySafe: raw.retrySafe === true && retries > 0,
      retries,
      status: "pending",
      attempts: 0,
      output: "",
      error: "",
    };
  });
  for (const step of clean) {
    for (const dep of step.dependsOn) {
      if (dep === step.id) throw Error("A step cannot depend on itself.");
      if (!ids.has(dep)) throw Error("Unknown dependency: " + dep);
    }
  }
  // Cycle detection (Kahn).
  const indegree = new Map(clean.map((s) => [s.id, s.dependsOn.length]));
  const queue = clean.filter((s) => !s.dependsOn.length).map((s) => s.id);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift();
    seen++;
    for (const step of clean)
      if (step.dependsOn.includes(id)) {
        indegree.set(step.id, indegree.get(step.id) - 1);
        if (!indegree.get(step.id)) queue.push(step.id);
      }
  }
  if (seen !== clean.length)
    throw Error("Task steps cannot depend on each other in a cycle.");
  return clean;
}

class TaskEngine {
  constructor({ directory, executor, onChange, maxConcurrency = 2 }) {
    if (!directory) throw Error("Task engine needs a storage directory.");
    this.directory = directory;
    this.executor = executor || (async () => "Recorded step");
    this.onChange = onChange || (() => {});
    this.maxConcurrency = Math.min(Math.max(1, maxConcurrency), 4);
    this.running = new Map();
    this.tasks = [];
    this.load();
  }
  get file() {
    return path.join(this.directory, "tasks.json");
  }
  load() {
    try {
      const list = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(list))
        this.tasks = list.filter((t) => t && t.id && Array.isArray(t.steps));
    } catch {
      this.tasks = [];
    }
    let changed = false;
    for (const task of this.tasks)
      if (task.status === "running") {
        task.status = "interrupted";
        for (const step of task.steps)
          if (step.status === "running") {
            step.status = "interrupted";
            step.error = "The app closed before this step finished.";
          }
        changed = true;
      }
    if (changed) this.save();
  }
  save() {
    atomicWrite(this.file, this.tasks.slice(-maxHistory));
  }
  emit(task) {
    try {
      this.onChange(task ? this.snapshot(task) : null);
    } catch {
      // UI listeners must never break task execution.
    }
  }
  snapshot(task) {
    return {
      ...task,
      steps: task.steps.map((s) => ({ ...s })),
    };
  }
  list() {
    return this.tasks.map((t) => this.snapshot(t)).reverse();
  }
  get(id) {
    const task = this.tasks.find((t) => t.id === id);
    return task ? this.snapshot(task) : null;
  }
  create({ title, steps } = {}) {
    const cleanTitle =
      typeof title === "string" ? title.trim().slice(0, 120) : "";
    if (!cleanTitle) throw Error("Give the task a title.");
    const now = Date.now();
    const task = {
      id: randomUUID(),
      title: cleanTitle,
      steps: cleanSteps(steps),
      status: "pending",
      createdAt: now,
      updatedAt: now,
      error: "",
    };
    this.tasks.push(task);
    if (this.tasks.length > maxHistory)
      this.tasks = this.tasks.slice(-maxHistory);
    this.save();
    this.emit(task);
    return this.snapshot(task);
  }
  delete(id) {
    if (this.running.has(id)) throw Error("Stop the task before deleting it.");
    const before = this.tasks.length;
    this.tasks = this.tasks.filter((t) => t.id !== id);
    if (this.tasks.length === before) throw Error("Task not found.");
    this.save();
    return true;
  }
  cancel(id) {
    const active = this.running.get(id);
    if (!active) return false;
    active.cancelled = true;
    active.controller.abort();
    return true;
  }
  async run(id, { signal } = {}) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw Error("Task not found.");
    if (this.running.has(id)) throw Error("This task is already running.");
    if (
      !["pending", "interrupted", "cancelled", "failed"].includes(task.status)
    )
      throw Error("This task cannot run in its current state.");
    const touched = new Set();
    const active = { controller: new AbortController(), cancelled: false };
    this.running.set(id, active);
    const onAbort = () => {
      active.cancelled = true;
      active.controller.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const touch = () => {
      task.updatedAt = Date.now();
      touched.add(task);
    };
    const isCancelled = () =>
      active.cancelled || active.controller.signal.aborted;
    task.status = "running";
    task.error = "";
    touch();
    this.save();
    this.emit(task);

    let failure = "";
    const running = new Map();
    // Track settled steps as promise values rather than rejections so one
    // failure cannot surface as an unhandled rejection from the race.
    const track = (step) => {
      const promise = executeStep(step)
        .then(
          () => ({ ok: true }),
          (error) => ({ ok: false, error }),
        )
        .finally(() => running.delete(step.id));
      running.set(step.id, promise);
      return promise;
    };
    const executeStep = async (step) => {
      // Steps that were completed in an earlier run stay completed.
      if (step.status === "completed") return;
      step.status = "running";
      step.attempts += 1;
      step.error = "";
      step.output = "";
      touch();
      this.save();
      this.emit(task);
      try {
        const result = await this.executor(
          {
            id: step.id,
            title: step.title,
            type: step.type,
            payload: step.payload,
            taskId: task.id,
            answers: Object.fromEntries(
              task.steps
                .filter((s) => s.status === "completed")
                .map((s) => [s.id, s.output]),
            ),
          },
          { signal: active.controller.signal, taskId: task.id },
        );
        if (isCancelled())
          throw Object.assign(Error("Cancelled"), { cancelled: true });
        if (result && (result.ok === false || result.verified === false))
          throw Error(result.error || "Step verification failed.");
        step.output = summarize(result?.output ?? result);
        step.status = "completed";
      } catch (error) {
        if (isCancelled() || error?.name === "AbortError" || error?.cancelled) {
          step.status = "cancelled";
          step.error = "Cancelled";
          throw Object.assign(Error("Cancelled"), { cancelled: true });
        }
        const canRetry =
          retryableTypes.has(step.type) &&
          step.retrySafe &&
          step.attempts <= step.retries;
        if (canRetry) {
          step.status = "pending";
          step.error = "Retrying after a safe failure.";
          touch();
          this.save();
          this.emit(task);
          await delay(10, undefined, {
            signal: active.controller.signal,
          }).catch(() => {});
          return executeStep(step);
        }
        step.status = "failed";
        step.error = String(error?.message || "Step failed.").slice(0, 500);
        failure = step.error;
        active.controller.abort();
        throw error;
      } finally {
        touch();
        this.save();
        this.emit(task);
      }
    };

    try {
      for (;;) {
        if (isCancelled() || failure) break;
        if (signal?.aborted) {
          active.cancelled = true;
          active.controller.abort();
          break;
        }
        const ready = task.steps.filter(
          (s) =>
            (s.status === "pending" ||
              (s.status === "interrupted" && !failure)) &&
            s.dependsOn.every(
              (dep) =>
                task.steps.find((x) => x.id === dep)?.status === "completed",
            ),
        );
        if (!ready.length) {
          if (!running.size) break;
          await Promise.race(running.values());
          continue;
        }
        // Interfering (non-concurrent) steps never overlap other work.
        const exclusive = ready.find((s) => !s.concurrent);
        if (exclusive) {
          if (!running.size) track(exclusive);
          await Promise.race(running.values());
          continue;
        }
        const concurrent = ready.filter((s) => s.concurrent);
        for (const step of concurrent) {
          if (running.size >= this.maxConcurrency) break;
          track(step);
        }
        if (!running.size) break;
        await Promise.race(running.values());
      }
    } catch (error) {
      if (!failure)
        failure = String(error?.message || "Step failed.").slice(0, 500);
    }
    // Wait for in-flight executors to settle after abort/failure.
    await Promise.allSettled([...running.values()]);
    for (const step of task.steps) {
      if (step.status === "pending" || step.status === "interrupted") {
        step.status = "skipped";
        step.error = failure ? "Skipped after a step failed." : "Cancelled";
      }
    }
    if (active.cancelled || signal?.aborted) {
      task.status = "cancelled";
      task.error = "Cancelled";
    } else if (failure) {
      task.status = "failed";
      task.error = failure;
    } else if (task.steps.every((s) => s.status === "completed")) {
      task.status = "completed";
    } else {
      task.status = "failed";
      task.error = failure || "Not every step completed.";
    }
    task.updatedAt = Date.now();
    this.running.delete(id);
    signal?.removeEventListener("abort", onAbort);
    this.save();
    this.emit(task);
    return this.snapshot(task);
  }
  // Re-queue unfinished steps of an interrupted/failed/cancelled task.
  async resume(id, options) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw Error("Task not found.");
    if (this.running.has(id)) throw Error("This task is already running.");
    for (const step of task.steps) {
      if (step.status !== "completed") {
        step.status = "pending";
        step.error = "";
      }
    }
    task.status = "pending";
    task.error = "";
    this.save();
    this.emit(task);
    return this.run(id, options);
  }
}

module.exports = { TaskEngine, cleanSteps };
