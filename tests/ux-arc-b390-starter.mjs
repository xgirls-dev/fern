import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const threadId = "text-thread-arc-starter";
const draft = "Write a short reply about local AI.";
const compact = {
  id: "qwen2.5-0.5b-instruct-gguf", name: "Qwen2.5 0.5B Instruct", format: "gguf",
  bytes: 491_400_032, minimumFreeBytes: 1_028_270_944, recommendedDevices: ["CPU"], installed: false,
};
const arcStarter = { ...compact, recommendedDevices: ["CPU", "GPU"], verifiedGpuName: "Intel Arc B390" };
const larger = {
  id: "qwen3-4b-instruct-2507", name: "Qwen3 4B Instruct 2507", format: "OpenVINO export",
  bytes: 4_044_592_284, installed: false,
};
const { page, state, errors, close } = await fixture({
  firstRun: true, viewport: { width: 864, height: 620 },
  legacyTextWorkspace: { activeId: threadId, threads: [{ id: threadId, title: "First Arc chat", messages: [] }] },
  textStatus: {
    models: [], ggufAvailable: true, runtimeAvailable: true, checkingStarterGpu: true, defaultModelId: larger.id,
    recommendedModels: [larger, compact], job: { status: "idle", id: null },
  },
});

const button = (name) => page.getByRole("button", { name, exact: true });
const composer = page.getByRole("textbox", { name: "Message", exact: true });
const starter = page.getByRole("region", { name: "Starter chat model" });
const setup = page.getByRole("region", { name: "Draft setup" });
const downloads = [];

try {
  await page.route("**/api/text/models/install", route => {
    const { modelId } = route.request().postDataJSON();
    downloads.push(modelId);
    state.textStatus.modelInstall = { id: "arc-setup", modelId, status: "downloading", phase: "Downloading model files…" };
    return route.fulfill({ status: 202, json: state.textStatus });
  });
  await composer.fill(draft);
  await expect(page.getByText("Checking GPU compatibility…", { exact: true })).toBeVisible();
  await expect(starter).toHaveCount(0);
  await expect(button("Send message")).toBeDisabled();

  state.textStatus.checkingStarterGpu = false;
  await expect(starter).toContainText(larger.name);
  await expect(starter).not.toContainText(compact.name);

  state.textStatus.recommendedModels = [larger, arcStarter];
  await expect(starter).toContainText(compact.name);
  await expect(button("Download & start chatting")).toHaveAccessibleDescription(/491 MB.*Intel Arc B390.*1\.03 GB/);
  await button("Browse models").press("Enter");
  await expect(setup).toContainText("Qwen2.5 0.5B Instruct · 491 MB download");
  const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name: compact.name, exact: true }) });
  await expect(card).toContainText("Recommended");
  await card.getByRole("button", { name: "Details", exact: true }).press("Enter");
  await expect(card.getByRole("button", { name: "Download", exact: true }))
    .toHaveAccessibleDescription(/Verified on\s+CPU, Intel Arc B390/);
  await button("Return to draft").press("Enter");
  await expect(composer).toHaveValue(draft);
  await expect(composer).toBeFocused();
  await button("Download & start chatting").press("Enter");
  await expect(starter.getByRole("progressbar")).toBeVisible();
  assert.deepEqual(downloads, [arcStarter.id]);

  state.textStatus.models = [{ ...arcStarter, installed: true }];
  state.textStatus.recommendedModels = [larger, { ...arcStarter, installed: true }];
  state.textStatus.modelInstall.status = "complete";
  await expect(composer).toHaveValue(draft);
  await expect(composer).toBeFocused();
  await expect(button("Send message")).toBeEnabled();
  assert.equal(state.textRequests.length, 0);
  await button("Send message").press("Enter");
  await expect.poll(() => state.textRequests.length).toBe(1);
  const [request] = state.textRequests;
  assert.equal(request.threadId, threadId);
  assert.equal(request.modelId, arcStarter.id);
  assert.equal(request.device, "AUTO");
  assert.equal(request.messages.at(-1).content, draft);
  assert.deepEqual(errors, []);
  console.log("Arc B390 starter waits for the driver check and returns to the preserved draft.");
} finally {
  await close();
}
