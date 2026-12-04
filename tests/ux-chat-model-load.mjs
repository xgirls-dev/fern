import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { configureChatModel } from "./chat-model-loader.mjs";
import { chooseSelectOption } from "./select-option.mjs";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const model = { id: "gguf", name: "Local GGUF", format: "gguf", installed: true };
const secondModel = { id: "second-gguf", name: "Saved GGUF", format: "gguf", installed: true };
const secondProfile = { contextSize: 6144, loadOptions: { gpuLayers: 12 } };
const threadId = "text-thread-load-model";
const draft = "Keep this text while the model loads.";
const { page, state, errors, close } = await fixture({
  firstRun: true,
  textStatus: {
    models: [model, secondModel], ggufAvailable: true, supportsModelLoad: true, supportsModelUnload: true,
    supportsJobPolling: true, supportsPendingStop: true, job: { id: null, status: "idle" },
  },
  legacyTextWorkspace: { activeId: threadId, threads: [
    { id: threadId, title: "Model load", draft, modelId: model.id, messages: [] },
    { id: "text-thread-model-load-other", title: "Another chat", draft: "Draft in another chat.", modelId: model.id, messages: [] },
  ],
    modelDefaults: { [secondModel.id]: secondProfile } },
});
const button = (name) => page.getByRole("button", { name, exact: true });
const loader = page.getByRole("dialog", { name: "Chat model loader" });
const openLoader = async () => {
  await button("Chat models: Local GGUF").click();
  await configureChatModel(page, model.name);
};
const composer = page.getByRole("textbox", { name: "Message", exact: true });
const loads = [];
const stops = [];
let releaseAdmission;
const admission = new Promise((resolve) => { releaseAdmission = resolve; });
const { promise: statusRefresh, resolve: allowStatusRefresh } = Promise.withResolvers();
let holdStatusRefresh = false;

try {
  await page.route("**/api/text/status", async (route) => {
    if (holdStatusRefresh) await statusRefresh;
    return route.fulfill({ json: state.textStatus }).catch(() => {});
  });
  await page.route("**/api/text/job", (route) => route.fulfill({ json: state.textStatus.job }));
  await page.route("**/api/text/models/load", async (route) => {
    const request = route.request().postDataJSON();
    loads.push(request);
    const job = {
      id: request.requestId, threadId: request.threadId, modelId: request.modelId, modelLoad: true,
      status: "running", phase: "Loading model…", partialText: "", startedAt: Date.now() / 1000,
    };
    if (loads.length === 1) {
      await admission;
      return route.fulfill({ status: 202, json: { textJob: { ...job, status: "stopped", startedAt: null } } });
    }
    state.textStatus.job = job;
    return route.fulfill({ status: 202, json: { textJob: job } });
  });
  await page.route("**/api/text/stop", (route) => {
    const request = route.request().postDataJSON();
    stops.push(request);
    if (request.requestId === loads[0].requestId) return route.fulfill({ status: 202, json: { cancelledBeforeStart: true } });
    const job = { ...state.textStatus.job, status: "stopped", finishedAt: Date.now() / 1000, residentModel: null };
    state.textStatus.job = job;
    return route.fulfill({ status: 202, json: { textJob: job } });
  });
  await expect(composer).toHaveValue(draft);
  await openLoader();
  assert.equal(loads.length, 0);
  const load = button("Load model");
  const loadPosition = await load.boundingBox();
  await load.click();
  await expect(button("Cancel load")).toBeVisible();
  const cancelPosition = await button("Cancel load").boundingBox();
  assert(loadPosition && cancelPosition && Math.abs(loadPosition.y - cancelPosition.y) < 1);
  await expect.poll(() => loads.length).toBe(1);
  assert.equal(loads[0].threadId, threadId);
  assert.equal(loads[0].modelId, model.id);
  assert.equal(loads[0].contextSize, 8192);
  assert(!Object.hasOwn(loads[0], "messages"));
  await expect(page.getByRole("log").getByRole("article")).toHaveCount(0);
  await button("Close chat model loader").click();
  await expect(button("Cancel model load")).toBeVisible();
  await composer.fill(draft + " Keep writing.");
  await composer.press("Escape");
  await expect.poll(() => stops.length).toBe(1);
  assert.equal(stops[0].requestId, loads[0].requestId);
  assert.equal(stops[0].threadId, threadId);
  await expect(button("Cancel model load")).toHaveCount(0);
  releaseAdmission();
  await expect(composer).toHaveValue(draft + " Keep writing.");
  await expect(page.getByRole("log").getByRole("article")).toHaveCount(0);

  await openLoader();
  await load.click();
  await expect(loader.getByRole("status")).toHaveText("Loading model…");
  await page.setViewportSize({ width: 720, height: 650 });
  await expect(loader).toBeVisible();
  await button("Cancel load").click();
  await expect(load).toBeEnabled();
  await expect(load).toBeFocused();
  assert.equal(stops[1].requestId, loads[1].requestId);
  await page.setViewportSize({ width: 1440, height: 900 });

  await load.click();
  await expect(button("Cancel load")).toBeVisible();
  state.textStatus.job = { ...state.textStatus.job, status: "failed", error: "The model file could not be read.", finishedAt: Date.now() / 1000 };
  await expect(loader.getByRole("alert")).toContainText("The model file could not be read.");
  await expect(button("Retry on CPU")).toHaveCount(0);
  await expect(load).toBeEnabled();
  await load.click();
  await expect(button("Cancel load")).toBeVisible();
  const resident = { modelId: model.id, backend: "cpu", device: "CPU", gguf: { contextSize: 8192, loadOptions: {} } };
  state.textStatus.residentModel = resident;
  state.textStatus.job = { ...state.textStatus.job, status: "complete", residentModel: resident, finishedAt: Date.now() / 1000 };
  await expect(button("Unload model")).toBeEnabled();
  await expect(button("Use in chat")).toBeFocused();
  await expect(page.getByRole("log").getByRole("article")).toHaveCount(0);
  await expect.poll(async () => {
    const thread = (await savedTextWorkspace(page))?.threads.find((item) => item.id === threadId);
    return [thread?.draft, thread?.messages.length];
  }).toEqual([draft + " Keep writing.", 0]);
  assert.equal(state.textRequests.length, 0);

  await loader.getByRole("spinbutton", { name: /^Context length/ }).fill("4096");
  await expect(button("Reload model")).toBeEnabled();
  await button("Reload model").click();
  await expect.poll(() => loads.length).toBe(5);
  assert.equal(loads[4].contextSize, 4096);
  const firstSlot = { ...resident, gguf: { contextSize: 4096, loadOptions: { gpuLayers: "auto" } } };
  state.textStatus.residentModel = firstSlot;
  state.textStatus.job = { ...state.textStatus.job, status: "complete", residentModel: firstSlot };
  await expect(button("Use in chat")).toBeEnabled();
  await button("Close chat model loader").click();

  const staleSlot = { modelId: secondModel.id, backend: "vulkan", device: "GPU", gguf: { contextSize: 8192, loadOptions: {} } };
  state.textStatus.residentModels = [{ ...firstSlot, slotId: "slot-a" }, { ...staleSlot, slotId: "slot-b" }];
  const currentProfile = () => savedTextWorkspace(page).then((workspace) => {
    const thread = workspace?.threads.find(({ id }) => id === threadId);
    return [thread?.modelId, thread?.contextSize, thread?.draft];
  });
  await composer.press("Control+k");
  const commands = page.getByRole("combobox", { name: "Search commands or threads" });
  await commands.fill("Open chat model loader");
  await commands.press("Enter");
  const search = loader.getByRole("combobox", { name: "Search chat models" });
  await expect(search).toBeFocused();
  await expect(loader.getByRole("gridcell", { name: model.name, exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(loader.getByRole("gridcell", { name: secondModel.name, exact: true })).toHaveAccessibleDescription(/Loaded/);
  await expect(loader.getByRole("gridcell", { name: secondModel.name, exact: true })).not.toHaveAccessibleDescription(/Replaces/);
  await loader.getByRole("button", { name: secondModel.name, exact: true }).click();
  await expect.poll(() => loads.length).toBe(6);
  assert.equal(loads[5].modelId, secondModel.id);
  assert.equal(loads[5].contextSize, secondProfile.contextSize);
  assert.deepEqual(loads[5].loadOptions, secondProfile.loadOptions);
  holdStatusRefresh = true;
  state.textStatus.residentModels = [{ ...firstSlot, slotId: "slot-a" }];
  state.textStatus.job = { ...state.textStatus.job, status: "failed", error: "Could not allocate GPU memory.", errorCode: "out-of-memory",
    restoredModelId: firstSlot.modelId, residentModel: firstSlot, residentModels: state.textStatus.residentModels, finishedAt: Date.now() / 1000 };
  await expect(loader.getByRole("alert")).toContainText("Could not allocate GPU memory.");
  await expect(loader.getByText("Local GGUF is loaded again.", { exact: true })).toBeVisible();
  await expect(button("Retry on CPU")).toBeEnabled();
  await expect(loader.getByRole("button", { name: "Load model", exact: true })).toBeEnabled();
  await expect(loader.getByRole("button", { name: "Unload model", exact: true })).toHaveCount(0);
  allowStatusRefresh();
  await expect.poll(currentProfile).toEqual([model.id, 4096, draft + " Keep writing."]);
  const savedProfileLoad = loader.getByRole("button", { name: "Load model", exact: true });
  const loadContext = loader.getByRole("spinbutton", { name: /^Context length/ });
  await loadContext.fill("5120");
  await savedProfileLoad.click();
  await expect.poll(() => loads.length).toBe(7);
  await expect(button("Cancel load")).toBeVisible();
  await button("Close chat model loader").click();
  await button("Chat: Another chat").click();
  await expect(composer).toHaveValue("Draft in another chat.");
  const titleProgress = button("Chat models: Saved GGUF");
  state.textStatus.job = { ...state.textStatus.job, phase: "Warming up model…" };
  await expect(titleProgress).toHaveAttribute("aria-description", "Warming up model…");
  await titleProgress.click();
  await expect(loadContext).toHaveValue("5120");
  await expect(loader.getByRole("status")).toHaveText("Warming up model…");
  await expect(button("Cancel load")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(titleProgress).toBeFocused();
  await expect(composer).toHaveValue("Draft in another chat.");
  await button("Chat: Model load").click();
  state.textStatus.job = { ...state.textStatus.job, status: "failed", error: "Out of GPU memory.", errorCode: "out-of-memory",
    residentModel: firstSlot, residentModels: state.textStatus.residentModels, finishedAt: Date.now() / 1000 };
  await button("Open model load settings").click();
  await expect(loadContext).toHaveValue("5120");
  await expect(loader.getByRole("spinbutton", { name: "Layers on GPU" })).toHaveValue("12");
  await expect(loader.getByRole("alert")).toContainText("Out of GPU memory.");
  await expect.poll(currentProfile).toEqual([model.id, 4096, draft + " Keep writing."]);
  await button("Retry on CPU").click();
  await expect.poll(() => loads.length).toBe(8);
  assert.equal(loads[7].modelId, secondModel.id);
  assert.equal(loads[7].contextSize, 5120);
  assert.deepEqual(loads[7].loadOptions, { gpuLayers: 0 });
  await button("Cancel load").click();
  await expect(savedProfileLoad).toBeEnabled();
  await expect.poll(currentProfile).toEqual([model.id, 4096, draft + " Keep writing."]);

  await button("Back to chat models").click();
  await search.press("Enter");
  await expect.poll(() => loads.length).toBe(9);
  const secondSlot = { modelId: secondModel.id, backend: "vulkan", device: "GPU", gguf: secondProfile };
  state.textStatus.residentModel = firstSlot;
  state.textStatus.residentModels = [{ ...firstSlot, slotId: "slot-a" }, { ...secondSlot, slotId: "slot-b" }];
  state.textStatus.job = { ...state.textStatus.job, status: "complete", residentModel: secondSlot, residentModels: state.textStatus.residentModels };
  await expect(loader).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(button("Text model: Saved GGUF")).toBeVisible();
  await expect(composer).toHaveValue(draft + " Keep writing.");
  await expect.poll(currentProfile).toEqual([secondModel.id, 6144, draft + " Keep writing."]);

  await composer.press("Control+Shift+L");
  await search.fill(model.name);
  await expect(loader.getByRole("button", { name: "Use in chat", exact: true })).toBeEnabled();
  await search.press("Enter");
  await expect(loader).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(button("Text model: Local GGUF")).toBeVisible();
  await expect.poll(async () => (await savedTextWorkspace(page))?.threads.find(({ id }) => id === threadId)?.contextSize).toBe(4096);
  assert.equal(loads.length, 9);

  const editedSlot = { ...secondSlot, slotId: "slot-b", gguf: { contextSize: 5121, loadOptions: { gpuLayers: 10 } },
    modelPlacement: { gpuLayers: 10, totalLayers: 25 }, runtimeContext: { allocatedTokens: 5376, maxTokens: 5376 } };
  state.textStatus.residentModels = [{ ...firstSlot, slotId: "slot-a" }, editedSlot];
  await button("Chat models: Local GGUF").click();
  await configureChatModel(page, secondModel.name);
  await expect(loader.getByRole("spinbutton", { name: /^Context length/ })).toHaveValue("6144");
  await expect(loader.getByText("5,121 tokens configured · 10 of 25 layers on GPU", { exact: true })).toBeVisible();
  await expect(loader.getByText("5,376 tokens allocated by runtime", { exact: true })).toBeVisible();
  await expect(button("Reload model")).toBeEnabled();
  await button("Use loaded model").click();
  await expect(loader).toHaveCount(0);
  await expect(button("Chat models: Saved GGUF")).toBeFocused();
  await expect.poll(currentProfile).toEqual([secondModel.id, 5121, draft + " Keep writing."]);
  const saved = await savedTextWorkspace(page);
  assert.equal(saved.modelDefaults[secondModel.id].contextSize, 6144);
  assert.equal(saved.modelDefaults[secondModel.id].loadOptions.gpuLayers, 12);
  assert.equal(loads.length, 9);
  await button("Send message").click();
  await expect.poll(() => state.textRequests.length).toBe(1);
  assert.equal(state.textRequests[0].contextSize, 5121);
  assert.deepEqual(state.textRequests[0].loadOptions, { gpuLayers: 10 });
  state.textStatus.job = { ...state.textStatus.job, status: "complete", partialText: "Draft received.", finishedAt: Date.now() / 1000 };
  await expect(page.getByRole("article", { name: "Model response" })).toContainText("Draft received.");

  const failedTitle = (name) => button(`Chat models: ${name}`);
  const failLoad = async (chatModel, contextSize, layers, error) => {
    await configureChatModel(page, chatModel.name);
    await loadContext.fill(String(contextSize));
    await chooseSelectOption(loader.getByRole("combobox", { name: "GPU offload" }), "Custom layer count");
    await loader.getByRole("spinbutton", { name: "Layers on GPU" }).fill(String(layers));
    await loader.getByRole("button", { name: /^(Load|Reload) model$/ }).click();
    await expect(button("Cancel load")).toBeVisible();
    state.textStatus.job = { ...state.textStatus.job, status: "failed", error, errorCode: "out-of-memory", finishedAt: Date.now() / 1000 };
    await expect(loader.getByRole("alert")).toContainText(error);
    await button("Close chat model loader").click();
    await expect(failedTitle(chatModel.name)).toHaveAttribute("aria-description", "Load failed");
  };
  const reviewFailure = async (chatModel, contextSize, layers, error) => {
    await failedTitle(chatModel.name).click();
    await expect(loadContext).toHaveValue(String(contextSize));
    await expect(loader.getByRole("spinbutton", { name: "Layers on GPU" })).toHaveValue(String(layers));
    await expect(loader.getByRole("alert")).toContainText(error);
    await page.keyboard.press("Escape");
    await expect(failedTitle(chatModel.name)).toBeFocused();
  };

  await button("Chat models: Saved GGUF").click();
  await failLoad(model, 9216, 7, "First chat GPU allocation failed.");
  await button("Chat: Another chat").click();
  await button("Chat models: Local GGUF").click();
  await failLoad(secondModel, 12288, 11, "Second chat GPU allocation failed.");
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await reviewFailure(secondModel, 12288, 11, "Second chat GPU allocation failed.");

  await button("Chat: Model load").click();
  await reviewFailure(model, 9216, 7, "First chat GPU allocation failed.");
  await button("Dismiss error").click();
  await expect(button("Chat models: Saved GGUF")).not.toHaveAttribute("aria-description", "Load failed");
  await button("Chat: Another chat").click();
  await reviewFailure(secondModel, 12288, 11, "Second chat GPU allocation failed.");
  await expect(composer).toHaveValue("Draft in another chat.");

  assert.deepEqual(errors, []);
  console.log("Explicit and quick loads, cancellation, failure, warm-slot reuse, and draft preservation passed.");
} finally {
  allowStatusRefresh();
  releaseAdmission();
  await close();
}
