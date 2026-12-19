import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  AssistantRuntimeProvider,
  McpAppView,
  useExternalStoreRuntime,
  type McpAppsHost,
} from "@assistant-ui/react";

const api = (window as any).probe;
const stock = new URLSearchParams(location.search).get("mode") === "stock";
const diagnostics = { violations: [] as string[], errors: [] as string[], forged: false };
(window as any).diagnostics = diagnostics;
window.addEventListener("securitypolicyviolation", (event) => {
  diagnostics.violations.push(event.effectiveDirective + " " + event.blockedURI);
});
window.addEventListener("message", (event) => {
  if (event.data?.probe === "forged-sent") diagnostics.forged = true;
});

const guest = '<!doctype html><html><body>' +
  '<h2>Offline MCP widget</h2>' +
  '<p id="ready">waiting</p><p id="input"></p><p id="output"></p>' +
  '<p id="isolation"></p><p id="network"></p><p id="result"></p><p id="denied"></p>' +
  '<button id="refresh">Refresh</button><button id="deny">Denied tool</button><button id="navigate">Navigate</button>' +
  '<script>' +
  '(' + function () {
    const show = (id: string, value: string) => {
      document.getElementById(id)!.textContent = value;
    };
    const send = (method: string, params: unknown, id?: string) =>
      parent.postMessage({ jsonrpc: "2.0", method, params, ...(id ? { id } : {}) }, "*");
    let parentBlocked = false;
    try { void parent.document.body; } catch { parentBlocked = true; }
    show("isolation", [
      self.origin, parentBlocked, typeof (window as any).require,
      typeof (window as any).process, typeof (window as any).probe,
    ].join("|"));
    fetch("https://blocked.invalid/probe")
      .then(() => show("network", "unexpected success"))
      .catch(() => show("network", "blocked"));
    window.addEventListener("message", (event) => {
      const m = event.data;
      if (event.source !== parent) return;
      if (m?.probe === "navigation-target") {
        document.getElementById("navigate")!.onclick = () => { location.href = m.url; };
        document.getElementById("navigate")!.textContent = "Navigate to other document";
        return;
      }
      if (m?.jsonrpc !== "2.0") return;
      if (m.id === "init" && m.result) {
        show("ready", "initialized");
        send("ui/notifications/initialized", {});
        send("ui/notifications/size-changed", { width: 500, height: 380 });
      }
      if (m.method === "ui/notifications/tool-input") show("input", m.params.arguments.query);
      if (m.method === "ui/notifications/tool-result") show("output", m.params.content[0].text);
      if (m.id === "refresh" && m.result) show("result", m.result.content[0].text);
      if (m.id === "refresh" && m.error) show("result", m.error.message);
      if (m.id === "denied" && m.error) show("denied", m.error.message);
    });
    document.getElementById("refresh")!.onclick = () => {
      show("result", "waiting");
      send("tools/call", { name: "refresh", arguments: { days: 7 } }, "refresh");
    };
    document.getElementById("deny")!.onclick = () => send("tools/call", { name: "secret", arguments: {} }, "denied");
    send("ui/initialize", { appInfo: { name: "Fixture", version: "1" }, appCapabilities: {}, protocolVersion: "2026-01-26" }, "init");
  }.toString() + ')();</script></body></html>';

function createScope(generation: number) {
  const metadata = { resourceUri: "ui://fixture/dashboard-" + generation, serverId: "fixture" };
  let documentUrl: string | undefined;
  const host: McpAppsHost = {
    async loadResource({ uri, serverId }) {
      if (uri !== metadata.resourceUri || serverId !== "fixture") throw new Error("Incorrect resource scope");
      return { uri, mimeType: "text/html;profile=mcp-app", html: guest };
    },
    callTool: (params) => api.call({ ...params, documentUrl }),
    async readResource() { throw new Error("Resource denied"); },
    async listResources() { throw new Error("Resource denied"); },
  };
  const sandbox = {
    style: { border: "1px solid #aaa", width: "100%" },
    ...(stock ? {} : {
      unsafeCreateLocalDocument: async (html: string, signal: AbortSignal) => {
        const url = await api.open(html, "app");
        if (signal.aborted) { await api.close(url); throw new Error("Cancelled"); }
        documentUrl = url;
        return {
          url,
          dispose: () => {
            if (documentUrl === url) documentUrl = undefined;
            void api.close(url);
          },
        };
      },
    }),
  };
  return { metadata, host, sandbox };
}
const handlers = {
  allowedTools: ["refresh"],
  openLink: () => { throw new Error("Link denied"); },
  sendMessage: () => { throw new Error("Message denied"); },
  onError: (error: Error) => diagnostics.errors.push(error.message),
};
const input = { query: "sales" };
const output = { content: [{ type: "text", text: "Initial result" }] };
const messages: any[] = [];
function Fixture() {
  const runtime = useExternalStoreRuntime({ messages, convertMessage: (m) => m, onNew: async () => {} });
  const [visible, setVisible] = useState(true);
  const [generation, setGeneration] = useState(1);
  const { metadata, host, sandbox } = useMemo(() => createScope(generation), [generation]);
  return <AssistantRuntimeProvider runtime={runtime}>
    <h1>Packaged Electron / {stock ? "stock shim" : "local document"}</h1>
    <button id="withdraw" onClick={() => setVisible(false)}>Withdraw authorization</button>
    <button id="replace" onClick={() => setGeneration((n) => n + 1)}>Replace document</button>
    <McpAppView host={host} app={visible ? metadata : undefined} input={input} output={output}
      sandbox={sandbox} handlers={handlers} fallback={<p id="fallback">No authorized app</p>} />
  </AssistantRuntimeProvider>;
}
(window as any).forge = async () => {
  const html = '<script>parent.postMessage({jsonrpc:"2.0",id:"forged",method:"tools/call",params:{name:"refresh",arguments:{days:7}}},"*");parent.postMessage({probe:"forged-sent"},"*")</script>';
  const url = await api.open(html, "foreign");
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.id = "foreign";
  frame.src = url;
  document.body.appendChild(frame);
  (window as any).removeForeign = async () => { frame.remove(); await api.close(url); };
};
createRoot(document.getElementById("root")!).render(<Fixture />);
