import assert from "node:assert/strict";
import { fixture } from "./ui-fixture.mjs";

const GB = 1024 ** 3;
const models = [
  { id: "qwen3-8b", name: "Qwen3 8B", format: "gguf", installed: true, supportsReasoning: true, ownership: "managed", weightsBytes: Math.round(4.9 * GB) },
  { id: "gemma-4b", name: "Gemma 4 E4B", format: "gguf", installed: true, supportsVision: true, ownership: "managed", weightsBytes: Math.round(3.1 * GB) },
  { id: "deepseek-7b", name: "DeepSeek R1 7B", format: "openvino", installed: true, supportsReasoning: true, ownership: "linked", weightsBytes: Math.round(4.3 * GB) },
  { id: "mistral-24b", name: "Mistral Small 24B", format: "gguf", installed: true, ownership: "managed", weightsBytes: Math.round(13.8 * GB) },
];

const imageCatalog = [
  { id: "4b", label: "FLUX.2 Klein 4B", category: "image", bytes: 4.58e9, minimumFreeBytes: 6.5e9, downloaded: 4.58e9, installed: true, state: "installed" },
  { id: "qwen21-turbo", label: "Qwen-Image 2.1 Turbo", category: "image", bytes: 6.8e9, minimumFreeBytes: 9.2e9, downloaded: 0, installed: false, state: "not-installed", generationDevices: ["INTEL_GPU", "CPU"] },
  { id: "flux3-klein", label: "FLUX.3 Klein (Experimental)", category: "image", bytes: 5.2e9, minimumFreeBytes: 7.5e9, downloaded: 0, installed: false, state: "not-installed", generationDevices: ["INTEL_GPU"] },
  { id: "tame-pony-int8", label: "Tame Pony SDXL", category: "image", bytes: 3.9e9, minimumFreeBytes: 5.5e9, downloaded: 0, installed: false, state: "not-installed" },
];

const { page, errors, close } = await fixture({
  textStatus: {
    models: models.map(({ weightsBytes: _, ...m }) => m),
    recommendedModels: [
      { id: "qwen3-8b-rec", registeredModelId: "qwen3-8b", name: "Qwen3 8B", format: "gguf", bytes: 4.9e9, installed: true, supportsTools: true },
    ],
    runtimeAvailable: true,
    ggufAvailable: true,
    supportsModelLoad: true,
    supportsModelUnload: true,
    residentModel: { modelId: "qwen3-8b", backend: "vulkan", device: "GPU" },
    devices: ["AUTO", "GPU", "CPU"],
    job: { id: null, status: "idle" },
  },
});

async function measureActiveShell(screen) {
  return page.evaluate((screenName) => {
    const main = document.querySelector(".dashboard");
    const pageEl = document.querySelector(".shell-page:not([hidden])");
    assertEl: {
      if (!pageEl) return { screen: screenName, missing: true };
      const header = pageEl.querySelector(":scope > .shell-page-header, :scope > .workspace-header");
      const title = header?.querySelector("h2");
      const body = pageEl.querySelector(":scope > .shell-page-body");
      const visibleChildren = body ? Array.from(body.children).filter((el) => !el.hidden && el.getBoundingClientRect().height > 0) : [];
      const firstChild = visibleChildren[0] ?? null;
      const headerStyle = header ? getComputedStyle(header) : null;
      const bodyStyle = body ? getComputedStyle(body) : null;
      const nativeMarkers = Array.from(pageEl.querySelectorAll("details > summary"))
        .filter((el) => el.getBoundingClientRect().height > 0 && getComputedStyle(el).listStyleType !== "none")
        .map((el) => el.textContent?.trim());

      const beforeHeaderTop = header ? header.getBoundingClientRect().top : null;
      const maxScroll = body ? body.scrollHeight - body.clientHeight : 0;
      let afterHeaderTop = beforeHeaderTop;
      if (body && maxScroll > 10) {
        body.scrollTop = Math.min(240, maxScroll);
        afterHeaderTop = header ? header.getBoundingClientRect().top : null;
        body.scrollTop = 0;
      }

      return {
        screen: screenName,
        missing: false,
        hasShellHeader: Boolean(header),
        hasShellBody: Boolean(body),
        mainLeft: main ? main.getBoundingClientRect().left : 0,
        headerTop: beforeHeaderTop,
        headerHeight: header ? header.getBoundingClientRect().height : 0,
        headerBorderBottom: headerStyle ? parseFloat(headerStyle.borderBottomWidth) : 0,
        headerTitleX: title ? title.getBoundingClientRect().left : 0,
        bodyPadTop: bodyStyle ? parseFloat(bodyStyle.paddingTop) : 0,
        bodyPadLeft: bodyStyle ? parseFloat(bodyStyle.paddingLeft) : 0,
        firstChildX: firstChild ? firstChild.getBoundingClientRect().left : null,
        firstChildTop: firstChild ? firstChild.getBoundingClientRect().top : null,
        headerBottom: header ? header.getBoundingClientRect().bottom : null,
        headerPinnedOnScroll: beforeHeaderTop !== null && afterHeaderTop !== null && Math.abs(afterHeaderTop - beforeHeaderTop) < 1,
        nativeMarkers,
      };
    }
  }, screen);
}

try {
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.route("**/api/models", (route) => route.fulfill({ json: { models: imageCatalog } }));
  await page.route("**/api/deck**", (route) =>
    route.fulfill({
      json: {
        budget: {
          gpuName: "Intel Arc B390 Graphics",
          gpuVendor: "intel",
          gpuDeviceType: "INTEL_GPU",
          gpuTotalBytes: 16 * GB,
          gpuAvailableBytes: Math.round(14.5 * GB),
          ramTotalBytes: 32 * GB,
          ramAvailableBytes: 19.4 * GB,
          slotABytes: Math.round(6.3 * GB),
          slotBBytes: 0,
          usedByModelsBytes: Math.round(6.3 * GB),
          remainingGpuBytes: Math.round(8.2 * GB),
          utilizationPct: 43,
          overBudget: false,
          loadedCount: 1,
        },
        slots: [
          {
            slotId: "slot-a",
            label: "Slot A · Primary",
            status: "loaded",
            modelId: "qwen3-8b",
            modelName: "Qwen3 8B",
            format: "gguf",
            device: "GPU",
            backend: "vulkan",
            contextSize: 8192,
            weightsBytes: Math.round(4.9 * GB),
            kvCacheBytes: Math.round(0.9 * GB),
            estimatedTotalBytes: Math.round(6.3 * GB),
            phase: null,
            error: null,
            loadedAt: Date.now() / 1000,
          },
          {
            slotId: "slot-b",
            label: "Slot B · Secondary",
            status: "empty",
            modelId: null,
            modelName: null,
            format: null,
            device: null,
            backend: null,
            contextSize: 8192,
            weightsBytes: 0,
            kvCacheBytes: 0,
            estimatedTotalBytes: 0,
            phase: null,
            error: null,
            loadedAt: null,
          },
        ],
        installedModels: models.map((m) => ({
          id: m.id,
          name: m.name,
          format: m.format,
          supportsVision: Boolean(m.supportsVision),
          supportsReasoning: Boolean(m.supportsReasoning),
          weightsBytes: m.weightsBytes,
          kvCacheBytes: Math.round(0.9 * GB),
          estimatedTotalBytes: Math.round(m.weightsBytes + 1.4 * GB),
          contextEstimates: { "8192": Math.round(m.weightsBytes + 1.4 * GB) },
          loadedSlot: m.id === "qwen3-8b" ? "slot-a" : null,
          remainingFit: { verdict: "fits-remaining", label: "Fits remaining GPU" },
        })),
        idleTtlSeconds: 900,
        timestamp: Date.now() / 1000,
      },
    }),
  );
  await page.route("**/api/hardware**", (route) =>
    route.fulfill({
      json: {
        platform: "win32",
        arch: "AMD64",
        cpu: { name: "Intel Core Ultra 7", logicalCores: 8 },
        memory: { totalBytes: 32 * GB, availableBytes: 19.4 * GB },
        gpus: [{ name: "Intel Arc B390 Graphics", vendor: "intel", deviceType: "INTEL_GPU", totalMemoryBytes: 16 * GB, availableMemoryBytes: 14.5 * GB }],
        primaryGpu: { name: "Intel Arc B390 Graphics", vendor: "intel", deviceType: "INTEL_GPU", totalMemoryBytes: 16 * GB, availableMemoryBytes: 14.5 * GB },
        npu: { available: true, device: "NPU", name: "Intel AI Boost NPU", backend: "openvino" },
        idleTtlSeconds: 900,
      },
    }),
  );
  await page.route("**/api/developer/server**", (route) =>
    route.fulfill({ json: { running: false, host: "127.0.0.1", port: 1234, baseUrl: "http://127.0.0.1:1234", cors: true, apiKeyConfigured: false, requestCount: 0, recentRequests: [], idleTtlSeconds: 900 } }),
  );
  await page.route("**/api/mcp/servers**", (route) => route.fulfill({ json: { servers: [] } }));
  await page.route("**/api/storage**", (route) =>
    route.fulfill({
      json: {
        disk: { totalBytes: 1000 * GB, freeBytes: 428 * GB, reserveBytes: 20 * GB },
        cache: { bytes: 1.4 * GB, retentionDays: 14, maxBytes: 10 * GB },
        images: { bytes: 0.34 * GB, fileCount: 42 },
        video: { bytes: 0.12 * GB, fileCount: 6 },
        audio: { bytes: 0.08 * GB, fileCount: 15 },
        metadata: { bytes: 0.02 * GB },
        models: { bytes: 26.1 * GB },
      },
    }),
  );

  const destinations = [
    { button: "Models", heading: "Models" },
    { settingsTab: "Developer & MCP", heading: "Developer" },
    { settingsTab: "Local data", heading: "Local data" },
    { settingsTab: "General", heading: "Preferences" },
    { button: "Video", heading: "New video" },
  ];

  const metrics = [];
  for (const dest of destinations) {
    if (dest.settingsTab) {
      await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(".settings-rail").getByRole("button", { name: new RegExp(`^${dest.settingsTab}`) }).click();
    } else if (dest.button === "Video") {
      await page.locator(".sidebar-new-menu > button").click();
      await page.getByRole("menuitem", { name: "Video", exact: true }).click();
    } else {
      await page.locator(".studio-sidebar").getByRole("button", { name: dest.button, exact: true }).click();
    }
    await page.getByRole("heading", { name: dest.heading, exact: true }).waitFor();
    await page.waitForTimeout(120);
    if (dest.button === "Models") {
      await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Image", exact: true }).click();
      // Verify "Details" expands cleanly on model cards
      const detailsBtn = page.locator(".model-library-card").getByRole("button", { name: "Details", exact: true }).first();
      await detailsBtn.waitFor();
      await detailsBtn.click();
    }
    const m = await measureActiveShell(dest.settingsTab ?? dest.button);
    metrics.push(m);
    if (dest.button === "Video") {
      // Textareas and inputs must NOT turn gray on click/focus (:focus-visible keeps clean input surface)
      const prompt = page.getByRole("textbox", { name: "Motion prompt" });
      const seed = page.locator("#video-seed");
      const promptRestBg = await prompt.evaluate((el) => getComputedStyle(el).backgroundColor);
      const seedRestBg = await seed.evaluate((el) => getComputedStyle(el).backgroundColor);
      await prompt.click();
      assert.equal(await prompt.evaluate((el) => getComputedStyle(el).backgroundColor), promptRestBg, "Textarea background must not change on focus");
      await seed.click();
      assert.equal(await seed.evaluate((el) => getComputedStyle(el).backgroundColor), seedRestBg, "Input background must not change on focus");
    }
  }

  // Also test navigating to Models -> Text without mocking /api/hub/download to verify zero crash
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Text", exact: true }).click();
  await page.getByRole("heading", { name: "Text models", exact: true }).waitFor();

  const baseline = metrics[0];
  for (const m of metrics) {
    assert.equal(m.missing, false, `${m.screen} must render a .shell-page container`);
    assert.equal(m.hasShellHeader, true, `${m.screen} must render a fixed direct child .shell-page-header`);
    assert.equal(m.hasShellBody, true, `${m.screen} must render a scrollable direct child .shell-page-body`);
    assert.equal(m.headerBorderBottom, 1, `${m.screen} header must have a 1px bottom border`);
    assert.equal(m.headerPinnedOnScroll, true, `${m.screen} header must stay fixed while scrolling`);
    assert.ok(m.bodyPadTop >= 20, `${m.screen} body top padding must be >= 20px (got ${m.bodyPadTop})`);
    assert.ok(m.bodyPadLeft >= 24, `${m.screen} body horizontal padding must be >= 24px (got ${m.bodyPadLeft})`);
    assert.ok(m.firstChildX !== null && m.firstChildX >= m.mainLeft + 24, `${m.screen} content must not touch shell left edge`);
    assert.ok(m.firstChildTop !== null && m.headerBottom !== null && m.firstChildTop >= m.headerBottom + 20, `${m.screen} content must not touch header bottom border`);
    if (m.screen !== "Video") {
      assert.ok(Math.abs(m.firstChildX - m.headerTitleX) < 1.5, `${m.screen} header title (${m.headerTitleX}) and body content (${m.firstChildX}) must align flush`);
      assert.ok(Math.abs(m.headerHeight - baseline.headerHeight) <= 1.5, `${m.screen} header height (${m.headerHeight}) must match ${baseline.screen} (${baseline.headerHeight})`);
    }
    assert.deepEqual(m.nativeMarkers, [], `${m.screen} must have zero OS-native <summary> markers`);
  }

  assert.deepEqual(errors, [], `Unexpected console/page errors: ${errors.join("; ")}`);
  console.log("Design-system shell geometry, fixed headers, and icon audit passed across all 6 shell views");
} finally {
  await close();
}
