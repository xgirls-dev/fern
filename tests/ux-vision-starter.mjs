import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const threadId = "text-thread-first-photo";
const draft = "What color is the poster?";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const photo = "chat-image-" + "a".repeat(32) + ".png";
const compact = { id: "compact", name: "Compact 0.5B", format: "gguf", bytes: 491_400_032,
  minimumFreeBytes: 1_028_270_944, installed: false };
const vision = { id: "vision", name: "Verified vision", format: "gguf", bytes: 2e9,
  minimumFreeBytes: 2_536_870_912, projectorBytes: 256e6, recommendedDevices: ["GPU"], installed: false,
  spaceShortfallBytes: 793_000_000 };
const cpuVision = { ...vision, id: "cpu-vision", name: "CPU vision", bytes: 1e9, recommendedDevices: ["CPU"] };
const experimental = { ...vision, id: "preview", name: "Experimental vision", bytes: 1.1e9, experimental: true };
const { page, state, errors, dir, close } = await fixture({
  firstRun: true, viewport: { width: 900, height: 665 },
  textStatus: { models: [], ggufAvailable: true, runtimeAvailable: false, defaultModelId: compact.id,
    recommendedModels: [compact, cpuVision, experimental, vision], job: { status: "idle", id: null } },
  legacyTextWorkspace: { activeId: threadId, threads: [{ id: threadId, title: "First photo", messages: [] }] },
});
const starter = page.getByRole("region", { name: "Starter chat model" });
const composer = page.getByRole("textbox", { name: "Message", exact: true });
const download = starter.getByRole("button", { name: "Download & start chatting", exact: true });
const send = page.getByRole("button", { name: "Send message", exact: true });
const installs = [];
let finishAttachment;

try {
  await page.route("**/references/chat-image-*.png", (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.route("**/api/text/images", async (route) => {
    await new Promise((resolve) => { finishAttachment = resolve; });
    await route.fulfill({ status: 201, json: { image: photo } }).catch(() => {});
  });
  await page.route("**/api/text/models/install", (route) => {
    const { modelId } = route.request().postDataJSON();
    installs.push(modelId);
    state.textStatus.modelInstall = { id: "setup-vision", modelId, status: "downloading", phase: "Downloading files…", error: null };
    return route.fulfill({ status: 202, json: state.textStatus });
  });
  await composer.fill(draft);
  await expect(starter).toContainText(compact.name);
  await page.getByLabel("Chat image file", { exact: true }).setInputFiles({ name: "Poster.png", mimeType: "image/png", buffer: png });
  await expect.poll(() => typeof finishAttachment).toBe("function");
  await expect(download).toBeDisabled();
  finishAttachment();
  await expect(page.getByAltText("Image to send")).toBeVisible();
  await expect(starter).toContainText(vision.name);
  await expect(download).toBeDisabled();
  await expect(download).toHaveAccessibleDescription(/2\.00 GB.*local GPU.*2\.54 GB.*Vision projector.*256 MB.*Free another 0\.80 GB/);
  await page.screenshot({ path: `${dir}/first-photo-setup.png` });
  await starter.getByRole("button", { name: "Browse models", exact: true }).click();
  await expect(page.getByRole("region", { name: "Draft setup" })).toContainText("Verified vision · 2.00 GB download");
  const visionCard = page.getByRole("article").filter({ has: page.getByRole("heading", { name: vision.name, exact: true }) });
  const modelDownload = visionCard.getByRole("button", { name: "Download", exact: true });
  await expect(modelDownload).toBeDisabled();
  await expect(visionCard).toContainText("Free another 0.80 GB to download this model.");
  assert.deepEqual(installs, []);
  delete vision.spaceShortfallBytes;
  await expect(modelDownload).toBeEnabled({ timeout: 15_000 });
  await page.getByRole("button", { name: "Return to draft", exact: true }).click();
  await expect(composer).toBeFocused();
  await expect(download).toBeEnabled();
  await download.press("Enter");
  await expect(starter.getByRole("progressbar", { name: "Verified vision download progress" })).toBeVisible();
  assert.deepEqual(installs, [vision.id]);
  assert.equal(state.textRequests.length, 0);

  state.textStatus.models = [{ ...vision, installed: true, supportsVision: true }];
  state.textStatus.recommendedModels = [compact, cpuVision, experimental, { ...vision, installed: true }];
  state.textStatus.modelInstall.status = "complete";
  await expect(composer).toHaveValue(draft);
  await expect(composer).toBeFocused();
  await expect(page.getByAltText("Image to send")).toBeVisible();
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => state.textRequests.length).toBe(1);
  assert.equal(state.textRequests[0].threadId, threadId);
  assert.equal(state.textRequests[0].modelId, vision.id);
  assert.deepEqual(state.textRequests[0].messages.at(-1), { role: "user", content: draft, image: photo });
  assert.deepEqual(errors, []);
  console.log("A fresh photo draft recommends the smallest verified vision download and keeps the attachment through explicit Send.");
} finally {
  finishAttachment?.();
  await close();
}
