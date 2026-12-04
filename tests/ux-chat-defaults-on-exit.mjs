import { chatModelLoader } from "./chat-model-loader.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";
import { chooseSelectOption } from "./select-option.mjs";

const model = { id: "gemma", name: "Gemma", installed: true, format: "gguf", maxContextSize: 65536, blockCount: 42 };
const otherModel = { contextSize: 12288, maxNewTokens: 1024 };
const chat = { id: "text-thread-defaults", title: "Model defaults", modelId: model.id, contextSize: 24789, maxNewTokens: 15100, messages: [] };
const { page, close, errors, state } = await fixture({
  firstRun: true,
  textStatus: { models: [model], defaultModelId: model.id, ggufAvailable: true, supportsModelLoad: true, job: { id: null, status: "idle" } },
  legacyTextWorkspace: { activeId: chat.id, threads: [chat], modelDefaults: { gemma: { contextSize: 16384 }, other: otherModel } },
});
const button = (name) => page.getByRole("button", { name, exact: true });
const loader = chatModelLoader(page);
const context = loader.getByRole("spinbutton", { name: /^Context length/ });
const output = page.getByRole("spinbutton", { name: /^Maximum output/ });
const settings = async () => {
  if (await context.isVisible()) return;
  const inspector = page.getByRole("complementary", { name: "Chat settings panel" });
  if (!(await inspector.isVisible())) await button("Chat settings").click();
  await button("Configure chat model").click();
};
const blockSaves = () => page.evaluate(() => { window.failChatHeaderWrite = true; });
const diskDefaults = async () => (await savedTextWorkspace(page))?.modelDefaults;
const exitCheckpoint = () => page.evaluate(() => localStorage.getItem("fern-text-model-defaults-checkpoint:v1"));
const checkpointFailedSave = async (value) => {
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  await expect.poll(async () => JSON.parse(await exitCheckpoint())).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: model.id, value: value === null ? null : expect.objectContaining(value) }),
  ]));
};

try {
  await expect.poll(async () => (await diskDefaults())?.gemma?.contextSize).toBe(16384);
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const newerWrite = typeof window.newerContext === "number" && value.modelDefaults?.gemma?.contextSize === window.newerContext;
      if (window.failChatHeaderWrite && this.transaction.db.name === "fern-text-workspace" && key === "header" && !newerWrite) {
        throw new DOMException("Fixture interrupted the workspace header write", "AbortError");
      }
      return put.apply(this, arguments);
    };
  });
  await page.reload();
  await settings();
  await expect(context).toHaveValue("24789");
  await blockSaves();
  await button("Save as default").click();
  await button("Close chat model loader").click();
  await expect(button("Retry saving chats")).toBeVisible();
  assert.equal((await diskDefaults()).gemma.contextSize, 16384);
  await checkpointFailedSave({ contextSize: 24789 });
  await page.reload();
  await expect.poll(async () => (await diskDefaults())?.gemma?.contextSize).toBe(24789);
  await expect.poll(exitCheckpoint).toBeNull();
  assert.equal((await diskDefaults()).other.contextSize, otherModel.contextSize);

  await page.locator(".sidebar-new-button").click();
  await page.getByRole("menuitem", { name: "Chat", exact: true }).click();
  await expect(page.getByRole("heading", { name: "New text thread", exact: true })).toBeVisible();
  await settings();
  await expect(context).toHaveValue("24789");
  await button("Close chat model loader").click();
  await expect(output).toHaveValue("15100");
  await settings();
  await expect.poll(async () => (await savedTextWorkspace(page))?.activeId).not.toBe(chat.id);
  await blockSaves();
  await button("Clear default").click();
  await button("Close chat model loader").click();
  await expect(button("Retry saving chats")).toBeVisible();
  assert.equal((await diskDefaults()).gemma.contextSize, 24789);
  await checkpointFailedSave(null);
  await page.reload();
  await expect.poll(async () => (await diskDefaults())?.gemma).toBeUndefined();
  await expect.poll(exitCheckpoint).toBeNull();
  assert.equal((await diskDefaults()).other.contextSize, otherModel.contextSize);
  await settings();
  await expect(button("Clear default")).toHaveCount(0);
  await expect(context).toHaveValue("24789");
  await blockSaves();
  await button("Save as default").click();
  await button("Close chat model loader").click();
  await expect(button("Retry saving chats")).toBeVisible();
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    window.newerContext = 32768;
  });
  await expect.poll(exitCheckpoint).not.toBeNull();
  const workspace = await savedTextWorkspace(page);
  await savedTextWorkspace(page, { ...workspace, modelDefaults: { ...workspace.modelDefaults,
    gemma: { contextSize: 32768, temperature: 0.34, maxNewTokens: 833 } } });
  await page.reload();
  await settings();
  assert.equal((await diskDefaults()).gemma.contextSize, 32768);
  await expect.poll(exitCheckpoint).toBeNull();

  await expect(context).toHaveValue("24789");
  const priorChatId = (await savedTextWorkspace(page)).activeId;
  const priorChat = (await savedTextWorkspace(page)).threads.find(({ id }) => id === priorChatId);
  await button("Close chat model loader").click();
  const loads = [];
  await page.route("**/api/text/models/load", (route) => {
    loads.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { error: "Unexpected model load." } });
  });
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Text", exact: true }).click();
  const editDefaults = button("Edit load defaults for Gemma");
  const defaultsEditor = page.getByRole("dialog", { name: "Model load defaults" });
  const defaultContext = defaultsEditor.getByRole("spinbutton", { name: "Context length (tokens)" });
  await editDefaults.click();
  await expect(defaultContext).toHaveValue("32768");
  await expect(defaultContext).toBeFocused();
  await expect(defaultsEditor.getByRole("button", { name: /^(Load model|Use on next reply|Unload model)$/ })).toHaveCount(0);
  await defaultContext.fill("57344");
  await button("Reset load settings").click();
  await expect(defaultContext).toHaveValue("8192");
  await defaultContext.fill("0");
  await defaultContext.press("Tab");
  await expect(defaultContext).toHaveValue("0");
  await expect(button("Save defaults")).toBeDisabled();
  await button("Reset load settings").click();
  await expect(defaultContext).toHaveValue("8192");
  await expect(button("Save defaults")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(editDefaults).toBeFocused();
  assert.equal((await diskDefaults()).gemma.contextSize, 32768);

  await editDefaults.click();
  await defaultContext.fill("20480");
  await chooseSelectOption(defaultsEditor.getByRole("combobox", { name: "GPU offload" }), "Custom layer count");
  await defaultsEditor.getByRole("spinbutton", { name: "Layers on GPU" }).fill("13");
  await button("Save defaults").click();
  await expect(defaultsEditor).toHaveCount(0);
  await expect(editDefaults).toBeFocused();
  await expect.poll(async () => (await diskDefaults()).gemma).toMatchObject({
    contextSize: 20480, temperature: 0.34, maxNewTokens: 833, loadOptions: { gpuLayers: 13 },
  });
  assert.equal((await diskDefaults()).other.contextSize, otherModel.contextSize);
  const unchangedChat = (await savedTextWorkspace(page)).threads.find(({ id }) => id === priorChatId);
  assert.equal(unchangedChat.contextSize, priorChat.contextSize);
  assert.equal(unchangedChat.maxNewTokens, priorChat.maxNewTokens);
  assert.deepEqual(unchangedChat.loadOptions, priorChat.loadOptions);

  await page.locator(".sidebar-new-button").click();
  await page.getByRole("menuitem", { name: "Chat", exact: true }).click();
  await settings();
  await expect(context).toHaveValue("20480");
  await expect(loader.getByRole("spinbutton", { name: "Layers on GPU" })).toHaveValue("13");
  await button("Close chat model loader").click();
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Try the saved profile.");
  await button("Send message").click();
  await expect.poll(() => state.textRequests.length).toBe(1);
  const [replyRequest] = state.textRequests;
  assert.equal(replyRequest.contextSize, 20480);
  assert.deepEqual(replyRequest.loadOptions, { gpuLayers: 13 });
  assert.equal(replyRequest.temperature, 0.34);
  assert.deepEqual(loads, []);
  assert.deepEqual(errors, []);
  console.log("Load defaults survive interrupted saves and library edits reach new chats while preserving existing settings.");
} finally {
  await close();
}
