import { chooseSelectOption } from "./select-option.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const draftId = "text-thread-first-draft";
const oldId = "text-thread-model-removed";
const automaticId = "text-thread-default-choice";
const river = { id: "river", name: "River 3B", format: "gguf", bytes: 2e9, minimumFreeBytes: 2_536_870_912,
  projectorBytes: 256e6, installed: false };
const compact = { id: "compact", name: "Compact 0.5B", format: "gguf", bytes: 491_400_032,
  minimumFreeBytes: 1_028_270_944, recommendedDevices: ["CPU"], installed: false };
const spruce = { id: "spruce", name: "Spruce 4B", format: "gguf", installed: true };
const largerDownload = { ...spruce, installed: false, bytes: 3e9 };
const unsupportedDownload = { id: "no-runtime", name: "OpenVINO 1B", bytes: 1e9, installed: false };
const retired = { id: "old", name: "Alpine 7B", format: "gguf", installed: false, error: "Model files moved outside Fern." };
const draft = "Help me write a short introduction.";
const { page, state, errors, close } = await fixture({
  firstRun: true, builtRenderer: process.env.FERN_READINESS_BUILT === "1",
  textStatus: { models: [], ggufAvailable: true, runtimeAvailable: false, defaultModelId: largerDownload.id,
    recommendedModels: [largerDownload, unsupportedDownload, river, compact], job: { status: "idle", id: null } },
  legacyTextWorkspace: { activeId: draftId,
    modelDefaults: { [spruce.id]: { contextSize: 16384, loadOptions: { gpuLayers: 18 } } },
    threads: [
    { id: draftId, title: "First draft", messages: [] },
    { id: oldId, title: "Existing chat", modelId: retired.id, draft: "Keep this follow-up.", messages: [
      { id: "saved-user", role: "user", content: "An earlier prompt.", createdAt: 1 },
      { id: "saved-assistant", role: "assistant", content: "An earlier reply.", createdAt: 2 },
    ] },
    { id: automaticId, title: "Automatic model", draft: "Pick a usable default.", messages: [] },
  ] },
});

const button = (name) => page.getByRole("button", { name, exact: true });
const message = page.getByRole("textbox", { name: "Message", exact: true });
const setup = page.getByRole("region", { name: "Draft setup" });
const modelReadiness = page.locator(".text-model-readiness, .text-ftue-card");
let delayCatalog = true;
let catalogOffline = true;
let openCatalog;

try {
  await page.route("**/api/text/status", async (route) => {
    if (delayCatalog) await new Promise((resolve) => { openCatalog = resolve; });
    return catalogOffline ? route.fulfill({ status: 503, json: { error: "The local runtime did not respond." } })
      : route.fulfill({ json: state.textStatus });
  });
  await page.route("**/api/text/models/install", (route) => {
    assert.equal(route.request().postDataJSON().modelId, compact.id);
    state.textStatus.modelInstall = { id: "download-1", modelId: compact.id, status: "downloading", phase: "Downloading model files…", error: null };
    return route.fulfill({ status: 202, json: state.textStatus });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("Checking local models…", { exact: true })).toHaveCount(1);
  await expect(button("Browse models")).toHaveCount(0);
  await message.fill(draft);
  await expect(button("Send message")).toBeDisabled();
  await expect.poll(() => typeof openCatalog).toBe("function");
  delayCatalog = false;
  openCatalog();
  await expect(modelReadiness.getByRole("alert")).toContainText("The local runtime did not respond.");
  await expect(button("Browse models")).toHaveCount(0);
  catalogOffline = false;
  await button("Retry checking models").click();
  await expect(button("Browse models")).toBeVisible();
  await button("Browse models").click();
  await expect(setup).toBeVisible();
  const cardFor = (name) => page.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const download = cardFor(river.name).getByRole("button", { name: "Download", exact: true });
  const compactCard = cardFor(compact.name);
  const downloadCompact = compactCard.getByRole("button", { name: "Download", exact: true });
  await expect(setup).toContainText("River 3B · 2.00 GB download");
  await expect(cardFor(river.name)).toContainText("Recommended");
  await expect(compactCard).not.toContainText("Recommended");
  await compactCard.getByRole("button", { name: "Details", exact: true }).click();
  await expect(downloadCompact).toHaveAccessibleDescription(/Download\s+491 MB\s+Verified on\s+CPU/);
  await expect(cardFor(largerDownload.name)).not.toContainText("Recommended");
  await cardFor(unsupportedDownload.name).getByRole("button", { name: "Details", exact: true }).click();
  await expect(cardFor(unsupportedDownload.name)).toContainText("The OpenVINO text runtime is unavailable.");
  await expect(cardFor(unsupportedDownload.name).getByRole("button", { name: "Download", exact: true })).toHaveCount(0);
  await cardFor(river.name).getByRole("button", { name: "Details", exact: true }).click();
  await expect(download).toHaveAccessibleDescription(/Download\s+2\.00 GB\s+Device\s+Intel GPU/);
  await expect(download).toHaveAccessibleDescription(/Free space\s+2\.54 GB for a fresh install/);
  await expect(download).toHaveAccessibleDescription(/Vision projector\s+·\s+256 MB/);
  assert.equal(state.textStatus.modelInstall, undefined, "Opening model setup should leave downloading to the user");
  await page.setViewportSize({ width: 800, height: 640 });
  await expect.poll(() => download.locator("xpath=ancestor::article").evaluate((card) => {
    const details = card.querySelector("dl");
    return details.scrollWidth <= details.clientWidth && card.scrollWidth <= card.clientWidth;
  })).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await button("Settings").click();
  await page.locator(".settings-rail").getByRole("button", { name: "General", exact: true }).click();
  await chooseSelectOption(page.getByLabel("Generation device", { exact: true }), "CPU");
  if (await button("Expand sidebar").isVisible()) await button("Expand sidebar").click();
  await button("Chat: First draft").click();
  await expect(message).toHaveValue(draft);
  await button("Browse models").click();
  await expect(compactCard).toContainText("Recommended");
  await expect(setup).toContainText("Compact 0.5B · 491 MB download");
  const compactDetails = compactCard.getByRole("button", { name: "Details", exact: true });
  if (await compactDetails.isVisible()) await compactDetails.click();
  await expect(downloadCompact).toHaveAccessibleDescription(/1\.03 GB for a fresh install/);
  await expect(downloadCompact).not.toHaveAccessibleDescription(/Vision projector/);
  await downloadCompact.click();
  await expect(page.getByRole("progressbar", { name: "Text model installation" })).toBeVisible();
  await button("Return to draft").click();
  await expect(message).toHaveValue(draft);
  await expect(message).toBeFocused();
  await expect(modelReadiness).toContainText(compact.name);
  await expect(modelReadiness).toContainText("Downloading model files…");
  await expect(button("Browse models")).toHaveCount(0);
  await expect(button("Send message")).toBeDisabled();
  await page.reload();
  await expect(message).toHaveValue(draft);
  await expect(button("View in Models")).toBeVisible();
  assert.equal(state.textRequests.length, 0);

  state.textStatus.modelInstall = { ...state.textStatus.modelInstall, status: "failed", error: "The download was interrupted." };
  await expect(modelReadiness.getByRole("alert")).toContainText("The download was interrupted.");
  await button("Browse models").click();
  await downloadCompact.click();
  await expect(page.getByRole("progressbar", { name: "Text model installation" })).toBeVisible();
  await button("Return to draft").click();
  await button("View in Models").focus();
  await expect(button("View in Models")).toBeFocused();
  state.textStatus.defaultModelId = compact.id;
  state.textStatus.recommendedModels = [{ ...compact, installed: true }];
  state.textStatus.models = [{ ...compact, installed: true }, spruce, retired];
  state.textStatus.modelInstall = { ...state.textStatus.modelInstall, status: "complete" };
  await expect(message).toBeFocused();
  await expect(button("Send message")).toBeEnabled();
  await button("Text model: Compact 0.5B").click();
  const modelDialog = page.getByRole("dialog", { name: "Chat model loader", exact: true });
  await expect(modelDialog).toBeVisible();
  await modelDialog.getByRole("button", { name: spruce.name, exact: true }).click();
  await expect(modelDialog).toHaveCount(0);
  await expect(message).toHaveValue(draft);
  await expect(button("Text model: Spruce 4B")).toBeVisible();
  await expect.poll(async () => (await savedTextWorkspace(page))?.threads.find(({ id }) => id === draftId))
    .toMatchObject({ modelId: spruce.id, contextSize: 16384, loadOptions: { gpuLayers: 18 } });
  assert.equal(state.textRequests.length, 0);

  await button("Chat: Existing chat").click();
  await expect(message).toHaveValue("Keep this follow-up.");
  await expect(page.getByText("An earlier reply.", { exact: true })).toBeVisible();
  await expect(modelReadiness).toContainText("Alpine 7B is unavailable.");
  await expect(modelReadiness).toContainText("Model files moved outside Fern.");
  await button("Choose another model").click();
  const loader = page.getByRole("dialog", { name: "Chat model loader", exact: true });
  await expect(loader).toBeVisible();
  await loader.getByRole("button", { name: compact.name, exact: true }).click();
  await expect(loader).toHaveCount(0);
  await expect(message).toHaveValue("Keep this follow-up.");
  await expect(button("Text model: Compact 0.5B")).toBeVisible();
  await expect(modelReadiness).toHaveCount(0);
  await button("Chat: First draft").click();
  await expect(message).toHaveValue(draft);
  await expect(button("Text model: Spruce 4B")).toBeVisible();

  const unavailableDefault = { id: "default-openvino", name: "OpenVINO default", installed: true };
  state.textStatus.models = [unavailableDefault, spruce];
  state.textStatus.defaultModelId = unavailableDefault.id;
  await button("Chat: Automatic model").click();
  await expect(page.getByRole("log").getByText("Pick a usable default.", { exact: true })).toHaveCount(0);
  await expect(message).toHaveValue("Pick a usable default.");
  await expect(button("Text model: Spruce 4B")).toBeVisible();
  await button("Text model: Spruce 4B").click();
  await expect(page.getByRole("gridcell", { name: "OpenVINO default", exact: true })).toHaveAccessibleDescription(/Runtime unavailable/);
  await page.keyboard.press("Escape");
  await button("Send message").click();
  await expect.poll(() => state.textRequests.map((request) => request.modelId)).toEqual([spruce.id]);
  assert.equal(state.textRequests[0].device, "CPU");
  assert.deepEqual(errors, []);
  console.log("Model checking and failed downloads are recoverable, drafts survive setup, and model choice stays scoped to its chat.");
} finally {
  openCatalog?.();
  await close();
}
