import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const { page, errors, close } = await fixture({
  builtRenderer: true,
  firstRun: true,
  viewport: { width: 900, height: 700 },
  textStatus: {
    models: [
      { id: "qwen3-8b", name: "Qwen3 8B", format: "gguf", supportsReasoning: true, supportsVision: false, installed: true },
    ],
    ggufAvailable: true,
    defaultModelId: "qwen3-8b",
    job: { id: null, status: "idle" },
  },
  legacyTextWorkspace: {
    activeId: "text-thread-redteam",
    threads: [
      {
        id: "text-thread-redteam",
        title: "Red Team Verification",
        modelId: "qwen3-8b",
        messages: [
          { id: "u1", role: "user", content: "Show links and HTML", createdAt: 100 },
          {
            id: "a1",
            role: "assistant",
            status: "complete",
            content: "Here is a snippet:\n```html\n<button id=\"inc\" onclick=\"bump()\">Count: 0</button><script>window.n=0;function bump(){window.n++;document.getElementById('inc').textContent='Count: '+window.n;}</script>\n```",
            webSources: [
              { title: "Good Source", url: "https://example.com/docs", snippet: "Safe link" },
              { title: "Evil XSS", url: "javascript:alert(1)", snippet: "Must be stripped" },
            ],
            createdAt: 101,
          },
        ],
      },
    ],
  },
});

const modelPolls = [];
await page.route("**/api/models", async (route) => {
  modelPolls.push(Date.now());
  await route.fulfill({ json: { models: [], customImageDownload: { status: "idle" } } });
});
await page.route("**/api/developer/server", async (route) => {
  await route.fulfill({
    json: {
      running: false,
      host: "127.0.0.1",
      port: 1234,
      baseUrl: null,
      openaiBaseUrl: null,
      anthropicBaseUrl: null,
      cors: true,
      requireAuth: false,
      requestCount: 0,
      recentRequests: [],
      idleTtlSeconds: 600,
    },
  });
});
await page.route("**/api/hardware*", async (route) => {
  await route.fulfill({
    json: {
      platform: "win32",
      cpu: { name: "Test CPU", logicalCores: 8 },
      memory: { totalBytes: 32e9, availableBytes: 18e9 },
      primaryGpu: { name: "Test GPU", deviceType: "GPU", totalMemoryBytes: 16e9, integrated: false },
      npu: { available: false },
    },
  });
});
await page.route("**/api/mcp/servers", async (route) => {
  await route.fulfill({ json: { servers: [] } });
});
await page.route("**/api/mcp/recipes", async (route) => {
  await route.fulfill({ json: { recipes: [] } });
});
await page.route("**/api/storage/status", async (route) => {
  await route.fulfill({
    json: {
      disk: { freeBytes: 100e9, totalBytes: 500e9 },
      cache: { bytes: 10e6, files: 2 },
      models: { bytes: 2e9, files: 1 },
      outputs: { bytes: 5e6, files: 1 },
    },
  });
});

try {
  // 1. Web sources must block javascript: URLs while keeping https:// links.
  await expect(page.locator(".text-web-source-chip")).toHaveCount(1);
  const href = await page.locator(".text-web-source-chip").first().getAttribute("href");
  assert.equal(href, "https://example.com/docs");

  // 2. ArtifactDrawer renders visible content in Dark mode, executes inline onclick, and stacks above slash popover.
  await page.getByRole("button", { name: "Preview html artifact" }).click();
  const drawer = page.locator(".artifact-drawer");
  await expect(drawer).toBeVisible();
  const frame = page.frameLocator(".artifact-drawer-iframe");
  const incBtn = frame.locator("#inc");
  await expect(incBtn).toHaveText("Count: 0", { timeout: 5000 });
  await incBtn.click();
  await expect(incBtn).toHaveText("Count: 1");

  const drawerZ = await drawer.evaluate((el) => Number(getComputedStyle(el).zIndex || 0));
  assert.ok(drawerZ > 30, `ArtifactDrawer z-index (${drawerZ}) must be above slash popover (30)`);
  await page.getByRole("button", { name: "Close artifact preview" }).click();
  await expect(drawer).toBeHidden();

  // 3. DeveloperView live port preview + masked API key (inside Settings -> Developer & MCP).
  await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-rail").getByRole("button", { name: "Developer & MCP", exact: true }).click();
  const portInput = page.getByLabel("Port");
  await portInput.fill("5555");
  await page.getByLabel("Optional API key").fill("sk-super-secret-value");
  await expect(page.locator(".dev-endpoint-box code").first()).toHaveText("http://127.0.0.1:5555/v1");
  const snippetText = await page.locator(".dev-snippet-pre").first().textContent();
  assert.ok(snippetText?.includes(":5555/v1"), "Snippet must reflect edited port while stopped");
  assert.ok(!snippetText?.includes("sk-super-secret-value"), "Masked API key must not leak in cleartext snippet");

  // 4. Hidden ChatWorkspace must NOT hijack Ctrl+F while on Developer.
  await page.keyboard.press("Control+f");
  await expect(page.locator(".text-find-bar")).toHaveCount(0);

  // 5. Visit Models, then leave to Settings -> General -> zero background /api/models polling leaks.
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.waitForTimeout(300);
  await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-rail").getByRole("button", { name: "General", exact: true }).click();
  const countAtLeave = modelPolls.length;
  await page.waitForTimeout(2500);
  assert.equal(modelPolls.length, countAtLeave, "ModelLibrary must not poll /api/models while hidden");

  // 6. Strict 3-weight typography lock (no 700 bold leaks).
  const badWeights = await page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll("h1,h2,h3,h4,strong,b,p,span,button,label")) {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || style.visibility === "hidden") continue;
      const w = Number(style.fontWeight);
      if (w && ![400, 500, 600].includes(w)) out.push(`${el.tagName}:${w}`);
    }
    return out;
  });
  assert.deepEqual(badWeights, [], `Unexpected font weights outside 400/500/600: ${badWeights.join(", ")}`);

  // 7. Hidden StorageView reset confirmation must NOT leak capture-phase Escape globally.
  await page.locator(".settings-rail").getByRole("button", { name: "Local data", exact: true }).click();
  const clearBtn = page.getByRole("button", { name: /Clear all local data/i });
  if (await clearBtn.isVisible()) {
    await clearBtn.click();
  }
  await page.locator(".settings-rail").getByRole("button", { name: "General", exact: true }).click();
  // Opening ShortcutSheet and pressing Escape must close ShortcutSheet (not be swallowed by hidden StorageView).
  await page.keyboard.press("Control+/");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toHaveCount(0);

  // Filter ui-fixture addInitScript's sessionStorage probe inside the null-origin artifact sandbox iframe.
  assert.deepEqual(
    errors.filter((e) => !e.includes("Failed to read the 'sessionStorage' property")),
    [],
  );
  console.log("All v3 red-team frontend regressions (keep-alive, ArtifactDrawer, XSS guard, polling, typography, DeveloperView) passed.");
} finally {
  await close();
}
