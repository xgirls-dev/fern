import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const { page, errors, close } = await fixture({ viewport: { width: 1320, height: 880 } });
const idle = { id: null, status: "idle", phase: null, output: null, error: null };
const model = { id: "wan22-turbo", label: "Wan 2.2 Turbo", installed: true, platformSupported: true,
  runtimeReady: true, videoFormat: { requiresReferenceImage: false, width: 512, height: 320, fps: 16,
    defaultFrames: 33, frameOptions: [33] } };
let job = idle;
let clips = [];
let delayedResponse;
const submissions = [];
const button = (name) => page.getByRole("button", { name, exact: true });
const motion = page.getByRole("textbox", { name: "Motion prompt" });
const draft = "A fox watches leaves drift.";
const storageError = "Fern couldn’t save this video request. Free up disk space and try again.";
const poster = "/references/relaunch-poster.png";
const pending = () => page.evaluate(() => JSON.parse(localStorage.getItem("fern-video-pending:v1") ?? "null"));
const running = ({ requestId, threadId }) => ({
  ...idle, id: requestId, threadId, startedAt: Date.now() / 1000, status: "running", phase: "Rendering frames…",
});

try {
  await page.route("**/api/video/status*", (route) => route.fulfill({ json: {
    job, model, clips: new URL(route.request().url()).searchParams.has("job") ? null : clips,
  } }));
  await page.route("**/outputs/*.webm", (route) => route.fulfill({ status: 204 }));
  await page.route("**" + poster, (route) => route.fulfill({ status: 204 }));
  await page.route("**/api/video/generate", async (route) => {
    const data = route.request().postDataJSON();
    submissions.push(data);
    if (submissions.length === 1) {
      await new Promise((resolve) => { delayedResponse = resolve; });
      return route.fulfill({ status: 202, json: { job } }).catch(() => {});
    }
    if (submissions.length === 3) return route.fulfill({ status: 409, json: { error: "Another generation is active." } });
    if (submissions.length === 4) return route.fulfill({ status: 503, json: {
      error: storageError, errorCode: "video-request-storage",
    } });
    job = running(data);
    return route.fulfill({ status: 202, json: { job } });
  });

  await button("Create").click();
  await page.getByRole("menuitem", { name: "Video", exact: true }).click();
  await motion.fill(draft);
  const generate = button("Generate video");
  const stop = button("Stop");
  await generate.click();
  await expect.poll(() => submissions.length).toBe(1);
  const first = submissions[0];
  assert.match(first.requestId, /^[0-9]{13}-[a-f0-9]{8}$/);
  await expect.poll(pending).toEqual({ id: first.requestId, threadId: first.threadId, admitBefore: first.admitBefore, admitted: false });
  await expect(page.getByText("Starting video…", { exact: true })).toBeVisible();
  await page.reload();
  await expect(motion).toHaveValue(draft);
  await expect(page.getByText("Checking for your last clip…", { exact: true })).toBeVisible();
  await expect(generate).toBeDisabled();
  assert.equal(submissions.length, 1);

  job = running(first);
  delayedResponse();
  await expect(stop).toBeEnabled();
  await expect.poll(pending).toMatchObject({ id: first.requestId, admitted: true });
  job = idle;
  const name = "wan-" + first.requestId + ".webm";
  clips = [{ id: first.requestId, threadId: first.threadId, name, url: "/outputs/" + name, posterUrl: poster, prompt: draft,
    width: 512, height: 320, seed: 42, duration: 2.06, modelLabel: model.label, generationTime: 3 }];
  await page.reload();
  await expect(page.getByRole("button", { name: "Save WebM", exact: true })).toBeVisible();
  await expect.poll(pending).toBeNull();
  assert.equal(submissions.length, 1);

  await generate.click();
  await expect(stop).toBeEnabled();
  await expect.poll(pending).toMatchObject({ id: submissions[1].requestId, admitted: true });
  job = idle;
  await page.reload();
  await expect(page.getByText("Video generation was interrupted. Generate again to retry this clip.", { exact: true })).toBeVisible();
  await expect(motion).toHaveValue(draft);
  await expect(generate).toBeEnabled();
  assert.equal(submissions.length, 2);

  await generate.click();
  await expect(page.getByRole("alert").filter({ hasText: "Another generation is active." })).toBeVisible();
  await expect.poll(pending).toBeNull();
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(page.getByRole("alert").filter({ hasText: storageError })).toBeVisible();
  await expect.poll(pending).toBeNull();
  await expect(motion).toHaveValue(draft);
  await expect(generate).toBeEnabled();

  const [saved] = clips;
  clips = [{ ...saved, unavailable: true }];
  await page.reload();
  await expect(page.getByText("Video file unavailable", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Video details")).toContainText("512 × 320");
  await expect(button("Open output folder")).toBeVisible();
  await expect(button("Save WebM")).toHaveCount(0);
  await expect(button(`${draft} · file unavailable`)).toHaveAttribute("aria-pressed", "true");
  clips = [saved];
  await expect(button("Save WebM")).toBeEnabled({ timeout: 12_000 });
  await expect(page.getByText("Video file unavailable", { exact: true })).toHaveCount(0);
  assert.equal(submissions.length, 4);
  assert.deepEqual(errors, []);
  console.log("Video retained an unacknowledged request through reload, reattached after admission, found the saved clip, and surfaced interruption and rejection.");
} finally {
  delayedResponse?.();
  await close();
}
