import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chooseSelectOption } from "./select-option.mjs";
import { fixture, silentWav } from "./ui-fixture.mjs";

const { page, state, dir, errors, close } = await fixture({ platform: "win32", viewport: { width: 1280, height: 820 } });
const threadId = "audio-thread-compute";
const text = "Keep the briefing in this speech draft.";
const missing = "briefing-reference.wav";
const checking = "Checking OpenVINO speech devices…";
const unavailable = "No Intel GPU was detected by the OpenVINO speech runtime. Check the Intel graphics driver or select CPU in Preferences.";
const button = (name) => page.getByRole("button", { name, exact: true });
const script = page.getByRole("textbox", { name: "Text to speak", exact: true });
const generate = button("Generate speech");
const thread = button("Speech thread: Spoken briefing");
const draftArea = page.getByRole("region", { name: "Speech generation settings", exact: true });
const wav = silentWav(24_000, 1);
const requests = [];

try {
  state.ttsStatus.models.push({ id: "base-0.6b", kind: "base", label: "Voice clone · 0.6B", installed: true, ready: true });
  state.ttsStatus.deviceAvailability = { state: "checking", reasons: { CPU: checking, GPU: checking } };
  await page.route("**/api/tts/generate", (route) => {
    const request = route.request().postDataJSON();
    requests.push(request);
    state.ttsStatus = { ...state.ttsStatus, id: request.requestId, threadId: request.threadId, model: request.model,
      status: "complete", operation: "generate",
      output: { name: "cpu-briefing.wav", url: "/outputs/cpu-briefing.wav", duration: 1, sampleRate: 24000 },
    };
    return route.fulfill({ status: 202, json: { job: state.ttsStatus } });
  });
  await page.route("**/outputs/*.wav*", (route) => route.fulfill({ contentType: "audio/wav", body: wav }));
  await page.evaluate(({ threadId, text, missing }) => {
    localStorage.setItem("fern-qwen3-tts-threads:v1", JSON.stringify({ activeId: threadId, threads: [{
      id: threadId, title: "Spoken briefing", model: "base-0.6b", text, referenceFileName: missing, outputs: [],
    }] }));
  }, { threadId, text, missing });
  await page.reload();
  await thread.click();
  await expect(draftArea.getByText(checking, { exact: true })).toBeVisible();
  await expect(generate).toBeDisabled();
  await expect(button("Open compute settings")).toHaveCount(0);

  state.ttsStatus.deviceAvailability = { state: "checked", reasons: { CPU: null, GPU: unavailable } };
  await expect(draftArea.getByText(unavailable, { exact: true })).toBeVisible();
  await expect(generate).toBeDisabled();
  await expect(script).toHaveValue(text);
  await script.press("Control+Enter");
  assert.equal(requests.length, 0);
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Speech", exact: true }).click();
  const catalog = page.getByRole("region", { name: "Speech models" });
  await expect(catalog.getByText(unavailable, { exact: true })).toBeVisible();
  await expect(catalog.getByRole("article").filter({ hasText: "Voice clone · 0.6B" })).toContainText("Installed · device unavailable");

  await thread.click();
  await page.setViewportSize({ width: 864, height: 600 });
  await button("Open compute settings").scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${dir}/speech-device-unavailable.png` });
  await button("Open compute settings").press("Enter");
  const device = page.getByLabel("Generation device", { exact: true });
  await expect(device).toBeFocused();
  await chooseSelectOption(device, "CPU");
  await button("Return to speech").press("Enter");
  await expect(script).toHaveValue(text);
  await expect(draftArea.getByText(unavailable, { exact: true })).toHaveCount(0);
  await expect(draftArea.getByText(`${missing} · unavailable`, { exact: true })).toBeVisible();
  await expect(generate).toBeDisabled();
  assert.equal(requests.length, 0);

  await page.locator("#tts-reference-file").setInputFiles({ name: "restored.wav", mimeType: "audio/wav", buffer: wav });
  await expect(generate).toBeEnabled();
  await generate.press("Enter");
  await expect.poll(() => requests.length).toBe(1);
  assert.equal(requests[0].threadId, threadId);
  assert.equal(requests[0].text, text);
  assert.equal(requests[0].device, "CPU");
  assert.equal(requests[0].referenceAudio, wav.toString("base64"));
  await expect(page.getByText("Your take is ready", { exact: true })).toBeVisible();
  assert.deepEqual(errors, []);
  console.log("Speech reports the exact device blocker, returns to the same draft, and submits the repaired attachment on explicit CPU.");
} finally {
  await close();
}
