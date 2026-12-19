const { contextBridge, ipcRenderer } = require("electron");
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("probe", {
    open: (html, scope) => ipcRenderer.invoke("probe:open", html, scope),
    close: (url) => ipcRenderer.invoke("probe:close", url),
    call: (params) => ipcRenderer.invoke("probe:call", params),
    status: () => ipcRenderer.invoke("probe:status"),
  });
}
