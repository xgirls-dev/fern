import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chatModelLoader, configureChatModel } from "./chat-model-loader.mjs";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const gemma = { id: "gemma", name: "Gemma", format: "gguf", installed: true, blockCount: 42 };
const qwen = { id: "qwen", name: "Qwen", format: "gguf", installed: true, blockCount: 24 };
const other = { id: "other", name: "Other GGUF", format: "gguf", installed: true };
const primary = { slotId: "slot-a", modelId: gemma.id, backend: "vulkan", device: "GPU", gguf: { contextSize: 8192, loadOptions: {} } };
const threadId = "text-thread-load-destination";
const { page, state, errors, close } = await fixture({
  firstRun: true,
  textStatus: {
    models: [gemma, qwen, other], ggufAvailable: true, supportsJobPolling: true, supportsModelLoad: true,
    supportsModelLoadSlot: true, supportsModelUnload: true, residentModel: primary, residentModels: [primary],
    job: { id: null, status: "idle" },
  },
  legacyTextWorkspace: { activeId: threadId,
    threads: [{ id: threadId, title: "Keep loaded models", modelId: gemma.id, messages: [] }] },
});

const loader = chatModelLoader(page);
const button = (name) => loader.getByRole("button", { name, exact: true });
const title = (name) => page.getByRole("button", { name: `Chat models: ${name}`, exact: true });
const keep = loader.getByRole("checkbox", { name: "Keep Gemma loaded" });
const memory = loader.getByRole("region", { name: "Memory estimate" });
const context = loader.getByRole("spinbutton", { name: "Context length (tokens)" });
const loads = [];

try {
  await page.route("**/api/text/job", (route) => route.fulfill({ json: state.textStatus.job }));
  await page.route("**/api/deck/estimate", (route) => {
    const { slotId } = route.request().postDataJSON();
    return route.fulfill({ json: {
      totalBytes: 3e9, gpuBytes: 2e9, ramBytes: 1e9, kvCacheBytes: 1e8, mode: "automatic",
      textSlotImpact: slotId === "slot-b" ? { slotId, keeps: gemma.name }
        : { slotId: "slot-a", replaces: gemma.name },
    } }).catch(() => {});
  });
  await page.route("**/api/text/models/load", (route) => {
    const load = route.request().postDataJSON();
    loads.push(load);
    state.textStatus.job = { id: load.requestId, threadId: load.threadId, modelId: load.modelId, modelLoad: true,
      loadSlotId: load.loadSlotId, status: "running", partialText: "", phase: "Loading model…", startedAt: Date.now() / 1000 };
    return route.fulfill({ status: 202, json: { textJob: state.textStatus.job } });
  });

  await title(gemma.name).click();
  await configureChatModel(page, qwen.name);
  await expect(memory).toContainText("Replaces Gemma in Slot A.");
  await expect(keep).not.toBeChecked();
  await keep.check();
  await expect(memory).toContainText("Loads in Slot B. Gemma stays loaded.");
  await expect(button("Use on next reply")).toHaveCount(0);
  await context.fill("6145");
  await button("Load in Slot B").click();
  await expect(button("Cancel load")).toBeVisible();
  assert.equal(loads[0].loadSlotId, "slot-b");
  assert.equal(loads[0].modelId, qwen.id);
  assert.equal(loads[0].contextSize, 6145);
  await button("Close chat model loader").click();
  await title(qwen.name).click();
  await expect(keep).toBeChecked();
  await expect(button("Cancel load")).toBeVisible();
  state.textStatus.job = { ...state.textStatus.job, status: "failed", error: "GPU allocation failed.",
    errorCode: "out-of-memory", finishedAt: Date.now() / 1000, residentModels: [primary] };
  await expect(loader.getByRole("alert")).toContainText("GPU allocation failed.");
  await button("Close chat model loader").click();
  await title(qwen.name).click();
  await expect(keep).toBeChecked();
  await expect(context).toHaveValue("6145");
  await button("Retry on CPU").click();
  await expect.poll(() => loads.length).toBe(2);
  assert.equal(loads[1].loadSlotId, "slot-b");
  assert.deepEqual(loads[1].loadOptions, { gpuLayers: 0 });

  const secondary = { slotId: "slot-b", modelId: qwen.id, backend: "cpu", device: "CPU",
    gguf: { contextSize: 6145, loadOptions: { gpuLayers: 0 } } };
  state.textStatus.residentModels = [primary, secondary];
  state.textStatus.job = { ...state.textStatus.job, status: "complete",
    residentModels: state.textStatus.residentModels, finishedAt: Date.now() / 1000 };
  await expect(button("Use in chat")).toBeEnabled();
  await button("Use in chat").click();
  await expect.poll(async () => (await savedTextWorkspace(page))?.threads.find(({ id }) => id === threadId)?.modelId).toBe(qwen.id);
  await title(qwen.name).click();
  await configureChatModel(page, other.name);
  await expect(keep).toHaveCount(0);
  await expect(button("Load model")).toBeEnabled();
  assert.equal(loads.length, 2);
  assert.deepEqual(errors, []);
  console.log("Chat picker keeps an existing model loaded and preserves the chosen destination through a failed load and CPU retry.");
} finally {
  await close();
}
