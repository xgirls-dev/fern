import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, silentWav } from "./ui-fixture.mjs";

const { page, state, errors, close } = await fixture();
const studioThread = "audio-thread-saved-reference";
const secondThread = "audio-thread-no-reference";
const wav = silentWav(16_000, 2);
const script = "Read the schedule for the afternoon.";
const savedVoiceButton = page.getByRole("button", { name: "Speech thread: Saved voice", exact: true });
const savedClip = page.getByText(/^saved-voice\.wav ·/);
const generate = page.getByRole("button", { name: "Generate speech", exact: true });
const referencePicker = page.locator("#tts-reference-file");

async function reloadWithDelayedRead() {
  await page.reload({ waitUntil: "domcontentloaded" });
  await savedVoiceButton.click();
  await page.waitForFunction(() => typeof window.releaseReferenceRead === "function");
  await expect(page.getByText("Restoring reference clip…", { exact: true })).toBeVisible();
  await expect(generate).toBeDisabled();
}

try {
  state.ttsStatus.models.push({ id: "base-0.6b", kind: "base", label: "Qwen3-TTS Base 0.6B", installed: true });
  await page.evaluate(async ({ studioThread, secondThread, script, audio }) => {
    localStorage.setItem("fern-qwen3-tts-threads:v1", JSON.stringify({
      activeId: studioThread,
      threads: [
        { id: studioThread, title: "Saved voice", model: "base-0.6b", text: script, outputs: [] },
        { id: secondThread, title: "Another voice", model: "base-0.6b", text: "Keep this draft too.", outputs: [] },
      ],
    }));
    await new Promise((resolve, reject) => {
      const open = indexedDB.open("fern-tts-references:v1", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("clips");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const database = open.result;
        const tx = database.transaction("clips", "readwrite");
        tx.objectStore("clips").put({
          name: "saved-voice.wav", type: "audio/wav", lastModified: 1,
          blob: new Blob([Uint8Array.from(audio)], { type: "audio/wav" }),
        }, studioThread);
        tx.oncomplete = () => { database.close(); resolve(); };
        tx.onerror = () => { database.close(); reject(tx.error); };
      };
    });
  }, { studioThread, secondThread, script, audio: [...wav] });
  await page.addInitScript((threadId) => {
    const get = IDBObjectStore.prototype.get;
    const pendingReads = [];
    let released = false;
    IDBObjectStore.prototype.get = function (key) {
      const request = get.call(this, key);
      if (this.name !== "clips" || key !== threadId || released) return request;
      Object.defineProperty(request, "onsuccess", { set(handler) {
        this.addEventListener("success", (event) => {
          if (released) {
            handler.call(request, event);
            return;
          }
          pendingReads.push(() => handler.call(request, event));
          window.releaseReferenceRead = () => {
            released = true;
            for (const complete of pendingReads.splice(0)) complete();
          };
        }, { once: true });
      } });
      return request;
    };
  }, studioThread);

  await reloadWithDelayedRead();
  await page.getByRole("button", { name: "Speech thread: Another voice", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Another voice", exact: true })).toBeVisible();
  await page.evaluate(() => window.releaseReferenceRead());
  await savedVoiceButton.click();
  await expect(savedClip).toBeVisible();
  await expect(page.locator("#tts-script")).toHaveValue(script);
  await expect(generate).toBeEnabled();

  await referencePicker.setInputFiles({ name: "wrong.txt", mimeType: "text/plain", buffer: Buffer.from("not audio") });
  await expect(page.getByText("Choose a WAV or FLAC audio file.", { exact: true })).toBeVisible();
  await expect(savedClip).toBeVisible();
  await expect(generate).toBeEnabled();

  await reloadWithDelayedRead();
  await referencePicker.setInputFiles({ name: "replacement.wav", mimeType: "audio/wav", buffer: wav });
  await expect(page.getByText(/^replacement\.wav ·/)).toBeVisible();
  await page.getByRole("button", { name: "Remove reference clip", exact: true }).click();
  const missingClip = page.getByText("Add a reference clip to continue", { exact: true });
  await expect(missingClip).toBeVisible();
  await page.evaluate(() => window.releaseReferenceRead());
  await expect(savedClip).toHaveCount(0);
  await expect(generate).toBeDisabled();

  await expect.poll(() => page.evaluate((threadId) => new Promise((resolve, reject) => {
    const open = indexedDB.open("fern-tts-references:v1", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const database = open.result;
      const request = database.transaction("clips").objectStore("clips").count(threadId);
      request.onsuccess = () => { database.close(); resolve(request.result); };
      request.onerror = () => { database.close(); reject(request.error); };
    };
  }), studioThread)).toBe(0);
  await reloadWithDelayedRead();
  await page.evaluate(() => window.releaseReferenceRead());
  await expect(missingClip).toBeVisible();
  await expect(generate).toBeDisabled();
  assert.deepEqual(errors, []);
  console.log("Saved speech clips survive delayed navigation and rejected file selections. Explicit removal survives a stale read and reload.");
} finally {
  await close();
}
