import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chatApi } from "./chat-reply-timing.mjs";

export async function verifyMediaAvailability(page, api) {
  const { platform, architecture } = await page.evaluate(() => ({
    platform: window.studio.platform, architecture: window.studio.architecture,
  }));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const windows = platform === "win32";
  const speechDraft = "Keep this script when the voice reference is unavailable.";
  const videoDraft = "Retain this motion prompt without its first frame.";
  await page.evaluate(({ speechDraft, videoDraft }) => {
    const audio = { id: "audio-thread-platform-check", title: "Speech attachment check", model: "base-0.6b",
      text: speechDraft, outputs: [], referenceFileName: "missing-voice.wav" };
    const video = { id: "video-12345678-1234-1234-1234-123456789abc", title: "Video attachment check", prompt: videoDraft,
      seed: "42", selectedModelId: "wan22-turbo", qualityPreset: "balanced", aspectPreset: "auto", enableAudio: false,
      width: 512, height: 320, referenceLabel: "missing-first-frame.png" };
    localStorage.setItem("fern-qwen3-tts-threads:v1", JSON.stringify({ activeId: audio.id, threads: [audio] }));
    localStorage.setItem("fern-video-threads:v1", JSON.stringify({ activeId: video.id, threads: [video] }));
    localStorage.setItem("fern-last-workspace:v1", "tts");
  }, { speechDraft, videoDraft });
  await page.reload();
  const speech = page.getByRole("region", { name: "Speech generation settings", exact: true });
  const speechStatus = await chatApi(page, api, "/api/tts/status");
  const speechReason = speechStatus.setupUnavailableReason;
  await expect(speech.getByRole("textbox", { name: "Text to speak", exact: true })).toHaveValue(speechDraft);
  await expect(speech.getByText("missing-voice.wav · unavailable", { exact: true })).toBeVisible();
  await expect(page.locator("#tts-reference-file")).toHaveAccessibleName("Replace reference clip");
  if (windows) {
    assert.equal(speechReason, null);
    await expect(speech.getByRole("button", { name: "Set up model", exact: true })).toBeEnabled();
  } else {
    const expected = platform === "darwin"
      ? architecture === "arm64" ? "Speech generation is unavailable in the Mac beta." : "Speech setup requires Fern on Windows x64."
      : "Qwen3-TTS setup is unavailable in the Linux beta.";
    assert.equal(speechReason, expected);
    await expect(speech.getByText(expected, { exact: true })).toBeVisible();
    await expect(speech.getByRole("button", { name: "Set up model", exact: true })).toHaveCount(0);
    await expect(speech.getByRole("button", { name: "Generate speech", exact: true })).toBeDisabled();
  }

  if (await button("Expand sidebar").isVisible()) await button("Expand sidebar").click();
  await page.locator('[data-thread-id="video-12345678-1234-1234-1234-123456789abc"]').click();
  await expect(page.getByRole("textbox", { name: "Motion prompt", exact: true })).toHaveValue(videoDraft);
  await expect(page.getByText("The saved first frame is unavailable. Replace it or remove it.", { exact: true })).toBeVisible();
  let video;
  await expect.poll(async () => {
    video = (await chatApi(page, api, "/api/video/status")).model;
    return video.checking;
  }, { timeout: 20_000 }).toBe(false);
  assert.equal(video.platformSupported, windows);
  assert.equal(video.runtimeReady, false);
  const videoReason = video.setupUnavailableReason ?? "Video generation requires a GPU. Select GPU in Preferences.";
  if (!windows) assert.match(videoReason, /Windows x64 and an Intel GPU/);
  await expect(page.getByText(videoReason, { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(button("Generate video")).toBeDisabled();
  return { platform, architecture, speechSetupUnavailableReason: speechReason ?? null,
    videoPlatformSupported: video.platformSupported, videoReason, missingVoiceReference: true, missingFirstFrame: true };
}
