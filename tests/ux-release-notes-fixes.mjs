import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const missingModel = {
  id: "gemma-missing",
  name: "Gemma 4 E4B",
  format: "gguf",
  installed: true,
  runtimeReady: false,
  runtimeBackend: "vulkan",
  runtimeLabel: "GGUF (Vulkan)",
  runtimeMissingReason: "Install the GGUF (Vulkan) runtime before loading or chatting with this model.",
  maxContextSize: 65536,
};
const readyModel = {
  id: "qwen-ready",
  name: "Qwen 4B",
  format: "gguf",
  architecture: "qwen2",
  quantization: "Q4_K_M",
  bytes: 2_600_000_000,
  installed: true,
  runtimeReady: true,
  runtimeBackend: "vulkan",
  runtimeLabel: "GGUF (Vulkan)",
  maxContextSize: 65536,
};
const recommendedCatalog = [
  {
    id: "gemma-4-e4b-gguf",
    name: "Gemma 4 E4B · GGUF",
    repo: "ggml-org/gemma-4-E4B-it-GGUF",
    bytes: 5_150_682_240,
    minimumFreeBytes: 5_687_553_152,
    recommendedDevices: ["GPU"],
    verifiedGpuName: "Intel Arc B390",
    supportsTools: true,
    installed: false,
    format: "gguf",
  },
];
const threadId = "text-thread-release-fixes";

const { page, state, errors, close } = await fixture({
  firstRun: true,
  textStatus: {
    models: [missingModel, readyModel],
    recommendedModels: recommendedCatalog,
    ggufAvailable: true,
    supportsModelLoad: true,
    supportsModelUnload: true,
    supportsModelLoadSlot: true,
    supportsJobPolling: true,
    residentModel: {
      slotId: "slot-a",
      modelId: readyModel.id,
      backend: "vulkan",
      device: "GPU",
      gguf: { contextSize: 8192, loadOptions: {} },
    },
    residentModels: [
      {
        slotId: "slot-a",
        modelId: readyModel.id,
        backend: "vulkan",
        device: "GPU",
        gguf: { contextSize: 8192, loadOptions: {} },
      },
    ],
    job: { id: null, status: "idle" },
  },
  legacyTextWorkspace: {
    activeId: threadId,
    threads: [{ id: threadId, title: "Release fixes", modelId: missingModel.id, messages: [] }],
  },
});

const button = (name, root = page) => root.getByRole("button", { name, exact: true });
const loader = page.getByRole("dialog", { name: "Chat model loader", exact: true });
const composer = page.getByRole("textbox", { name: "Message", exact: true });
const runtimeInstalls = [];
const modelInstalls = [];
const unloads = [];
const enhanceRequests = [];

try {
  await page.route("**/api/text/status", (route) => route.fulfill({ json: state.textStatus }));
  await page.route("**/api/text/job", (route) => route.fulfill({ json: state.textStatus.job }));
  await page.route("**/api/text/models/install", (route) => {
    const body = route.request().postDataJSON();
    modelInstalls.push(body);
    state.textStatus.modelInstall = {
      id: "dl-inline-1",
      modelId: body.modelId,
      status: "downloading",
      phase: "Downloading Gemma 4 E4B…",
      error: null,
    };
    return route.fulfill({ status: 202, json: state.textStatus });
  });
  await page.route("**/api/hub/download", (route) => route.fulfill({ json: { download: { status: "idle" } } }));
  await page.route("**/api/text/runtime/install", (route) => {
    const body = route.request().postDataJSON();
    runtimeInstalls.push(body);
    missingModel.runtimeReady = true;
    missingModel.runtimeMissingReason = null;
    state.textStatus.runtimeInstall = { status: "complete", backend: body.backend || "vulkan", phase: "Runtime ready." };
    return route.fulfill({ status: 202, json: state.textStatus });
  });
  await page.route("**/api/text/models/unload", (route) => {
    const body = route.request().postDataJSON();
    unloads.push(body);
    state.textStatus.residentModel = null;
    state.textStatus.residentModels = [];
    return route.fulfill({ json: { unloaded: true, residentModel: null, residentModels: [] } });
  });
  await page.route("**/api/enhance-prompt", (route) => {
    const body = route.request().postDataJSON();
    enhanceRequests.push(body);
    return route.fulfill({
      json: {
        prompt: "A dramatic analog photograph of a misty pine forest at blue hour, 35mm film grain.",
        source: "llm",
        modelName: readyModel.name,
      },
    });
  });

  // 1. Runtime missing banner in workspace & badge + install button in Model Loader
  await expect(page.getByText("Runtime missing", { exact: false }).first()).toBeVisible();
  await expect(button("Send message")).toBeDisabled();

  await button("Chat models: Gemma 4 E4B").click();
  await expect(loader).toBeVisible();
  await expect(loader.getByText("Runtime missing", { exact: true })).toBeVisible();
  await loader.getByRole("button", { name: "Install runtime", exact: true }).click();
  await expect.poll(() => runtimeInstalls.length).toBe(1);
  assert.equal(runtimeInstalls[0].modelId, missingModel.id);

  // 2. Inline Install & Discover tabs inside Model Loader (NO redirect to Settings/Models!)
  await loader.getByRole("button", { name: "Browse models", exact: true }).click();
  await expect(loader).toBeVisible();
  await expect(loader.getByRole("button", { name: "Import GGUF (.gguf)", exact: true })).toBeVisible();
  await expect(loader.getByText("Gemma 4 E4B · GGUF", { exact: true })).toBeVisible();
  await loader.getByRole("button", { name: "Download", exact: true }).click();
  await expect.poll(() => modelInstalls.length).toBe(1);
  assert.equal(modelInstalls[0].modelId, "gemma-4-e4b-gguf");
  // Clear active download so loader isn't busy for next checks
  state.textStatus.modelInstall = { id: null, status: "idle", phase: null, error: null };

  // Switch to Discover tab inside the same dialog
  await loader.getByRole("tab", { name: /Discover/ }).click();
  await expect(loader.getByRole("textbox", { name: /Search Hugging Face/ })).toBeVisible();
  await loader.getByRole("tab", { name: /My Models/ }).click();

  // 2b. Manual model load parameters toggle + context slider/presets + Remember settings
  const manualToggle = loader.getByRole("checkbox", { name: /Manually choose model load parameters/ });
  await manualToggle.check();
  await loader.getByRole("button", { name: missingModel.name, exact: true }).click();
  const contextSpin = loader.getByRole("spinbutton", { name: /^Context length/ });
  await expect(contextSpin).toBeVisible();
  await expect(loader.getByRole("slider", { name: "Context length slider" })).toBeVisible();
  await expect(loader.getByRole("checkbox", { name: /Remember settings for/ })).toBeVisible();
  await loader.getByRole("button", { name: "16K", exact: true }).click();
  await expect(contextSpin).toHaveValue("16384");
  await button("Back to chat models", loader).click();
  // Switch thread to already-loaded Qwen 4B so the TitleBar shows the inline Eject button
  await loader.getByRole("button", { name: readyModel.name, exact: true }).click();
  await expect(loader).toHaveCount(0);

  // 3. Composer expand/collapse goes from small (<= 96px) to big (150-300px)
  const longLines = Array.from({ length: 14 }, (_, i) => `Line ${i + 1}: describing a detailed request for testing composer height`).join("\n");
  await composer.fill(longLines);
  const collapsedBox = await composer.boundingBox();
  assert(collapsedBox && collapsedBox.height <= 96, `Expected collapsed composer <= 96px, got ${collapsedBox?.height}`);
  const expandBtn = page.getByRole("button", { name: "Expand editor", exact: true });
  await expect(expandBtn).toBeVisible();
  await expandBtn.click();
  const expandedBox = await composer.boundingBox();
  assert(
    expandedBox && expandedBox.height >= 150 && expandedBox.height <= 300,
    `Expected expanded composer in [150, 300]px, got ${expandedBox?.height}`,
  );
  await page.getByRole("button", { name: "Collapse editor", exact: true }).click();
  const recollapsedBox = await composer.boundingBox();
  assert(recollapsedBox && recollapsedBox.height <= 96, `Expected re-collapsed composer <= 96px, got ${recollapsedBox?.height}`);

  // 4. Prompt Enhancer custom system prompt popover on Image thread screen (while Qwen 4B is loaded!)
  await button("Create image").click();
  const imagePrompt = page.getByRole("textbox", { name: "Image prompt", exact: true });
  await expect(imagePrompt).toBeVisible();
  await imagePrompt.fill("misty pine forest");
  await button("Prompt enhancer system prompt").click();
  const systemPromptInput = page.getByRole("textbox", { name: "Prompt enhancer system prompt", exact: true });
  await expect(systemPromptInput).toBeVisible();
  await systemPromptInput.fill("Always style prompts as 35mm analog photography.");
  await button("Enhance now").click();
  await expect.poll(() => enhanceRequests.length).toBe(1);
  assert.equal(enhanceRequests[0].prompt, "misty pine forest");
  assert.equal(enhanceRequests[0].systemPrompt, "Always style prompts as 35mm analog photography.");
  await expect(imagePrompt).toHaveValue("A dramatic analog photograph of a misty pine forest at blue hour, 35mm film grain.");

  // 5. TitleBar quick Eject button
  await button("Eject Qwen 4B").click();
  await expect.poll(() => unloads.length).toBe(1);
  assert.equal(unloads[0].modelId, readyModel.id);

  assert.deepEqual(errors, []);
  console.log("Release-notes fixes (runtime missing install, inline loader install/discover/params/presets/eject, composer expand/collapse, enhancer system prompt) passed.");
} finally {
  await close();
}
