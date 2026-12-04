import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const { page, state, errors, close, dir } = await fixture({ builtRenderer: true, viewport: { width: 800, height: 580 } });
const button = (name) => page.getByRole("button", { name, exact: true });
const prompt = page.getByRole("textbox", { name: "Image prompt", exact: true });
const generate = button("Generate image");
const stop = button("Stop generation");
const pending = () => page.evaluate(() => JSON.parse(localStorage.getItem("fern-image-pending:v1")));
const draft = "Keep this poster draft when the service exits.";
const idle = state.job;
let finishOldPost;
let releaseStatus;
let holdStatus;
let delayedStatusReads = 0;
let restarts = 0;

async function reportExit() {
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("fern-fixture-backend-error", { detail: {
      message: "The Fern local service stopped unexpectedly.", stage: "running",
    } }));
  });
  await expect(button("Restart local service")).toBeVisible();
  await expect(generate).toBeDisabled();
  await expect(stop).toHaveCount(0);
  await expect(prompt).toHaveValue(draft);
}

try {
  await page.route("**/api/flux2/generate", async (route) => {
    const payload = route.request().postDataJSON();
    state.payloads.push(payload);
    state.job = { id: payload.requestId, threadId: payload.thread_id, status: "running", logs: [], output: null, startedAt: Date.now() / 1000 };
    if (state.payloads.length === 1) {
      await new Promise((resolve) => { finishOldPost = resolve; });
      await route.fulfill({ status: 409, json: { error: "Stale response from the old service." } }).catch(() => {});
    } else {
      await route.fulfill({ status: 202, json: { job: state.job } });
    }
  });
  await page.route("**/api/flux2/status*", async (route) => {
    if (holdStatus) {
      delayedStatusReads += 1;
      await holdStatus;
    }
    await route.fallback().catch(() => {});
  });
  await page.route("**/fixture/backend-retry", (route) => {
    restarts += 1;
    state.job = idle;
    return route.fulfill({ json: { ok: true } });
  });

  await prompt.fill(draft);
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(stop).toBeVisible();
  const first = await pending();
  assert.equal(state.payloads.length, 1);
  await reportExit();
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.screenshot({ path: `${dir}/image-restart-outage.png` });
  const partial = { ...state.images[0], name: "partial.png", threadId: first.threadId, imageJobId: first.id, prompt: draft };
  state.images.unshift(partial);
  state.imageRequests.set(first.id, { ...state.job, status: "interrupted", output: partial, savedCount: 1 });
  holdStatus = new Promise((resolve) => { releaseStatus = resolve; });
  await button("Restart local service").press("Enter");
  await expect.poll(() => delayedStatusReads).toBeGreaterThan(0);
  await expect(prompt).toBeFocused();
  await expect(button("Checking previous render")).toBeDisabled();
  assert.equal((await pending()).id, first.id);
  finishOldPost();
  holdStatus = null;
  releaseStatus();
  await expect(button(`Open preview of ${draft}`)).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Image generation was interrupted. 1 image was saved.");
  await expect(page.getByText("Stale response from the old service.")).toHaveCount(0);
  await expect.poll(pending).toBeNull();
  await expect(generate).toBeEnabled();
  assert.equal(state.payloads.length, 1, "Restart must never send the render again");

  await generate.click();
  await expect(stop).toBeVisible();
  const second = await pending();
  assert.notEqual(second.id, first.id);
  assert.equal(second.threadId, first.threadId);
  await reportExit();
  const finished = { ...partial, name: "finished.png", imageJobId: second.id, prompt: "Finished before the service exited" };
  state.images.unshift(finished);
  state.imageRequests.set(second.id, { ...state.job, status: "complete", output: finished, savedCount: 1 });
  await button("Connection details").click();
  const dialog = page.getByRole("dialog", { name: "Connection interrupted" });
  await dialog.getByRole("button", { name: "Restart local service", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(button(`Open preview of ${finished.prompt}`)).toBeVisible();
  await expect(prompt).toHaveValue(draft);
  await expect(generate).toBeEnabled();
  await expect.poll(pending).toBeNull();
  assert.equal(state.payloads.length, 2);
  assert.equal(restarts, 2);

  state.runtime = { status: "failed", message: "The image model failed to load.", logs: [] };
  await button("Generation status").click();
  const modelDialog = page.getByRole("dialog", { name: "Image generation unavailable" });
  const before = state.statusCalls;
  state.runtime = { status: "ready", message: "Ready", logs: [] };
  await modelDialog.getByRole("button", { name: "Check again" }).click();
  await expect.poll(() => state.statusCalls).toBeGreaterThan(before);
  assert.equal(restarts, 2, "An image runtime error must not restart a healthy local service");
  assert.deepEqual(errors, []);
  console.log("Image recovers a partial and a complete render through both restart controls, with no duplicate request and a preserved draft.");
} finally {
  finishOldPost?.();
  releaseStatus?.();
  await close();
}
