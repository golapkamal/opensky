// Real benchmarks on this machine: original one-shot Windows UIA helper versus
// the upgraded persistent helper, plus task-engine concurrency overhead.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { performance } = require("node:perf_hooks");

const root = path.resolve(__dirname, "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const baselineRoot = path.resolve(
  flag("--baseline", path.join(root, "..", "opensky-baseline")),
);
const warmSamples = Number(flag("--samples", "8"));
const round = (value) => Math.round(value * 10) / 10;
const roundMs = (value) => Math.round(value);

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    minMs: round(sorted[0]),
    medianMs: round(sorted[Math.floor(sorted.length / 2)]),
    p95Ms: round(
      sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)],
    ),
    maxMs: round(sorted.at(-1)),
  };
}

async function snapshots(adapter, count) {
  const times = [];
  let returned = 0;
  for (let i = 0; i < count; i++) {
    const started = performance.now();
    const value = await adapter.snapshot();
    times.push(performance.now() - started);
    if (value && Array.isArray(value.controls)) returned++;
  }
  return { times, returned };
}

async function uiaBenchmark() {
  if (process.platform !== "win32")
    return { skipped: "Windows UI Automation is only available on Windows." };
  const result = {};
  if (fs.existsSync(path.join(baselineRoot, "app", "controls", "windows.js"))) {
    const original = require(
      path.join(baselineRoot, "app", "controls", "windows.js"),
    );
    const adapter = original.createAdapter();
    const run = await snapshots(adapter, warmSamples);
    adapter.close?.();
    result.originalOneShot = {
      ...stats(run.times),
      returnedSnapshots: run.returned + "/" + warmSamples,
      helperStarts: warmSamples,
      note: "Every call spawns PowerShell and compiles the UIA helper; 1.85 s call timeout.",
    };
  } else {
    result.originalOneShot = {
      skipped: "Baseline worktree not found at " + baselineRoot,
    };
  }
  const upgraded = require(path.join(root, "app", "controls", "windows.js"));
  const adapter = upgraded.createWorkerAdapter();
  const coldStarted = performance.now();
  const coldValue = await adapter.snapshot();
  const coldMs = performance.now() - coldStarted;
  const warm = await snapshots(adapter, warmSamples);
  adapter.close();
  result.upgradedPersistent = {
    coldStart: {
      ms: round(coldMs),
      returnedSnapshot: Boolean(coldValue && Array.isArray(coldValue.controls)),
    },
    warm: stats(warm.times),
    warmReturnedSnapshots: warm.returned + "/" + warmSamples,
    helperStarts: 1,
    note: "One helper process, serialized requests, 1.85 s warm / 8 s cold timeout.",
  };
  return result;
}

async function taskBenchmark() {
  if (process.platform !== "win32")
    return { skipped: "Task benchmark is run on Windows only." };
  const { TaskEngine } = require(path.join(root, "app", "task-engine.js"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-bench-task-"));
  const engine = new TaskEngine({
    directory: dir,
    maxConcurrency: 4,
    executor: async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return "ok";
    },
  });
  try {
    const steps = Array.from({ length: 4 }, (_, index) => ({
      id: "s" + index,
      title: "Step " + index,
      concurrent: true,
    }));
    const sequential = engine.create({
      title: "Sequential",
      steps: steps.map((step) => ({ ...step, concurrent: false })),
    });
    const concurrent = engine.create({ title: "Concurrent", steps });
    let started = performance.now();
    const serialRun = await engine.run(sequential.id);
    const serialMs = performance.now() - started;
    started = performance.now();
    const parallelRun = await engine.run(concurrent.id);
    const parallelMs = performance.now() - started;
    return {
      fourIndependentStepsAt25ms: {
        sequentialMs: roundMs(serialMs),
        concurrentMs: roundMs(parallelMs),
        speedup: round(serialMs / parallelMs),
        sequentialStatus: serialRun.status,
        concurrentStatus: parallelRun.status,
      },
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  const report = {
    generatedAt: new Date().toISOString(),
    platform:
      process.platform + " " + process.release.name + " " + process.version,
    cpus: os.cpus().length,
    baseline: baselineRoot,
    uia: await uiaBenchmark(),
    tasks: await taskBenchmark(),
  };
  const out = flag("--out", "");
  if (out)
    fs.writeFileSync(path.resolve(out), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
