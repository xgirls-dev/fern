import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { configureChatModel } from "./chat-model-loader.mjs";
import { chooseSelectOption } from "./select-option.mjs";
import { chooseMessageAction, fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const model = { id: "local", name: "Local OpenVINO", format: "openvino", installed: true };
const threadId = "text-thread-gpu-recovery";
const firstPrompt = "Summarize the workshop.";
const nextDraft = "Keep this follow-up in the composer.";
const error = "Auto requires a supported GPU. Choose CPU explicitly if you want CPU inference.";
const { page, state, errors, dir, close } = await fixture({
  firstRun: true, viewport: { width: 864, height: 620 },
  textStatus: { models: [model], runtimeAvailable: true, supportsModelLoad: true, supportsJobPolling: true,
    job: { id: null, status: "idle" } },
  legacyTextWorkspace: { activeId: threadId, threads: [{ id: threadId, title: "Workshop", draft: firstPrompt,
    modelId: model.id, messages: [] }] },
});
const button = (name, root = page) => root.getByRole("button", { name, exact: true });
const composer = page.getByRole("textbox", { name: "Message", exact: true });
const loader = page.getByRole("dialog", { name: "Chat model loader", exact: true });
const device = page.getByRole("combobox", { name: "Generation device", exact: true });
const reply = page.getByRole("article", { name: "Model response", exact: true }).last();
const loads = [];

try {
  await page.route("**/api/text/job", route => route.fulfill({ json: state.textStatus.job }));
  await page.route("**/api/text/models/load", route => {
    const request = route.request().postDataJSON();
    loads.push(request);
    state.textStatus.job = {
      id: request.requestId, threadId: request.threadId, modelId: request.modelId, modelLoad: true,
      status: "running", phase: "Loading model…", partialText: "", startedAt: Date.now() / 1000,
    };
    return route.fulfill({ status: 202, json: { textJob: state.textStatus.job } });
  });
  await expect(composer).toHaveValue(firstPrompt);
  await button("Chat models: Local OpenVINO").press("Enter");
  await configureChatModel(page, model.name);
  await button("Load model", loader).press("Enter");
  await expect.poll(() => loads.length).toBe(1);
  assert.equal(loads[0].device, "AUTO");
  state.textStatus.job = { ...state.textStatus.job, status: "failed", errorCode: "gpu-unavailable",
    error, finishedAt: Date.now() / 1000 };
  await expect(loader.getByRole("alert")).toContainText(error);
  await button("Open compute settings", loader).press("Enter");
  await expect(loader).toHaveCount(0);
  await expect(device).toBeFocused();
  await expect(device).toContainText("Available GPU");
  await button("Return to chat").press("Enter");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue(firstPrompt);

  await button("Send message").press("Enter");
  await expect.poll(() => state.textRequests.length).toBe(1);
  await composer.fill(nextDraft);
  // A historical reply can carry only OpenVINO's plain error message.
  state.textStatus.job = { ...state.textStatus.job, status: "failed", errorCode: null,
    error, partialText: "", finishedAt: Date.now() / 1000 };
  await expect(reply).toContainText(error);
  const recovery = button("Open compute settings", reply);
  await expect(recovery).toBeVisible();
  await expect.poll(async () => (await savedTextWorkspace(page))?.threads.find(thread => thread.id === threadId)?.messages.at(-1)?.errorCode)
    .toBe("gpu-unavailable");
  await page.reload();
  await expect(composer).toHaveValue(nextDraft);
  await expect(recovery).toBeVisible();
  await recovery.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${dir}/chat-gpu-unavailable.png` });
  await recovery.press("Enter");
  await expect(device).toBeFocused();
  await chooseSelectOption(device, "CPU");
  await button("Return to chat").press("Enter");
  await expect(composer).toHaveValue(nextDraft);
  await expect(composer).toBeFocused();
  await expect(recovery).toHaveCount(0);
  assert.equal(state.textRequests.length, 1);
  assert.equal(loads.length, 1);

  await button("Retry response", reply).press("Enter");
  await expect.poll(() => state.textRequests.length).toBe(2);
  assert.deepEqual(state.textRequests.map(request => request.device), ["AUTO", "CPU"]);
  assert.deepEqual(state.textRequests[1].messages, state.textRequests[0].messages);
  assert.equal(state.textRequests[1].threadId, threadId);
  state.textStatus.job = { ...state.textStatus.job, status: "complete", partialText: "Workshop summary.", finishedAt: Date.now() / 1000 };
  await expect(reply).toContainText("Workshop summary.");
  await expect(composer).toHaveValue(nextDraft);

  await reply.getByRole("button", { name: "Previous response version", exact: true }).press("Enter");
  await expect(reply).toContainText(error);
  await page.evaluate(() => { window.studio.copyText = async text => { window.copiedGpuDiagnostics = text; }; });
  await chooseMessageAction(reply, "Copy reply diagnostics");
  await expect.poll(() => page.evaluate(() => window.copiedGpuDiagnostics)).toContain("Failure code: gpu-unavailable");
  assert.deepEqual(errors, []);
  console.log("Chat model loading and replies open Compute without changing the device or sending a draft.");
} finally {
  await close();
}
