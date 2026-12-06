import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";
import { chooseSelectOption } from "./select-option.mjs";

const { page, errors, dir, close } = await fixture();
const frame = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X8lhkAAAAASUVORK5CYII=",
  "base64",
);
const clip = {
  id: "1760000000000-aabb1234",
  name: "wan-1760000000000-aabb1234.webm",
  url: "/outputs/example.webm",
  posterUrl: "/references/video-frame.png",
  posterFromClip: true,
  prompt: "The fox turns toward the camera.",
  seed: 42,
  width: 544,
  height: 704,
  duration: 1.3125,
  generationTime: 25.41,
  runtimeTiming: { weightLoadMs: 1050, mp4EncodeMs: 2012, posterExtractionMs: 217 },
  modelLabel: "Wan 2.2 Turbo",
};
const idle = { id: null, status: "idle", phase: null, output: null, error: null };
let job = idle;
let clips = [{ ...clip, id: "1760000000000-aabb1231", prompt: "An older clip.", posterFromClip: false, runtimeTiming: undefined }];
let installed = true;
let downloading = false;
const installs = [];
let driverUnavailable = true;
let firstFrameOptional = false;
const driverReason = "No Intel Vulkan GPU was found. Update the Intel graphics driver, restart Fern, and retry.";
let generated;
let generationCount = 0;
let exported;
let fullRecoveryReads = 0;
let capturedPoster;
let expectRecovery = false;
let restartCount = 0;
let lateStop;
let holdStop = false;
const outageMessage = "Fern’s local service stopped unexpectedly.";
await page.route("**/references/video-frame.png*", (route) => route.fulfill({ body: frame, contentType: "image/png" }));
await page.route("**/api/video/poster?*", (route) => {
  const id = new URL(route.request().url()).searchParams.get("id");
  capturedPoster = route.request().postDataBuffer();
  clips = clips.map((item) => item.id === id ? { ...item, posterFromClip: true } : item);
  return route.fulfill({ json: { ok: true } });
});
await page.route("**/fixture/export-video", async (route) => {
  exported = route.request().postData();
  await route.fulfill({ json: {} });
});
if (process.env.FERN_TEST_WEBM) {
  const body = await readFile(process.env.FERN_TEST_WEBM);
  await page.route("**/outputs/example.webm", (route) => route.fulfill({ body, contentType: "video/webm" }));
} else {
  await page.route("**/outputs/example.webm", (route) => route.fulfill({ status: 204 }));
}
await page.route("**/api/video/status*", (route) => {
  const jobOnly = new URL(route.request().url()).searchParams.has("job");
  if (expectRecovery && !jobOnly) {
    fullRecoveryReads++;
    expectRecovery = false;
  }
  return route.fulfill({
    json: { job, clips: jobOnly ? null : clips,
      model: { installed, runtimeReady: installed && !driverUnavailable, platformSupported: true,
        runtimeNote: driverUnavailable ? driverReason : "Install Wan 2.2 Turbo in Models before generating.",
        setupUnavailableReason: driverUnavailable ? driverReason : null,
        download: { bytes: 8_098_443_968, minimumFreeBytes: 10_245_927_616, downloadIncludes: ["UMT5 text encoder", "VAE"],
          state: installed ? "installed" : downloading ? "downloading" : "not-installed", downloaded: downloading ? 809_844_396 : 0 },
        ...(firstFrameOptional ? { videoFormat: { width: 544, height: 704, fps: 16, frameOptions: [21],
          defaultFrames: 21, requiresReferenceImage: false } } : {}) } },
  });
});
await page.route("**/api/models/install", (route) => {
  installs.push(route.request().postDataJSON().model);
  downloading = true;
  return route.fulfill({ status: 202, json: {} });
});
await page.route("**/fixture/backend-retry", (route) => {
  restartCount++;
  expectRecovery = true;
  job = idle;
  return route.fulfill({ json: { ok: true } });
});
await page.route("**/api/video/generate", (route) => {
  generated = route.request().postDataJSON();
  const id = generated.requestId;
  generationCount += 1;
  if (generationCount === 3) {
    clip.id = id;
    clip.name = `wan-${id}.webm`;
  }
  job = { ...idle, id, threadId: generated.threadId, startedAt: Date.now() / 1000 - 76, status: "running", phase: "Generating frames on Intel GPU…",
    logs: ["Preparing video…", "Loading Wan 2.2 on Intel GPU…", "Generating frames on Intel GPU…"] };
  return route.fulfill({ status: 202, json: { job } });
});
await page.route("**/api/video/stop", async (route) => {
  assert.deepEqual(route.request().postDataJSON(), { jobId: job.id });
  if (holdStop) {
    lateStop = route;
    return;
  }
  job = { ...job, status: "cancelled", phase: null, logs: [...job.logs, "Stopping…", "Generation stopped."] };
  return route.fulfill({ status: 202, json: { job } });
});
await page.route("**/api/video/remove", (route) => {
  assert.equal(route.request().postDataJSON().id, clip.id);
  clips = [];
  job = idle;
  return route.fulfill({ json: { clips, job } });
});

try {
  await page.reload();
  await page.evaluate(() => {
    window.studio.saveOutputVideo = async (name) => {
      await fetch("/fixture/export-video", { method: "POST", body: name });
      return "export.webm";
    };
  });
  const newVideo = async () => {
    await page.locator(".sidebar-new-menu > button").click();
    await page.getByRole("menuitem", { name: "Video", exact: true }).click();
  };
  const videoThread = (title) => page.getByRole("button", { name: `Video thread: ${title}`, exact: true });
  await newVideo();
  const heading = page.locator("#video-heading");
  await heading.waitFor();
  await expect(heading).toHaveText("New video");
  assert(await heading.evaluate((element) => element === document.activeElement));
  await videoThread("Previous clips").click();
  await expect(page.locator(".video-clip-prompt")).toHaveText("An older clip.");
  if (process.env.FERN_TEST_WEBM) {
    await expect.poll(() => capturedPoster?.subarray(0, 3).toString("hex")).toBe("ffd8ff");
    await writeFile(`${dir}/decoded-video-poster.jpg`, capturedPoster);
    await expect(page.getByRole("button", { name: "An older clip.", exact: true }).locator("img")).toHaveAttribute("src", /video-frame\.png\?v=frame$/, { timeout: 15_000 });
  }
  await videoThread("New video").click();
  await expect(page.getByText("Generated clips appear here.")).toBeVisible();
  await expect(page.getByText(driverReason, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Download Wan/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Generate video" })).toBeDisabled();
  driverUnavailable = false;
  installed = false;
  const setupDraft = "Preserve the original video draft.";
  await page.getByRole("textbox", { name: "Motion prompt" }).fill(setupDraft);
  await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-rail").getByRole("button", { name: "General", exact: true }).click();
  const device = page.getByLabel("Generation device", { exact: true });
  await chooseSelectOption(device, "CPU");
  const expandSidebar = page.getByRole("button", { name: "Expand sidebar", exact: true });
  if (await expandSidebar.isVisible()) await expandSidebar.click();
  await videoThread(setupDraft).click();
  await expect(heading).toHaveText(setupDraft);
  await expect(page.getByText("Video generation requires a GPU. Select GPU in Preferences.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Download Wan/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Open compute settings" }).click();
  await expect(device).toBeFocused();
  await chooseSelectOption(device, "Available GPU");
  await page.getByRole("button", { name: "Return to video", exact: true }).click();
  await expect(heading).toHaveText(setupDraft);
  await expect(page.getByRole("textbox", { name: "Motion prompt" })).toHaveValue(setupDraft);
  const download = page.getByRole("button", { name: "Download Wan 2.2 Turbo", exact: true });
  await expect(download).toHaveAccessibleDescription(/Download\s+8\.10 GB\s+Device\s+Intel GPU · Vulkan\s+Free space\s+At least 10\.25 GB.*Includes\s+UMT5 text encoder, VAE/);
  await download.click();
  await expect(page.getByRole("progressbar", { name: "Wan 2.2 Turbo download" })).toBeVisible();
  assert.deepEqual(installs, ["wan22-turbo"]);
  await expect(download).toHaveCount(0);
  await page.getByRole("button", { name: "Open video models" }).click();
  await page.getByRole("heading", { name: "Video models" }).waitFor();
  installed = true;
  await videoThread(setupDraft).click();
  const begin = page.getByRole("button", { name: "Generate video" });
  const actions = page.locator(".video-actions");
  const terminal = page.getByRole("region", { name: "Activity terminal" });
  const toggleActivity = terminal.getByRole("button", { name: /^Activity/ });
  const scrollback = terminal.getByRole("region", { name: "Video activity scrollback" });
  await begin.waitFor();
  assert(await begin.isDisabled());
  await page.locator('input[type="file"][aria-label="Choose first frame"]').setInputFiles({ name: "reference.png", mimeType: "image/png", buffer: frame });
  await page.getByRole("textbox", { name: "Motion prompt" }).fill(clip.prompt);
  await begin.click();
  await actions.getByText("Generating frames on Intel GPU…").waitFor();
  const timer = actions.getByRole("timer");
  await expect(timer).toHaveText(/^1m \d+s elapsed$/);
  const firstTick = await timer.innerText();
  await expect(timer).not.toHaveText(firstTick);
  assert.equal(generated.prompt, clip.prompt);
  assert.equal(generated.seed, 42);
  assert(generated.referenceImage.startsWith("data:image/png;base64,"));
  assert.match(generated.threadId, /^video-[a-f0-9-]{36}$/);
  clip.threadId = generated.threadId;
  const foxThread = videoThread(clip.prompt);
  await expect(foxThread.locator(".thread-running-spinner")).toHaveCSS("width", "10px");
  await newVideo();
  const motion = page.getByRole("textbox", { name: "Motion prompt" });
  await expect(motion).toHaveValue("");
  await expect(page.getByText("Generated clips appear here.")).toBeVisible();
  await motion.fill("A gentle breeze.");
  await expect(page.getByRole("button", { name: "Replace first frame" })).toHaveCount(0);
  await expect(begin).toBeDisabled();
  await page.getByRole("button", { name: "View running video thread" }).click();
  await expect(motion).toHaveValue(clip.prompt);
  await toggleActivity.click();
  await expect(scrollback).toContainText("Loading Wan 2.2 on Intel GPU…");
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  job = { ...job, phase: "Decoding the clip…", logs: [...job.logs, "Decoding the clip…"] };
  await expect.poll(() => page.evaluate(() => localStorage.getItem("fern-video-activity"))).toContain("Decoding the clip…");
  await foxThread.click();
  await expect(scrollback).toContainText("Decoding the clip…");
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(actions.getByText("Generation stopped.")).toBeVisible();
  await expect(timer).toHaveCount(0);
  await expect(scrollback).toContainText("Generation stopped.");
  const restart = page.getByRole("button", { name: "Restart local service", exact: true });
  const reportServiceExit = () => page.evaluate((message) => {
    window.dispatchEvent(new CustomEvent("fern-fixture-backend-error", { detail: { message, stage: "running" } }));
  }, outageMessage);

  await begin.click();
  await actions.getByText("Generating frames on Intel GPU…").waitFor();
  holdStop = true;
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => Boolean(lateStop)).toBe(true);
  await reportServiceExit();
  await expect(page.getByRole("alert").filter({ hasText: outageMessage })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeDisabled();
  await expect(actions.getByText("Generating frames on Intel GPU…")).toHaveCount(0);
  await expect(terminal.locator(".activity-terminal-live")).toHaveCount(0);
  await restart.focus();
  await restart.press("Enter");
  await expect(heading).toBeFocused();
  await expect(begin).toBeEnabled();
  await expect(motion).toHaveValue(clip.prompt);
  await expect(page.getByRole("img", { name: "First frame cropped to the output dimensions" })).toBeVisible();
  await expect(page.getByText("Video generation was interrupted. Generate again to retry this clip.")).toBeVisible();
  assert.equal(fullRecoveryReads, 1);
  await lateStop.fulfill({ json: { job: { ...idle, id: clip.id, status: "stopping", phase: "Stopping…" } } });
  await expect(begin).toBeEnabled();
  expectRecovery = false;
  holdStop = false;

  await begin.click();
  await actions.getByText("Generating frames on Intel GPU…").waitFor();
  await reportServiceExit();
  await expect(restart).toBeVisible();
  clips = [clip];
  await restart.click();
  await expect(begin).toBeEnabled();
  await expect(page.getByText("Video generation was interrupted.", { exact: false })).toHaveCount(0);
  assert.equal(restartCount, 2);
  assert.equal(fullRecoveryReads, 2);
  await page.getByRole("button", { name: "Save WebM" }).waitFor();
  const previewVideo = page.locator(".video-preview video");
  const clipButton = page.getByRole("button", { name: clip.prompt, exact: true });
  await expect(clipButton.locator("img")).toHaveAttribute("src", /video-frame\.png\?v=frame$/);
  await expect(clipButton.locator("video")).toHaveCount(0);
  const timing = page.locator("details").filter({ has: page.getByText("Render details", { exact: true }) });
  await expect(timing).not.toHaveAttribute("open");
  await timing.locator("summary").press("Enter");
  const stages = page.getByLabel("Render stages", { exact: true });
  await expect(stages).toContainText(/MP4 encoding\s*2\.01 s/);
  await expect(stages).toContainText(/Preview frame\s*217 ms/);
  if (process.env.FERN_TEST_WEBM) {
    await expect(previewVideo).not.toHaveAttribute("poster");
    const actual = await previewVideo.evaluate(async (element) => {
      await element.play();
      return { width: element.videoWidth, height: element.videoHeight, duration: element.duration };
    });
    assert.equal(actual.width, clip.width);
    assert.equal(actual.height, clip.height);
    assert(Math.abs(actual.duration - clip.duration) < 0.08);
    await page.locator(".studio-sidebar").getByRole("button", { name: "Library", exact: true }).click();
    const libraryVideo = page.locator(".library-card--video video");
    await expect(libraryVideo).toBeVisible();
    await expect(libraryVideo).toHaveAttribute("preload", "none");
    await expect(libraryVideo).toHaveAttribute("poster", /video-frame\.png\?v=frame$/);
    await libraryVideo.evaluate((element) => element.play());
    await expect(libraryVideo).not.toHaveAttribute("poster");
    await foxThread.click();
  } else {
    await expect(previewVideo).toHaveAttribute("poster", /video-frame\.png\?v=frame$/);
  }
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/fixture/export-video")),
    page.getByRole("button", { name: "Save WebM" }).click(),
  ]);
  assert.equal(exported, clip.name);
  await videoThread("A gentle breeze.").click();
  await expect(motion).toHaveValue("A gentle breeze.");
  await expect(page.getByRole("button", { name: "Save WebM" })).toHaveCount(0);
  await page.getByRole("button", { name: "Actions for video thread A gentle breeze." }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "Video thread name" }).fill("Wind study");
  await page.getByRole("textbox", { name: "Video thread name" }).press("Enter");
  await expect(heading).toHaveText("Wind study");
  await page.getByRole("button", { name: "Actions for video thread Wind study" }).click();
  await page.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete thread", exact: true }).click();
  await expect(videoThread("Wind study")).toHaveCount(0);
  await foxThread.click();
  const form = await page.locator(".video-form").boundingBox();
  const preview = await page.locator(".video-preview").boundingBox();
  assert(form.width >= 280 && preview.width >= 320 && preview.x > form.x + form.width);
  await page.screenshot({ path: `${dir}/video-preview.png` });
  await page.getByRole("button", { name: "Toggle theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const firstFrame = page.getByRole("button", { name: "Replace first frame" });
  const fieldFill = await firstFrame.evaluate((element) => getComputedStyle(element).backgroundColor);
  await page.keyboard.press("Tab");
  await firstFrame.focus();
  await expect(firstFrame).toHaveCSS("outline-style", "none");
  await expect(firstFrame).toHaveCSS("background-color", fieldFill);
  await page.screenshot({ path: `${dir}/video-activity-dark.png` });
  const resizeActivity = terminal.getByRole("separator", { name: "Resize activity terminal" });
  await resizeActivity.press("ArrowUp");
  await expect(resizeActivity).toHaveAttribute("aria-valuenow", "192");
  await page.setViewportSize({ width: 740, height: 800 });
  const workspace = page.locator(".video-workspace");
  await expect(page.getByRole("button", { name: "Expand sidebar", exact: true })).toBeVisible();
  await expect.poll(() => workspace.evaluate((element) => element.scrollWidth - element.clientWidth))
    .toBeLessThanOrEqual(0);
  await page.reload();
  await page.getByRole("button", { name: "Save WebM" }).waitFor();
  await expect(heading).toHaveText(clip.prompt);
  await expect(scrollback).toContainText("Generation stopped.");
  await expect(scrollback).toContainText("Decoding the clip…");
  await expect(scrollback.locator(".activity-terminal-job")).toHaveCount(3);
  await expect(resizeActivity).toHaveAttribute("aria-valuenow", "192");
  await page.screenshot({ path: `${dir}/video-activity-narrow.png` });

  const saveFrame = async (damaged) => {
    await page.evaluate(({ id, damaged }) => new Promise((resolve, reject) => {
      const request = indexedDB.open("fern-thread-references", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction("images", "readwrite");
        const images = transaction.objectStore("images");
        if (damaged) images.put([{ label: "reference.png", dataUrl: "data:image/png;base64,YmFk" }], id);
        else images.delete(id);
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onabort = () => { db.close(); reject(transaction.error); };
      };
    }), { id: clip.threadId, damaged });
  };
  const missingFrame = page.getByRole("alert").filter({ hasText: "The saved first frame is unavailable." });
  firstFrameOptional = true;
  await saveFrame(true);
  await page.evaluate((id) => {
    const key = "fern-video-threads:v1";
    const workspace = JSON.parse(localStorage.getItem(key));
    delete workspace.threads.find((thread) => thread.id === id).referenceLabel;
    localStorage.setItem(key, JSON.stringify(workspace));
  }, clip.threadId);
  await page.reload();
  await expect(missingFrame).toBeVisible({ timeout: 20_000 });
  await expect(motion).toHaveValue(clip.prompt);
  await expect(begin).toBeDisabled();
  await motion.press("Control+Enter");
  await expect(page.getByRole("img", { name: "First frame cropped to the output dimensions" })).toHaveCount(0);
  await page.locator('input[type="file"][aria-label="Choose first frame"]').setInputFiles({
    name: "replacement.png", mimeType: "image/png", buffer: frame,
  });
  await expect(page.getByText("replacement.png", { exact: true })).toBeVisible();
  await expect(missingFrame).toHaveCount(0);
  await expect(begin).toBeEnabled();
  await saveFrame(false);
  await page.reload();
  await expect(missingFrame).toBeVisible();
  await expect(begin).toBeDisabled();
  await page.screenshot({ path: `${dir}/video-first-frame-recovery.png` });
  await page.getByRole("button", { name: "Remove", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "Choose first frame", exact: true })).toBeFocused();
  await expect(begin).toBeEnabled();
  await page.reload();
  await expect(missingFrame).toHaveCount(0);
  await expect(begin).toBeEnabled();
  await expect(motion).toHaveValue(clip.prompt);
  assert.equal(generationCount, 3);

  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete clip" }).click();
  await page.getByText("Generated clips appear here.").waitFor();
  const storage = {
    cache: { bytes: 0, fileCount: 0, retentionDays: 30, maxBytes: 1000 },
    outputs: { bytes: 0, fileCount: 0 }, images: { bytes: 0, fileCount: 0 }, audio: { bytes: 0, fileCount: 0 },
    metadata: { bytes: 0 }, models: { bytes: 1000, preservedOnReset: true },
    disk: { freeBytes: 10000, totalBytes: 20000, reserveBytes: 2000 }, managedBytes: 1000,
  };
  await page.route("**/api/storage/status", (route) => route.fulfill({ json: storage }));
  await page.route("**/api/storage/clear-local-data", (route) => route.fulfill({ json: { storage } }));
  await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-rail").getByRole("button", { name: "Local data", exact: true }).click();
  await page.getByRole("button", { name: "Clear Local Data", exact: true }).click();
  await page.getByRole("group", { name: "Delete local data?" }).getByRole("button", { name: "Delete local data", exact: true }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("fern-video-activity"))).toBeNull();
  await newVideo();
  await expect(toggleActivity).toHaveAttribute("aria-expanded", "false");
  await toggleActivity.click();
  await expect(scrollback).toContainText("No generation activity yet.");
  assert.deepEqual(errors, []);
  console.log("Video setup, generation, Stop, service and first frame recovery, persistent activity, export, narrow layout, deletion and local reset passed.");
} finally {
  await close();
}
