import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chatModelLoader } from "./chat-model-loader.mjs";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const qwen = { id: "qwen", name: "Qwen", format: "gguf", installed: true, blockCount: 24 };
const gemma = { id: "gemma", name: "Gemma", format: "gguf", installed: true, blockCount: 42 };
const residents = [qwen, gemma].map((model, index) => ({
  modelId: model.id, slotId: index ? "slot-b" : "slot-a", backend: "vulkan", device: "GPU",
  gguf: { contextSize: 4096, loadOptions: { gpuLayers: 16 } },
}));
const thread = {
  id: "text-thread-picker-unload", title: "Unload from picker", modelId: qwen.id, contextSize: 4096,
  draft: "Keep this draft.", messages: [],
};
const { page, state, close, errors } = await fixture({
  firstRun: true, textStatus: {
    models: [qwen, gemma], ggufAvailable: true, supportsModelLoad: true, supportsModelUnload: true,
    residentModel: residents[0], residentModels: residents, job: { id: null, status: "idle" },
  },
  legacyTextWorkspace: { activeId: thread.id, threads: [thread] },
});
const { promise: canReject, resolve: rejectUnload } = Promise.withResolvers();
const unloads = [];
const loader = chatModelLoader(page);
const search = loader.getByRole("combobox", { name: "Search chat models" });

try {
  await page.route("**/api/text/models/unload", async (route) => {
    unloads.push(route.request().postDataJSON());
    if (unloads.length === 1) {
      await canReject;
      return route.fulfill({ status: 409, json: { error: "Wait for the model load in this slot to finish before unloading it." } });
    }
    state.textStatus.residentModels = [residents[0]];
    return route.fulfill({ json: { residentModel: residents[0], residentModels: state.textStatus.residentModels } });
  });

  await page.getByRole("button", { name: "Chat models: Qwen", exact: true }).click();
  const qwenRow = loader.getByRole("gridcell", { name: "Qwen", exact: true });
  const gemmaRow = loader.getByRole("gridcell", { name: "Gemma", exact: true });
  await expect(qwenRow).toHaveAccessibleDescription(/Loaded in Slot A/);
  await expect(gemmaRow).toHaveAccessibleDescription(/Loaded in Slot B/);
  await search.fill("gemma");
  const unload = loader.getByRole("button", { name: "Unload Gemma", exact: true });
  await page.keyboard.press("Tab");
  await expect(loader.getByRole("button", { name: "Close chat model loader" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(unload).toBeFocused();
  await unload.press("Enter");
  await expect(search).toBeFocused();
  await expect(loader.getByRole("status")).toHaveText("Unloading Gemma…");
  await expect(unload).toBeDisabled();
  await expect.poll(() => unloads.length).toBe(1);
  rejectUnload();
  await expect(loader.getByRole("alert")).toContainText("Wait for the model load in this slot");
  await expect(gemmaRow).toHaveAccessibleDescription(/Loaded in Slot B/);
  await unload.click();
  await expect(unload).toHaveCount(0);
  await expect(loader.getByRole("alert")).toHaveCount(0);
  await expect(search).toHaveValue("gemma");
  await expect(search).toBeFocused();
  await expect(gemmaRow).toHaveAccessibleDescription(/Ready to load/);
  await search.fill("");
  await expect(qwenRow).toHaveAccessibleDescription(/Loaded in Slot A/);
  assert.deepEqual(unloads, [{ modelId: gemma.id }, { modelId: gemma.id }]);

  await search.press("Escape");
  await expect(loader).toHaveCount(0);
  const chat = (await savedTextWorkspace(page)).threads.find(({ id }) => id === thread.id);
  assert.deepEqual([chat.modelId, chat.contextSize, chat.draft], [qwen.id, 4096, thread.draft]);
  assert.deepEqual(errors, []);
  console.log("Picker unload preserves keyboard focus, recovers from a rejection, and leaves the other slot warm.");
} finally {
  rejectUnload();
  await close();
}
