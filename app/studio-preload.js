const { contextBridge, ipcRenderer: ipc } = require("electron");

const invokeChannels = new Set([
  "studioOpen",
  "studioState",
  "studioPreview",
  "studioStop",
  "studioShowBar",
  "assistantAsk",
  "providerSave",
  "providerModels",
  "providerTest",
  "providerHelp",
  "memoryGet",
  "memoryConfigure",
  "memoryAddFact",
  "memoryUpdateFact",
  "memoryDeleteFact",
  "memoryClearFacts",
  "memorySearchHistory",
  "memoryDeleteMessage",
  "memoryClearHistory",
  "filesRoots",
  "filesAddRoot",
  "filesRemoveRoot",
  "filesSearch",
  "filesRead",
  "tasksList",
  "tasksCreate",
  "tasksRun",
  "tasksResume",
  "tasksCancel",
  "tasksDelete",
  "workflowsList",
  "workflowsSave",
  "workflowsDelete",
  "workflowsRun",
  "workflowsHistory",
  "workflowsHistoryClear",
  "settingsUpdate",
  "startAtLogin",
  "automaticUpdates",
  "checkUpdates",
  "pointerMode",
  "getKey",
  "gatewayModels",
  "localModels",
]);
const onChannels = new Set([
  "ui",
  "assistant:answer",
  "assistant:usage",
  "studio:task",
  "studio:section",
]);

contextBridge.exposeInMainWorld("studio", {
  invoke: (name, ...args) => {
    if (!invokeChannels.has(name)) throw Error("Unknown Studio action.");
    return ipc.invoke(name, ...args);
  },
  on: (name, fn) => {
    if (!onChannels.has(name) || typeof fn !== "function")
      throw Error("Unknown Studio event.");
    const listener = (_, ...args) => fn(...args);
    ipc.on(name, listener);
    return () => ipc.removeListener(name, listener);
  },
});
