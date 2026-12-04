import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, silentWav } from "./ui-fixture.mjs";

const { page, state, errors, close, dir } = await fixture({ builtRenderer: true, viewport: { width: 800, height: 580 } });
const audio = page.getByRole("region", { name: "Speech generation settings" });
const script = page.getByRole("textbox", { name: "Text to speak" });
const generate = audio.getByRole("button", { name: "Generate speech", exact: true });
const restart = audio.getByRole("button", { name: "Restart local service", exact: true });
const outage = "The Fern local service stopped unexpectedly.";
const pendingKey = "fern-qwen3-tts-pending:v1";
const idle = { ...state.ttsStatus };
const posted = [];
let reconnects = 0;
let offline = false;
let recovered;
let heldStatus;
let releaseStatus;
let delayedStatusReads = 0;

async function reportExit() {
  offline = true;
  await page.evaluate((message) => {
    window.dispatchEvent(new CustomEvent("fern-fixture-backend-error", { detail: { message, stage: "running" } }));
  }, outage);
  await expect(audio.getByRole("alert")).toContainText(outage);
  await expect(restart).toBeVisible();
  await expect(generate).toBeDisabled();
  await expect(page.getByRole("button", { name: "Stop audio", exact: true })).toHaveCount(0);
}

try {
  await page.route("**/api/tts/generate", (route) => {
    const { requestId, threadId, model, text } = route.request().postDataJSON();
    posted.push({ requestId, threadId, text });
    Object.assign(state.ttsStatus, {
      id: requestId, threadId, model, status: "running", operation: "generate",
      phase: "Generating speech", logs: ["Generating speech"], startedAt: Date.now() / 1000, output: null,
    });
    return route.fulfill({ status: 202, json: { job: state.ttsStatus } });
  });
  await page.route("**/api/tts/status", async (route) => {
    if (offline) return route.abort();
    if (heldStatus) {
      delayedStatusReads += 1;
      await heldStatus;
    }
    return route.fulfill({ json: state.ttsStatus });
  });
  await page.route("**/api/tts/result?jobId=*", (route) => route.fulfill({ json: {
    output: new URL(route.request().url()).searchParams.get("jobId") === recovered?.id ? recovered.output : null,
  } }));
  await page.route("**/outputs/qwen3-tts-*.wav*", (route) => route.fulfill({ contentType: "audio/wav", body: silentWav(24_000, 1) }));
  await page.route("**/fixture/backend-retry", (route) => {
    reconnects += 1;
    offline = false;
    Object.assign(state.ttsStatus, idle);
    return route.fulfill({ json: { ok: true } });
  });

  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("menuitem", { name: "Speech", exact: true }).click();
  await script.fill("Recover the saved audio after restarting.");
  await generate.click();
  await expect(page.getByRole("button", { name: "Stop audio", exact: true })).toBeVisible();
  const name = `qwen3-tts-${posted[0].requestId}.wav`;
  recovered = { id: posted[0].requestId, output: { name, url: `/outputs/${name}`, duration: 1, sampleRate: 24000 } };
  await reportExit();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.screenshot({ path: `${dir}/speech-restart-outage.png` });
  await script.fill("New draft written while the service was down.");
  heldStatus = new Promise((resolve) => { releaseStatus = resolve; });
  await restart.press("Enter");
  await expect.poll(() => delayedStatusReads).toBeGreaterThan(0);
  await expect(script).toBeFocused();
  await expect(generate).toBeDisabled();
  assert.equal(posted.length, 1);
  heldStatus = null;
  releaseStatus();
  await expect(page.getByText("Recovered your audio take", { exact: true })).toBeVisible();
  await expect(generate).toBeEnabled();
  await expect(script).toHaveValue("New draft written while the service was down.");
  await expect(page.locator("[data-output-name]")).toHaveCount(1);
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), pendingKey)).toBeNull();

  await generate.click();
  await expect(page.getByRole("button", { name: "Stop audio", exact: true })).toBeVisible();
  await reportExit();
  await restart.click();
  await expect(audio.getByRole("alert")).toContainText("The audio job was interrupted before the take was saved.");
  await expect(generate).toBeEnabled();
  await expect(script).toHaveValue("New draft written while the service was down.");
  await expect(page.locator("[data-output-name]")).toHaveCount(1);
  assert.equal(posted.length, 2);
  assert.equal(reconnects, 2);

  await generate.click();
  await expect.poll(() => posted.length).toBe(3);
  assert.equal(new Set(posted.map(({ requestId }) => requestId)).size, 3);
  assert.deepEqual(errors, []);
  console.log("Speech restarts the service in place, recovers a saved take, and keeps an interrupted draft ready for a new request.");
} finally {
  releaseStatus?.();
  await close();
}
