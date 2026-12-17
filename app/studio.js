const api = window.studio;
const $ = (id) => document.getElementById(id);

const state = {
  data: null,
  section: "assistant",
  busy: false,
  providerId: "",
  models: [],
  providerResult: null,
  facts: [],
  history: [],
  historyQuery: "",
  fileRoots: [],
  fileResults: [],
  lastFile: null,
  stepDraft: [],
  selectedTaskId: null,
  workflowResults: {},
  runningWorkflow: "",
  activity: loadActivity(),
  toastTimer: 0,
};
const sections = [
  "assistant",
  "tasks",
  "workflows",
  "memory",
  "files",
  "providers",
  "activity",
  "settings",
];

function loadActivity() {
  try {
    const list = JSON.parse(localStorage.getItem("opensky-x-activity") || "[]");
    return Array.isArray(list) ? list.slice(0, 80) : [];
  } catch {
    return [];
  }
}
function saveActivity() {
  try {
    localStorage.setItem(
      "opensky-x-activity",
      JSON.stringify(state.activity.slice(0, 80)),
    );
  } catch {
    // Activity is a convenience log only.
  }
}
function logActivity(type, text) {
  state.activity.unshift({
    at: Date.now(),
    type,
    text: String(text).slice(0, 300),
  });
  state.activity = state.activity.slice(0, 80);
  saveActivity();
  if (state.section === "activity") renderActivity();
}
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on") && typeof value === "function")
      node.addEventListener(key.slice(2), value);
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(
      child instanceof Node ? child : document.createTextNode(String(child)),
    );
  }
  return node;
}
function fmtTime(ms) {
  return ms ? new Date(ms).toLocaleString() : "";
}
function fmtClock(ms) {
  return ms
    ? new Date(ms).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
}
function fmtError(error) {
  return String(error?.message || error || "Something went wrong.")
    .replace(/^Error invoking remote method '[^']+': Error: /, "")
    .replace(/^Error: /, "");
}
function toast(message, error = false) {
  const node = $("toast");
  node.textContent = message;
  node.className = error ? "error" : "";
  node.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => (node.hidden = true), 4200);
}
function badge(status) {
  return el("span", {
    class: "badge " + (status || ""),
    text: status || "pending",
  });
}
function empty(text) {
  return el("p", { class: "empty", text });
}

async function refreshState() {
  state.data = await api.invoke("studioState");
  if (!state.providerId) {
    const active = state.data.providers.find(
      (p) => p.requestProvider === state.data.provider,
    );
    state.providerId = active?.id || "nvidia";
  }
  applyTheme(state.data.theme);
  renderCounts();
  renderSection();
  return state.data;
}
function applyTheme(theme) {
  document.documentElement.dataset.theme = ["light", "dark"].includes(theme)
    ? theme
    : "system";
}
function selectSection(name) {
  if (!sections.includes(name)) return;
  state.section = name;
  for (const button of document.querySelectorAll("#nav button"))
    button.classList.toggle("active", button.dataset.section === name);
  for (const view of document.querySelectorAll(".view"))
    view.classList.toggle("active", view.id === "view-" + name);
  renderSection();
  if (name === "memory") refreshMemory().catch(() => {});
  if (name === "files") renderFiles();
  if (name === "workflows")
    api
      .invoke("workflowsHistory")
      .then((history) => {
        state.data.workflowHistory = history;
        renderWorkflowHistory();
      })
      .catch(() => {});
  if (name === "tasks") renderTasks();
}
function renderSection() {
  if (!state.data) return;
  if (state.section === "assistant") renderAssistant();
  else if (state.section === "tasks") renderTasks();
  else if (state.section === "workflows") renderWorkflows();
  else if (state.section === "memory") renderMemory();
  else if (state.section === "files") renderFiles();
  else if (state.section === "providers") renderProviders();
  else if (state.section === "activity") renderActivity();
  else if (state.section === "settings") renderSettings();
}
function renderCounts() {
  $("brandStatus").textContent = state.busy ? "Working…" : "Studio";
  if (state.section === "assistant") renderQuickStats();
}
function providerLabel(id) {
  return (
    state.data?.providers.find((p) => p.requestProvider === id)?.label || id
  );
}

// Assistant
function renderAssistant() {
  const data = state.data;
  $("assistantConnection").textContent =
    (data.provider ? providerLabel(data.provider) : "No provider") +
    " · " +
    (data.models?.[data.provider] || "No model selected") +
    (data.credentials?.[data.provider]?.saved ||
    data.credentials?.[data.provider]?.env
      ? ""
      : data.provider === "ollama" || data.provider === "chatgpt"
        ? ""
        : " · No key saved");
  $("setupBanner").hidden = !!data.onboarded;
  const log = $("chatLog");
  log.replaceChildren();
  if (!state.chatLoaded) {
    state.chatLoaded = true;
    if (!state.messages) state.messages = [];
    if (data.memory?.historyEnabled && data.history.length) {
      for (const entry of data.history.slice(0, 20).reverse())
        state.messages.push({
          role: entry.role,
          content: entry.content,
          createdAt: entry.createdAt,
          restored: true,
        });
    }
  }
  if (!state.messages?.length) {
    log.append(
      empty(
        "Ask a question or request a desktop action. For voice, open the floating bar with the Voice button.",
      ),
    );
  } else {
    for (const message of state.messages) log.append(messageNode(message));
  }
  if (state.streaming) {
    $("streamLine").textContent = state.streaming;
    $("streamLine").hidden = false;
  }
  renderQuickStats();
  log.scrollTop = log.scrollHeight;
}
function messageNode(message) {
  const node = el("div", { class: "msg " + message.role });
  node.append(el("span", { text: message.content }));
  if (message.provider || message.createdAt)
    node.append(
      el("small", {
        class: "meta",
        text: [
          message.provider ? providerLabel(message.provider) : "",
          message.createdAt ? fmtTime(message.createdAt) : "",
        ]
          .filter(Boolean)
          .join(" · "),
      }),
    );
  return node;
}
function renderQuickStats() {
  const data = state.data;
  if (!data || !$("quickStats")) return;
  const box = $("quickStats");
  box.replaceChildren(
    el(
      "div",
      { class: "stat" },
      el("b", { text: data.memory?.facts ?? 0 }),
      el("small", { text: "Memory facts" }),
    ),
    el(
      "div",
      { class: "stat" },
      el("b", { text: data.memory?.history ?? 0 }),
      el("small", { text: "Saved messages" }),
    ),
    el(
      "div",
      { class: "stat" },
      el("b", { text: data.workflows?.length ?? 0 }),
      el("small", { text: "Workflows" }),
    ),
    el(
      "div",
      { class: "stat" },
      el("b", {
        text: data.tasks?.filter((t) => t.status === "running").length ?? 0,
      }),
      el("small", { text: "Tasks running" }),
    ),
  );
}
function addMessage(role, content, extra = {}) {
  if (!state.messages) state.messages = [];
  state.messages.push({ role, content, createdAt: Date.now(), ...extra });
  if (state.section === "assistant") renderAssistant();
}
function setBusy(busy) {
  state.busy = busy;
  $("stopAssistant").hidden = !busy;
  $("send").disabled = busy;
  $("assistantState").hidden = !busy;
  if (!busy) {
    state.streaming = "";
    $("streamLine").hidden = true;
    $("streamLine").textContent = "";
  }
  $("brandStatus").textContent = busy ? "Working…" : "Studio";
}
async function askAssistant(text, display = text) {
  if (state.busy)
    return toast("Wait for the current response to finish.", true);
  addMessage("user", display);
  setBusy(true);
  try {
    await api.invoke("assistantAsk", text);
  } catch (error) {
    addMessage("system", fmtError(error));
    logActivity("error", fmtError(error));
    setBusy(false);
  }
}
$("chatForm").onsubmit = (event) => {
  event.preventDefault();
  const input = $("chatInput");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  askAssistant(text);
};
$("chatInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("chatForm").requestSubmit();
  }
});
$("stopAssistant").onclick = () => {
  api
    .invoke("studioStop")
    .then(() => setBusy(false))
    .catch((error) => toast(fmtError(error), true));
};
$("quickStop").onclick = () => {
  api
    .invoke("studioStop")
    .then(() => {
      setBusy(false);
      toast("Stopped.");
    })
    .catch((error) => toast(fmtError(error), true));
};
$("refreshPreview").onclick = async () => {
  const box = $("previewBox");
  $("refreshPreview").disabled = true;
  box.replaceChildren(
    el("span", { class: "muted", text: "Capturing screen…" }),
  );
  try {
    const dataUrl = await api.invoke("studioPreview");
    if (!dataUrl || !/^data:image\/(?:png|jpeg);base64,/.test(dataUrl))
      throw Error("Screen capture returned no image.");
    box.replaceChildren(
      el("img", { src: dataUrl, alt: "Primary screen preview" }),
    );
    logActivity("screen", "Captured a screen preview.");
  } catch (error) {
    box.replaceChildren(el("span", { class: "muted", text: fmtError(error) }));
  } finally {
    $("refreshPreview").disabled = false;
  }
};
$("voiceBar").onclick = () =>
  api.invoke("studioShowBar").catch((error) => toast(fmtError(error), true));
$("openProviders").onclick = () => selectSection("providers");
$("setupGo").onclick = () => selectSection("providers");

// Tasks
function defaultStep(type = "note") {
  return {
    title: "",
    type,
    payload: {},
    dependsOn: "",
    concurrent: false,
    retrySafe: false,
    retries: 1,
  };
}
function payloadField(step, index, key, label, placeholder, type = "text") {
  return el(
    "label",
    { text: label },
    el("input", {
      type,
      value: step.payload[key] ?? "",
      placeholder,
      oninput: (event) => {
        state.stepDraft[index].payload[key] =
          type === "number" ? Number(event.target.value) : event.target.value;
      },
    }),
  );
}
function stepRow(step, index) {
  const row = el("div", { class: "step-row" });
  const typeSelect = el(
    "select",
    {
      onchange: (event) => {
        state.stepDraft[index].type = event.target.value;
        state.stepDraft[index].payload = {};
        renderStepBuilder();
      },
    },
    ...[
      ["note", "Note / output"],
      ["wait", "Wait (ms)"],
      ["file-search", "Search allowed files"],
      ["file-read", "Read an allowed file"],
      ["workflow", "Run a saved workflow"],
    ].map(([value, label]) => el("option", { value, text: label })),
  );
  typeSelect.value = step.type;
  row.append(
    el(
      "div",
      { class: "grid" },
      el(
        "label",
        { text: "Step title" },
        el("input", {
          value: step.title,
          maxlength: 160,
          placeholder: "Read project notes",
          oninput: (event) =>
            (state.stepDraft[index].title = event.target.value),
        }),
      ),
      el("label", { text: "Step type" }, typeSelect),
      el(
        "label",
        { text: "Depends on (comma separated IDs)" },
        el("input", {
          value: step.dependsOn,
          placeholder: "step-1, step-2",
          oninput: (event) =>
            (state.stepDraft[index].dependsOn = event.target.value),
        }),
      ),
    ),
  );
  if (step.type === "note")
    row.append(
      payloadField(step, index, "text", "Note text", "What this step confirms"),
    );
  else if (step.type === "wait")
    row.append(
      payloadField(step, index, "ms", "Delay in milliseconds", "500", "number"),
    );
  else if (step.type === "file-search")
    row.append(payloadField(step, index, "query", "Search text", "budget"));
  else if (step.type === "file-read") {
    row.append(
      payloadField(
        step,
        index,
        "path",
        "File path inside an allowed folder",
        "C:\\Notes\\plan.md",
      ),
      payloadField(
        step,
        index,
        "contains",
        "Verification text (optional)",
        "Expected text in file",
      ),
    );
  } else if (step.type === "workflow") {
    row.append(
      payloadField(step, index, "name", "Workflow name", "daily-notes"),
      payloadField(
        step,
        index,
        "inputs",
        "Workflow inputs (optional JSON or text)",
        '{"note":"hello"}',
      ),
    );
  }
  row.append(
    el(
      "div",
      { class: "opts" },
      el(
        "label",
        {},
        el("input", {
          type: "checkbox",
          checked: step.concurrent,
          onchange: (event) =>
            (state.stepDraft[index].concurrent = event.target.checked),
        }),
        "Parallel (independent, non-interfering)",
      ),
      el(
        "label",
        {},
        el("input", {
          type: "checkbox",
          checked: step.retrySafe,
          onchange: (event) =>
            (state.stepDraft[index].retrySafe = event.target.checked),
        }),
        "Safe to retry",
      ),
      el(
        "label",
        {},
        "Retries",
        el("input", {
          type: "number",
          min: 0,
          max: 3,
          value: step.retries,
          oninput: (event) =>
            (state.stepDraft[index].retries = Number(event.target.value)),
        }),
      ),
      el("button", {
        type: "button",
        class: "small-btn danger",
        text: "Remove",
        onclick: () => {
          state.stepDraft.splice(index, 1);
          renderStepBuilder();
        },
      }),
    ),
  );
  return row;
}
function renderStepBuilder() {
  const box = $("taskSteps");
  box.replaceChildren();
  if (!state.stepDraft.length) state.stepDraft.push(defaultStep());
  state.stepDraft.forEach((step, index) => box.append(stepRow(step, index)));
}
$("addStep").onclick = () => {
  state.stepDraft.push(defaultStep());
  renderStepBuilder();
};
function resetTaskForm() {
  $("taskForm").hidden = false;
  $("taskRunPanel").hidden = true;
  $("taskDetailTitle").textContent = "Create a task";
  $("taskHint").hidden = false;
  $("taskTitle").value = "";
  state.stepDraft = [defaultStep()];
  renderStepBuilder();
  state.selectedTaskId = null;
  renderTaskList();
}
$("newTaskBtn").onclick = resetTaskForm;
$("taskForm").onsubmit = async (event) => {
  event.preventDefault();
  const steps = state.stepDraft.map((step, index) => ({
    id: "step-" + (index + 1),
    title: step.title.trim(),
    type: step.type,
    payload: step.payload,
    dependsOn: step.dependsOn
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    concurrent: step.concurrent,
    retrySafe: step.retrySafe,
    retries: step.retrySafe
      ? Math.max(0, Math.min(3, Number(step.retries) || 0))
      : 0,
  }));
  try {
    const task = await api.invoke("tasksCreate", {
      title: $("taskTitle").value.trim(),
      steps,
    });
    state.data.tasks = [
      task,
      ...state.data.tasks.filter((t) => t.id !== task.id),
    ];
    state.selectedTaskId = task.id;
    logActivity("task", "Created task: " + task.title);
    renderTasks();
    toast("Task created.");
  } catch (error) {
    toast(fmtError(error), true);
  }
};
function renderTaskList() {
  const box = $("taskList");
  if (!box) return;
  box.replaceChildren();
  const tasks = state.data?.tasks || [];
  if (!tasks.length) {
    box.append(empty("No tasks yet. Create one to run safe multi-step work."));
    return;
  }
  for (const task of tasks) {
    const done = task.steps.filter((s) => s.status === "completed").length;
    box.append(
      el(
        "div",
        {
          class: "item clickable",
          onclick: () => {
            state.selectedTaskId = task.id;
            renderTaskDetail();
            renderTaskList();
          },
        },
        el(
          "div",
          { class: "item-head" },
          el("strong", { text: task.title }),
          badge(task.status),
        ),
        el("p", {
          text:
            done +
            "/" +
            task.steps.length +
            " steps · " +
            fmtClock(task.createdAt || task.updatedAt),
        }),
      ),
    );
  }
}
function renderTasks() {
  renderTaskList();
  renderTaskDetail();
  if (!$("taskForm").hidden && !$("taskSteps").childElementCount)
    renderStepBuilder();
}
function renderTaskDetail() {
  const task = (state.data?.tasks || []).find(
    (t) => t.id === state.selectedTaskId,
  );
  if (!task) {
    $("taskForm").hidden = false;
    $("taskRunPanel").hidden = true;
    $("taskDetailTitle").textContent = "Create a task";
    $("taskHint").hidden = false;
    return;
  }
  $("taskHint").hidden = true;
  $("taskForm").hidden = true;
  $("taskRunPanel").hidden = false;
  $("taskDetailTitle").textContent = task.title;
  const view = $("taskStepsView");
  view.replaceChildren();
  if (task.error)
    view.append(el("p", { class: "result error", text: task.error }));
  for (const step of task.steps) {
    const card = el(
      "div",
      { class: "step-card" },
      el(
        "div",
        { class: "item-head" },
        el("strong", { text: step.title }),
        badge(step.status),
      ),
      el("p", {
        class: "muted small",
        text:
          "type: " +
          step.type +
          (step.dependsOn?.length
            ? " · after " + step.dependsOn.join(", ")
            : "") +
          (step.attempts ? " · attempts: " + step.attempts : "") +
          (step.concurrent ? " · parallel" : ""),
      }),
    );
    if (step.output) card.append(el("pre", { text: step.output }));
    if (step.error)
      card.append(el("p", { class: "result error", text: step.error }));
    view.append(card);
  }
  const actions = $("taskActions");
  actions.replaceChildren();
  if (task.status === "running") {
    actions.append(
      el("button", {
        type: "button",
        class: "danger",
        text: "Cancel task",
        onclick: () =>
          api
            .invoke("tasksCancel", task.id)
            .catch((e) => toast(fmtError(e), true)),
      }),
    );
  } else if (
    ["pending", "interrupted", "cancelled", "failed"].includes(task.status)
  ) {
    actions.append(
      el("button", {
        type: "button",
        class: "primary",
        text:
          task.status === "pending"
            ? "Run task"
            : task.status === "interrupted"
              ? "Resume task"
              : "Retry unfinished steps",
        onclick: () => {
          const method = task.status === "pending" ? "tasksRun" : "tasksResume";
          api
            .invoke(method, task.id)
            .catch((error) => toast(fmtError(error), true));
        },
      }),
    );
  }
  actions.append(
    el("button", {
      type: "button",
      text: "New task",
      onclick: resetTaskForm,
    }),
    el("button", {
      type: "button",
      class: "danger",
      text: "Delete",
      disabled: task.status === "running",
      onclick: async () => {
        try {
          await api.invoke("tasksDelete", task.id);
          state.data.tasks = state.data.tasks.filter((t) => t.id !== task.id);
          resetTaskForm();
          renderTasks();
        } catch (error) {
          toast(fmtError(error), true);
        }
      },
    }),
  );
}
function upsertTask(task) {
  if (!task) return;
  const list = state.data.tasks || (state.data.tasks = []);
  const index = list.findIndex((t) => t.id === task.id);
  if (index === -1) list.unshift(task);
  else list[index] = task;
  if (state.section === "tasks") renderTasks();
  renderQuickStats();
  if (task.status !== "running")
    logActivity(
      "task",
      task.title + " — " + task.status + (task.error ? ": " + task.error : ""),
    );
}

// Workflows
function workflowInputs(workflow) {
  const raw = (state.workflowInputs?.[workflow.name] || "").trim();
  if (!workflow.fields.length) return undefined;
  if (workflow.fields.length === 1) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    throw Error("Enter a JSON object with keys: " + workflow.fields.join(", "));
  }
}
function renderWorkflows() {
  const box = $("workflowList");
  box.replaceChildren();
  const list = state.data.workflows || [];
  if (!list.length)
    box.append(empty("No saved workflows yet. Create one in the editor."));
  state.workflowInputs ||= {};
  for (const wf of list) {
    const item = el(
      "div",
      { class: "item" },
      el(
        "div",
        { class: "item-head" },
        el("strong", { text: wf.name }),
        el("span", { class: "muted small", text: wf.lines.length + " steps" }),
      ),
      el("p", {
        text:
          wf.lines.join(" → ").slice(0, 220) +
          (wf.fields.length
            ? " · inputs: " + wf.fields.join(", ")
            : " · no inputs"),
      }),
    );
    if (wf.fields.length) {
      item.append(
        el("label", { text: "Inputs (" + wf.fields.join(", ") + ")" }),
        el("input", {
          value: state.workflowInputs[wf.name] || "",
          placeholder:
            wf.fields.length === 1
              ? wf.fields[0]
              : '{"' + wf.fields[0] + '":"value"}',
          oninput: (event) =>
            (state.workflowInputs[wf.name] = event.target.value),
        }),
      );
    }
    const result = state.workflowResults[wf.name];
    if (result)
      item.append(
        el("p", {
          class: result.ok ? "result ok" : "result error",
          text: result.text,
        }),
      );
    item.append(
      el(
        "div",
        { class: "actions" },
        el("button", {
          type: "button",
          class: "small-btn primary",
          text: state.runningWorkflow === wf.name ? "Running…" : "Run",
          disabled: !!state.runningWorkflow,
          onclick: async () => {
            let inputs;
            try {
              inputs = workflowInputs(wf);
            } catch (error) {
              toast(error.message, true);
              return;
            }
            state.runningWorkflow = wf.name;
            state.workflowResults[wf.name] = {
              ok: true,
              text: "Running workflow…",
            };
            renderWorkflows();
            try {
              const output = await api.invoke("workflowsRun", {
                name: wf.name,
                inputs,
              });
              state.workflowResults[wf.name] = {
                ok: true,
                text: String(output || "Done"),
              };
              logActivity("workflow", wf.name + " completed: " + output);
            } catch (error) {
              state.workflowResults[wf.name] = {
                ok: false,
                text: fmtError(error),
              };
              logActivity("workflow", wf.name + " failed: " + fmtError(error));
            } finally {
              state.runningWorkflow = "";
              renderWorkflows();
              api
                .invoke("workflowsHistory")
                .then((history) => {
                  state.data.workflowHistory = history;
                  renderWorkflowHistory();
                })
                .catch(() => {});
            }
          },
        }),
        el("button", {
          type: "button",
          class: "small-btn",
          text: "Edit",
          onclick: () => {
            $("workflowName").value = wf.name;
            $("workflowLines").value = wf.lines.join("\n");
            $("workflowOverwrite").checked = true;
          },
        }),
        el("button", {
          type: "button",
          class: "small-btn danger",
          text: "Delete",
          disabled: !!state.runningWorkflow,
          onclick: async () => {
            try {
              await api.invoke("workflowsDelete", wf.name);
              state.data.workflows = state.data.workflows.filter(
                (w) => w.name !== wf.name,
              );
              renderWorkflows();
              toast("Deleted " + wf.name);
            } catch (error) {
              toast(fmtError(error), true);
            }
          },
        }),
        state.runningWorkflow === wf.name
          ? el("button", {
              type: "button",
              class: "small-btn danger",
              text: "Cancel run",
              onclick: () => api.invoke("studioStop").catch(() => {}),
            })
          : null,
      ),
    );
    box.append(item);
  }
  renderWorkflowHistory();
}
function renderWorkflowHistory() {
  const box = $("workflowHistory");
  if (!box) return;
  box.replaceChildren();
  const history = state.data?.workflowHistory || [];
  if (!history.length) {
    box.append(empty("No workflow runs recorded yet."));
    return;
  }
  for (const run of history.slice().reverse().slice(0, 30)) {
    box.append(
      el(
        "div",
        { class: "item" },
        el(
          "div",
          { class: "item-head" },
          el("strong", { text: run.name }),
          badge(run.status === "completed" ? "completed" : "failed"),
        ),
        el("p", { text: run.result || "No output" }),
        el("p", {
          class: "muted small",
          text: fmtTime(run.finishedAt || run.startedAt),
        }),
      ),
    );
  }
}
$("workflowForm").onsubmit = async (event) => {
  event.preventDefault();
  const name = $("workflowName").value.trim();
  const lines = $("workflowLines")
    .value.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  try {
    const saved = await api.invoke("workflowsSave", {
      name,
      lines,
      overwrite: $("workflowOverwrite").checked,
    });
    const workflows = await api.invoke("workflowsList");
    state.data.workflows = workflows;
    renderWorkflows();
    logActivity("workflow", "Saved workflow: " + saved.name);
    toast("Saved workflow " + saved.name);
  } catch (error) {
    toast(fmtError(error), true);
  }
};
$("clearWorkflow").onclick = () => {
  $("workflowName").value = "";
  $("workflowLines").value = "";
  $("workflowOverwrite").checked = false;
};
$("clearWorkflowHistory").onclick = async () => {
  try {
    await api.invoke("workflowsHistoryClear");
    state.data.workflowHistory = [];
    renderWorkflowHistory();
    toast("Workflow history cleared.");
  } catch (error) {
    toast(fmtError(error), true);
  }
};

// Memory
async function refreshMemory() {
  const result = await api.invoke("memoryGet");
  state.data.memory = result.preferences;
  state.facts = result.facts;
  state.history = result.history;
  if (state.section === "memory") renderMemory();
  renderQuickStats();
}
function renderMemory() {
  const prefs = state.data.memory || {};
  $("memoryEnabled").checked = !!prefs.enabled;
  $("historyEnabled").checked = !!prefs.historyEnabled;
  const facts = $("factList");
  facts.replaceChildren();
  if (!state.facts.length)
    facts.append(
      empty("No saved facts. Facts are never created automatically."),
    );
  for (const fact of state.facts) {
    const item = el("div", { class: "item" });
    const actions = el("div", { class: "actions" });
    const text = el("p", { text: fact.text });
    actions.append(
      el("button", {
        type: "button",
        class: "small-btn",
        text: "Edit",
        onclick: () => {
          const input = el("input", { value: fact.text, maxlength: 500 });
          const view = el("p", { text: fact.text });
          text.replaceWith(input);
          actions.replaceChildren(
            el("button", {
              type: "button",
              class: "small-btn primary",
              text: "Save",
              onclick: async () => {
                try {
                  await api.invoke("memoryUpdateFact", fact.id, input.value);
                  await refreshMemory();
                } catch (error) {
                  toast(fmtError(error), true);
                }
              },
            }),
            el("button", {
              type: "button",
              class: "small-btn",
              text: "Cancel",
              onclick: () => input.replaceWith(view),
            }),
          );
          input.focus();
        },
      }),
      el("button", {
        type: "button",
        class: "small-btn danger",
        text: "Delete",
        onclick: async () => {
          try {
            await api.invoke("memoryDeleteFact", fact.id);
            await refreshMemory();
          } catch (error) {
            toast(fmtError(error), true);
          }
        },
      }),
    );
    item.append(
      text,
      el("p", {
        class: "muted small",
        text: "Updated " + fmtTime(fact.updatedAt),
      }),
      actions,
    );
    facts.append(item);
  }
  renderHistoryList();
}
function renderHistoryList() {
  const box = $("historyList");
  box.replaceChildren();
  if (!state.history.length) {
    box.append(
      empty(
        state.historyQuery
          ? "No matching saved messages."
          : "No saved conversation messages.",
      ),
    );
    return;
  }
  for (const entry of state.history) {
    box.append(
      el(
        "div",
        { class: "item" },
        el(
          "div",
          { class: "item-head" },
          el("strong", { text: entry.role === "user" ? "You" : "Assistant" }),
          el("span", { class: "muted small", text: fmtTime(entry.createdAt) }),
        ),
        el("p", { text: entry.content }),
        el(
          "div",
          { class: "actions" },
          el("button", {
            type: "button",
            class: "small-btn danger",
            text: "Delete",
            onclick: async () => {
              try {
                await api.invoke("memoryDeleteMessage", entry.id);
                await refreshMemory();
              } catch (error) {
                toast(fmtError(error), true);
              }
            },
          }),
        ),
      ),
    );
  }
}
$("memoryEnabled").onchange = async (event) => {
  try {
    state.data.memory = await api.invoke("memoryConfigure", {
      enabled: event.target.checked,
    });
    logActivity(
      "memory",
      "Memory facts " + (event.target.checked ? "enabled" : "disabled"),
    );
    renderMemory();
  } catch (error) {
    toast(fmtError(error), true);
  }
};
$("historyEnabled").onchange = async (event) => {
  try {
    state.data.memory = await api.invoke("memoryConfigure", {
      historyEnabled: event.target.checked,
    });
    if (!event.target.checked) state.history = [];
    logActivity(
      "memory",
      "Conversation history " + (event.target.checked ? "enabled" : "disabled"),
    );
    renderMemory();
  } catch (error) {
    toast(fmtError(error), true);
  }
};
$("factForm").onsubmit = async (event) => {
  event.preventDefault();
  try {
    await api.invoke("memoryAddFact", $("factInput").value);
    $("factInput").value = "";
    await refreshMemory();
  } catch (error) {
    toast(fmtError(error), true);
  }
};
let historySearchTimer = 0;
$("historySearch").oninput = (event) => {
  clearTimeout(historySearchTimer);
  historySearchTimer = setTimeout(async () => {
    state.historyQuery = event.target.value.trim();
    try {
      state.history = await api.invoke(
        "memorySearchHistory",
        state.historyQuery,
      );
      renderHistoryList();
    } catch (error) {
      toast(fmtError(error), true);
    }
  }, 180);
};
$("clearHistory").onclick = async () => {
  try {
    await api.invoke("memoryClearHistory");
    state.history = [];
    state.data.history = [];
    renderHistoryList();
    toast("Conversation history cleared.");
  } catch (error) {
    toast(fmtError(error), true);
  }
};

// Files
function renderFiles() {
  const roots = $("rootList");
  roots.replaceChildren();
  const list = state.data.files || [];
  if (!list.length)
    roots.append(
      empty("No folders allowed yet. Click “Allow folder…” to choose one."),
    );
  for (const root of list) {
    roots.append(
      el(
        "div",
        { class: "item" },
        el(
          "div",
          { class: "item-head" },
          el("strong", { text: root }),
          el("button", {
            type: "button",
            class: "small-btn danger",
            text: "Remove",
            onclick: async () => {
              try {
                state.data.files = await api.invoke("filesRemoveRoot", root);
                state.fileResults = [];
                renderFiles();
                toast("Folder access removed.");
              } catch (error) {
                toast(fmtError(error), true);
              }
            },
          }),
        ),
      ),
    );
  }
  const results = $("fileResults");
  results.replaceChildren();
  if (!state.fileResults.length) {
    results.append(
      empty(
        "Search only looks inside allowed folders and skips hidden/build folders.",
      ),
    );
  }
  for (const result of state.fileResults) {
    results.append(
      el(
        "div",
        {
          class: "item clickable",
          onclick: () => readFile(result.path),
        },
        el(
          "div",
          { class: "item-head" },
          el("strong", { text: result.name }),
          el("span", { class: "badge", text: result.match + " match" }),
        ),
        el("p", { text: result.relative }),
        result.snippet ? el("p", { text: "…" + result.snippet + "…" }) : null,
      ),
    );
  }
  const file = state.lastFile;
  $("summarizeFile").disabled = !file;
  if (file) {
    $("fileMeta").textContent =
      file.path +
      " · " +
      Math.round(file.size / 1024) +
      " KB" +
      (file.truncated ? " · truncated preview" : "");
    $("fileContent").textContent = file.content;
  } else {
    $("fileMeta").textContent = "Choose a result to read it.";
    $("fileContent").textContent = "";
  }
}
async function readFile(path) {
  try {
    state.lastFile = await api.invoke("filesRead", path);
    logActivity("file", "Read " + state.lastFile.name);
    renderFiles();
  } catch (error) {
    toast(fmtError(error), true);
  }
}
$("addRoot").onclick = async () => {
  try {
    state.data.files = await api.invoke("filesAddRoot");
    renderFiles();
  } catch (error) {
    toast(fmtError(error), true);
  }
};
$("fileSearchForm").onsubmit = async (event) => {
  event.preventDefault();
  try {
    state.fileResults = await api.invoke("filesSearch", $("fileSearch").value);
    renderFiles();
  } catch (error) {
    state.fileResults = [];
    renderFiles();
    toast(fmtError(error), true);
  }
};
$("summarizeFile").onclick = () => {
  const file = state.lastFile;
  if (!file) return;
  const content = file.content.slice(0, 8000);
  selectSection("assistant");
  askAssistant(
    "Summarize the following file content for me. Point out key facts, risks and action items.\n\nFile: " +
      file.name +
      "\n---\n" +
      content +
      "\n---",
    "Summarize file: " + file.name,
  );
};

// Providers
function capabilityChips(entry) {
  const caps = entry.capabilities || {};
  const chip = (label, value) =>
    el("span", {
      class:
        "chip " + (value === true ? "yes" : value === false ? "no" : "unknown"),
      text:
        label +
        ": " +
        (value === true
          ? "available"
          : value === false
            ? "not supported"
            : "not verified"),
    });
  const list = [
    chip("Vision", caps.vision),
    chip("Tools", caps.tools),
    chip("Streaming", caps.streaming),
  ];
  if (entry.voice)
    list.push(
      el("span", {
        class: "chip yes",
        text:
          "Voice: " +
          (entry.voice === "local-whisper"
            ? "local Whisper"
            : entry.voice === "realtime"
              ? "provider realtime"
              : entry.voice === "codex"
                ? "ChatGPT voice/local Whisper"
                : entry.voice),
      }),
    );
  if (caps.source === "heuristic")
    list.push(
      el("span", {
        class: "chip unknown",
        text: "Estimated from model ID until verified",
      }),
    );
  return list;
}
function renderProviders() {
  const list = $("providerList");
  list.replaceChildren();
  for (const entry of state.data.providers) {
    const cred = state.data.credentials?.[entry.requestProvider] || {};
    list.append(
      el(
        "button",
        {
          type: "button",
          class: entry.id === state.providerId ? "active" : "",
          onclick: () => {
            state.providerId = entry.id;
            state.models = [];
            state.providerResult = null;
            $("providerKey").value = "";
            $("modelState").textContent = "";
            renderProviders();
          },
        },
        el(
          "span",
          {},
          el("strong", { text: entry.label }),
          el("br"),
          el("small", { text: entry.kind }),
        ),
        el("span", {
          class:
            "badge " +
            (cred.saved || cred.env || entry.kind === "local" ? "ok" : ""),
          text: cred.env
            ? "env"
            : cred.saved
              ? "key saved"
              : entry.kind === "local"
                ? "local"
                : "no key",
        }),
      ),
    );
  }
  const entry =
    state.data.providers.find((p) => p.id === state.providerId) ||
    state.data.providers[0];
  if (!entry) return;
  const cred = state.data.credentials?.[entry.requestProvider] || {};
  $("providerFormTitle").textContent = entry.label;
  $("providerDesc").textContent = entry.description;
  const chips = $("capabilityChips");
  chips.replaceChildren(...capabilityChips(entry));
  $("keyRow").hidden = !entry.keyEnv;
  $("providerHelp").hidden = !entry.keyHelpUrl;
  $("providerKey").placeholder = entry.keyPrefix
    ? entry.keyPrefix + "…"
    : "Paste API key";
  $("keyState").textContent = cred.env
    ? "Using environment variable " + entry.keyEnv + "."
    : cred.saved
      ? "A key is saved securely (" + state.data.credentialBackend + ")."
      : "No key saved for " + entry.label + ".";
  $("providerRemove").hidden = !cred.saved || !!cred.env;
  $("customUrlRow").hidden = entry.id !== "custom";
  $("customBaseUrl").value = state.data.customBaseUrl || "";
  const currentModel = state.data.models?.[entry.requestProvider] || "";
  $("providerModel").value = currentModel;
  $("providerModel").placeholder =
    entry.id === "nvidia" ? "meta/llama-3.3-70b-instruct" : "Enter a model ID";
  const datalist = $("providerModelsList");
  datalist.replaceChildren(
    ...state.models.map((m) => el("option", { value: m.id })),
  );
  $("loadModels").textContent = state.models.length
    ? "Reload models (" + state.models.length + ")"
    : "Load models";
  const result = $("providerResult");
  if (state.providerResult) {
    result.textContent = state.providerResult.text;
    result.className = "result " + (state.providerResult.ok ? "ok" : "error");
  } else {
    result.textContent = "";
    result.className = "result";
  }
}
function currentProvider() {
  return (
    state.data.providers.find((p) => p.id === state.providerId) ||
    state.data.providers[0]
  );
}
$("providerHelp").onclick = () =>
  api
    .invoke("providerHelp", state.providerId)
    .catch((error) => toast(fmtError(error), true));
$("providerRemove").onclick = async () => {
  const entry = currentProvider();
  try {
    state.data = await api.invoke("providerSave", {
      provider: entry.id,
      model: state.data.models?.[entry.requestProvider] || "placeholder",
      key: "",
      remove: true,
      baseUrl: $("customBaseUrl").value.trim(),
    });
    renderCounts();
    renderProviders();
    toast("Removed saved key.");
  } catch (error) {
    toast(fmtError(error), true);
  }
};
$("loadModels").onclick = async () => {
  const entry = currentProvider();
  $("modelState").textContent = "Loading models…";
  try {
    state.models = await api.invoke("providerModels", {
      provider: entry.id,
      key: $("providerKey").value.trim(),
      baseUrl: $("customBaseUrl").value.trim(),
    });
    if (!state.models.length)
      throw Error(
        "No models were returned. You can still enter a model ID manually.",
      );
    if (
      !$("providerModel").value.trim() ||
      !state.models.some((m) => m.id === $("providerModel").value.trim())
    )
      $("providerModel").value = state.models[0].id;
    const chosen = $("providerModel").value.trim();
    $("modelState").textContent =
      state.models.length + " model(s) loaded. Choose one or type a model ID.";
    logActivity(
      "provider",
      "Loaded " + state.models.length + " models for " + entry.label,
    );
    renderProviders();
    $("providerModel").value = chosen;
  } catch (error) {
    $("modelState").textContent = fmtError(error);
  }
};
$("saveProvider").onclick = async () => {
  const entry = currentProvider();
  try {
    state.data = await api.invoke("providerSave", {
      provider: entry.id,
      model: $("providerModel").value.trim(),
      key: $("providerKey").value.trim(),
      remove: false,
      baseUrl: $("customBaseUrl").value.trim(),
    });
    state.providerId = entry.id;
    state.providerResult = {
      ok: true,
      text: "Saved. New requests use this provider and model.",
    };
    $("providerKey").value = "";
    logActivity(
      "provider",
      "Saved " +
        entry.label +
        " · " +
        state.data.models?.[entry.requestProvider],
    );
    toast("Saved provider.");
    renderCounts();
    renderProviders();
  } catch (error) {
    state.providerResult = { ok: false, text: fmtError(error) };
    toast(fmtError(error), true);
    renderProviders();
  }
};
$("testProvider").onclick = async () => {
  const entry = currentProvider();
  const result = $("providerResult");
  result.textContent = "Testing connection…";
  result.className = "result";
  $("testProvider").disabled = true;
  try {
    const outcome = await api.invoke("providerTest", {
      provider: entry.id,
      key: $("providerKey").value.trim(),
      model: $("providerModel").value.trim(),
      baseUrl: $("customBaseUrl").value.trim(),
    });
    state.providerResult = {
      ok: true,
      text:
        "Connection succeeded in " +
        outcome.latencyMs +
        " ms for " +
        outcome.model +
        ".",
    };
    logActivity(
      "provider",
      "Connection test passed for " +
        entry.label +
        " (" +
        outcome.latencyMs +
        " ms)",
    );
  } catch (error) {
    state.providerResult = { ok: false, text: fmtError(error) };
    logActivity(
      "provider",
      "Connection test failed for " + entry.label + ": " + fmtError(error),
    );
  } finally {
    $("testProvider").disabled = false;
    renderProviders();
  }
};

// Activity
function renderActivity() {
  const box = $("activityList");
  box.replaceChildren();
  if (!state.activity.length) {
    box.append(
      empty("No activity yet. Events from this Studio session appear here."),
    );
    return;
  }
  for (const item of state.activity) {
    box.append(
      el(
        "div",
        { class: "activity-row" },
        el("time", { text: fmtClock(item.at) }),
        el("span", { class: "badge", text: item.type }),
        el("span", { text: item.text }),
      ),
    );
  }
}
$("clearActivity").onclick = () => {
  state.activity = [];
  saveActivity();
  renderActivity();
};

// Settings
function renderSettings() {
  const data = state.data;
  $("theme").value = data.theme || "system";
  $("minimizeToTray").checked = data.minimizeToTray !== false;
  $("startAtLogin").checked = !!data.startAtLogin;
  $("startAtLogin").disabled =
    !data.startAtLoginAvailable || !!data.startAtLoginError;
  $("startHint").textContent =
    data.startAtLoginError ||
    (data.startAtLoginAvailable
      ? "Launch quietly in the tray after sign-in."
      : "Start at login is unavailable on this system.");
  $("automaticUpdates").checked = !!data.automaticUpdates;
  $("toggleShortcut").value = data.toggleShortcut || "";
  $("shortcutHint").textContent = data.shortcutAccelerator
    ? "Active shortcut: " + data.shortcut
    : "No shortcut registered — " + (data.shortcut || "tray only");
  $("reviewMode").value = data.reviewMode || "all";
  $("slow").checked = !!data.slow;
  $("pointerMode").value = data.pointerMode || "standard";
  $("preferences").value = data.preferences || "";
  const facts = $("aboutFacts");
  facts.replaceChildren(
    el("dt", { text: "Version" }),
    el("dd", { text: data.appName + " " + data.version }),
    el("dt", { text: "Credential store" }),
    el("dd", { text: data.credentialBackend }),
    el("dt", { text: "Data folder" }),
    el("dd", { text: data.app.dataDir }),
    el("dt", { text: "Platform" }),
    el("dd", { text: data.platform }),
  );
}
async function patchSettings(patch, message) {
  const result = await api.invoke("settingsUpdate", patch);
  Object.assign(state.data, result);
  if (message) toast(message);
  return result;
}
$("theme").onchange = async (event) => {
  try {
    await patchSettings({ theme: event.target.value });
    applyTheme(event.target.value);
  } catch (error) {
    toast(fmtError(error), true);
  }
};
$("minimizeToTray").onchange = async (event) => {
  try {
    await patchSettings({ minimizeToTray: event.target.checked });
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(fmtError(error), true);
  }
};
$("startAtLogin").onchange = async (event) => {
  try {
    const enabled = await api.invoke("startAtLogin", event.target.checked);
    event.target.checked = enabled;
    state.data.startAtLogin = enabled;
    toast(enabled ? "Starts with Windows." : "No longer starts with Windows.");
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(fmtError(error), true);
  }
};
$("automaticUpdates").onchange = async (event) => {
  try {
    await api.invoke("automaticUpdates", event.target.checked);
    state.data.automaticUpdates = event.target.checked;
  } catch (error) {
    event.target.checked = !event.target.checked;
    toast(fmtError(error), true);
  }
};
$("saveShortcut").onclick = async () => {
  try {
    const result = await patchSettings({
      toggleShortcut: $("toggleShortcut").value.trim(),
    });
    Object.assign(state.data, result);
    renderSettings();
    toast(
      result.shortcutAccelerator
        ? "Active shortcut: " + result.shortcut
        : "Shortcut was unavailable; using tray only.",
    );
  } catch (error) {
    toast(fmtError(error), true);
  }
};
$("reviewMode").onchange = (event) =>
  patchSettings({ reviewMode: event.target.value }).catch((error) =>
    toast(fmtError(error), true),
  );
$("slow").onchange = (event) =>
  patchSettings({ slow: event.target.checked }).catch((error) =>
    toast(fmtError(error), true),
  );
$("pointerMode").onchange = (event) =>
  patchSettings({ pointerMode: event.target.value })
    .then(() => toast("Pointer tolerance saved."))
    .catch((error) => toast(fmtError(error), true));
$("savePreferences").onclick = () =>
  patchSettings(
    { preferences: $("preferences").value },
    "Preferences saved.",
  ).catch((error) => toast(fmtError(error), true));
$("openQuickSetup").onclick = () =>
  api.invoke("studioShowBar").catch((error) => toast(fmtError(error), true));
$("checkUpdates").onclick = () =>
  api
    .invoke("checkUpdates")
    .then(() => toast("Update check finished."))
    .catch((error) => toast(fmtError(error), true));

// Events from the main process
api.on("ui", (name, data) => {
  if (name === "busy") {
    setBusy(!!data);
  } else if (name === "status") {
    const text = typeof data === "string" ? data : "";
    if (state.busy && text) {
      state.streaming = text;
      $("streamLine").textContent = text;
      $("streamLine").hidden = false;
      $("assistantState").hidden = false;
      $("assistantState").textContent = "Thinking…";
    } else if (!state.busy && text) {
      $("assistantState").hidden = false;
      $("assistantState").textContent = text.slice(0, 80);
    }
  } else if (name === "partial") {
    if (typeof data === "string") {
      state.streaming = data;
      $("streamLine").textContent = data;
      $("streamLine").hidden = false;
    }
  } else if (name === "reset" || name === "cancel") {
    setBusy(false);
    $("assistantState").hidden = true;
    $("approvalBanner").hidden = true;
  } else if (name === "review") {
    $("approvalBanner").hidden = !data;
  } else if (name === "model") {
    state.data.models[state.data.provider] = data;
    if (state.section === "assistant") renderAssistant();
  }
});
api.on("assistant:answer", (message) => {
  if (message?.content) {
    addMessage("assistant", message.content, {
      provider: state.data?.provider,
    });
    // Conversation text belongs only in opt-in conversation history.
  }
  setBusy(false);
  $("assistantState").hidden = false;
  $("assistantState").textContent = "Done";
});
api.on("assistant:usage", (usage) => {
  const parts = [];
  if (usage.prompt_tokens != null) parts.push("in " + usage.prompt_tokens);
  if (usage.completion_tokens != null)
    parts.push("out " + usage.completion_tokens);
  if (usage.total_tokens != null) parts.push("total " + usage.total_tokens);
  $("usage").textContent = parts.length ? "Tokens: " + parts.join(" · ") : "";
});
api.on("studio:task", (task) => {
  if (state.data) upsertTask(task);
});
api.on("studio:section", (section) => {
  if (state.data) selectSection(section);
  else state.pendingSection = section;
});

for (const button of document.querySelectorAll("#nav button"))
  button.addEventListener("click", () => selectSection(button.dataset.section));

refreshState()
  .then(() => {
    if (state.pendingSection) {
      selectSection(state.pendingSection);
      state.pendingSection = "";
    }
    return refreshMemory();
  })
  .catch((error) => {
    toast(fmtError(error), true);
    $("chatLog").append(
      empty("Could not load Studio state: " + fmtError(error)),
    );
  });
