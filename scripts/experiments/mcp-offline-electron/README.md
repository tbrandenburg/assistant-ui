# Offline MCP Apps / Electron experiment

Research for assistant-ui#11496, not an upstream PR or a release. This branch tests a single optional trusted-document factory on SandboxHost; McpAppView, the MCP bridge and CSP preparation stay upstream-owned. The fixture imports the built public React package entry point.

The stock shim and candidate run in separately launched, ASAR-packaged Electron apps with identical file:// host CSP, no HTTP(S) requests allowed, context isolation, no Node integration, permission denial, and a scripts-only opaque-origin guest. The custom protocol provides a separately enforced response CSP. The main process owns the short-lived document leases and validates IPC sender, the exact active application document lease, and fixture tool authorization. The allowed tool is synthetic, not a Pi/provider call.

Assertions: stock shim blocked by CSP; local initialization, input/result, resize, permitted and denied tools, opaque origin/no parent or Node/IPC access, blocked network, rejection of a second opaque frame, denial of same-scheme guest navigation before it commits, lease-specific rejection of calls after navigation revocation even while another document remains active, replacement with a new authorized resource, and revocation when authorization is withdrawn. Focused SandboxHost tests also exercise late factory completion after replacement and unmount, and rejected document URLs. Screenshots, diagnostics, and dependency resolution are uploaded by CI. Linux Xvfb uses Chromium's no-sandbox CI launch flag; BrowserWindow still has sandbox:true. This is not a full security audit: other navigation races and navigation types, other OSes and real servers remain outside the experiment.

Run after the workspace React package is built: `bash scripts/experiments/mcp-offline-electron/run.sh`.

No changeset or API snapshot yet (research branch only).
