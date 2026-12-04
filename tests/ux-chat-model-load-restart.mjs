import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chatModelLoader, configureChatModel } from "./chat-model-loader.mjs";
import { chooseSelectOption } from "./select-option.mjs";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const idle = { id: null, status: "idle" };
const original = { id: "original", name: "Original model", format: "gguf", installed: true };
const target = { id: "target", name: "Target model", format: "gguf", installed: true };
const originalProfile = { contextSize: 8192, loadOptions: { gpuLayers: 8 } };
const originalResident = { slotId: "slot-a", modelId: original.id, device: "GPU", gguf: originalProfile };
const threadId = "text-thread-load-restart";
const draft = "Keep this draft across a service restart.";
const loads = [];
const streams = new Set();
let liveJob = idle;
let liveStreamOpened = false;
let holdReceipt = false;
let releaseReceipt;
let statusUnavailable = false;
const { page, state, errors, close } = await fixture({
  firstRun: true,
  textStatus: {
    models: [original, target], ggufAvailable: true, supportsModelLoad: true, supportsModelUnload: true,
    supportsJobEvents: true, supportsJobPolling: true, residentModel: originalResident,
    residentModels: [originalResident], job: idle,
  },
  textJobEvents: (_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    streams.add(response);
    response.write(`data: ${JSON.stringify({ job: liveJob })}\n\n`);
    liveStreamOpened = true;
    const heartbeat = setInterval(() => response.write('data: {"heartbeat":true}\n\n'), 500);
    response.on("close", () => {
      clearInterval(heartbeat);
      streams.delete(response);
    });
  },
  legacyTextWorkspace: { activeId: threadId, threads: [
    { id: threadId, title: "Interrupted load", draft, modelId: original.id, ...originalProfile, messages: [] },
  ] },
});
const button = (name) => page.getByRole("button", { name, exact: true });
const title = (model) => button(`Chat models: ${model.name}`);
const loader = chatModelLoader(page);
const context = loader.getByRole("spinbutton", { name: /^Context length/ });
const layers = loader.getByRole("spinbutton", { name: "Layers on GPU" });
const failure = "The text runtime lost this load. Review the settings and try again.";
const restartStatus = () => {
  liveJob = idle;
  state.textStatus = { ...state.textStatus, residentModel: null, residentModels: [], job: idle };
};

try {
  await page.route("**/api/text/status", (route) => statusUnavailable
    ? route.fulfill({ status: 503, json: { error: "Text service starting." } })
    : route.fulfill({ json: state.textStatus }));
  await page.route("**/api/text/job", (route) => route.fulfill({ json: liveJob }));
  await page.route("**/api/text/models/load", async (route) => {
    const request = route.request().postDataJSON();
    loads.push(request);
    const job = {
      id: request.requestId, threadId: request.threadId, modelId: request.modelId,
      modelLoad: true, status: "running", phase: "Warming up model…", partialText: "",
    };
    if (holdReceipt) {
      await new Promise((resolve) => { releaseReceipt = resolve; });
      await route.fulfill({ status: 202, json: { textJob: job } });
      return;
    }
    liveJob = job;
    state.textStatus.job = job;
    await route.fulfill({ status: 202, json: { textJob: job } });
  });
  await page.route("**/fixture/backend-retry", async (route) => {
    restartStatus();
    await route.fulfill({ json: { ok: true } });
  });

  await title(original).click();
  await configureChatModel(page, target.name);
  await context.fill("5120");
  await chooseSelectOption(loader.getByRole("combobox", { name: "GPU offload" }), "Custom layer count");
  await layers.fill("12");
  await button("Load model").click();
  await expect(loader.getByRole("status")).toHaveText("Warming up model…");
  await expect.poll(() => liveStreamOpened).toBe(true);
  await button("Close chat model loader").click();

  // The stream stays open and sends heartbeats but the light status endpoint
  // now reports an empty runtime, as it would after a service replacement.
  statusUnavailable = true;
  restartStatus();
  await expect(title(target)).toHaveAttribute("aria-description", "Reconnecting to the model load…");
  statusUnavailable = false;
  await expect(title(target)).toHaveAttribute("aria-description", "Load failed");
  await title(target).click();
  await expect(loader.getByRole("alert")).toHaveText(failure);
  await expect(context).toHaveValue("5120");
  await expect(layers).toHaveValue("12");
  await button("Back to chat models").click();
  await expect(loader.getByRole("gridcell", { name: original.name, exact: true })).not.toHaveAccessibleDescription(/Loaded/);
  await configureChatModel(page, target.name);

  // The service can also go away before the POST returns its receipt.
  holdReceipt = true;
  await button("Load model").click();
  await expect.poll(() => typeof releaseReceipt).toBe("function");
  await expect(loader.getByRole("status")).toHaveText("Starting model load…");
  await button("Close chat model loader").click();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("fern-fixture-backend-error", {
    detail: { message: "Fern’s local service stopped unexpectedly.", stage: "running" },
  })));
  await button("Restart local service").click();
  await expect(title(target)).toHaveAttribute("aria-description", "Load failed");
  const stale = page.waitForResponse("**/api/text/models/load");
  releaseReceipt();
  await (await stale).finished();
  await title(target).click();
  await expect(loader.getByRole("alert")).toHaveText(failure);
  await expect(context).toHaveValue("5120");
  await expect(layers).toHaveValue("12");
  await expect(button("Load model")).toBeEnabled();
  await expect(button("Cancel load")).toHaveCount(0);
  await expect.poll(async () => {
    const thread = (await savedTextWorkspace(page))?.threads.find(({ id }) => id === threadId);
    return [thread?.modelId, thread?.contextSize, thread?.loadOptions, thread?.draft];
  }).toEqual([original.id, originalProfile.contextSize, originalProfile.loadOptions, draft]);

  holdReceipt = false;
  await button("Load model").click();
  await expect.poll(() => loads.length).toBe(3);
  assert.deepEqual(loads.map(({ modelId, contextSize, loadOptions }) => [modelId, contextSize, loadOptions]),
    Array(3).fill([target.id, 5120, { gpuLayers: 12 }]));
  const resident = { ...originalResident, modelId: target.id, gguf: { contextSize: 5120, loadOptions: { gpuLayers: 12 } } };
  liveJob = { ...liveJob, status: "complete", residentModel: resident, residentModels: [resident] };
  state.textStatus = { ...state.textStatus, job: liveJob, residentModel: resident, residentModels: [resident] };
  await expect(button("Use in chat")).toBeEnabled();
  await expect.poll(async () => (await savedTextWorkspace(page))?.threads.find(({ id }) => id === threadId)?.modelId).toBe(target.id);
  assert.deepEqual(errors, []);
  console.log("Interrupted model loads retain their profile across service recovery and can be retried.");
} finally {
  releaseReceipt?.();
  for (const stream of streams) stream.end();
  await close();
}
