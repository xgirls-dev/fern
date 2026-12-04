import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const unavailable = {
  id: "river-linked", name: "River 3B", format: "gguf", ownership: "linked", installed: false,
  path: "/old/river.gguf", error: "The model location is missing or cannot be read.",
};
const threadId = "text-thread-relink";
const draft = "Keep the rest of this draft while I locate the file.";
const history = "The earlier answer is still here.";
const destination = "/new/river.gguf";
const wrong = "/new/another-model.gguf";
const { page, state, errors, close } = await fixture({
  firstRun: true,
  viewport: { width: 800, height: 640 },
  textStatus: {
    models: [unavailable], recommendedModels: [], ggufAvailable: true,
    residentModel: { modelId: unavailable.id, backend: "vulkan", device: "GPU" },
    job: { status: "idle", id: null },
  },
  legacyTextWorkspace: {
    activeId: threadId,
    threads: [{
      id: threadId, title: "Existing river chat", modelId: unavailable.id, contextSize: 4096, draft,
      messages: [
        { id: "previous-prompt", role: "user", content: "What did I ask before?", createdAt: 1 },
        { id: "previous-reply", role: "assistant", content: history, createdAt: 2 },
      ],
    }],
  },
});

const button = (name) => page.getByRole("button", { name, exact: true });
const composer = page.getByRole("textbox", { name: "Message", exact: true });
const relinkFromChat = button("Locate model files");
const operations = [];

try {
  await page.evaluate(({ wrong, destination }) => {
    const selections = [[], [wrong], [destination]];
    window.studio.pickGgufFiles = async (purpose) => {
      if (purpose !== "relink") throw new Error("The file picker should explain that these files belong to an existing model.");
      return selections.shift();
    };
  }, { wrong, destination });
  await page.route("**/api/text/models/import", (route) => {
    const request = route.request().postDataJSON();
    operations.push(request);
    if (request.ggufPaths[0] === wrong) {
      return route.fulfill({ status: 400, json: { error: "Choose the original GGUF model." } });
    }
    const model = { ...unavailable, path: destination, installed: true, error: null };
    state.textStatus.models = [model];
    state.textStatus.residentModel = null;
    state.textStatus.residentModels = [];
    return route.fulfill({ json: { model, models: [model], residentModel: null, residentModels: [] } });
  });

  await expect(composer).toHaveValue(draft);
  await expect(button("Send message")).toBeDisabled();
  await relinkFromChat.click();
  await expect(relinkFromChat).toBeEnabled();
  assert.deepEqual(operations, []);
  await relinkFromChat.click();
  await expect(page.getByText("Choose the original GGUF model.", { exact: true })).toBeVisible();
  await expect(composer).toHaveValue(draft);
  await expect(button("Send message")).toBeDisabled();

  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Text", exact: true }).click();
  const library = page.getByRole("region", { name: "Text models", exact: true });
  await library.getByRole("button", { name: "Locate files for River 3B", exact: true }).press("Enter");
  await expect(library.getByText("Ready to load", { exact: true })).toBeVisible();
  await expect(library.getByRole("heading", { name: "Text models", exact: true })).toBeFocused();
  assert.deepEqual(operations, [
    { ggufPaths: [wrong], relinkModelId: unavailable.id },
    { ggufPaths: [destination], relinkModelId: unavailable.id },
  ]);
  assert.equal(state.textRequests.length, 0);

  await button("Expand sidebar").click();
  await button("Chat: Existing river chat").click();
  await expect(composer).toHaveValue(draft);
  await expect(page.getByText(history, { exact: true })).toBeVisible();
  await button("Send message").click();
  await expect.poll(() => state.textRequests.at(-1)?.modelId).toBe(unavailable.id);
  assert.equal(state.textRequests.at(-1).threadId, threadId);
  assert.equal(state.textRequests.at(-1).contextSize, 4096);
  assert.deepEqual(errors, []);
  console.log("Chat and Models recover a moved GGUF without changing the selected model, draft, history, or context.");
} finally {
  await close();
}
