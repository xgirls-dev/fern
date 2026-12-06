import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const model = { id: "river", name: "River 3B", format: "gguf", bytes: 2e9, installed: false };
const preview = { id: "qwen4-35b-a3b-openvino", name: "Qwen4-35B-A3B · OpenVINO INT4", format: "openvino-vlm",
  bytes: 40_438_401_755, minimumFreeBytes: 41_780_579_035, installed: false,
  recommendedDevices: ["GPU"], supportsVision: true, experimental: true };
const draft = "Keep my first chat draft.";
const { page, state, errors, close } = await fixture({
  firstRun: true,
  legacyTextWorkspace: { activeId: "text-thread-paused-install", threads: [
    { id: "text-thread-paused-install", title: "First chat", draft, messages: [] },
  ] },
  textStatus: { models: [], recommendedModels: [model, preview], defaultModelId: model.id, ggufAvailable: true, runtimeAvailable: true,
    job: { id: null, status: "idle" } },
});

const button = (name) => page.getByRole("button", { name, exact: true });
const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name: model.name, exact: true }) });
const composer = page.getByRole("textbox", { name: "Message", exact: true });
let installs = 0;
const pauseIds = [];
const setPhase = (status, phase, transferProgress = state.textStatus.modelInstall.transferProgress) => {
  state.textStatus.modelInstall = { ...state.textStatus.modelInstall, status, phase, transferProgress };
};

try {
  await page.route("**/api/text/models/install", (route) => {
    assert.equal(route.request().postDataJSON().modelId, model.id);
    state.textStatus.modelInstall = { id: "install-" + (++installs), modelId: model.id,
      status: "downloading", phase: installs === 1 ? "Downloading weights…" : "Resuming weights…", error: null };
    return route.fulfill({ status: 202, json: state.textStatus });
  });
  await page.route("**/api/text/models/install/pause", (route) => {
    pauseIds.push(route.request().postDataJSON().jobId);
    setPhase("pausing", "Pausing download…");
    return route.fulfill({ status: 202, json: { modelInstall: state.textStatus.modelInstall } });
  });
  await expect(composer).toHaveValue(draft);
  await button("Browse models").click();
  const previewCard = page.getByRole("article").filter({ has: page.getByRole("heading", { name: preview.name, exact: true }) });
  await expect(previewCard).toContainText("40.44 GB · OpenVINO · Chat & vision · Experimental");
  await previewCard.getByRole("button", { name: "Details", exact: true }).click();
  await expect(previewCard).toContainText("Target device");
  await expect(previewCard).toContainText("Vision, tokenizer, and a dedicated OpenVINO runtime");
  await expect(previewCard.getByText("Verified on", { exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Download", exact: true }).click();
  const download = page.getByRole("button", { name: /^Model download in progress:/ });
  await expect(download.locator(".spinner")).toBeVisible();
  setPhase("downloading", "Downloading vision projector · 100%", { receivedBytes: 7e8, totalBytes: 2e9 });
  await expect(download).toContainText("35%");
  await expect(download).not.toContainText("100%");
  await expect(download.locator(".spinner")).toHaveCount(0);
  await expect(card.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "35");
  await button("Return to draft").click();
  const starter = page.getByRole("region", { name: "Starter chat model" });
  await expect(starter.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "35");
  await starter.getByRole("button", { name: "View in Models", exact: true }).click();
  setPhase("downloading", "Verifying vision projector…");
  await expect(download).toContainText("Verifying River 3B");
  await expect(download).toContainText("35%");
  const pause = card.getByRole("button", { name: "Pause download", exact: true });
  await pause.press("Enter");
  const pausing = card.getByRole("button", { name: "Pausing…", exact: true });
  await expect(pausing).toBeDisabled();
  await expect(pausing).toBeFocused();
  await pausing.press("Enter");
  assert.deepEqual(pauseIds, ["install-1"]);
  await expect(card.getByRole("progressbar")).toBeVisible();

  setPhase("paused", "Download paused.");
  model.hasPartialDownload = true;
  const resume = card.getByRole("button", { name: "Resume download", exact: true });
  await expect(resume).toBeFocused();
  await expect(resume).toBeEnabled();
  await expect(card).toContainText("Downloaded files are kept");
  await expect(card.getByRole("progressbar")).toHaveCount(0);
  await button("Return to draft").click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue(draft);
  await expect(button("Send message")).toBeDisabled();
  await expect(button("Resume download")).toBeVisible();
  assert.equal(state.textRequests.length, 0);

  // A new backend process sees staged bytes even when its live install record is gone.
  state.textStatus.modelInstall = { id: null, status: "idle", phase: null, error: null };
  await page.reload();
  await expect(composer).toHaveValue(draft, { timeout: 15_000 });
  await button("Browse models").click();
  await resume.click();
  await expect.poll(() => installs).toBe(2);
  await expect(card).toContainText("Resuming weights…");
  await expect(pause).toBeVisible();
  setPhase("preparing", "Preparing downloaded model files…", { receivedBytes: 2e9, totalBytes: 2e9 });
  await expect(card).toContainText("Preparing downloaded model files…");
  await expect(pause).toHaveCount(0);
  await expect(card.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
  await expect(resume).toHaveCount(0);
  model.installed = true;
  state.textStatus.models = [model];
  setPhase("complete", "Installed and verified.");
  await button("Use model in draft").click();
  await expect(composer).toHaveValue(draft);
  await expect(composer).toBeFocused();
  await expect(button("Send message")).toBeEnabled();
  assert.equal(state.textRequests.length, 0);
  assert.deepEqual(errors, []);
  console.log("Model setup preserves focus and drafts while pausing, resuming after reload, and preparing files.");
} finally {
  await close();
}
