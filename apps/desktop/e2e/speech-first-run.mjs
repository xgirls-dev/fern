import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { _electron as electron, expect } from "@playwright/test";
import electronPath from "electron";
import { chooseSelectOption } from "../../../tests/select-option.mjs";
import { chatApi } from "./chat-reply-timing.mjs";

assert(process.platform === "win32" && process.arch === "x64", "Speech setup requires Windows x64.");
const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repo = path.resolve(desktop, "../..");
const artifacts = path.resolve(process.env.FERN_E2E_ARTIFACTS ?? path.join(repo, "artifacts/native-speech"));
const modelId = process.env.FERN_E2E_SPEECH_MODEL ?? "custom-0.6b";
const catalog = JSON.parse(await readFile(path.join(repo, "scripts/tts_model_catalog.json"), "utf8"))[modelId];
assert(catalog, `Unknown Speech model ${modelId}.`);
const clone = modelId.startsWith("base-");
const design = modelId === "voice-design-1.7b";
const referencePath = process.env.FERN_E2E_SPEECH_REFERENCE;
assert(!clone || referencePath, "Voice clone tests need a Fern-generated reference take.");
const referenceBytes = clone ? await readFile(referencePath) : null;
const voiceDescription = "A friendly adult voice speaking clearly at a relaxed pace.";
const referenceText = "Hello from Fern. Your local voice is ready.";
const scratch = await mkdtemp(path.join(os.tmpdir(), "fern-speech-first-run-"));
const root = path.join(scratch, "workspace");
const profile = path.join(scratch, "profile");
const env = { ...process.env, FERN_ROOT: root, FERN_E2E_HEADLESS: "1" };
delete env.ELECTRON_RUN_AS_NODE;
const executable = process.env.FERN_E2E_EXECUTABLE;
const packageFile = process.env.FERN_E2E_PACKAGE_FILE;
const draft = referenceText;
const report = { sourceRevision: process.env.FERN_E2E_SOURCE_REVISION ?? process.env.GITHUB_SHA ?? null,
  host: { platform: process.platform, os: os.release(), cpu: os.cpus()[0]?.model, ramBytes: os.totalmem() },
  packaged: Boolean(executable), modelId, modelRevision: catalog.revision, phases: {} };
let app;
let page;
let step = "launch";

if (referenceBytes) report.reference = { sha256: createHash("sha256").update(referenceBytes).digest("hex"),
  format: inspectWave(referenceBytes), transcript: referenceText };

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

function inspectWave(bytes) {
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length, "The published RIFF should be complete.");
  let format;
  let samples;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const name = bytes.toString("ascii", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    assert(start + length <= bytes.length);
    if (name === "fmt ") format = bytes.subarray(start, start + length);
    if (name === "data") samples = bytes.subarray(start, start + length);
    offset = start + length + (length % 2);
  }
  assert(format && samples);
  assert.equal(format.readUInt16LE(0), 1, "Expect PCM audio.");
  assert.equal(format.readUInt16LE(2), 1, "Expect mono audio.");
  assert.equal(format.readUInt16LE(14), 16);
  const sampleRate = format.readUInt32LE(4);
  assert.equal(sampleRate, 24_000);
  assert.equal(samples.length % 2, 0);
  const duration = samples.length / (sampleRate * 2);
  assert(duration >= 0.5 && duration < 12, `Unexpected duration ${duration}`);
  let peak = 0;
  for (let offset = 0; offset < samples.length; offset += 2) peak = Math.max(peak, Math.abs(samples.readInt16LE(offset)));
  assert(peak > 100, "The synthesized take should contain audible samples.");
  return { bytes: bytes.length, duration, sampleRate, peak };
}

function synthesisTiming(logs) {
  const elapsed = (pattern) => {
    const line = logs.find((message) => pattern.test(message));
    const seconds = line?.match(/\+([\d.]+)s\]/)?.[1];
    assert(seconds !== undefined, `Missing timing for ${pattern} in ${JSON.stringify(logs)}.`);
    return Number(seconds);
  };
  const generationStarts = elapsed(/Generating speech tokens on CPU/i);
  const decoderStarts = elapsed(/Decoding the audio waveform/);
  const decoderEnds = elapsed(/Audio waveform decoded/);
  assert(generationStarts <= decoderStarts && decoderStarts <= decoderEnds);
  return { generationStartsSeconds: generationStarts, codesSeconds: decoderStarts - generationStarts,
    waveformSeconds: decoderEnds - decoderStarts };
}

try {
  await mkdir(artifacts, { recursive: true });
  if (packageFile) {
    assert(executable, "Package verification requires an installed Fern executable.");
    report.package = { name: path.basename(packageFile), sha256: await sha256(packageFile) };
  }
  app = await electron.launch({ executablePath: executable ?? electronPath,
    args: [...(executable ? [] : [desktop]), `--user-data-dir=${profile}`, "--disable-gpu", "--use-angle=swiftshader"],
    cwd: repo, env, timeout: 180_000 });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), Boolean(executable));
  let api;
  await expect.poll(async () => {
    const count = await app.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows();
      for (const window of windows) window.webContents.setBackgroundThrottling(false);
      return windows.length;
    }).catch(() => 0);
    if (!count) return false;
    for (const candidate of app.windows()) {
      const url = await candidate.evaluate(() => window.studio?.getApiBaseUrl?.()).catch(() => null);
      if (url) { page = candidate; api = url; return true; }
    }
    return false;
  }, { timeout: 180_000 }).toBe(true);
  await (await app.browserWindow(page)).evaluate(window => window.show());
  await page.setViewportSize({ width: 1280, height: 860 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const speech = page.getByRole("region", { name: "Speech generation settings", exact: true });
  const composer = speech.getByRole("textbox", { name: "Text to speak" });
  const status = () => chatApi(page, api, "/api/tts/status");
  const model = (job) => job.models.find((model) => model.id === modelId);
  const waitForJob = async (name, operation, after, timeout) => {
    let job;
    let phase;
    try {
      await expect.poll(async () => {
        job = await status();
        if (job.operation !== operation || job.id === after) return "pending";
        if (job.phase !== phase) {
          phase = job.phase;
          console.log(name, phase);
        }
        return job.status;
      }, { timeout, intervals: [250, 500, 1_000, 2_000] }).toMatch(/^(complete|failed|stopped)$/);
    } finally {
      if (job) report.phases[name] = { id: job.id, threadId: job.threadId, status: job.status, error: job.error,
        elapsedSeconds: job.finishedAt ? job.finishedAt - job.startedAt : null, logs: job.logs, diagnostics: job.diagnostics, output: job.output };
    }
    assert.equal(job.status, "complete", job.error || JSON.stringify(job.logs));
    assert.equal(job.model, modelId);
    return job;
  };

  step = "fresh Speech draft and setup";
  await button("Settings").click({ timeout: 90_000 });
  await chooseSelectOption(page.getByRole("combobox", { name: "Generation device", exact: true }), "CPU");
  await button("Create").click();
  await page.getByRole("menuitem", { name: "Speech", exact: true }).click();
  await composer.fill(draft);
  const source = speech.getByRole("group", { name: "Voice source", exact: true });
  if (design) {
    await source.getByRole("button", { name: /^Design a voice/ }).click();
    await speech.getByRole("textbox", { name: "Voice description" }).fill(voiceDescription);
  } else if (clone) {
    await source.getByRole("button", { name: /^Clone a voice/ }).click();
    await speech.locator("#tts-reference-file").setInputFiles(referencePath);
  }
  if (modelId.endsWith("1.7b") && !design) {
    await speech.getByRole("group", { name: "Model size", exact: true }).getByRole("button", { name: /^1\.7B/ }).click();
  }
  await chooseSelectOption(speech.getByRole("combobox", { name: "Language", exact: true }), "English");
  const before = await status();
  assert.equal(before.environmentReady, false);
  assert.equal(model(before).installed, false);
  const expectedDownload = (catalog.bytes / 1e9).toFixed(2);
  const expectedFree = (Math.ceil((catalog.bytes + 512 * 1024 ** 2) / 1e7) / 100).toFixed(2);
  const includes = clone ? "Speech tokenizer, Speaker encoder" : "Speech tokenizer";
  const setup = speech.getByRole("button", { name: "Set up model", exact: true });
  const requirementPattern = new RegExp(`${expectedDownload.replace(".", "\\.")} GB.*CPU.*${expectedFree.replace(".", "\\.")} GB.*${includes}`, "is");
  await expect(setup).toHaveAccessibleDescription(requirementPattern);
  await page.screenshot({ path: path.join(artifacts, "speech-setup.png") });
  await setup.press("Enter");
  const installed = await waitForJob("setup", "setup", before.id, 1_350_000);
  assert(installed.environmentReady && model(installed).ready);
  assert.equal(model(installed).bytes, catalog.bytes);
  for (const file of catalog.files) {
    const fullPath = path.join(root, "models", "qwen3-tts", catalog.folder, file.path);
    assert.equal((await stat(fullPath)).size, file.size, file.path);
    assert.equal(await sha256(fullPath), file.sha256, file.path);
  }
  report.verifiedFiles = catalog.files.length;
  report.verifiedModelBytes = catalog.bytes;
  await expect(composer).toHaveValue(draft);
  await expect(composer).toBeFocused();
  assert.deepEqual(installed.outputs, []);

  const synthesize = async (name, after, transcript = "") => {
    const generate = speech.getByRole("button", { name: "Generate speech", exact: true });
    await expect(generate).toBeEnabled({ timeout: 30_000 });
    const posted = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/tts/generate" && request.method() === "POST");
    await generate.press("Enter");
    const payload = (await posted).postDataJSON();
    assert.equal(payload.device, "CPU");
    assert.equal(payload.model, modelId);
    assert.equal(payload.text, draft);
    assert.equal(payload.language, "English");
    assert.equal(payload.threadId, installed.threadId);
    if (design) assert.equal(payload.instruction, voiceDescription);
    if (clone) {
      assert.equal(payload.referenceText ?? "", transcript);
      assert(Buffer.from(payload.referenceAudio, "base64").equals(referenceBytes), "Expected the exact reference take bytes.");
    }
    const job = await waitForJob(name, "generate", after, 360_000);
    assert.equal(job.id, payload.requestId);
    assert.match(job.output.name, /^qwen3-tts-[a-f0-9-]+\.wav$/);
    const original = path.join(root, "outputs", job.output.name);
    const wav = inspectWave(await readFile(original));
    assert.equal(wav.duration, job.output.duration);
    report.phases[name].wav = { ...wav, sha256: await sha256(original) };
    report.phases[name].timing = synthesisTiming(job.logs);
    if (name !== "cold") await copyFile(original, path.join(artifacts, `speech-${name}.wav`));
    const take = page.locator(`[data-output-name="${job.output.name}"]`);
    await expect(take).toBeVisible({ timeout: 30_000 });
    return { job, take };
  };

  step = "cold CPU synthesis and playback";
  const cold = await synthesize("cold", installed.id);
  assert.match(cold.job.logs.join("\n"), /Compiling voice model and speech tokenizer on CPU/);
  const player = cold.take.locator("audio");
  await player.evaluate((audio) => { audio.muted = true; });
  await cold.take.getByRole("button", { name: /^Play / }).press("Enter");
  await expect.poll(() => player.evaluate((audio) => audio.currentTime)).toBeGreaterThan(0.1);
  report.playbackAdvanced = true;
  await player.evaluate((audio) => audio.pause());

  step = "export and warm CPU synthesis";
  const exportPath = path.join(artifacts, "speech-cold.wav");
  // Pick the destination in the test while leaving the desktop export IPC and copy intact.
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, exportPath);
  await cold.take.getByRole("button", { name: "Save audio as…", exact: true }).press("Enter");
  await expect.poll(() => sha256(exportPath).catch(() => null)).toBe(report.phases.cold.wav.sha256);
  report.exportMatched = true;
  await composer.fill("Different unsent draft.");
  await cold.take.getByRole("button", { name: "Use setup", exact: true }).press("Enter");
  await expect(composer).toHaveValue(draft);
  await expect(composer).toBeFocused();
  const warm = await synthesize("warm", cold.job.id);
  assert.match(warm.job.logs.join("\n"), /Model is warm and ready/);
  assert.notEqual(warm.job.output.name, cold.job.output.name);
  if (clone) {
    step = "transcript-conditioned CPU clone";
    await speech.getByRole("textbox", { name: /^Words spoken in the clip/ }).fill(referenceText);
    const withTranscript = await synthesize("transcript", warm.job.id, referenceText);
    await synthesize("transcript-warm", withTranscript.job.id, referenceText);
  }
  await page.reload();
  await expect(page.locator(`[data-output-name="${cold.job.output.name}"]`)).toBeAttached({ timeout: 30_000 });
  await expect(page.locator(`[data-output-name="${warm.job.output.name}"]`)).toBeAttached();
  await page.screenshot({ path: path.join(artifacts, "speech-takes.png") });
  if (modelId === "custom-0.6b") {
    step = "repair one damaged Speech model file";
    const generate = speech.getByRole("button", { name: "Generate speech", exact: true });
    await expect(generate).toBeEnabled({ timeout: 30_000 });
    const installedDir = path.join(root, "models", "qwen3-tts", catalog.folder);
    const changed = path.join(installedDir, "config.json");
    const digest = await sha256(changed);
    const config = await readFile(changed);
    config[0] ^= 1;
    await writeFile(changed, config);
    const future = new Date(Date.now() + 5_000);
    await utimes(changed, future, future);
    const preserved = path.join(installedDir, "speech_tokenizer", "openvino_speech_tokenizer_decoder_model.bin");
    const beforeRepair = await stat(preserved);
    await expect.poll(async () => model(await status()).ready).toBe(false);
    const rejected = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/tts/generate"
      && response.request().method() === "POST");
    await generate.press("Enter");
    const rejection = await rejected;
    assert.equal(rejection.status(), 400);
    assert.match((await rejection.json()).error, /set up this Qwen3-TTS model/i);
    assert.equal((await status()).id, warm.job.id);
    await expect(composer).toHaveValue(draft);
    await setup.press("Enter");
    const repaired = await waitForJob("repair", "setup", warm.job.id, 180_000);
    assert(model(repaired).ready);
    assert.equal(await sha256(changed), digest);
    assert.equal((await stat(preserved)).mtimeMs, beforeRepair.mtimeMs);
    assert.deepEqual(repaired.logs.flatMap((line) => line.match(/Downloading (\S+\.json) ·/)?.[1] ?? []), ["config.json"]);
    await expect(composer).toHaveValue(draft);
    await synthesize("after-repair", repaired.id);
    report.repairPreservedVerifiedFiles = true;
  }
  assert.deepEqual(errors, []);
} catch (error) {
  report.failure = { step, message: String(error) };
  if (page) await page.screenshot({ path: path.join(artifacts, "speech-failure.png"), timeout: 10_000 }).catch(() => {});
  await copyFile(path.join(profile, "logs", "fern-main.log"), path.join(artifacts, "fern-main.log")).catch(() => {});
  if (clone && [report.phases.transcript, report.phases["transcript-warm"]].some((phase) => phase?.status === "failed")) {
    const tokenizer = path.join(root, "models", "qwen3-tts", catalog.folder, "speech_tokenizer");
    await copyFile(path.join(tokenizer, "openvino_speech_tokenizer_encoder_model.xml"), path.join(artifacts, "encoder.xml")).catch(() => {});
    const python = path.join(root, ".venv-qwen3-tts", "Scripts", "python.exe");
    await promisify(execFile)(python, [path.join(repo, "benchmarks/speech-encoder.py"), tokenizer, referencePath,
      path.join(artifacts, "encoder-probe.json")], { timeout: 150_000 }).catch((failure) => {
      report.encoderProbeFailure = failure.message;
    });
  }
  throw error;
} finally {
  await writeFile(path.join(artifacts, "speech-first-run.json"), JSON.stringify(report, null, 2) + "\n");
  try { await app?.close(); }
  finally { await rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); }
}
