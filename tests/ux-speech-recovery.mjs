import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, silentWav } from "./ui-fixture.mjs";

const { page, errors, dir, state, close } = await fixture();
const button = (name) => page.getByRole("button", { name, exact: true });
const script = page.getByRole("textbox", { name: "Text to speak" });
const generate = button("Generate speech");
const receiptKey = "fern-qwen3-tts-pending:v1";
const threadsKey = "fern-qwen3-tts-threads:v1";
const savedAt = Date.now() - 60_000;
const posted = [];
let savedId;
let releaseReceipt;
let releaseLibraryStatus;

try {
  // A status snapshot can predate the WAV that the result endpoint recovers.
  state.ttsStatus.outputs = [];
  await page.route("**/api/tts/generate", async (route) => {
    const { requestId, threadId } = route.request().postDataJSON();
    posted.push({ requestId, threadId });
    if (posted.length === 1) {
      savedId = requestId;
      // The worker published a take, but the original renderer never gets a receipt.
      await new Promise((resolve) => { releaseReceipt = resolve; });
    }
    await route.abort().catch(() => {});
  });
  await page.route("**/api/tts/result?jobId=*", (route) => {
    const jobId = new URL(route.request().url()).searchParams.get("jobId");
    const name = `qwen3-tts-${jobId}.wav`;
    const output = jobId === savedId ? { name, url: `/outputs/${name}`, duration: 1, sampleRate: 24000, createdAt: savedAt } : null;
    return route.fulfill({ json: { output } });
  });
  const wav = silentWav(24_000, 1);
  await page.route("**/outputs/qwen3-tts-*.wav*", (route) => route.fulfill({ contentType: "audio/wav", body: wav }));

  await button("Create").click();
  await page.getByRole("menuitem", { name: "Speech", exact: true }).click();
  const original = "Recover this take even though the service lost its receipt.";
  await script.fill(original);
  await generate.click();
  await expect.poll(() => posted.length).toBe(1);
  const receipt = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), receiptKey);
  assert.equal(receipt.id, posted[0].requestId);
  assert.equal(receipt.threadId, posted[0].threadId);
  assert.equal(receipt.text, original);
  // Verify that the original thread was committed before the POST, even before unload.
  const initialThreads = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), threadsKey);
  assert.equal(initialThreads.threads.find((thread) => thread.id === receipt.threadId).text, original);

  await page.reload();
  releaseReceipt();
  await expect(script).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Recovered your audio take", { exact: true })).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const card = page.locator(".audio-take");
  const play = button("Play Take 1");
  const cardBorder = await card.evaluate((element) => getComputedStyle(element).borderTopColor);
  const playBackground = await play.evaluate((element) => getComputedStyle(element).backgroundColor);
  await button("View take").press("Enter");
  await expect(play).toBeFocused();
  await expect(play).toHaveCSS("outline-style", "none");
  await expect(play).toHaveCSS("background-color", playBackground);
  await expect(card).toHaveCSS("border-top-color", cardBorder);
  await expect(card).toHaveCSS("outline-style", "none");
  await expect(script).toHaveValue(original);
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), receiptKey)).toBeNull();
  const savedThreads = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), threadsKey);
  assert.equal(savedThreads.threads.find((thread) => thread.id === receipt.threadId).outputs[0].createdAt, savedAt);
  await page.screenshot({ path: `${dir}/speech-take-recovered.png` });

  // A second restart with a stale receipt must leave one saved take and no repeated notice.
  state.ttsStatus.outputs = [`qwen3-tts-${savedId}.wav`];
  await page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [receiptKey, receipt]);
  await page.reload();
  await expect(script).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), receiptKey)).toBeNull();
  await expect(page.locator(".audio-take")).toHaveCount(1);
  await expect(page.getByText("Recovered your audio take", { exact: true })).toHaveCount(0);

  const nextDraft = "Keep this draft if its WAV never finishes.";
  await script.fill(nextDraft);
  await generate.click();
  await expect(page.getByRole("region", { name: "Speech generation settings" }).getByRole("alert"))
    .toContainText("The audio job was interrupted before the take was saved.");
  await expect(generate).toBeEnabled();
  await expect(script).toHaveValue(nextDraft);
  await expect(page.locator(".audio-take")).toHaveCount(1);
  assert.equal(posted.length, 2);
  assert.notEqual(posted[0].requestId, posted[1].requestId);

  state.ttsStatus.outputs = [];
  await page.reload();
  await expect(script).toBeVisible({ timeout: 30_000 });
  await expect(card).toHaveCount(1);
  await expect(card.getByText("WAV file unavailable")).toBeVisible();
  await expect(card.getByRole("button", { name: "Save audio as…" })).toBeDisabled();
  await card.locator("summary").press("Enter");
  await expect(card.getByText(original)).toBeVisible();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 864, height: 576 });
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await card.screenshot({ path: `${dir}/speech-take-wav-unavailable.png` });

  state.ttsStatus.outputs = null;
  await card.getByRole("button", { name: "Check again" }).press("Enter");
  await expect(card.getByRole("button", { name: "Check again" })).toBeEnabled();
  await expect(card.getByText("WAV file unavailable")).toBeVisible();
  state.ttsStatus.outputs = [`qwen3-tts-${savedId}.wav`];
  await card.getByRole("button", { name: "Check again" }).press("Enter");
  await expect(play).toBeVisible();
  await expect(play).toBeFocused();
  await expect(card.getByText("WAV file unavailable")).toHaveCount(0);
  await expect(card.getByText(original)).toBeVisible();

  state.ttsStatus.outputs = [];
  await page.reload();
  await expect(script).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText("WAV file unavailable")).toBeVisible();
  await page.evaluate(() => {
    window.trashedWavs = [];
    window.studio.deleteOutputAudio = async (name) => { window.trashedWavs.push(name); };
  });
  let resumeStatus;
  await page.route("**/api/tts/status", async (route) => {
    await new Promise((resolve) => { resumeStatus = resolve; });
    await route.fulfill({ json: state.ttsStatus });
  }, { times: 1 });
  await card.getByRole("button", { name: "Check again" }).press("Enter");
  await expect.poll(() => !!resumeStatus).toBe(true);
  await card.getByRole("button", { name: "More actions for Take 1" }).press("ArrowDown");
  await page.getByRole("menuitem", { name: "Remove from thread" }).click();
  // If the WAV returns after confirmation opens, removing the record must still leave the file alone.
  state.ttsStatus.outputs = [`qwen3-tts-${savedId}.wav`];
  resumeStatus();
  await expect(card.locator(".audio-take-play")).toBeAttached();
  await page.getByRole("alertdialog", { name: "Remove this take from the thread?" })
    .getByRole("button", { name: "Remove take" }).click();
  await expect(card).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => window.trashedWavs), []);

  await page.route("**/api/tts/generate", (route) => route.fulfill({ status: 503, json: {
    error: "Fern could not save this speech request. Check local storage and try again.",
    errorCode: "speech-request-storage",
  } }), { times: 1 });
  await generate.click();
  await expect(page.getByRole("region", { name: "Speech generation settings" }).getByRole("alert"))
    .toContainText("Check local storage and try again.");
  await expect(generate).toBeEnabled();
  await expect(script).toHaveValue(nextDraft);
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), receiptKey)).toBeNull();

  // A failed publication has a complete WAV and must keep its pending receipt.
  let diskFull = true;
  const pendingSave = { ...receipt, id: posted[1].requestId, text: nextDraft };
  const name = `qwen3-tts-${pendingSave.id}.wav`;
  Object.assign(state.ttsStatus, { id: pendingSave.id, threadId: pendingSave.threadId,
    operation: "generate", status: "failed", output: null, outputs: [] });
  await page.route(`**/api/tts/result?jobId=${pendingSave.id}`, (route) => diskFull
    ? route.fulfill({ status: 503, json: { error: "The take is ready to save. Free up disk space and retry saving.", errorCode: "speech-save-pending" } })
    : route.fulfill({ json: { output: { name, url: `/outputs/${name}`, duration: 1, sampleRate: 24000, createdAt: savedAt } } }));
  await page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [receiptKey, pendingSave]);
  await page.reload();
  const retrySave = button("Retry saving");
  await expect(retrySave).toBeVisible({ timeout: 30_000 });
  await expect(generate).toBeDisabled();
  assert.equal(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).id, receiptKey), pendingSave.id);
  diskFull = false;
  await retrySave.press("Enter");
  await expect(card).toHaveCount(1);
  await expect(script).toBeFocused();
  await expect(generate).toBeEnabled();
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), receiptKey)).toBeNull();
  assert.equal(posted.length, 2);

  const olderTitle = "Older Library take";
  const newerTitle = "Newer Library take";
  const newerName = `qwen3-tts-${savedId}.wav`;
  const otherThreadId = "audio-thread-12345678-1234-1234-1234-123456789abc";
  await page.evaluate(({ threadsKey, sourceId, name, olderTitle, newerTitle, newerName, otherThreadId }) => {
    const workspace = JSON.parse(localStorage.getItem(threadsKey));
    const source = workspace.threads.find((thread) => thread.id === sourceId);
    const older = source.outputs.find((take) => take.name === name);
    older.title = olderTitle;
    source.outputs.unshift({ ...older, title: newerTitle, name: newerName, url: `/outputs/${newerName}`, createdAt: older.createdAt + 1000 });
    workspace.threads.push({ ...source, id: otherThreadId, title: "Unrelated Speech draft", text: "An unrelated script.", outputs: [] });
    workspace.activeId = otherThreadId;
    localStorage.setItem(threadsKey, JSON.stringify(workspace));
  }, { threadsKey, sourceId: receipt.threadId, name, olderTitle, newerTitle, newerName, otherThreadId });
  Object.assign(state.ttsStatus, { id: null, status: "idle", outputs: [newerName] });
  await page.reload();
  await expect(script).toHaveValue("An unrelated script.");
  const library = page.getByRole("heading", { name: "Library", exact: true });
  const openLibrary = async (count) => {
    await button("Library").click();
    await expect(library).toBeVisible();
    await button(`Audio ${count}`).click();
  };
  await openLibrary(2);
  const olderCard = page.getByRole("article").filter({ hasText: olderTitle });
  const newerCard = page.getByRole("article").filter({ hasText: newerTitle });
  await expect(olderCard.getByText("WAV file unavailable", { exact: true })).toBeVisible();
  await expect(button(`Save audio ${olderTitle}`)).toHaveCount(0);
  await expect(button(`Play ${olderTitle}`)).toHaveCount(0);
  await expect(button(`Play ${newerTitle}`)).toBeVisible();
  await button(`Open Speech thread for ${olderTitle}`).press("Enter");
  await expect(script).toHaveValue(nextDraft);
  await expect(page.getByRole("heading", { name: olderTitle, exact: true })).toBeFocused();

  await openLibrary(2);
  state.ttsStatus.outputs = [name, newerName];
  await olderCard.getByRole("button", { name: "Check again" }).press("Enter");
  await expect(button(`Play ${olderTitle}`)).toBeFocused();
  await expect(button(`Save audio ${olderTitle}`)).toBeVisible();
  await expect(olderCard.getByText("WAV file unavailable", { exact: true })).toHaveCount(0);

  const waitForRestoration = async (item, outputs) => {
    releaseLibraryStatus = undefined;
    await page.route("**/api/tts/status", async (route) => {
      await new Promise((resolve) => { releaseLibraryStatus = resolve; });
      await route.fulfill({ json: { ...state.ttsStatus, outputs } });
    }, { times: 1 });
    await item.getByRole("button", { name: "Check again" }).click();
    await expect.poll(() => !!releaseLibraryStatus).toBe(true);
  };
  const reloadWithMissingTakes = async (available, count) => {
    state.ttsStatus.outputs = available;
    await page.reload();
    await expect(library).toBeVisible({ timeout: 30_000 });
    await button(`Audio ${count}`).click();
    await page.evaluate(() => {
      window.trashedWavs = [];
      window.studio.deleteOutputAudio = async (file) => { window.trashedWavs.push(file); };
    });
  };

  await reloadWithMissingTakes([newerName], 2);
  await waitForRestoration(olderCard, [name, newerName]);
  await button(`Remove audio entry ${olderTitle}`).click();
  const removeTake = button("Remove take");
  await expect(removeTake).toBeVisible();
  releaseLibraryStatus();
  await expect(olderCard.getByText("WAV file unavailable", { exact: true })).toHaveCount(0);
  await removeTake.press("Enter");
  await expect(olderCard).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => window.trashedWavs), []);

  await reloadWithMissingTakes([], 1);
  await waitForRestoration(newerCard, [newerName]);
  await button("Select").click();
  await button(`Select audio: ${newerTitle}`).click();
  await button("Delete selected").click();
  const removeItems = page.getByRole("alertdialog", { name: "Delete 1 item?" }).getByRole("button", { name: "Delete items" });
  await expect(removeItems).toBeVisible();
  releaseLibraryStatus();
  await expect(newerCard.getByText("WAV file unavailable", { exact: true })).toHaveCount(0);
  await removeItems.press("Enter");
  await expect(newerCard).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => window.trashedWavs), []);
  assert.equal(posted.length, 2);

  assert.deepEqual(errors, []);
  console.log("Speech and Library recover the exact take, restore playback, and remove missing records without touching restored WAVs.");
} finally {
  releaseReceipt?.();
  releaseLibraryStatus?.();
  await close();
}
