const { app, BrowserWindow, ipcMain, protocol, session } = require("electron");
const { randomUUID } = require("node:crypto");
const path = require("node:path");

const scheme = "aui-probe";
protocol.registerSchemesAsPrivileged([
  { scheme, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
const documents = new Map();
const counters = { issued: 0, served: 0, executed: 0, denied: 0, externalRequests: 0, navigations: 0 };
const guestCsp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts";
let win;
function authorize(event) {
  if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame)
    throw new Error("Untrusted IPC sender");
}
function revoke(url) {
  documents.delete(url);
}
app.whenReady().then(async () => {
  const localSession = session.defaultSession;
  localSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  localSession.setPermissionCheckHandler(() => false);
  localSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_details, callback) => {
    counters.externalRequests++;
    callback({ cancel: true });
  });
  protocol.handle(scheme, (request) => {
    const document = documents.get(request.url);
    if (document === undefined) return new Response("Not found", { status: 404 });
    counters.served++;
    return new Response(document.html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": guestCsp,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  ipcMain.handle("probe:open", (event, html, scope) => {
    authorize(event);
    if (typeof html !== "string" || html.length > 100000 || documents.size >= 4 ||
        (scope !== "app" && scope !== "foreign"))
      throw new Error("Invalid document");
    const url = scheme + "://" + randomUUID() + "/";
    documents.set(url, { html, scope });
    counters.issued++;
    return url;
  });
  ipcMain.handle("probe:close", (event, url) => { authorize(event); revoke(url); });
  ipcMain.handle("probe:call", (event, params) => {
    authorize(event);
    if (
      documents.get(params.documentUrl)?.scope !== "app" || params.serverId !== "fixture" ||
      params.name !== "refresh" || params.arguments?.days !== 7
    ) {
      counters.denied++;
      throw new Error("Tool not authorized");
    }
    counters.executed++;
    return { content: [{ type: "text", text: "Refresh complete" }] };
  });
  ipcMain.handle("probe:status", (event) => {
    authorize(event);
    return { ...counters, active: documents.size, packaged: app.isPackaged };
  });
  win = new BrowserWindow({
    width: 900, height: 700,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-frame-navigate", (details) => {
    const previous = details.frame?.url;
    const initiator = details.initiator?.url;
    if (previous?.startsWith(scheme + ":") || initiator?.startsWith(scheme + ":")) {
      details.preventDefault();
      counters.navigations++;
      if (previous) revoke(previous);
      if (initiator) revoke(initiator);
    }
  });
  win.webContents.on("destroyed", () => documents.clear());
  await win.loadFile(path.join(__dirname, "index.html"), {
    query: { mode: process.argv.includes("--probe-stock") ? "stock" : "local" },
  });
});
app.on("window-all-closed", () => app.quit());
