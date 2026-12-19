#!/usr/bin/env bash
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
fixture="$root/scripts/experiments/mcp-offline-electron"
artifacts="$root/electron-probe-artifacts"
work="$(mktemp -d)"
trap 'rm -rf "$work" "$root/packages/react/.offline-probe"' EXIT
tools="$work/tools"
app="$work/app"
mkdir -p "$tools" "$app" "$artifacts" "$root/packages/react/.offline-probe"
cd "$tools"
npm init -y >/dev/null
npm install --save-exact --no-audit --no-fund electron@45.7.0 electron-builder@26.18.0 playwright@1.66.0 esbuild@0.27.3
cp package-lock.json "$artifacts/probe-package-lock.json"
cp "$fixture/test.mjs" "$tools/test.mjs"
cp "$fixture/renderer.tsx" "$root/packages/react/.offline-probe/renderer.tsx"
cd "$root"
"$tools/node_modules/.bin/esbuild" packages/react/.offline-probe/renderer.tsx \
  --bundle --platform=browser --format=iife --jsx=automatic \
  --define:process.env.NODE_ENV='"production"' --outfile="$app/renderer.js"
cp "$fixture/"{index.html,main.cjs,preload.cjs} "$app/"
node - "$app" "$tools" <<'NODE'
const fs = require("node:fs");
const [app, tools] = process.argv.slice(2);
fs.writeFileSync(app + "/package.json", JSON.stringify({
  name: "mcp-offline-probe", version: "0.0.0", main: "main.cjs",
  description: "Offline MCP Apps experimental fixture",
  author: "assistant-ui experiment",
  build: {
    appId: "dev.aui.offlineprobe", productName: "mcp-offline-probe",
    electronVersion: "45.7.0", electronDist: tools + "/node_modules/electron/dist",
    linux: { target: "dir", executableName: "mcp-offline-probe" },
    directories: { output: "out" }, asar: true, npmRebuild: false,
    files: ["index.html", "renderer.js", "main.cjs", "preload.cjs", "package.json"],
  },
}, null, 2));
NODE
cd "$app"
"$tools/node_modules/.bin/electron-builder" --linux --dir
xvfb-run -a node "$tools/test.mjs" "$app/out/linux-unpacked/mcp-offline-probe" "$artifacts"
