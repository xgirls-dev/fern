import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { configureChatModel } from "./chat-model-loader.mjs";
import { chooseSelectOption, openSelect } from "./select-option.mjs";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const gemma = { id: "local-gemma", name: "Gemma", format: "gguf", installed: true, maxContextSize: 65_536,
  blockCount: 32, supportsVision: true };
const qwen = { id: "local-qwen", name: "Qwen", format: "gguf", installed: true, maxContextSize: 32_768, blockCount: 24 };
const older = { ...qwen, id: "legacy-cache", name: "Older cache model" };
const variants = [
  { ...qwen, id: "gemma-q4-catalog", name: "Gemma variants", quantization: "Q4_K_M",
    path: "/weights/catalog/gemma-it.gguf" },
  { ...qwen, id: "gemma-q8-local", name: "Gemma variants", quantization: "Q8_0",
    path: "D:\\weights\\imported\\gemma-it.gguf" },
  { ...qwen, id: "gemma-bf16", name: "Gemma variants", quantization: "BF16",
    path: "/weights/catalog/gemma-it-bf16.gguf" },
  { ...qwen, id: "gemma-q4-small", name: "Gemma variants", quantization: "Q4_K_S",
    path: "/weights/catalog/gemma-it-small.gguf" },
];
const invalidCache = { flashAttention: "off", valueCacheType: "q4_0" };
const resident = { modelId: gemma.id, backend: "openvino", device: "GPU", gguf: { contextSize: 8192, loadOptions: {} } };
const threadId = "text-thread-load-settings";
const { page, state, errors, close } = await fixture({
  firstRun: true,
  textStatus: {
    models: [gemma, qwen, older, ...variants], ggufAvailable: true, supportsJobPolling: true, supportsModelLoad: true,
    supportsModelUnload: true, residentModel: resident, job: { id: null, status: "idle" },
  },
  legacyTextWorkspace: { activeId: threadId,
    threads: [
      { id: threadId, title: "Model settings", modelId: gemma.id, messages: [] },
      { id: "text-thread-legacy-cache", title: "Older cache settings", modelId: older.id, loadOptions: invalidCache,
        draft: "Keep this draft while I fix the model.", messages: [] },
    ],
    modelDefaults: { [older.id]: { contextSize: 8192, loadOptions: invalidCache } },
  },
});
const button = (name) => page.getByRole("button", { name, exact: true });
const loader = page.getByRole("dialog", { name: "Chat model loader", exact: true });
const context = loader.getByRole("spinbutton", { name: "Context length (tokens)" });
const search = loader.getByRole("combobox", { name: "Search chat models" });
const composer = page.getByRole("textbox", { name: "Message", exact: true });
const memory = loader.getByRole("region", { name: "Memory estimate", exact: true });
const { promise: estimateReleased, resolve: releaseEstimate } = Promise.withResolvers();
let staleEstimateStarted = false;
let estimatedModel;

try {
  await page.route("**/api/text/job", (route) => route.fulfill({ json: state.textStatus.job }));
  await page.route("**/api/deck/estimate", async (route) => {
    const { modelId, contextSize, loadOptions } = route.request().postDataJSON();
    estimatedModel = modelId;
    const layers = loadOptions?.gpuLayers;
    const gpuBytes = layers === 0 ? 0 : typeof layers === "number" && layers < 999
      ? layers * 100e6 - (loadOptions?.offloadKvCache === false ? 100e6 : 0) : 2.3e9;
    const totalBytes = 3e9 + contextSize * 10_000;
    if (modelId === qwen.id && contextSize === 11264) {
      staleEstimateStarted = true;
      await estimateReleased;
    }
    return route.fulfill({ json: {
      totalBytes, gpuBytes, ramBytes: totalBytes - gpuBytes, kvCacheBytes: contextSize * 10_000,
      kvContextTokens: Math.ceil(contextSize / 256) * 256,
      gpuBudgetBytes: 2.5e9, gpuHeadroomBytes: 1.5e9, retainedGpuBytes: 1e9,
      ramAvailableBytes: modelId === gemma.id ? 1e9 : 6e9, sharedMemory: false,
      mode: layers == null || layers === "auto" ? "automatic" : layers === 0 ? "cpu" : "gpu",
      ...(modelId === qwen.id && { textSlotImpact: { slotId: "slot-a", replaces: "Gemma" } }),
      ...(modelId === qwen.id && layers !== 0 && { gpuFit: {
        layers: loadOptions?.offloadKvCache === false ? 16 : 15, totalLayers: 25,
      } }),
      ...(modelId === gemma.id && { visionProjector: { bytes: 0.56e9, device: "CPU" } }),
    } }).catch(() => {});
  });
  await button("Chat settings").click();
  const inspector = page.getByRole("complementary", { name: "Chat settings panel" });
  await expect(inspector.getByRole("spinbutton", { name: /Context length/ })).toHaveCount(0);
  await expect(inspector.getByRole("combobox", { name: "Settings model" })).toHaveCount(0);
  await inspector.getByLabel("System prompt", { exact: true }).fill("Keep the answer concise.");
  await inspector.getByLabel("Temperature value", { exact: true }).fill("0.35");
  await button("Configure chat model").click();
  await expect(context).toHaveValue("8192");
  await expect(memory).toContainText("a 560 MB vision projector in system RAM");
  await expect(memory).toContainText("With images, estimated RAM use exceeds currently available memory.");
  await context.fill("4096");
  await button("Close chat model loader").click();
  await expect(button("Configure chat model")).toBeFocused();
  await button("Close chat settings").click();

  const top = button("Chat models: Gemma");
  await top.click();
  await expect(search).toBeFocused();
  await search.fill("gemma variants");
  await expect(loader.getByRole("row")).toHaveCount(4);
  await expect(loader.getByRole("gridcell", { name: "Gemma variants · catalog/gemma-it.gguf", exact: true }))
    .toHaveAccessibleDescription(/Q4_K_M/);
  await expect(loader.getByRole("gridcell", { name: "Gemma variants · imported/gemma-it.gguf", exact: true }))
    .toHaveAccessibleDescription(/Q8_0/);
  await search.fill("gemma variants q4-k-m");
  await expect(loader.getByRole("row")).toHaveCount(1);
  await expect(loader.getByRole("gridcell", { name: "Gemma variants · catalog/gemma-it.gguf", exact: true })).toBeVisible();
  await search.fill("q4 k");
  await expect(loader.getByRole("row")).toHaveCount(2);
  await search.fill(variants[1].path);
  await expect(loader.getByRole("row")).toHaveCount(1);
  await expect(loader.getByRole("gridcell", { name: "Gemma variants · imported/gemma-it.gguf", exact: true }))
    .toHaveAttribute("aria-selected", "true");
  await search.press("Shift+Enter");
  await expect(loader.getByText("GGUF · Q8_0 · Ready to load", { exact: true })).toBeVisible();
  await expect(loader.getByText("imported/gemma-it.gguf", { exact: true })).toBeVisible();
  await expect.poll(() => estimatedModel).toBe(variants[1].id);
  await button("Back to chat models").click();
  await search.fill("gemma-it-bf16.gguf");
  await expect(loader.getByRole("row")).toHaveCount(1);
  await expect(loader.getByRole("gridcell", { name: "Gemma variants · gemma-it-bf16.gguf", exact: true }))
    .toHaveAccessibleDescription(/BF16/);
  await search.fill("qwen");
  await expect(loader.getByRole("row")).toHaveCount(1);
  await expect(loader.getByRole("button", { name: "Load model", exact: true }))
    .toHaveAccessibleDescription("Replaces Gemma in Slot A.");
  await search.press("Shift+Enter");
  await expect(context).toHaveValue("8192");
  await expect(memory).toContainText("1.50 GB available for this load");
  await expect(memory).toContainText("Models staying loaded account for 1.00 GB on the GPU.");
  await expect(memory).toContainText("Replaces Gemma in Slot A.");
  await expect(memory).toContainText("Full offload exceeds the GPU memory available for this load.");
  await expect(memory).toContainText("up to 15 of 25 layers are estimated to fit on the GPU");
  await expect(memory).not.toContainText("vision projector");
  await context.fill("8193");
  await expect(memory).toContainText(/Full-context allocation reserves 8,448 tokens/);
  await expect(context).toHaveValue("8193");
  await context.fill("32769");
  await context.press("Tab");
  await expect(context).toHaveValue("32769");
  await expect(context).toHaveAttribute("aria-invalid", "true");
  await expect(button("Load model")).toBeDisabled();
  await expect(button("Use on next reply")).toBeDisabled();
  await expect(button("Save as default")).toBeDisabled();
  await expect(memory).toContainText("Memory estimate paused.");
  await expect(button("Use 15 layers")).toHaveCount(0);
  await expect(loader.getByRole("status")).toHaveText("Correct the highlighted load settings to continue.");
  await context.fill("11264");
  await expect.poll(() => staleEstimateStarted).toBe(true);
  await context.fill("12288");
  const offload = loader.getByRole("combobox", { name: "GPU offload" });
  await expect(offload).toHaveText("Automatic fit");
  await chooseSelectOption(offload, "All layers");
  await expect(memory).toContainText("Estimated GPU use exceeds the GPU memory available for this load.");
  await button("Use 15 layers").click();
  await expect(offload).toBeFocused();
  await expect(offload).toHaveText("Custom layer count");
  await expect(loader.getByRole("spinbutton", { name: "Layers on GPU" })).toHaveValue("15");
  await expect(context).toHaveValue("12288");
  await expect(memory).toContainText("up to 15 of 25 layers");
  await expect(button("Use 15 layers")).toHaveCount(0);
  await chooseSelectOption(offload, "Automatic fit");
  await expect(memory).toContainText("GPU at full offload");
  await expect(memory).toContainText("Full offload exceeds the GPU memory available for this load.");
  releaseEstimate();
  await chooseSelectOption(offload, "Custom layer count");
  const layerValue = loader.getByRole("spinbutton", { name: "Layers on GPU" });
  const layerSlider = loader.getByRole("slider", { name: "GPU layer allocation" });
  await expect(layerValue).toHaveAttribute("max", "25");
  await layerValue.fill("26");
  await layerValue.press("Tab");
  await expect(layerValue).toHaveValue("26");
  await expect(button("Load model")).toBeDisabled();
  await chooseSelectOption(offload, "All layers");
  await expect(layerValue).toHaveCount(0);
  await expect(button("Load model")).toBeEnabled();
  await chooseSelectOption(offload, "Custom layer count");
  await layerSlider.press("ArrowRight");
  await expect(layerValue).toHaveValue("13");
  await expect(layerSlider).toHaveAttribute("aria-valuetext", "13 of 25 layers");
  await expect(memory).toContainText("1.30 GB");
  await layerValue.fill("12");
  await expect(layerSlider).toHaveValue("12");
  await expect(memory).toContainText("1.20 GB");
  await expect(memory).toContainText("1.92 GB");
  await expect(memory).not.toContainText("exceeds");
  await loader.getByText("Advanced model loading", { exact: true }).click();
  await chooseSelectOption(loader.getByRole("combobox", { name: "Flash Attention" }), "On");
  const kvCache = loader.getByRole("combobox", { name: "KV cache placement" });
  await expect(kvCache).toHaveText("GPU where possible");
  await chooseSelectOption(kvCache, "System RAM");
  await expect(memory).toContainText("1.10 GB");
  await expect(memory).toContainText("2.02 GB");
  await expect(memory).toContainText("up to 16 of 25 layers");
  await expect(layerValue).toHaveValue("12");
  await button("Save as default").click();
  await expect.poll(async () => (await savedTextWorkspace(page))?.modelDefaults?.[qwen.id]?.loadOptions)
    .toEqual({ flashAttention: "on", gpuLayers: 12, offloadKvCache: false });
  await button("Use on next reply").click();
  await expect(loader).toHaveCount(0);
  await expect(button("Chat models: Qwen")).toBeFocused();

  await composer.fill("Describe the change.");
  await button("Send message").click();
  await expect(page.getByRole("article", { name: "Response in progress" })).toBeVisible();
  const request = state.textRequests[0];
  assert.equal(request.contextSize, 12_288);
  assert.deepEqual(request.loadOptions, { flashAttention: "on", gpuLayers: 12, offloadKvCache: false });
  assert.equal(request.modelId, qwen.id);
  assert.equal(request.systemPrompt, "Keep the answer concise.");
  assert.equal(request.temperature, 0.35);

  const loaded = { ...resident, modelId: qwen.id, gguf: { contextSize: 12_288, loadOptions: request.loadOptions },
    modelPlacement: { gpuLayers: 12, totalLayers: 25 } };
  state.textStatus.residentModel = loaded;
  state.textStatus.job = { ...state.textStatus.job, status: "complete", partialText: "Settings applied.",
    finishedAt: Date.now() / 1000, residentModel: loaded };
  await expect(page.getByText("Settings applied.", { exact: true })).toBeVisible();
  await button("Chat models: Qwen").click();
  await configureChatModel(page, "Qwen");
  await expect(loader.getByText(/12 of 25 layers on GPU/)).toBeVisible();
  await expect(context).toHaveValue("12288");
  await expect(button("Use in chat")).toBeEnabled();
  await loader.getByText("Advanced model loading", { exact: true }).click();
  await expect(kvCache).toHaveText("System RAM");
  await loader.getByRole("spinbutton", { name: "Prompt batch size" }).fill("2048");
  const explicitMicrobatch = loader.getByRole("spinbutton", { name: "Microbatch size" });
  await explicitMicrobatch.fill("512");
  await chooseSelectOption(loader.getByRole("combobox", { name: "KV key precision" }), "f16");
  await chooseSelectOption(loader.getByRole("combobox", { name: "KV value precision" }), "f16");
  await expect(button("Use in chat")).toBeEnabled();
  await explicitMicrobatch.fill("256");
  await expect(button("Reload model")).toBeEnabled();
  await explicitMicrobatch.fill("512");
  await expect(button("Use in chat")).toBeEnabled();

  await page.route("**/api/text/models/unload", (route) => {
    assert.deepEqual(route.request().postDataJSON(), { modelId: qwen.id });
    state.textStatus.residentModel = null;
    return route.fulfill({ json: { residentModel: null } });
  });
  await button("Unload model").click();
  await expect(button("Load model")).toBeEnabled();
  await expect(button("Back to chat models")).toBeFocused();

  await button("Back to chat models").click();
  await expect(search).toBeFocused();
  await search.fill("gemma");
  await search.press("Shift+Enter");
  await expect(context).toHaveValue("8192");

  const forbiddenLoads = [];
  await page.route("**/api/text/models/load", (route) => {
    forbiddenLoads.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { error: "Unexpected load." } });
  });
  await button("Back to chat models").click();
  await search.fill(older.name);
  await expect(button("Review load settings")).toBeVisible();
  await search.press("Enter");
  await expect(loader.getByRole("alert")).toContainText("Quantized KV values require Flash Attention.");
  await expect(button("Load model")).toBeDisabled();
  await expect(button("Save as default")).toBeDisabled();
  await expect(button("Use on next reply")).toBeDisabled();
  await expect(memory).toHaveCount(0);
  assert.deepEqual(forbiddenLoads, []);
  const flashAttention = loader.getByRole("combobox", { name: "Flash Attention" });
  const valuePrecision = loader.getByRole("combobox", { name: "KV value precision" });
  await expect(flashAttention).toHaveText("Off");
  await expect(valuePrecision).toHaveText("q4_0");
  await chooseSelectOption(valuePrecision, "f16");
  await expect(button("Load model")).toBeEnabled();
  const precisionChoices = await openSelect(valuePrecision);
  await expect(precisionChoices.getByRole("option", { name: "q4_0", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await button("Close chat model loader").click();

  await button("Chat: Older cache settings").click();
  await button("Send message").click();
  await expect(button("Open model load settings")).toBeVisible();
  await expect(composer).toHaveValue("Keep this draft while I fix the model.");
  assert.equal(state.textRequests.length, 1);
  await button("Open model load settings").click();
  await expect(valuePrecision).toHaveText("q4_0");
  await chooseSelectOption(flashAttention, "Auto");
  const flashChoices = await openSelect(flashAttention);
  await expect(flashChoices.getByRole("option", { name: "Off", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(loader.getByRole("alert")).toHaveCount(0);
  await button("Use on next reply").click();
  await expect(composer).toBeFocused();
  await button("Send message").click();
  await expect.poll(() => state.textRequests.length).toBe(2);
  assert.deepEqual(state.textRequests[1].loadOptions, { flashAttention: "auto", valueCacheType: "q4_0" });
  assert.deepEqual(forbiddenLoads, []);
  assert.deepEqual(errors, []);
  console.log("Load settings, cache compatibility, saved profile recovery, GPU layer persistence, and unload passed.");
} finally {
  releaseEstimate();
  await close();
}
