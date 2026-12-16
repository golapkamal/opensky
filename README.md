# Opensky X

**Opensky X is a faster, modular, Windows-first AI desktop assistant built on the MIT-licensed Opensky project.** Use voice or text, connect NVIDIA NIM or another provider you choose, control your desktop with approval prompts, automate multi-step tasks and workflows, keep local memory under your control, and search only the folders you explicitly allow.

> [!IMPORTANT]
> The Windows installer and ZIP are **not code-signed**. Windows SmartScreen may show “Windows protected your PC”; choose **More info → Run anyway** only if you trust the build. No API keys are bundled. macOS and Linux packaging are inherited from upstream and are not part of the Windows-first verification for this release.

## What is new in Opensky X

- **NVIDIA NIM provider** at the official `https://integrate.api.nvidia.com/v1` endpoint: model discovery, manual model ID, selection, streaming, tool calls, connection test, and clear key-free errors. No model ID is hardcoded as a default.
- **Secure provider credentials** stored in Windows Credential Manager (`wincred`) when available, with Electron `safeStorage` fallback. Keys are isolated in the main process, never shown again after saving, and kept out of child process environments, logs, errors, and saved JSON.
- **Opensky X Studio** window: Assistant, Tasks, Workflows, Memory, Files, Providers, Activity, and Settings with light/dark theme, progress, preview, and history. The compact floating bar, tray, global shortcut, and voice features remain available.
- **Persistent Windows UI Automation helper**: one PowerShell helper process is reused across actions instead of compiling a new helper on every call, with serialized requests and timeout/cancellation recovery.
- **Task engine**: ordered or safely concurrent steps, dependencies, progress, cancellation, opt-in retries for safe steps only, verification, interruption recovery, and persisted history.
- **Workflows**: create, save, edit, run, cancel, and inspect execution history in Studio, using the existing local workflow engine.
- **Opt-in memory**: temporary context, editable/deletable facts, and searchable conversation history, all off until you enable them.
- **User-scoped file access**: search, read, and summarize files only inside folders you explicitly grant in Studio.
- **Modular providers and helpers**: provider registry, NVIDIA client, credential store, memory store, file scope, task engine, shortcut helper, and workflow history live in focused modules under `app/`.

## Quick start

1. Install with `Opensky-X-0.8.0-win-x64-Setup.exe` (per-user install, Start menu shortcut “Opensky X”, uninstaller in Windows Settings → Apps), or extract `Opensky-X-0.8.0-win-x64.zip` and run `Opensky X.exe` inside the extracted folder.
2. Opensky X starts **without requiring an API key**. The floating bar opens; double-click the tray icon or choose **Open Opensky X Studio** from the tray menu (or run `"Opensky X.exe" --studio`) to open Studio.
3. In **Studio → Providers**, choose a provider, enter your key, optionally discover models, choose or type a model ID, **Save provider**, then **Test connection**.
4. Ask in **Studio → Assistant** or use the floating bar. `Ctrl+Space` toggles the bar by default. Press **Stop** or `Esc` to cancel a request or task.
5. Start with safe, local commands such as `label Hello` or `open downloads` without any provider configured.

### NVIDIA NIM setup

1. Create an API key at <https://build.nvidia.com/settings/api-keys>.
2. Open **Studio → Providers → NVIDIA NIM**.
3. Paste the `nvapi-…` key and click **Reload models** to list available model IDs, or type any valid model ID manually.
4. Pick a model, click **Save provider**, then **Test connection**. The test sends one minimal completion (`max_tokens: 4`, no tools, no screenshot) to verify the key and model.

NVIDIA NIM is OpenAI-compatible. Opensky X reports vision/tool/streaming capability as **verified only when confirmed**; model-ID estimates are labeled “Estimated from model ID until verified”. Prompts and any attached screenshot go to NVIDIA and the selected model provider. You can also set `NVIDIA_API_KEY` in the environment instead of saving a key. No live NVIDIA account was used during automated verification; network behavior was tested with synthetic responses.

### Other providers

Studio supports NVIDIA NIM, OpenAI API, DeepSeek, OpenRouter, Vercel AI Gateway, TrustedRouter, OpenAI-compatible API (custom base URL), Ollama, and ChatGPT subscription sign-in through Codex. The floating bar also keeps the original local choices such as Ollama and MonstarX Studio. Opensky X never switches providers silently and never falls back to another cloud provider on your behalf. Adding a new API-compatible provider only requires a registry entry, discovery/test implementation when available, and request client selection.

## Studio guide

| Section | What it does |
| --- | --- |
| **Assistant** | Streaming text chat with the active provider and model, token usage when the provider reports it, optional screen preview, Stop, and memory fact injection when memory is enabled. |
| **Tasks** | Create a multi-step task with titles, dependencies, safe-concurrency flag, optional safe retries, and verification text; run, resume, cancel, inspect status, and delete. |
| **Workflows** | Create and save local workflows, edit and overwrite, run or cancel, and view persisted run history with clear-history. Existing Opensky workflows keep working. |
| **Memory** | Off by default. Enable memory and/or history, add/edit/delete facts, search/delete/clear conversation messages separately from temporary context. |
| **Files** | Grant folders via the native folder picker (up to 20 roots). Search text files, preview contents, send a file to Assistant to summarize, and revoke folder access at any time. |
| **Providers** | Provider catalog, capability chips, API key save/replace/remove, model discovery or manual model ID, connection test, key help links. |
| **Activity** | Local session activity log with clear button. |
| **Settings** | Theme (system/light/dark), minimize-to-tray, Start with Windows, automatic updates, global shortcut, approval mode, pointer tolerance, slow pointer movement, custom assistant instructions, quick setup bar, version/credential backend/data folder details. |

Closing Studio minimizes it to the tray by default (toggle in Settings). With minimize-to-tray off, closing destroys the window; reopening with the tray or `--studio` restores providers, theme, memory, and other saved state. Voice control, local Whisper, microphone permissions, and the approval overlay are preserved from Opensky. Opening **Voice** from Studio shows the floating bar.

## Safety and control

- **Approval prompts stay mandatory by default.** Approval happens only in the bar/review overlay, never from Studio chat text, timers, or model output. Click/typing batches are validated before the first action; clicks and typing are never retried automatically.
- **Isolation preserved.** Studio uses `sandbox: true`, `contextIsolation: true`, no Node integration, a narrow preload whitelist, and a strict Content Security Policy with no inline scripts or event handlers.
- **Desktop input** still rechecks focus, target, and takeover before acting. **Stop** and `Esc` cancel active work. A visible indicator shows when screen sharing or control is active.
- **File access is scoped.** Only explicitly granted folders are searched or read; realpath checks prevent traversal and symlink escape. Search skips ignored folders (`.git`, `node_modules`, caches, etc.) and symlinks.
- **Task retries only run for steps marked retry-safe.** Unsafe or unverified steps fail and stop dependents.
- **No auto-installs or hidden downloads.** Missing optional tools (for example Codex CLI for ChatGPT sign-in) produce a clear message.

See [SECURITY.md](SECURITY.md) and [docs/opensky-x.md](docs/opensky-x.md) for the full trust model, permissions, and data destinations.

## Data and privacy

Everything below is stored locally in Electron’s per-user data folder (shown in **Studio → Settings → Data folder**) unless you configure a provider or enable file summarization that sends content to that provider.

| Data | Location | Notes |
| --- | --- | --- |
| API keys | Windows Credential Manager or `safeStorage`, referenced by token from `preferences.json` | Never written in plaintext to JSON, logs, errors, or child environments. Replacing/removing a key deletes the old stored secret. |
| Preferences, granted file roots, memory toggles | `preferences.json` | Includes provider/model selection, theme, tray/startup/approval settings, `fileRoots`, `memoryEnabled`, `historyEnabled`. |
| Memory facts and conversation history | `memory.json` | Only written when you enable memory/history or add a fact; editable, deletable, and clearable in Studio. |
| Tasks and history | `tasks.json` | Task definitions, statuses, step outputs/errors, interrupted-task recovery. |
| Workflows | `workflows.json` | Names, inputs, and local workflow steps. |
| Workflow run history | `workflow-history.json` | Bounded list of recent runs with status and timing. |
| Activity log | Renderer `localStorage` key `opensky-x-activity` | Up to 80 recent Studio session events; clearable. |
| Screen preview / shared screen | Memory and the configured provider only | Only requested when you ask or when the selected voice mode shares the screen; governed by existing Opensky sharing indicators and Stop controls. |

Details and limits are documented in [docs/opensky-x.md](docs/opensky-x.md).

## Build, test, and package

Requires Node.js 24 and npm on Windows x64.

```powershell
node scripts/check-lockfile.js
npm ci
node node_modules/electron/install.js   # only if Electron's binary was not downloaded
npm run smoke                           # floating bar, settings, voice and control smoke
npm run smoke:studio                    # end-to-end Studio + main IPC + synthetic provider smoke
node --test                             # full unit/integration suite
npx prettier --check app scripts test package.json
npm run dist -- --win --x64 --publish never   # produces dist/Opensky-X-0.8.0-win-x64.zip and Setup.exe
```

On this machine (Windows 11 x64, no Python installed) the upstream GNOME helper test `test/gnome.test.js` fails with “Python was not found”; every other test passes. The Studio smoke uses synthetic network responses and a synthetic screen capture; it does not call real providers or click your desktop. The packaging hook `scripts/verify-package.js` checks the packaged `app.asar` contents, required files, and the Windows Koffi native module.

Benchmarks and measured numbers are in [docs/benchmarks/opensky-x.md](docs/benchmarks/opensky-x.md). Reproduce the machine-level UIA and task benchmarks with `npm run benchmark`.

## Known limitations

- NVIDIA NIM capability flags for models are conservative estimates until a specific model is verified; embedded/non-chat model IDs may still appear in the `/models` list and are shown as not supporting chat/tools/streaming.
- Streaming token usage is displayed when a provider includes usage before the stream terminates; usage-only trailing chunks after `finish_reason` are intentionally not awaited (the original safety behavior that avoids blocking on post-answer frames is preserved). Non-stream responses report usage when present.
- No live NVIDIA NIM, DeepSeek, OpenAI, etc. account was used in tests; all provider tests use synthetic HTTP/SSE responses. Real network latency, proxy/TLS environments, and model-specific tool-calling behavior remain unverified.
- Windows Credential Manager is the verified secret backend on Windows; `safeStorage` fallback paths are unit-tested with fakes and are not live-tested on Linux/macOS in this environment.
- UI Automation covers standard Windows controls; elevated windows, custom-drawn canvases, and some apps remain unsupported, matching upstream safety limits. Only Windows was built and verified; macOS/Linux packaging and runtime behavior were not tested here.
- Studio workflows are local command workflows; arbitrary cloud-side autonomous planning is not added.

## License and attribution

Opensky X is a derivative of [Opensky](https://github.com/saadkamal/opensky) by Saad Kamal and contributors, used under the MIT License. The original `LICENSE`, copyright notices, upstream documentation under `docs/`, and upstream test suite are preserved. Opensky X adds new modules, tests, and documentation under the same MIT License.
