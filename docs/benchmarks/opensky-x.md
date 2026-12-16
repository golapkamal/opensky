# Opensky X benchmarks

Measured on Windows 11 x64 (win32, Node v24.21.0, 16 logical CPUs) on 2026-12-16. Raw machine-readable output for the UIA/task benchmark is in [opensky-x.json](opensky-x.json). Reproduce with:

```powershell
npm run benchmark                 # writes docs/benchmarks/opensky-x.json in this repo
npm run smoke                     # floating bar smoke metrics
npm run smoke:studio              # Studio end-to-end smoke
```

The baseline is the pristine `opensky-baseline` worktree of the original repository. The `node_modules` in that worktree was linked to the same installed dependencies only to run the unchanged baseline scripts.

## Windows UI Automation snapshot (original vs upgraded)

Method: read-only `snapshot()` of the current foreground window on the test desktop. The original adapter spawns PowerShell and compiles the UIA helper on every call (1.85 s timeout). The upgraded adapter uses one persistent worker: one cold call followed by eight warm calls. Eight samples for each adapter.

| Adapter | Helper starts | Snapshots returned | Min | Median | p95 | Max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original one-shot | 8 | 7/8 | 1510.7 ms | **1584.2 ms** | 1864.0 ms | 1864.0 ms |
| Upgraded persistent, cold | 1 | 1/1 | — | 1525.9 ms | — | — |
| Upgraded persistent, warm (8 calls) | 1 total | 8/8 | 68.9 ms | **78.0 ms** | 94.5 ms | 94.5 ms |

Result: warm UIA snapshot median dropped from **1584.2 ms to 78.0 ms (about 20.3× faster, −95%)** and returned snapshots rose to 8/8. Cold startup is comparable (1525.9 ms) because the helper still has to start and compile once. Actual numbers depend on the foreground app and machine load.

## Task engine concurrency

Four independent 25 ms steps created in the upgraded task engine and run sequentially (`concurrent: false`) versus with safe concurrency (`concurrent: true`, `maxConcurrency: 4`):

| Mode | Elapsed | Status |
| --- | ---: | --- |
| Sequential | 162 ms | completed |
| Safe concurrent | 45 ms | completed |

Result: **3.6× faster** for four independent 25 ms steps. This demonstrates the new scheduler; the original Opensky had no task engine to compare against.

## Floating bar smoke metrics (original vs upgraded)

These come from the existing `npm run smoke` harness (`Visible after initial wait` and `Warm submit to overlay DOM (20 samples)`). They were collected across repeated runs to show variance:

| Run | Original: visible after | Original: warm submit median / p95 | Upgraded: visible after | Upgraded: warm submit median / p95 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 1853 ms | 13.3 / 20.8 ms | 2091 ms | 25.6 / 48.5 ms |
| 2 | 961 ms | 14.8 / 30.9 ms | 1436 ms | 22.2 / 40.6 ms |
| 3 | 2056 ms | 21.5 / 58.1 ms | 1777 ms | 25.4 / 33.2 ms |
| 4 | — | — | 1131 ms | 29.0 / 42.7 ms |

The Electron smoke startup metric is noisy in both trees (original 961–2056 ms, upgraded 1131–2091 ms), so these runs do not show a reliable startup difference. Warm submit median was slightly higher in the upgraded tree in these runs (22.2–29.0 ms vs 13.3–21.5 ms); this is a small single-machine measurement and may include noise or the cost of additional main-process recording/forwarding hooks. It is reported as measured rather than omitted. The persistent UIA benchmark above is the clear performance win, not the bar micro-metric.

## Test and build verification on this machine

- `npx prettier --check app scripts test package.json` — passed.
- `node --test` — 620 tests: 616 passed, 3 skipped, 1 failed. The failure is the upstream GNOME helper test requiring Python (`test/gnome.test.js`: “Python was not found”).
- New/relevant test subset (credential store, file scope, memory, NVIDIA, provider registry, shortcut, Studio assets, task engine, Windows worker, workflow store, chat stream/completions) — 61/61 passed.
- `npm run smoke` — exit 0, all existing bar/voice/settings/workflow checks passed.
- `npm run smoke:studio` — exit 0, all Studio sections, IPC, provider, memory, files, tasks, workflows, settings and reopen checks passed with synthetic network/screen data.
- `node scripts/check-lockfile.js` — passed.
- `npm run dist -- --win --x64 --publish never` - exit 0; produced `dist/Opensky-X-0.8.0-win-x64.zip` (159,340,175 bytes) and `dist/Opensky-X-0.8.0-win-x64-Setup.exe` (126,632,054 bytes). SHA-256:
  - ZIP: `3ba7cf0146b5dd761200f005813f71a948fa4628f9057591748c3e5378d23a63`
  - Setup: `652484b05daa92aafc623f80e1fe10f7fdced64224d463bd31b4013ebddd365a`
- The installer and executable are unsigned; no code-signing certificate was configured. No API keys, test scripts, or user data are packaged in `app.asar`; `scripts/verify-package.js` ran during packaging and the archive was additionally inspected for required Studio/module files and the Windows Koffi native module.
