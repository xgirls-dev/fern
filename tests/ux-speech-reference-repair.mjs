import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, silentWav } from "./ui-fixture.mjs";

const { page, state, dir, errors, close } = await fixture({ viewport: { width: 1080, height: 720 } });
const threadId = "audio-thread-repair";
const script = "Keep the afternoon schedule in this draft.";
const wav = silentWav(16_000, 2);
// A short mono FLAC fixture keeps the renderer check independent of FFmpeg.
const flac = Buffer.from("ZkxhQwAAACIEgASAAAALAAAMA+gA8AAACWDnCTh7JO6yjCG2DlubZjnvhAAALg0AAABMYXZmNjIuMTIuMTAxAQAAABUAAABlbmNvZGVyPUxhdmY2Mi4xMi4xMDH/+DUIAAMAAABqRP/4NQgBBAAAAAY8//hlCAJfRQAAAOs8", "base64");
const replacement = "replacement-voice.wav";
const missing = "lost-capture.wav";
const picker = page.locator("#tts-reference-file");
const draft = page.getByRole("textbox", { name: "Text to speak" });
const generate = page.getByRole("button", { name: "Generate speech", exact: true });
const earlier = page.getByRole("article", { name: "Earlier voice take", exact: true });
const posted = [];

async function reopen() {
  await page.reload();
  await page.getByRole("button", { name: "Speech thread: Repair this voice", exact: true }).click({ timeout: 30_000 });
  await expect(earlier).toBeVisible();
  await expect(draft).toHaveValue(script);
}

try {
  state.ttsStatus.models.push({ id: "base-0.6b", kind: "base", label: "Qwen3-TTS Base 0.6B", installed: true });
  await page.route("**/api/tts/generate", (route) => {
    const payload = route.request().postDataJSON();
    posted.push(payload);
    state.ttsStatus = {
      ...state.ttsStatus, id: payload.requestId, threadId: payload.threadId, model: payload.model, status: "complete",
      operation: "generate", output: { name: "repaired.wav", url: "/outputs/repaired.wav", duration: 2, sampleRate: 16000 },
    };
    return route.fulfill({ status: 202, json: { job: state.ttsStatus } });
  });
  await page.route("**/outputs/*.wav*", (route) => route.fulfill({ contentType: "audio/wav", body: wav }));
  await page.evaluate(({ threadId, script, missing }) => {
    localStorage.setItem("fern-qwen3-tts-threads:v1", JSON.stringify({ activeId: threadId, threads: [{
      id: threadId, title: "Repair this voice", model: "base-0.6b", text: script, referenceFileName: missing,
      outputs: [{ name: "earlier.wav", url: "/outputs/earlier.wav", title: "Earlier voice take", prompt: "Previously recorded words.",
        model: "base-0.6b", referenceFileName: missing, duration: 2, sampleRate: 16000, createdAt: Date.now() - 60_000 }],
    }] }));
  }, { threadId, script, missing });

  await reopen();
  await expect(page.getByText(`${missing} · unavailable`, { exact: true })).toBeVisible();
  await expect(picker).toHaveAccessibleName("Replace reference clip");
  await expect(generate).toBeDisabled();
  await draft.press("Control+Enter");
  assert.equal(posted.length, 0);
  await page.getByText(`${missing} · unavailable`, { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${dir}/speech-reference-unavailable.png` });

  const [dialog] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "Replace unavailable reference clip", exact: true }).click(),
  ]);
  await dialog.setFiles({ name: replacement, mimeType: "audio/wav", buffer: wav });
  await expect(page.getByText(/^replacement-voice\.wav ·/)).toBeVisible();
  await expect(generate).toBeEnabled();
  await picker.setInputFiles({ name: "damaged.wav", mimeType: "audio/wav", buffer: Buffer.from("not a WAV") });
  await expect(page.getByText("This clip could not be decoded. Choose a playable WAV or FLAC.", { exact: true })).toBeVisible();
  await expect(page.getByText(/^replacement-voice\.wav ·/)).toBeVisible();
  await expect(generate).toBeEnabled();

  await page.evaluate(() => {
    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === "clips" && value?.name === "out-of-space.wav") throw new DOMException("Storage is full.", "QuotaExceededError");
      return originalPut.call(this, value, key);
    };
  });
  await picker.setInputFiles({ name: "out-of-space.wav", mimeType: "audio/wav", buffer: wav });
  await expect(page.getByText("Storage is full.", { exact: true })).toBeVisible();
  await expect(page.getByText(/^replacement-voice\.wav ·/)).toBeVisible();
  await expect(generate).toBeEnabled();

  await reopen();
  await expect(page.getByText(/^replacement-voice\.wav ·/)).toBeVisible();
  await picker.setInputFiles({ name: "verified-voice.flac", mimeType: "audio/flac", buffer: flac });
  await expect(page.getByText(/^verified-voice\.flac ·/)).toBeVisible();
  await generate.click();
  await expect.poll(() => posted.length).toBe(1);
  assert.equal(posted[0].text, script);
  assert.equal(posted[0].threadId, threadId);
  assert.equal(posted[0].referenceAudio, flac.toString("base64"));
  await expect(page.getByRole("article")).toHaveCount(2);

  await earlier.getByRole("button", { name: "Use setup", exact: true }).click();
  await expect(draft).toHaveValue("Previously recorded words.");
  await expect(page.getByText(`${missing} · unavailable`, { exact: true })).toBeVisible();
  await expect(generate).toBeDisabled();
  assert.deepEqual(errors, []);
} finally {
  await close();
}
