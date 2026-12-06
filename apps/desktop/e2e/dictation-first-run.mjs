import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import electronPath from "electron";
import { chatApi } from "./chat-reply-timing.mjs";

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repo = path.resolve(desktop, "../..");
const artifacts = path.resolve(process.env.FERN_E2E_ARTIFACTS ?? path.join(repo, "artifacts/native-dictation"));
const wav = path.resolve(process.env.FERN_E2E_DICTATION_WAV ?? path.join(repo, "artifacts/native-speech/speech-cold.wav"));
const sample = await readFile(wav);
assert.equal(sample.toString("ascii", 0, 4), "RIFF");
assert.equal(sample.toString("ascii", 8, 12), "WAVE");
const executable = process.env.FERN_E2E_EXECUTABLE;
const packageFile = process.env.FERN_E2E_PACKAGE_FILE;
const scratch = await mkdtemp(path.join(os.tmpdir(), "fern-dictation-"));
const profile = path.join(scratch, "profile");
const env = { ...process.env, FERN_ROOT: path.join(scratch, "workspace"), FERN_E2E_HEADLESS: "1" };
delete env.ELECTRON_RUN_AS_NODE;
const draft = "Keep this unsent draft.";
const report = { sourceRevision: process.env.FERN_E2E_SOURCE_REVISION ?? process.env.GITHUB_SHA ?? null,
  packaged: Boolean(executable), host: { platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model },
  fixtureSha256: createHash("sha256").update(sample).digest("hex"), recordings: [] };
let app;
let page;
let api;
let step = "launch";

try {
  await mkdir(artifacts, { recursive: true });
  if (packageFile) {
    assert(executable, "The installed-package check requires its Fern executable.");
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(packageFile)) hash.update(bytes);
    report.package = { name: path.basename(packageFile), sha256: hash.digest("hex") };
  }
  app = await electron.launch({ executablePath: executable ?? electronPath,
    args: [...(executable ? [] : [desktop]), `--user-data-dir=${profile}`, "--disable-gpu", "--use-angle=swiftshader",
      "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`,
      // Chromium's macOS audio sandbox blocks the fake microphone from reading the WAV file.
      ...(process.platform === "darwin" ? ["--disable-features=AudioServiceSandbox"] : []),
      ...(process.platform === "linux" ? ["--no-sandbox"] : [])], cwd: repo, env, timeout: 180_000 });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), Boolean(executable));
  await expect.poll(async () => {
    for (const candidate of app.windows()) {
      const url = await candidate.evaluate(() => window.studio?.getApiBaseUrl?.() ?? null).catch(() => null);
      if (url) { page = candidate; api = url; return true; }
    }
    return false;
  }, { timeout: 180_000 }).toBe(true);
  await (await app.browserWindow(page)).evaluate((window) => {
    window.webContents.setBackgroundThrottling(false);
    window.show();
  });
  await page.setViewportSize({ width: 1280, height: 860 });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  const status = () => chatApi(page, api, "/api/stt/status");

  step = "fresh managed Whisper setup";
  assert.equal((await status()).ready, false);
  await composer.fill(draft);
  await button("Settings").click();
  const setupRow = page.locator(".preferences-action-row").filter({ hasText: "Local Voice Dictation (Whisper CPU)" });
  const setupStarted = performance.now();
  await setupRow.getByRole("button", { name: "Install Whisper", exact: true }).press("Enter");
  try {
    await expect.poll(async () => {
      report.runtime = await status();
      return report.runtime.installStatus;
    }, { intervals: [250, 500, 1_000, 2_000], timeout: 1_100_000 }).toMatch(/^(complete|failed)$/);
  } finally {
    report.setupMs = performance.now() - setupStarted;
  }
  assert.equal(report.runtime.installStatus, "complete", report.runtime.installError);
  assert.equal(report.runtime.engine, "faster-whisper-cpu-int8");
  await expect(setupRow.getByRole("button", { name: "Installed", exact: true })).toBeDisabled();
  await page.screenshot({ path: path.join(artifacts, "dictation-ready.png") });
  await page.keyboard.press("g");
  await page.keyboard.press("c");
  await expect(composer).toHaveValue(draft);

  // Dictation runs against the real desktop service. Restrict renderer traffic to loopback after setup.
  const externalRendererRequests = [];
  await page.context().route("http{s,}://**/*", (route) => {
    if (new URL(route.request().url()).origin === new URL(api).origin) return route.continue();
    externalRendererRequests.push(new URL(route.request().url()).origin);
    return route.abort();
  });
  const generated = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/text/generate") generated.push(request.url());
  });
  for (const name of ["first", "warm", "reopened"]) {
    step = `${name} microphone recording`;
    const previous = await composer.inputValue();
    await button("Voice dictation").press("Enter");
    const stop = button("Stop voice dictation");
    await expect(stop).toBeEnabled();
    await page.waitForTimeout(6_500);
    const finished = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/stt/transcribe",
      { timeout: 120_000 });
    const stoppedAt = performance.now();
    await stop.press("Enter");
    const response = await finished;
    const result = await response.json();
    const request = response.request().postDataJSON();
    assert(response.ok(), result.error);
    assert.match(request.mimeType, /^audio\/webm/);
    const audio = Buffer.from(request.audioBase64, "base64");
    assert.equal(audio.readUInt32BE(0), 0x1a45dfa3, "Expected an actual WebM microphone capture.");
    assert.equal(result.engine, "faster-whisper-cpu-int8");
    assert.match(result.text, /local voice is ready/i);
    await expect(composer).toHaveValue(`${previous} ${result.text.trim()}`);
    await expect(composer).toBeFocused();
    report.recordings.push({ name, responseMs: result.durationMs, stopToDraftMs: performance.now() - stoppedAt,
      audioBytes: audio.length, text: result.text });
    if (name === "warm") {
      const retained = await composer.inputValue();
      await page.reload();
      await expect(composer).toHaveValue(retained);
      assert.equal((await status()).ready, true);
    }
  }
  assert.deepEqual(generated, []);
  assert.deepEqual(externalRendererRequests, []);
  await page.screenshot({ path: path.join(artifacts, "dictation-draft.png") });
} catch (error) {
  report.failure = { step, message: String(error) };
  if (page) await page.screenshot({ path: path.join(artifacts, "dictation-failure.png"), timeout: 10_000 }).catch(() => {});
  await copyFile(path.join(profile, "logs", "fern-main.log"), path.join(artifacts, "fern-main.log")).catch(() => {});
  throw error;
} finally {
  await writeFile(path.join(artifacts, "dictation-first-run.json"), JSON.stringify(report, null, 2) + "\n");
  try { await app?.close(); }
  finally { await rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); }
}
