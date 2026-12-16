# Opensky X technical guide

This guide documents the Opensky X additions to the upstream Opensky codebase, their data and permission surface, and the limits of what was verified.

## Architecture at a glance

Opensky X keeps the original Electron main process, floating bar, approval overlay, local commands, voice pipeline, and provider clients. New behavior is split into modules and wired through narrow IPC handlers in `app/main.js`.

| Module | Responsibility |
| --- | --- |
| `app/credential-store.js` | `CredentialStore` seals API keys in Windows Credential Manager (`advapi32.dll` through `koffi`) or Electron `safeStorage`, returns the storage adapter shape expected by `providers.js`, and removes superseded tokens. |
| `app/nvidia.js` | NVIDIA NIM client (`Nvidia` extends the OpenAI-compatible streaming client), `/models` discovery and sorting, capability estimates, `nvapi-` key validation helpers, and a minimal completion-based connection test. |
| `app/provider-registry.js` | Studio provider catalog, request-provider mapping, capability lookup, discovery/test dispatch, and OpenAI-compatible probes for catalog providers. |
| `app/memory-store.js` | Opt-in facts, temporary context, and conversation history persisted to `memory.json`. |
| `app/file-scope.js` | User-granted root normalization, realpath containment, bounded text search, and bounded text reads. |
| `app/task-engine.js` | Multi-step task definitions, dependency validation, safe concurrency, cancellation, opt-in retries, verification, recovery, and `tasks.json` persistence. |
| `app/workflow-history.js` | Bounded workflow run history in `workflow-history.json`. |
| `app/shortcut.js` | Accelerator normalization and fallback registration for the global toggle shortcut. |
| `app/controls/windows.js` | Additive `createWorkerAdapter()` persistent Windows UI Automation helper; the original one-shot `createAdapter()` remains exported for compatibility and tests. |
| `app/studio.html`, `app/studio.css`, `app/studio.js`, `app/studio-preload.js` | Sandboxed Studio window renderer, styles, DOM-only renderer logic, and whitelisted preload bridge. |

### Main-process wiring

- `--studio` opens Studio after the bar is ready; a second instance with `--studio` shows/focuses Studio. The tray menu has **Open Opensky X Studio**, and double-clicking the tray icon opens Studio.
- `showStudio()` creates a `BrowserWindow` with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, a dedicated preload, denied window-open/navigation handlers that only forward `https://` links to the OS browser, and minimize-to-tray unless disabled in settings.
- `studio-preload.js` exposes only `studio.invoke(name, ...args)` for an explicit channel allowlist and `studio.on(name, fn)` for `ui`, `assistant:answer`, `assistant:usage`, `studio:task`, and `studio:section`.
- `studioState()` returns provider metadata and capabilities, settings, task list, workflows, workflow history, granted file roots, memory facts, and recent history. It never returns secret values or encrypted key tokens.
- Studio chat uses the same main-process client and tool/approval path as the bar. `assistantAsk` records the user message (when memory history is enabled), streams previews/status, forwards usage when reported, and records the assistant reply. It does not approve any desktop action.
- `providerSave` validates and saves through the existing `saveConfig` path with the `CredentialStore` adapter, so replacing or removing a key deletes the previous stored secret. `providerModels` and `providerTest` resolve a saved key in the main process when the input key is blank.
- Studio `voiceBar` / `studioShowBar` show the floating bar for voice and microphone controls.

### Persistent Windows UI Automation helper

The original adapter spawned PowerShell and compiled the UIA helper for every `snapshot`, `matches`, and `press` call with a 1.85 s timeout. `createWorkerAdapter()` instead starts one PowerShell process running a loop:

- Requests are serialized in a queue; one request is in flight at a time.
- The helper compilation happens once per process. Warm calls have a 1.85 s timeout; cold helper startup allows 8 s.
- Cancellation before a queued request starts sends nothing. A timeout, abort during an exchange, oversized/malformed reply, or failed post-view handshake discards the helper process and respawns it on the next request.
- The press handshake is unchanged: view, recheck target and optional `check()` callback, then a fixed `invoke` acknowledgement. Takeover or an ambiguous target never sends input.
- An idle timeout shuts the helper down after five minutes. `main.js` closes the adapter during app cleanup.
- All error paths return the same safe failure values as before (`null` for snapshots/matches, `false` for input).

The default export now includes the persistent methods; `createAdapter` is still exported for existing callers and tests.

### Task engine behavior

- Tasks accept 1–20 steps with unique IDs, required titles, optional `type`/`payload`, `dependsOn`, `concurrent`, `retrySafe`, and `retries` (0–3).
- Cycles, self-dependencies, unknown dependencies, and invalid retries are rejected before storing or running.
- Steps run as dependencies complete. Steps marked `concurrent: true` may run in parallel up to `maxConcurrency`; steps not marked concurrent never overlap with each other. Only safe steps retry, and only when `retrySafe` is true.
- Cancellation aborts the active step signal, marks the task cancelled, and leaves resumable unfinished steps. On app restart, tasks left running become interrupted so the user can resume or delete them.
- Built-in executor step types in `main.js` are local notes, scoped file search, and scoped file read. File steps use only `config.fileRoots`; they do not gain broader filesystem access.
- Outputs and errors are bounded/safe strings; passwords, secrets, and raw provider errors are not included.

### Workflows

Studio saves validated local workflows to `workflows.json` using the existing upstream workflow format, so workflows created in the bar or earlier versions remain usable. Studio can create/overwrite, delete, run, cancel, and show run history. Inputs are supplied at run time and are not persisted with the definition. History stores names, status, timing, and bounded result/error summaries in `workflow-history.json`.

## Providers and NVIDIA NIM

- Official NVIDIA NIM endpoint: `https://integrate.api.nvidia.com/v1` for `/models` and `/chat/completions`.
- Keys are accepted only in the `nvapi-` format (at least 8 characters after the prefix) and are stored through `CredentialStore`.
- `/models` is not a valid connection test because it can answer even with an invalid key. **Test connection** sends a single non-streaming minimal chat completion (`max_tokens: 4`, no tools, no screenshot) and classifies 401/403/402/404/410/429/5xx and network/timeout failures into key-free messages.
- Model IDs from `/models` are filtered with the same `validModel` rule, sorted with likely vision/instruct models first, and capped. Users may always type a manual model ID. No model is selected automatically unless discovery was explicitly requested and the current field is empty or not in the returned list.
- Capability chips report `vision`, `tools`, and `streaming`; heuristic values are explicitly marked “Estimated from model ID until verified”. Unverified values are shown as “not verified”, not as supported.
- Catalog providers in Studio: NVIDIA NIM, OpenAI API, DeepSeek, OpenRouter, Vercel AI Gateway, TrustedRouter, OpenAI-compatible API, Ollama, and ChatGPT subscription. Discovery and testing are only offered where implemented; DeepSeek/OpenRouter/Vercel/TrustedRouter/custom use OpenAI-compatible probes or existing discovery helpers.
- Environment keys (`NVIDIA_API_KEY`, `OPENAI_API_KEY`, etc.) continue to be detected and take precedence through the existing `providers.js` rules. Request-provider mapping (`openai` → `api` request slot) is handled by the registry and main process. No provider switching happens silently.

### Streaming and usage

`readMessage()` in `app/chat-stream.js` accepts an optional fifth `onUsage` callback. Usage reported in a non-streaming response or in streaming chunks up to and including the terminal chunk is sanitized to numeric token counts and forwarded to clients; `Nvidia`/OpenAI-compatible clients forward it to the Studio `assistant:usage` event. The stream reader intentionally returns as soon as the matching terminal `finish_reason` commits the answer for safety and latency, so usage-only chunks sent after the terminal chunk are not awaited.

## Memory

- Memory is opt-in. `memoryEnabled` and `historyEnabled` default to false. Enabling memory stores facts/configuration in `memory.json`; enabling history records messages. Facts can be added, edited, deleted, cleared; history can be searched, deleted per message, or cleared.
- Facts are injected into the system/preferences prompt only when memory is enabled. Temporary conversation context remains the in-memory dialogue handling from upstream.
- Facts/prompts are capped and sanitized for size; malformed or unknown-role history writes degrade to no-op instead of breaking a conversation.
- Clearing history or disabling history does not delete facts unless the user clears facts.

## Files and permissions

- No folder is allowed by default. Studio uses the system folder picker to add roots; up to 20 roots are stored in `preferences.json` as `fileRoots`.
- Every search/read resolves the target with `realpath` and requires it to stay inside a granted root. Symlinks and traversal cannot escape; roots themselves are canonicalized on add.
- Search is bounded to text-like extensions, skips `.git`, `node_modules`, caches, and symlink directories, limits depth (6), scanned files (2000), content bytes per file (1 MiB), and result count.
- Read content is returned truncated with metadata; no unrestricted filesystem tool is exposed to the renderer or model.
- Removing a root immediately revokes access; existing previews already displayed remain on screen until navigated away.

## Data destinations, permissions and dependencies

New data destinations (all under Electron `userData`, displayed in Studio Settings):

- `memory.json` — memory facts/history (only when enabled/used).
- `tasks.json` — task definitions/results.
- `workflows.json` — saved local workflows.
- `workflow-history.json` — bounded workflow run history.
- `preferences.json` — new keys: `memoryEnabled`, `historyEnabled`, `fileRoots`, `theme`, `minimizeToTray`, NVIDIA slot token `nvidiaSecret`. Existing provider/model/approval/localization keys retained.
- Renderer `localStorage["opensky-x-activity"]` — last 80 Studio activity entries.

Permissions and OS facilities:

- Network: provider endpoints only when the user configures/uses a provider or tests a connection; no telemetry added.
- Windows Credential Manager (`wincred`) via generic credentials owned by the AppID/user, or Electron `safeStorage`; credential delete on replace/remove.
- Native folder picker (`dialog.showOpenDialog`) for file roots; existing screen capture/microphone/accessibility permissions from Opensky unchanged.
- Start with Windows uses Electron login item settings; global shortcut uses Electron globalShortcut with fallback to tray only.

Dependencies: no new npm packages were added. Windows Credential Manager uses the existing `koffi` dependency and `advapi32.dll`; NSIS/zip packaging uses the existing `electron-builder` setup. The `build.toolsets.nsis` pin was removed because its `makensis.cmd` wrapper broke command-line defines when `productName` contains a space (“Opensky X”); the build uses electron-builder’s default NSIS 3.0.4.1 bundle.

Packaging changes: `productName` is `Opensky X`, `appId` is `app.opensky.x.desktop`, artifacts are `Opensky-X-0.8.0-win-x64.zip` and `Opensky-X-0.8.0-win-x64-Setup.exe`, and `assets/icon.svg`/`icon.png`/`tray.png` include the X badge. `scripts/verify-package.js` now also requires the new modules and Studio assets in `app.asar`.

## Verification and known gaps

- Automated tests cover credential sealing/replacement/removal, the koffi decode path (Electron has no external buffers), provider catalog/validation, NVIDIA discovery/streaming/tool calls/errors/test, memory, file scope, task engine, workflows, shortcut handling, Studio asset isolation/CSP, persistent UIA protocol/timeout behavior, and existing Opensky behavior.
- `scripts/smoke-studio.js` runs the real main process, Studio preload/renderer, and IPC with mocked fetch and synthetic screen capture. It checks initial render/CSP, minimize-to-tray and `--studio` reopen, provider discovery/save/test, memory, scoped files, streaming chat/usage/preview, history, tasks, workflows, activity, settings persistence, and state restoration after reopening.
- Not live-tested: real NVIDIA/DeepSeek/OpenAI/OpenRouter/etc. network calls, real NVIDIA credentials, non-Windows Credential Manager fallback on actual macOS/Linux, installer execution on a clean machine, code signing/SmartScreen reputation, and macOS/Linux builds.
- The upstream GNOME portal test needs Python, which is absent on the verification machine; it is the only failing test in `node --test`.
