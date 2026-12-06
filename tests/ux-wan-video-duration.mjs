import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chooseSelectOption } from "./select-option.mjs";
import { fixture } from "./ui-fixture.mjs";

const { page, errors, close } = await fixture({ firstRun: true, viewport: { width: 800, height: 740 } });
const model = { id: "wan22-turbo", installed: true, label: "Wan 2.2 Turbo",
  runtimeReady: true, runtimeNote: "Vulkan · Intel GPU", platformSupported: true,
  videoFormat: { width: 544, height: 704, fps: 16, defaultFrames: 21, defaultSteps: 6,
    dimensionStep: 32, frameOptions: [21, 65, 81, 97, 113, 129, 145, 161] } };
const ltx = { ...model, id: "ltx23-distilled", label: "LTX-2.3 Distilled · Light",
  videoFormat: { width: 512, height: 320, fps: 24, defaultFrames: 49, defaultSteps: 4, frameOptions: [25, 49],
    requiresReferenceImage: false, supportsAudio: true, dimensionStep: 32,
    qualityPresets: [
      { id: "fast", label: "Draft", steps: 4, targetPixels: 114688 },
      { id: "balanced", label: "Standard", steps: 4, targetPixels: 163840 },
      { id: "high", label: "HD", steps: 8, targetPixels: 393216 },
    ] } };
let job = { id: null, status: "idle", phase: null, output: null, error: null };
const idle = job;
const requested = [];
const wanSizes = [];
const ltxSteps = [];
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+uR1ZVwAAAABJRU5ErkJggg==", "base64");

try {
  await page.route("**/api/video/status*", (route) => route.fulfill({ json: { job, model, models: [model, ltx], clips: [] } }));
  await page.route("**/api/video/generate", (route) => {
    const request = route.request().postDataJSON();
    const { frames, threadId, requestId } = request;
    if (request.model === ltx.id) ltxSteps.push(request.steps);
    else {
      requested.push(frames);
      wanSizes.push([request.width, request.height]);
    }
    job = { ...idle, id: requestId, threadId, status: "running", phase: "Generating frames on Intel GPU…" };
    return route.fulfill({ status: 202, json: { job } });
  });
  await page.route("**/api/video/stop", (route) => {
    job = { ...job, status: "cancelled", phase: null };
    return route.fulfill({ status: 202, json: { job } });
  });
  await page.route("**/fixture/backend-retry", (route) => {
    job = idle;
    return route.fulfill({ json: { ok: true } });
  });

  await page.locator(".sidebar-new-menu > button").click();
  await page.getByRole("menuitem", { name: "Video", exact: true }).click();
  const duration = page.getByRole("combobox", { name: "Duration" });
  await expect(duration).toHaveText("1 s");
  await chooseSelectOption(duration, "10 s");
  await expect(duration).toHaveText("10 s");
  await expect(page.getByText(/Longer clips take more time/)).toBeVisible();
  await page.locator('input[type="file"][aria-label="Choose first frame"]').setInputFiles({ name: "first.png", mimeType: "image/png", buffer: png });
  await page.getByLabel("Motion prompt").fill("A fox turns.");
  await chooseSelectOption(page.getByRole("combobox", { name: "Aspect ratio & size" }), "Custom dimensions");
  const width = page.getByRole("spinbutton", { name: "Width", exact: true });
  const height = page.getByRole("spinbutton", { name: "Height", exact: true });
  await width.fill("720");
  await height.fill("480");
  await expect(width).toHaveValue("736");
  await expect(page.locator(".video-form .ui-mono-badge").first()).toContainText("736 × 480");
  await page.getByRole("button", { name: "Generate video" }).click();
  await expect.poll(() => requested).toEqual([161]);
  assert.deepEqual(wanSizes[0], [736, 480]);
  await expect(duration).toBeDisabled();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByText("Generation stopped.")).toBeVisible();
  await expect(duration).toBeEnabled();
  await expect(duration).toHaveText("10 s");
  await chooseSelectOption(duration, "4 s");
  await page.getByRole("button", { name: "Generate video" }).click();
  await expect.poll(() => requested).toEqual([161, 65]);
  await expect(duration).toBeDisabled();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("fern-fixture-backend-error", {
      detail: { message: "The local service stopped.", stage: "running" },
    }));
  });
  await page.getByRole("button", { name: "Restart local service", exact: true }).click();
  await expect(duration).toBeEnabled();
  await expect(duration).toHaveText("4 s");
  await page.getByRole("button", { name: "Generate video" }).click();
  await expect.poll(() => requested).toEqual([161, 65, 65]);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(duration).toBeEnabled();

  await page.locator(".sidebar-new-menu > button").click();
  await page.getByRole("menuitem", { name: "Video", exact: true }).click();
  await chooseSelectOption(page.getByRole("combobox", { name: "Video model" }), ltx.label);
  await page.getByLabel("Motion prompt").fill("Wind rustles the trees.");
  const steps = page.getByRole("spinbutton", { name: "Steps", exact: true });
  const preset = page.getByRole("combobox", { name: "Resolution preset" });
  const generate = page.getByRole("button", { name: "Generate video" });
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect(steps).toHaveValue("4");
  await chooseSelectOption(preset, "HD");
  await expect(steps).toHaveValue("8");
  await steps.fill("5");
  await chooseSelectOption(preset, "Standard");
  await expect(steps).toHaveValue("5");
  for (const invalid of ["0", "6.5", "21"]) {
    await steps.fill(invalid);
    await expect(steps).toHaveAttribute("aria-invalid", "true");
    await expect(generate).toBeDisabled();
  }
  for (const amount of [5, 6, 7]) {
    await steps.fill(String(amount));
    if (amount === 6) {
      await page.reload();
      await steps.waitFor({ timeout: 20_000 });
      await expect(steps).toHaveValue("6");
      await expect(preset).toHaveText("Standard");
    }
    await expect(page.locator(".video-form .ui-mono-badge").first()).toContainText(`${amount} steps`);
    await generate.click();
    await expect.poll(() => ltxSteps.at(-1)).toBe(amount);
    await expect(steps).toBeDisabled();
    await stop.click();
    await expect(steps).toBeEnabled();
  }
  assert.deepEqual(ltxSteps, [5, 6, 7]);
  await steps.fill("");
  await steps.press("Tab");
  await expect(steps).toHaveValue("4");
  assert.deepEqual(errors, []);
  console.log("Wan duration and LTX step overrides passed, including resolution changes, validation, and reload.");
} finally {
  await close();
}
