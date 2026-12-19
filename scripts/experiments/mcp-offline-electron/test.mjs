import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { _electron } from "playwright";

const [executablePath, artifacts] = process.argv.slice(2);
await mkdir(artifacts, { recursive: true });
const evidence = [];
async function poll(fn, description, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out: " + description);
}
for (const mode of ["stock", "local"]) {
  const electron = await _electron.launch({
    executablePath,
    args: ["--no-sandbox", "--disable-gpu", "--user-data-dir=" + join(artifacts, mode + "-profile"), ...(mode === "stock" ? ["--probe-stock"] : [])],
    chromiumSandbox: false,
  });
  let page;
  const logs = [];
  try {
    page = await electron.firstWindow();
    page.on("console", (message) => logs.push(message.type() + ": " + message.text()));
    page.on("pageerror", (error) => logs.push("pageerror: " + error.message));
    await page.locator("h1").waitFor();
    assert.equal(await page.evaluate(() => window.probe.status().then((s) => s.packaged)), true);
    assert.equal(new URL(page.url()).protocol, "file:");
    if (mode === "stock") {
      // The unmodified remote-shim path must not silently work under the offline CSP.
      await poll(() => page.evaluate(() => window.diagnostics.violations.some((v) => v.startsWith("frame-src "))), "stock shim CSP denial");
      assert.equal(await page.evaluate(() => window.probe.status().then((s) => s.issued)), 0);
      evidence.push({ mode, outcome: "stock shim denied by CSP" });
    } else {
      const frame = page.frameLocator("[data-mcp-app-resource] iframe");
      await poll(() => frame.locator("#ready").textContent({ timeout: 1000 }).then((t) => t === "initialized").catch(() => false), "MCP initialization");
      await poll(() => frame.locator("#input").textContent().then((t) => t === "sales"), "tool input");
      await poll(() => frame.locator("#output").textContent().then((t) => t === "Initial result"), "tool result");
      assert.equal(await frame.locator("#isolation").textContent(), "null|true|undefined|undefined|undefined");
      await poll(() => frame.locator("#network").textContent().then((t) => t === "blocked"), "guest network blocked");
      assert.equal(await page.locator("[data-mcp-app-resource] iframe").getAttribute("sandbox"), "allow-scripts");
      await poll(() => page.locator("[data-mcp-app-resource]").evaluate((el) => el.getBoundingClientRect().height >= 380), "widget resize");
      await frame.locator("#refresh").click();
      await poll(() => frame.locator("#result").textContent().then((t) => t === "Refresh complete"), "authorized tool");
      await frame.locator("#deny").click();
      await poll(() => frame.locator("#denied").textContent().then((t) => t.includes("not allowed")), "denied tool");
      assert.equal(await page.evaluate(() => window.probe.status().then((s) => s.executed)), 1);
      await page.evaluate(() => window.forge());
      await poll(() => page.evaluate(() => window.diagnostics.forged), "foreign opaque frame sent forged request");
      assert.equal(await page.evaluate(() => window.probe.status().then((s) => s.executed)), 1);
      await page.screenshot({path:join(artifacts,"local-interaction.png")});

      // Try a same-scheme navigation, which the parent CSP alone allows.
      // Keep another document active to ensure the tool guard is lease-specific.
      const firstUrl = await page.locator("[data-mcp-app-resource] iframe").getAttribute("src");
      const foreignUrl = await page.locator("#foreign").getAttribute("src");
      const beforeNavigation = await page.evaluate(() => window.probe.status());
      assert.equal(beforeNavigation.active, 2);
      await page.evaluate((url) => {
        document.querySelector("[data-mcp-app-resource] iframe").contentWindow.postMessage({
          probe: "navigation-target", url,
        }, "*");
      }, foreignUrl);
      await frame.getByRole("button", { name: "Navigate to other document" }).click();
      await poll(() => page.evaluate(() => window.probe.status().then((s) => s.navigations === 1 && s.active === 1)), "navigation denied and original lease revoked");
      assert.equal(await frame.locator("#ready").textContent(), "initialized");
      assert.equal(await page.evaluate(() => window.probe.status().then((s) => s.served)), beforeNavigation.served);
      await frame.locator("#refresh").click();
      await poll(() => frame.locator("#result").textContent().then((t) => t.includes("Tool not authorized")), "revoked guest tool denied while another document is active");
      assert.equal(await page.evaluate(() => window.probe.status().then((s) => s.executed)), 1);

      // Replace the revoked MCP app with a freshly authorized resource.
      await page.locator("#replace").click();
      const replaced = page.frameLocator('[data-mcp-app-resource="ui://fixture/dashboard-2"] iframe');
      await poll(() => replaced.locator("#ready").textContent({ timeout: 1000 }).then((t) => t === "initialized").catch(() => false), "replacement initializes");
      assert.notEqual(await page.locator('[data-mcp-app-resource="ui://fixture/dashboard-2"] iframe').getAttribute("src"), firstUrl);
      assert.equal(await page.locator('[data-mcp-app-resource="ui://fixture/dashboard-1"] iframe').count(), 0);
      await poll(() => page.evaluate(() => window.probe.status().then((s) => s.active === 2)), "replacement and foreign leases only");
      await replaced.locator("#refresh").click();
      await poll(() => replaced.locator("#result").textContent().then((t) => t === "Refresh complete"), "replacement tool permitted");
      assert.equal(await page.evaluate(() => window.probe.status().then((s) => s.executed)), 2);
      await page.screenshot({path:join(artifacts,"local-replacement.png")});
      await page.evaluate(() => window.removeForeign());
      await page.locator("#withdraw").click();
      await page.locator("#fallback").waitFor();
      await poll(() => page.evaluate(() => window.probe.status().then((s) => s.active === 0)), "document leases released");
      assert.equal(await page.locator("[data-mcp-app-resource] iframe").count(), 0);
      const status = await page.evaluate(() => window.probe.status());
      assert.equal(status.externalRequests, 0);
      assert.equal(status.navigations, 1);
      assert.equal(status.denied, 1);
      assert.equal(status.executed, 2);
      evidence.push({ mode, outcome: "LOCAL_MCP_APP_ELECTRON_OK", status });
    }
  } finally {
    if (page) {
      await page.screenshot({path:join(artifacts,mode+"-final.png")}).catch(() => {});
      await writeFile(join(artifacts,mode+"-diagnostics.json"), JSON.stringify({
        logs, diagnostics: await page.evaluate(() => window.diagnostics).catch(() => null),
        status: await page.evaluate(() => window.probe.status()).catch(() => null),
      }, null, 2));
    }
    await electron.close();
    await writeFile(join(artifacts,"results.json"), JSON.stringify(evidence,null,2));
  }
}
console.log("MCP_OFFLINE_ELECTRON_OK", JSON.stringify(evidence));
