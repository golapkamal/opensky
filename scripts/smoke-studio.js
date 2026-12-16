// End-to-end Studio check. Runs the real main process, Studio renderer,
// preload and IPC handlers with synthetic network responses and screen frames.
const { app, BrowserWindow, dialog } = require("electron");
const { setTimeout: wait } = require("node:timers/promises");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

let finished = false;
const fail = (error) => {
  if (finished) return;
  finished = true;
  console.error(error);
  app.exit(1);
};
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
setTimeout(() => fail(Error("Studio smoke timeout")), 60000).unref();

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-studio-"));
app.setPath("userData", dir);
app.getPreferredSystemLanguages = () => ["en-US"];
for (const key of Object.keys(process.env)) {
  if (/_API_KEY$/i.test(key) || /^OPENSKY_(CUSTOM_BASE_URL|MODEL)$/.test(key))
    delete process.env[key];
}
process.argv.push("--studio");
require("../app/main");

const requests = [];
const encoder = new TextEncoder();
function sse(chunks) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}
global.fetch = async (url, options = {}) => {
  const target = String(url);
  let body = null;
  try {
    body = JSON.parse(options.body || "null");
  } catch {
    body = null;
  }
  requests.push({ url: target, headers: options.headers || {}, body });
  if (target === "https://integrate.api.nvidia.com/v1/models")
    return Response.json({
      data: [
        { id: "meta/llama-3.3-70b-instruct" },
        { id: "meta/llama-3.2-11b-vision-instruct" },
        { id: "bad id" },
      ],
    });
  if (target === "https://integrate.api.nvidia.com/v1/chat/completions") {
    if (body?.stream) {
      const id = "chatcmpl-smoke";
      const part = (delta, finish_reason, usage) =>
        "data: " +
        JSON.stringify({
          id,
          choices: [{ index: 0, delta, finish_reason }],
          ...(usage ? { usage } : {}),
        }) +
        "\n\n";
      return sse([
        part({ role: "assistant", content: "Hello " }, null),
        part({ content: "from Opensky X" }, null),
        part({}, "stop", {
          prompt_tokens: 12,
          completion_tokens: 4,
          total_tokens: 16,
        }),
        "data: [DONE]\n\n",
      ]);
    }
    return Response.json({
      id: "chatcmpl-test",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: "OK" },
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
  }
  throw Error("Unexpected request in Studio smoke: " + target);
};

let studio;
let bar;
const run = (code) => studio.webContents.executeJavaScript(code);
async function check(code, label = code, timeout = 15000) {
  const start = Date.now();
  for (;;) {
    try {
      if (await run(code)) return;
    } catch {
      // A reload or pending render can reject briefly; keep polling.
    }
    if (Date.now() - start > timeout) {
      const text = await run("document.body.innerText").catch(() => "");
      throw Error(
        "Timed out waiting for " + label + "\n" + text.slice(0, 2500),
      );
    }
    await wait(30);
  }
}
async function findStudio() {
  for (let i = 0; i < 300; i++) {
    const found = BrowserWindow.getAllWindows().find(
      (w) => !w.isDestroyed() && w.webContents.getURL().endsWith("studio.html"),
    );
    if (found) return found;
    await wait(40);
  }
  throw Error("Studio window did not appear");
}
const prefsFile = () =>
  JSON.parse(fs.readFileSync(path.join(dir, "preferences.json"), "utf8"));

app
  .whenReady()
  .then(async () => {
    for (let i = 0; i < 200 && !bar; i++) {
      bar = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith("bar.html"),
      );
      if (!bar) await wait(40);
    }
    assert(bar, "Command bar did not appear");
    // Simulate the desktop screen in the bar renderer only.
    await bar.webContents.executeJavaScript(`(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 1280; canvas.height = 720;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#203040"; ctx.fillRect(0, 0, 1280, 720);
        setInterval(() => { ctx.fillStyle = "#203040"; ctx.fillRect(0, 0, 1280, 720); }, 40);
        return canvas.captureStream(24);
      };
      return true;
    })()`);
    studio = await findStudio();
    await check(
      '!!window.studio && document.querySelectorAll("#nav button").length === 8 && document.querySelectorAll("#quickStats .stat").length === 4',
      "initial Studio render",
    );
    await run(`(() => {
      window.__errors = [];
      addEventListener("error", (event) => window.__errors.push(String(event.message)));
      addEventListener("unhandledrejection", (event) => window.__errors.push(String(event.reason)));
      return true;
    })()`);
    assert.equal(
      await run('document.querySelectorAll("script:not([src])").length'),
      0,
    );
    assert.equal(
      await run(
        "document.querySelector('meta[http-equiv=\"Content-Security-Policy\"]').content.includes(\"script-src 'self'\")",
      ),
      true,
    );
    await check(
      '!document.getElementById("setupBanner").hidden && document.getElementById("assistantConnection").textContent.includes("No model selected")',
      "keyless setup banner",
    );

    // Closing hides to tray; a second --studio launch brings the same window back.
    const firstId = studio.webContents.id;
    studio.close();
    await wait(120);
    assert.equal(studio.isDestroyed(), false);
    assert.equal(studio.isVisible(), false);
    app.emit("second-instance", {}, ["opensky", "--studio"], dir, {
      waylandOnly: false,
    });
    await wait(120);
    assert.equal(studio.isVisible(), true);
    assert.equal(studio.webContents.id, firstId);
    console.log("Studio minimize-to-tray and --studio reopen passed");

    // Provider setup, discovery, save (WinCred/safeStorage) and connection test.
    await run(
      'document.querySelector("#nav button[data-section=providers]").click()',
    );
    await check(
      'document.getElementById("view-providers").classList.contains("active") && document.querySelectorAll("#providerList button").length >= 8 && [...document.querySelectorAll("#providerList button")].some(b => b.textContent.includes("NVIDIA NIM"))',
      "provider list",
    );
    await run(`(() => {
      [...document.querySelectorAll("#providerList button")].find((b) => b.textContent.includes("NVIDIA NIM")).click();
      return true;
    })()`);
    await check(
      'document.getElementById("providerFormTitle").textContent === "NVIDIA NIM" && document.getElementById("keyState").textContent.includes("No key saved") && [...document.querySelectorAll("#capabilityChips .chip")].some(c => c.textContent.includes("Estimated from model ID"))',
      "NVIDIA provider form",
    );
    await run(
      'document.getElementById("providerKey").value = "nvapi-synthetic-studio-secret"; document.getElementById("loadModels").click()',
    );
    await check(
      'document.getElementById("modelState").textContent.includes("model(s)") && document.getElementById("providerModelsList").options.length === 2 && document.getElementById("providerModel").value.includes("vision")',
      "NVIDIA model discovery",
    );
    await run(
      'document.getElementById("providerModel").value = "meta/llama-3.3-70b-instruct"; document.getElementById("saveProvider").click()',
    );
    await check(
      'document.getElementById("keyState").textContent.includes("saved securely") && document.getElementById("providerKey").value === "" && document.getElementById("customUrlRow").hidden && [...document.querySelectorAll("#capabilityChips .chip")].some(c => c.textContent.includes("Streaming: available"))',
      "NVIDIA provider saved",
    );
    let prefs = prefsFile();
    assert.equal(prefs.provider, "nvidia");
    assert.equal(prefs.models.nvidia, "meta/llama-3.3-70b-instruct");
    assert.ok(prefs.nvidiaSecret);
    assert.ok(!JSON.stringify(prefs).includes("nvapi-synthetic"));
    await run('document.getElementById("testProvider").click()');
    await check(
      'document.getElementById("providerResult").textContent.includes("Connection succeeded")',
      "provider connection test",
    );
    const tested = requests.find((r) => r.url.endsWith("/chat/completions"));
    assert.equal(
      tested.headers.Authorization,
      "Bearer nvapi-synthetic-studio-secret",
    );
    assert.equal(tested.body.max_tokens, 4);
    assert.equal(tested.body.stream, false);
    assert.equal(tested.body.tools, undefined);
    const validation = await run(
      'window.studio.invoke("providerTest", { provider: "deepseek", key: "", model: "deepseek-flash" }).then(() => "ok", (error) => String(error.message || error))',
    );
    assert.match(validation, /Enter your API key first/);
    console.log("Studio provider discovery, secure save and test passed");

    // Memory: opt-in, editable facts, history search/delete/clear.
    await run(
      'document.querySelector("#nav button[data-section=memory]").click()',
    );
    await check(
      'document.getElementById("view-memory").classList.contains("active") && document.getElementById("memoryEnabled").checked === false && document.getElementById("historyEnabled").checked === false',
      "memory off by default",
    );
    await run('document.getElementById("memoryEnabled").click()');
    await check(
      'window.studio.invoke("studioState").then((s) => s.memory.enabled === true)',
    );
    await run('document.getElementById("historyEnabled").click()');
    await check(
      'window.studio.invoke("studioState").then((s) => s.memory.historyEnabled === true)',
    );
    await run(
      'document.getElementById("factInput").value = "My project folder is D:\\\\Notes"; document.getElementById("factForm").requestSubmit()',
    );
    await check(
      'document.getElementById("factList").textContent.includes("My project folder is D:\\\\Notes")',
      "fact saved",
    );
    await run(`(() => {
      const edit = [...document.querySelectorAll("#factList button")].find((b) => b.textContent === "Edit");
      edit.click();
      const input = document.querySelector("#factList input");
      input.value = "My project folder is the Documents folder";
      [...document.querySelectorAll("#factList button")].find((b) => b.textContent === "Save").click();
      return true;
    })()`);
    await check(
      'document.getElementById("factList").textContent.includes("My project folder is the Documents folder") && !document.getElementById("factList").textContent.includes("D:\\\\Notes")',
      "fact edited",
    );
    prefs = prefsFile();
    assert.equal(prefs.memoryEnabled, true);
    assert.equal(prefs.historyEnabled, true);
    assert.ok(fs.existsSync(path.join(dir, "memory.json")));
    console.log("Studio memory opt-in, add and edit passed");

    // Files: only an explicitly chosen folder is searched and read.
    const fixture = path.join(dir, "allowed-notes");
    fs.mkdirSync(fixture, { recursive: true });
    fs.writeFileSync(
      path.join(fixture, "plan.md"),
      "# Project plan\nBudget review on Friday\n",
    );
    fs.writeFileSync(path.join(fixture, "other.txt"), "Nothing relevant");
    const originalDialog = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [fixture],
    });
    await run(
      'document.querySelector("#nav button[data-section=files]").click()',
    );
    await check(
      'document.getElementById("rootList").textContent.includes("No folders allowed")',
    );
    await run('document.getElementById("addRoot").click()');
    await check(
      `document.getElementById("rootList").textContent.includes(${JSON.stringify(fs.realpathSync.native(fixture))})`,
      "allowed folder added",
    );
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    assert.deepEqual((await run('window.studio.invoke("studioState")')).files, [
      fs.realpathSync.native(fixture),
    ]);
    await run(
      'document.getElementById("fileSearch").value = "budget"; document.getElementById("fileSearchForm").requestSubmit()',
    );
    await check(
      '[...document.querySelectorAll("#fileResults .item")].some((item) => item.textContent.includes("plan.md") && item.textContent.includes("content match"))',
      "file content search",
    );
    await run('document.querySelector("#fileResults .item.clickable").click()');
    await check(
      'document.getElementById("fileContent").textContent.includes("Budget review") && document.getElementById("summarizeFile").disabled === false && document.getElementById("fileMeta").textContent.includes("plan.md")',
      "file preview",
    );
    await run('document.getElementById("summarizeFile").click()');
    await check(
      'document.getElementById("view-assistant").classList.contains("active") && document.getElementById("chatLog").textContent.includes("Summarize file: plan.md")',
      "summarize action",
    );
    await check(
      '!document.getElementById("send").disabled && document.getElementById("chatLog").textContent.includes("Hello from Opensky X")',
      "summarize reply",
    );
    await run(
      'document.querySelector("#nav button[data-section=files]").click()',
    );
    await run(
      '[...document.querySelectorAll("#rootList button")].find((b) => b.textContent === "Remove").click()',
    );
    await check(
      '!document.getElementById("rootList").textContent.includes("allowed-notes") && document.getElementById("rootList").textContent.includes("No folders allowed")',
      "folder access removed",
    );
    dialog.showOpenDialog = originalDialog;
    console.log("Studio scoped file search, read, summarize and revoke passed");

    // Assistant: streaming chat, usage, injected memory fact and screen preview.
    await run(
      'document.querySelector("#nav button[data-section=assistant]").click()',
    );
    await check(
      'document.getElementById("view-assistant").classList.contains("active")',
    );
    await run('document.getElementById("refreshPreview").click()');
    await check(
      '!!document.querySelector("#previewBox img") && document.querySelector("#previewBox img").src.startsWith("data:image/")',
      "screen preview",
    );
    const beforeAsk = requests.length;
    await run(
      'document.getElementById("chatInput").value = "What is in my project notes?"; document.getElementById("chatForm").requestSubmit()',
    );
    await check(
      'document.getElementById("chatLog").textContent.includes("What is in my project notes?") && !document.getElementById("send").disabled && document.getElementById("chatLog").textContent.includes("Hello from Opensky X") && document.getElementById("assistantState").textContent === "Done"',
      "streaming assistant reply",
    );
    await check(
      'document.getElementById("usage").textContent.includes("total 16")',
    );
    const streamed = requests
      .slice(beforeAsk)
      .find((r) => r.body?.stream === true);
    assert.ok(streamed, "streaming request was sent");
    const system = streamed.body.messages.find((m) => m.role === "system");
    assert.match(system.content, /My project folder is the Documents folder/);
    const userMessage = streamed.body.messages.at(-1);
    assert.ok(Array.isArray(userMessage.content));
    assert.ok(userMessage.content.some((part) => part.type === "image_url"));
    await check(
      'document.getElementById("view-assistant").classList.contains("active") && document.getElementById("streamLine").hidden',
      "stream finished cleanly",
    );
    console.log(
      "Studio streaming chat, usage, memory injection and preview passed",
    );

    // Conversation history records both roles, searches, deletes and clears.
    await run(
      'document.querySelector("#nav button[data-section=memory]").click()',
    );
    await check(
      'document.querySelectorAll("#historyList .item").length === 4 && document.getElementById("historyList").textContent.includes("What is in my project notes?") && document.getElementById("historyList").textContent.includes("Hello from Opensky X")',
      "saved history",
    );
    await run(
      'document.getElementById("historySearch").value = "project notes"; document.getElementById("historySearch").dispatchEvent(new Event("input", { bubbles: true }))',
    );
    await check(
      'document.querySelectorAll("#historyList .item").length === 1 && document.getElementById("historyList").textContent.includes("What is in my project notes?")',
      "history search",
    );
    await run(
      'document.getElementById("historySearch").value = ""; document.getElementById("historySearch").dispatchEvent(new Event("input", { bubbles: true }))',
    );
    await check('document.querySelectorAll("#historyList .item").length === 4');
    await run('document.querySelector("#historyList .item button").click()');
    await check(
      'document.querySelectorAll("#historyList .item").length === 3',
      "history delete",
    );
    await run('document.getElementById("clearHistory").click()');
    await check(
      'document.querySelectorAll("#historyList").length === 1 && document.getElementById("historyList").textContent.includes("No saved conversation messages")',
    );
    const memoryState = await run('window.studio.invoke("studioState")');
    assert.equal(memoryState.memory.history, 0);
    assert.equal(memoryState.memory.facts, 1);
    console.log("Studio history search, delete and clear passed");

    // Task builder: create, run, verify, complete and delete.
    await run(
      'document.querySelector("#nav button[data-section=tasks]").click()',
    );
    await check(
      'document.getElementById("view-tasks").classList.contains("active") && document.querySelector(".step-row")',
    );
    await run(`(() => {
      document.getElementById("taskTitle").value = "Studio smoke task";
      const row = document.querySelector("#taskSteps .step-row");
      const title = row.querySelector('input[placeholder="Read project notes"]');
      const text = row.querySelector('input[placeholder="What this step confirms"]');
      title.value = "Write a note";
      title.dispatchEvent(new Event("input", { bubbles: true }));
      text.value = "hello from task";
      text.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("taskForm").requestSubmit();
      return true;
    })()`);
    await check(
      'document.getElementById("taskDetailTitle").textContent === "Studio smoke task" && !document.getElementById("taskRunPanel").hidden',
      "task created",
    );
    await run(
      '[...document.querySelectorAll("#taskActions button")].find((b) => b.textContent === "Run task").click()',
    );
    await check(
      'document.getElementById("taskStepsView").textContent.includes("hello from task") && [...document.querySelectorAll("#taskStepsView .badge")].some((b) => b.textContent === "completed") && [...document.querySelectorAll("#taskList .badge")].some((b) => b.textContent === "completed")',
      "task completed",
    );
    const taskState = await run('window.studio.invoke("tasksList")');
    assert.equal(taskState[0].status, "completed");
    await run(
      '[...document.querySelectorAll("#taskActions button")].find((b) => b.textContent === "Delete").click()',
    );
    await check(
      '!document.getElementById("taskList").textContent.includes("Studio smoke task")',
    );
    console.log("Studio task build, run, verify and delete passed");

    // Workflow editor: save, run, edit with overwrite, delete, history clear.
    await run(
      'document.querySelector("#nav button[data-section=workflows]").click()',
    );
    await check(
      'document.getElementById("view-workflows").classList.contains("active")',
    );
    await run(
      'document.getElementById("workflowName").value = "studio-flow"; document.getElementById("workflowLines").value = "label Workflow ready"; document.getElementById("workflowForm").requestSubmit()',
    );
    await check(
      'document.getElementById("workflowList").textContent.includes("studio-flow") && document.getElementById("workflowList").textContent.includes("label Workflow ready")',
      "workflow saved",
    );
    await run(
      '[...document.querySelectorAll("#workflowList .actions button")].find((b) => b.textContent === "Run").click()',
    );
    await check(
      '!!document.querySelector("#workflowList .result.ok") && document.getElementById("workflowHistory").textContent.includes("studio-flow") && !!document.querySelector("#workflowHistory .badge.completed")',
      "workflow run and history",
    );
    await run(
      '[...document.querySelectorAll("#workflowList .actions button")].find((b) => b.textContent === "Edit").click(); document.getElementById("workflowLines").value = "label Updated ready"; document.getElementById("workflowForm").requestSubmit()',
    );
    await check(
      'document.getElementById("workflowList").textContent.includes("label Updated ready")',
      "workflow overwrite",
    );
    await run(
      '[...document.querySelectorAll("#workflowList .actions button")].find((b) => b.textContent === "Delete").click()',
    );
    await check(
      '!document.getElementById("workflowList").textContent.includes("studio-flow")',
    );
    await run('document.getElementById("clearWorkflowHistory").click()');
    await check(
      'document.getElementById("workflowHistory").textContent.includes("No workflow runs recorded yet")',
    );
    console.log("Studio workflow create, run, edit, delete and history passed");

    // Activity log records session events and can be cleared.
    await run(
      'document.querySelector("#nav button[data-section=activity]").click()',
    );
    await check(
      'document.querySelectorAll("#activityList .activity-row").length > 0 && document.getElementById("activityList").textContent.includes("Saved NVIDIA NIM")',
      "activity log",
    );
    await run('document.getElementById("clearActivity").click()');
    await check(
      'document.getElementById("activityList").textContent.includes("No activity yet")',
    );

    // Settings: theme, tray preference, review mode, pointer mode and preferences.
    await run(
      'document.querySelector("#nav button[data-section=settings]").click()',
    );
    await check(
      'document.getElementById("view-settings").classList.contains("active")',
    );
    await run(
      'document.getElementById("theme").value = "dark"; document.getElementById("theme").dispatchEvent(new Event("change", { bubbles: true }))',
    );
    await check(
      'document.documentElement.dataset.theme === "dark" && document.getElementById("toast").className !== "error"',
    );
    await run('document.getElementById("minimizeToTray").click()');
    await check(
      'window.studio.invoke("studioState").then((s) => s.minimizeToTray === false)',
    );
    await run(
      'document.getElementById("reviewMode").value = "clicks"; document.getElementById("reviewMode").dispatchEvent(new Event("change", { bubbles: true }))',
    );
    await wait(100);
    await run(
      'document.getElementById("preferences").value = "Prefer concise replies."; document.getElementById("savePreferences").click()',
    );
    await check(
      'document.getElementById("toast").textContent === "Preferences saved."',
    );
    prefs = prefsFile();
    assert.equal(prefs.theme, "dark");
    assert.equal(prefs.minimizeToTray, false);
    assert.equal(prefs.reviewMode, "clicks");
    assert.equal(prefs.preferences, "Prefer concise replies.");
    await check(
      'window.studio.invoke("studioState").then((s) => s.app.name === "Opensky X" && s.app.version && s.credentialBackend && s.memory.facts === 1 && s.provider === "nvidia") && [...document.querySelectorAll("#aboutFacts dd")].some((d) => d.textContent.includes("Opensky X"))',
      "about and state",
    );
    const settingsCheck = await run(
      'window.studio.invoke("settingsUpdate", { theme: "sepia" }).then(() => "ok", (error) => String(error.message || error))',
    );
    assert.match(settingsCheck, /Unknown theme/);
    console.log("Studio settings, theme and activity passed");

    // With minimize-to-tray off, closing destroys the window; reopening restores state.
    const oldId = studio.webContents.id;
    studio.close();
    for (let i = 0; i < 100 && !studio.isDestroyed(); i++) await wait(30);
    assert.equal(studio.isDestroyed(), true);
    app.emit("second-instance", {}, ["opensky", "--studio"], dir, {
      waylandOnly: false,
    });
    studio = await findStudio();
    assert.notEqual(studio.webContents.id, oldId);
    await check(
      'window.studio && document.getElementById("view-assistant").classList.contains("active") && document.getElementById("assistantConnection").textContent.includes("NVIDIA NIM") && document.getElementById("assistantConnection").textContent.includes("meta/llama-3.3-70b-instruct") && document.getElementById("setupBanner").hidden === true',
      "restored Studio state",
    );
    assert.equal(await run("document.documentElement.dataset.theme"), "dark");
    const restored = await run('window.studio.invoke("studioState")');
    assert.equal(restored.memory.enabled, true);
    assert.equal(restored.memory.facts, 1);
    assert.equal(restored.files.length, 0);
    assert.equal(JSON.stringify(restored).includes("nvapi-synthetic"), false);
    const errors = await run("window.__errors || []");
    assert.deepEqual(errors, []);
    finished = true;
    console.log("Studio smoke passed");
    app.exit(0);
  })
  .catch(fail);
