import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import electronPath from "electron";
import { chatApi, observeChatReply, readReplyTiming } from "./chat-reply-timing.mjs";
import { verifyMediaAvailability } from "./media-availability.mjs";
import { chooseChatModel } from "../../../tests/chat-model-loader.mjs";
import { savedTextWorkspace } from "../../../tests/ui-fixture.mjs";

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repo = path.resolve(desktop, "../..");
const catalogId = "qwen2.5-0.5b-instruct-gguf";
const catalog = JSON.parse(await readFile(path.join(repo, "scripts/text_model_catalog.json"), "utf8"));
const spec = catalog[catalogId];
const weights = spec.files.find(file => file.path === spec.modelFile);
const photoStarterId = "qwen3-vl-2b-instruct-gguf";
const photoSpec = catalog[photoStarterId];
const visionRevision = "b9e4379657e1450d04d02eec8e345667265b0a00";
const visionAssets = [
  {
    name: "SmolVLM-256M-Instruct-Q8_0.gguf",
    bytes: 175_054_528,
    sha256: "2a31195d3769c0b0fd0a4906201666108834848db768af11de1d2cef7cd35e65",
  },
  {
    name: "mmproj-SmolVLM-256M-Instruct-Q8_0.gguf",
    bytes: 103_769_856,
    sha256: "7e943f7c53f0382a6fc41b6ee0c2def63ba4fded9ab8ed039cc9e2ab905e0edd",
  },
];
const artifacts = path.resolve(process.env.FERN_E2E_ARTIFACTS ?? path.join(repo, "artifacts/model-recovery"));
const packaged = process.env.FERN_E2E_EXECUTABLE;
const collectEvidence = Boolean(packaged) || process.env.FERN_E2E_RELEASE_EVIDENCE === "1";
const packageFile = process.env.FERN_E2E_PACKAGE_FILE;
const seed = process.env.FERN_E2E_GGUF_WEIGHTS;
const scratch = await mkdtemp(path.join(os.tmpdir(), "fern-model-recovery-"));
const textRoot = path.join(scratch, "text-models");
const stage = path.join(textRoot, spec.folder + ".download");
const staged = path.join(stage, spec.modelFile);
const linkedPath = path.join(scratch, "linked-qwen.gguf");
const relocatedPath = path.join(scratch, "relocated-qwen.gguf");
const env = {
  ...process.env, FERN_ROOT: path.join(scratch, "data"), FERN_E2E_HEADLESS: "1",
  FERN_TEXT_MODEL_ROOT: textRoot, FERN_TEXT_MODEL_REGISTRY: path.join(scratch, "registry.json"),
};
delete env.ELECTRON_RUN_AS_NODE;
const report = { platform: process.platform, architecture: process.arch, packaged: Boolean(packaged),
  sourceRevision: process.env.FERN_E2E_SOURCE_REVISION ?? process.env.GITHUB_SHA ?? null,
  starterSource: seed ? "staged weights" : "catalog download", steps: {} };
if (collectEvidence) report.releaseEvidence = { screens: {}, replies: {} };

const copyWeights = (source, target) => copyFile(source, target, constants.COPYFILE_FICLONE);
const firstDraft = "Name only the capital of France.";
const repairDraft = "Name only the capital of Italy.";
const linkedDraft = "Answer in one word. What is the capital of France?";
const relinkDraft = "Name only the capital of Japan.";
const visionDraft = "What color is this square? Answer with one color.";
const resumedDraft = "Name only the capital of Germany.";

async function digest(file) {
  const checksum = createHash("sha256");
  for await (const bytes of createReadStream(file)) checksum.update(bytes);
  return checksum.digest("hex");
}

async function stageVisionAssets() {
  const directory = path.join(scratch, "linked-vision");
  await mkdir(directory);
  const fixtureDirectory = process.env.FERN_E2E_VISION_WEIGHTS_DIR;
  const paths = [];
  for (const { name, bytes, sha256 } of visionAssets) {
    const file = path.join(directory, name);
    if (fixtureDirectory) {
      await copyWeights(path.join(fixtureDirectory, name), file);
    } else {
      const url = `https://huggingface.co/ggml-org/SmolVLM-256M-Instruct-GGUF/resolve/${visionRevision}/${name}`;
      const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      assert(response.ok && response.body, `Fetching ${name} returned HTTP ${response.status}`);
      let received = 0;
      const limit = new Transform({
        transform(chunk, _, callback) {
          received += chunk.length;
          callback(received > bytes ? Error(`${name} exceeds its pinned size`) : null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(file, { flags: "wx" }));
    }
    assert.equal((await stat(file)).size, bytes, `Pinned size of ${name}`);
    assert.equal(await digest(file), sha256, `Pinned checksum of ${name}`);
    paths.push(file);
  }
  return paths;
}

let app;
let page;
let api;
let step = "startup";
function traceStep(name) {
  step = name;
  console.log(name);
}

async function launch(profile = "profile") {
  page = undefined;
  app = await electron.launch({
    executablePath: packaged ?? electronPath,
    args: [...(packaged ? [] : [desktop]), `--user-data-dir=${path.join(scratch, profile)}`,
      "--disable-gpu", "--use-angle=swiftshader", ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    cwd: repo,
    env,
    timeout: 180_000,
  });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), Boolean(packaged));
  await expect.poll(async () => {
    const count = await app.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows();
      for (const window of windows) window.webContents.setBackgroundThrottling(false);
      return windows.length;
    }).catch(() => 0);
    if (!count) return false;
    for (const candidate of app.windows()) {
      const base = await candidate.evaluate(() => window.studio?.getApiBaseUrl?.() ?? null).catch(() => null);
      if (base) {
        page = candidate;
        api = base;
        return true;
      }
    }
    return false;
  }, { timeout: 180_000 }).toBe(true);
  if (collectEvidence) await (await app.browserWindow(page)).evaluate(window => window.show());
}

try {
  await mkdir(artifacts, { recursive: true });
  if (packageFile) {
    assert(packaged, "Package verification requires a packaged executable");
    report.package = { name: path.basename(packageFile), sha256: await digest(packageFile) };
  }
  if (seed) {
    await mkdir(stage, { recursive: true });
    await copyWeights(seed, staged);
  }
  await launch();
  await page.evaluate(() => {
    localStorage.setItem("fern-compute-preference:v1", JSON.stringify({ allowCpu: true, device: "CPU" }));
    localStorage.setItem("fern-last-workspace:v1", "text");
  });
  await page.reload();
  const status = () => chatApi(page, api, "/api/text/status");
  const button = name => page.getByRole("button", { name, exact: true });
  const sidebar = () => page.locator(".studio-sidebar");
  const composer = () => page.getByRole("textbox", { name: "Message", exact: true });
  const send = () => button("Send message");
  const library = () => page.getByRole("region", { name: "Text models", exact: true });
  const recommendedCard = () => library().getByRole("article").filter({
    has: page.getByRole("heading", { name: spec.name, exact: true }),
  });

  const expandSidebar = async () => {
    if (await button("Expand sidebar").isVisible()) await button("Expand sidebar").click();
  };
  const showModels = async () => {
    await expandSidebar();
    await sidebar().getByRole("button", { name: "Models", exact: true }).click();
    await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Text", exact: true }).click();
  };
  const newChat = async () => {
    await expandSidebar();
    await button("Create").click();
    const item = page.getByRole("menuitem", { name: "Chat", exact: true });
    await item.click();
    await expect(item).toBeHidden();
    // The menu hands focus back before the next frame creates and focuses the chat.
    await expect(composer()).toBeFocused();
  };
  const reopenChat = async (prompt) => {
    await expandSidebar();
    await sidebar().getByRole("button", { name: `Chat: ${prompt}`, exact: true }).click();
  };
  const setFilePicker = async (files, title) => app.evaluate(({ dialog }, { files, title }) => {
    dialog.showOpenDialog = async (...args) => {
      const options = args.at(-1);
      assertPicker(options);
      return { canceled: false, filePaths: files };
    };
    function assertPicker(options) {
      if (options.title !== title || !options.filters?.some(filter => filter.extensions.includes("gguf"))) {
        throw new Error("Unexpected GGUF file picker");
      }
    }
  }, { files, title });
  const importGguf = async files => {
    await setFilePicker(files, "Choose a GGUF model and optional vision projector");
    await library().getByRole("button", { name: "Add local model", exact: true }).click();
    if (process.platform !== "darwin") {
      await page.getByRole("menuitem", { name: "Import GGUF file (.gguf)", exact: true }).click();
    }
  };
  const waitForInstall = async (operation, id = catalogId) => {
    const started = performance.now();
    let snapshot;
    let catalogEntry;
    await expect.poll(async () => {
      snapshot = await status();
      const install = snapshot.modelInstall;
      catalogEntry = snapshot.recommendedModels.find(model => model.id === id);
      if (install.operation !== operation || (install.modelId !== id && install.modelId !== catalogEntry?.registeredModelId)) return false;
      if (install.status === "failed") throw Error(install.error);
      return install.status === "complete";
    }, { timeout: 720_000, intervals: [1_000, 2_000, 5_000] }).toBe(true);
    const elapsedMs = Math.round(performance.now() - started);
    const timings = snapshot.modelInstall.timings;
    assert(timings?.elapsedMs > 0, "The completed install should include backend timings");
    const files = catalog[id].files;
    const staged = operation === "repair" || (id === catalogId && seed);
    assert.equal(timings.downloadedBytes, staged ? 0 : files.reduce((bytes, file) => bytes + file.size, 0));
    const model = snapshot.models.find(model => model.id === catalogEntry?.registeredModelId);
    assert.equal(model?.ownership, "managed");
    assert(model.installed);
    for (const file of files) {
      assert.equal(await digest(path.join(path.dirname(model.path), file.path)), file.digest, `Installed checksum of ${file.path}`);
    }
    report.steps[id === catalogId ? operation : "firstPhotoInstall"] = { elapsedMs, timings, checksum: files[0].digest };
    console.log(`${operation} backend timings ${JSON.stringify(timings)}`);
    return model;
  };
  const captureEvidence = async (name, scope, { theme, width, height, zoom }) => {
    const html = page.locator("html");
    const originalTheme = await html.getAttribute("data-theme");
    const originalViewport = page.viewportSize() ?? await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const nativeWindow = await app.browserWindow(page);
    const originalZoom = await nativeWindow.evaluate(window => window.webContents.getZoomFactor());
    try {
      if (originalTheme !== theme) await button("Toggle theme").press("Enter");
      await expect(html).toHaveAttribute("data-theme", theme);
      await page.setViewportSize({ width, height });
      await nativeWindow.evaluate((window, zoom) => window.webContents.setZoomFactor(zoom), zoom);
      await expect(scope).toBeVisible();
      const screenshot = `${name}.png`;
      const accessibilityTree = `${name}-accessibility.yml`;
      await page.screenshot({ path: path.join(artifacts, screenshot) });
      await writeFile(path.join(artifacts, accessibilityTree), (await scope.ariaSnapshot()) + "\n");
      report.releaseEvidence.screens[name] = { screenshot, accessibilityTree, theme, width, height, zoom };
    } finally {
      await nativeWindow.evaluate((window, zoom) => window.webContents.setZoomFactor(zoom), originalZoom);
      await page.setViewportSize(originalViewport);
      if ((await html.getAttribute("data-theme")) !== originalTheme) {
        await button("Toggle theme").press("Enter");
        await expect(html).toHaveAttribute("data-theme", originalTheme);
      }
    }
  };
  const reply = async (expected, modelId, evidenceName) => {
    const before = (await status()).job.id;
    const sendControl = send();
    const timing = collectEvidence && evidenceName ? await observeChatReply(sendControl) : null;
    let job;
    try {
      if (timing) await sendControl.press("Enter");
      else await sendControl.click();
      await expect.poll(async () => {
        job = (await status()).job;
        if (job.id === before) return false;
        if (job.status === "failed") throw Error(job.error);
        return job.status === "complete";
      }, { timeout: 120_000, intervals: [150, 300, 750] }).toBe(true);
      assert.equal(job.result?.device, "CPU");
      assert.equal(job.modelId, modelId);
      assert.match(job.partialText, expected);
      await expect(page.getByText(expected)).toBeVisible();
    } catch (error) {
      await timing?.dispose().catch(() => {});
      throw error;
    }
    if (timing) {
      const { backend, device, inputTokens, outputTokens, runtimeTiming } = job.result;
      for (const metric of ["prefillMs", "decodeMs", "firstOutputChunkMs"]) {
        assert(Number.isFinite(runtimeTiming?.[metric]) && runtimeTiming[metric] >= 0,
          `${evidenceName} should time ${metric}.`);
      }
      report.releaseEvidence.replies[evidenceName] = {
        backend, device, inputTokens, outputTokens, runtimeTiming, renderer: await readReplyTiming(timing),
        keyboard: "Enter on Send message", threadId: job.threadId, modelId: job.modelId,
      };
    }
    return job;
  };
  const unload = async model => {
    await chatApi(page, api, "/api/text/models/unload", { modelId: model.id });
    assert(!(await status()).residentModels?.some(resident => resident.modelId === model.id));
  };
  const confirmRemoval = async (action, modelId) => {
    const response = page.waitForResponse(reply => reply.url() === api + "/api/text/models/remove");
    await library().getByRole("group", { name: "Confirm removal" }).getByRole("button", { name: action, exact: true }).click();
    const completed = await response;
    assert(completed.ok(), `${action} returned HTTP ${completed.status()}: ${await completed.text()}`);
    await expect.poll(async () => (await status()).models.some(model => model.id === modelId)).toBe(false);
  };

  traceStep("Native Speech and Video availability");
  report.steps.mediaAvailability = await verifyMediaAvailability(page, api);
  await newChat();

  traceStep("Fresh draft and recommended installation");
  await expect.poll(async () => (await status()).ggufAvailable, { timeout: 120_000 }).toBe(true);
  assert.deepEqual((await status()).models, []);
  await expect(composer()).toBeVisible({ timeout: 30_000 });
  await composer().fill(firstDraft);
  await expect(composer()).toHaveValue(firstDraft);
  const starter = page.getByRole("region", { name: "Starter chat model" });
  await expect(starter.getByText(spec.name, { exact: true })).toBeVisible();
  await expect(starter.getByText(/491 MB.*Matched to your CPU/)).toBeVisible();
  if (collectEvidence) {
    await captureEvidence("starter-light", starter, { theme: "light", width: 1440, height: 920, zoom: 1 });
  }
  await starter.getByRole("button", { name: /^(Download & start chatting|Resume download)$/ }).press("Enter");
  await expect(composer()).toBeFocused();
  const managed = await waitForInstall("install");
  assert.equal((await status()).job.status, "idle");
  await expect(composer()).toBeFocused();
  await expect(composer()).toHaveValue(firstDraft);
  const first = await reply(/\bParis\b/i, managed.id, "coldText");
  if (collectEvidence) {
    await composer().fill("Name only the capital of Spain.");
    const followUp = await reply(/\bMadrid\b/i, managed.id, "warmText");
    assert.equal(followUp.threadId, first.threadId);
    assert.equal(followUp.result.runtimeTiming.modelReadyMs, undefined, "The warm reply should reuse the loaded model.");
  }

  traceStep("Damaged managed download and repair");
  await composer().fill(repairDraft);
  await unload(managed);
  await mkdir(stage, { recursive: true });
  // Preserve a known-good payload so the repair exercises checksum verification without a second network transfer.
  await copyWeights(managed.path, staged);
  await truncate(managed.path, weights.size - 2 * 1024 ** 2);
  await showModels();
  await expect(recommendedCard().getByText("Needs repair", { exact: true })).toBeVisible();
  await reopenChat(firstDraft);
  await expect(send()).toBeDisabled();
  await button("Repair model").click();
  await recommendedCard().getByRole("button", { name: /^(Repair model|Resume repair)$/ }).click();
  const repaired = await waitForInstall("repair");
  assert.equal(repaired.id, managed.id);
  await button("Use model in draft").click();
  await expect(composer()).toBeFocused();
  await expect(composer()).toHaveValue(repairDraft);
  await expect(page.getByText(/\bParis\b/i)).toBeVisible();
  const repairedReply = await reply(/\bRome\b/i, managed.id, "repairedText");
  assert.equal(repairedReply.threadId, first.threadId);
  if (collectEvidence) {
    const repairedMessage = page.getByRole("article", { name: "Model response", exact: true }).last();
    await captureEvidence("repair-dark", repairedMessage, { theme: "dark", width: 1080, height: 720, zoom: 1.25 });
  }

  traceStep("Switch to a linked vision model in the same chat");
  const visionFiles = await stageVisionAssets();
  await showModels();
  await importGguf(visionFiles);
  let vision;
  await expect.poll(async () => {
    vision = (await status()).models.find(model => model.supportsVision && model.installed);
    return vision?.ownership;
  }, { timeout: 30_000 }).toBe("linked");
  await reopenChat(firstDraft);
  await composer().fill(visionDraft);
  await button(`Chat models: ${managed.name}`).click();
  await chooseChatModel(page, vision.name);
  await expect(composer()).toHaveValue(visionDraft);
  await expect(page.getByText(/\bRome\b/i)).toBeVisible();
  const attachSquare = async color => {
    const png = await page.evaluate(color => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 128;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 128, 128);
      return canvas.toDataURL("image/png").split(",")[1];
    }, color);
    await page.getByLabel("Chat image file").setInputFiles({
      name: `${color}-square.png`, mimeType: "image/png", buffer: Buffer.from(png, "base64"),
    });
    await expect(page.getByAltText("Image to send")).toBeVisible();
  };
  await attachSquare("red");
  const visionReply = await reply(/^\s*Red\.?\s*$/i, vision.id);
  assert.equal(visionReply.threadId, first.threadId);
  assert.equal(visionReply.result.context.images, 1);

  traceStep("Restart with a saved photo draft and a missing projector");
  const nextImageDraft = "What color is the new image? Answer with one color.";
  await composer().fill(nextImageDraft);
  await attachSquare("blue");
  let savedImage;
  await expect.poll(async () => {
    const saved = (await savedTextWorkspace(page))?.threads.find(thread => thread.id === first.threadId);
    savedImage = saved?.draftImage;
    return Boolean(savedImage) && saved.draft === nextImageDraft && saved.modelId === vision.id;
  }).toBe(true);
  await app.close();
  const movedProjector = path.join(scratch, "moved-" + visionAssets[1].name);
  await rename(visionFiles[1], movedProjector);
  await launch();
  await expect(composer()).toHaveValue(nextImageDraft, { timeout: 60_000 });
  await expect(page.getByText(/^\s*Red\.?\s*$/i)).toBeVisible();
  await expect(page.getByAltText("Image to send")).toHaveAttribute("src", new RegExp(`/references/${savedImage.replaceAll(".", "\\.")}(?:$|\\?)`));
  await expect(send()).toBeDisabled();
  await expect.poll(async () => (await status()).models.find(model => model.id === vision.id)?.error).toMatch(/vision projector is missing/i);
  await setFilePicker([movedProjector], "Locate the model or its vision projector");
  await button("Locate model files").click();
  await expect(send()).toBeEnabled();
  const recoveredVision = (await status()).models.find(model => model.id === vision.id);
  assert.equal(recoveredVision.path, vision.path);
  assert.equal(recoveredVision.projectorPath, await realpath(movedProjector));
  const visionResumed = await reply(/^\s*Blue\.?\s*$/i, vision.id);
  assert.equal(visionResumed.threadId, first.threadId);
  assert(visionResumed.result.context.imageNames.includes(savedImage));

  traceStep("Switch back and unlink the vision model");
  await composer().fill(resumedDraft);
  await button(`Chat models: ${vision.name}`).click();
  await chooseChatModel(page, managed.name);
  await expect(composer()).toHaveValue(resumedDraft);
  const back = await reply(/\bBerlin\b/i, managed.id);
  assert.equal(back.threadId, first.threadId);
  await showModels();
  await library().getByRole("button", { name: `Unlink ${vision.name}`, exact: true }).click();
  await confirmRemoval("Unlink model", vision.id);
  assert.equal(await digest(visionFiles[0]), visionAssets[0].sha256);
  assert.equal(await digest(movedProjector), visionAssets[1].sha256);
  report.steps.modelSwitch = {
    revision: visionRevision,
    models: [managed.id, vision.id, managed.id],
    threadId: first.threadId,
    replies: [first, repairedReply, visionReply, visionResumed, back].map(job => job.partialText.trim()),
    draftAndAttachmentRestoredAfterRestart: true,
    projectorRelinkedWithoutChangingModelId: true,
    linkedModelAndProjectorChecksumsPreserved: true,
  };

  traceStep("Managed removal and linked import");
  await unload(managed);
  await copyWeights(managed.path, linkedPath);
  await showModels();
  await library().getByRole("button", { name: `Remove download for ${managed.name}`, exact: true }).click();
  await confirmRemoval("Remove download", managed.id);
  await assert.rejects(realpath(managed.path), { code: "ENOENT" });
  assert.equal(await digest(linkedPath), weights.digest);
  await importGguf([linkedPath]);
  await expect(library().getByText("Ready to load", { exact: true })).toBeVisible();
  const linked = (await status()).models[0];
  assert.equal(linked.ownership, "linked");
  assert.notEqual(linked.id, managed.id);
  await newChat();
  await composer().fill(linkedDraft);
  const linkedReply = await reply(/\bParis\b/i, linked.id);
  await composer().fill(relinkDraft);

  traceStep("Move linked weights and resume the same chat");
  let movedWhileLoaded = true;
  try {
    await rename(linkedPath, relocatedPath);
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
    await unload(linked);
    movedWhileLoaded = false;
    await rename(linkedPath, relocatedPath);
  }
  await showModels();
  await expect(library().getByRole("button", { name: `Locate files for ${linked.name}`, exact: true })).toBeVisible();
  await reopenChat(linkedDraft);
  await expect(composer()).toHaveValue(relinkDraft);
  await expect(send()).toBeDisabled();
  await setFilePicker([relocatedPath], "Locate the model or its vision projector");
  await button("Locate model files").click();
  await expect(send()).toBeEnabled();
  const linkedStatus = await status();
  assert.equal(linkedStatus.models.length, 1);
  const relocated = linkedStatus.models[0];
  assert.equal(relocated.id, linked.id);
  assert.equal(relocated.path, await realpath(relocatedPath));
  assert.equal(linkedStatus.residentModel, null);
  await expect(composer()).toHaveValue(relinkDraft);
  const resumed = await reply(/\bTokyo\b/i, linked.id);
  assert.equal(resumed.threadId, linkedReply.threadId);
  report.steps.relink = { movedWhileLoaded, modelIdPreserved: true, threadIdPreserved: true };

  traceStep("Missing chat attachment and native replacement");
  const documentFixture = { name: "briefing.txt", mimeType: "text/plain", buffer: Buffer.from("The team meets in the Cedar room.") };
  const attachDocument = async (trigger) => {
    const received = page.waitForResponse((response) => response.url() === api + "/api/text/documents" &&
      response.request().method() === "POST");
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), trigger.press("Enter")]);
    await picker.setFiles(documentFixture);
    const response = await received;
    assert.equal(response.status(), 201);
    return (await response.json()).document;
  };
  const document = await attachDocument(button("Attach documents"));
  assert.match(document.id, /^doc-[a-f0-9]{64}$/);
  const attachments = page.getByRole("list", { name: "Chat documents", exact: true });
  await expect(attachments.getByText(document.name, { exact: true })).toBeVisible();
  const documentPath = path.join(env.FERN_ROOT, "data", "chat-documents", document.id + ".json");
  await rename(documentPath, path.join(scratch, "moved-briefing.json"));
  const prompt = "Which room is named in the briefing?";
  await composer().fill(prompt);
  await send().click();
  const replace = button(`Replace ${document.name}`);
  await expect(replace).toBeVisible({ timeout: 30_000 });
  const unavailable = (await status()).job;
  assert.equal(unavailable.status, "failed");
  assert.deepEqual(unavailable.unavailableDocumentIds, [document.id]);
  await composer().fill("Keep this follow-up draft.");
  const restored = await attachDocument(replace);
  assert.equal(restored.id, document.id);
  await expect(replace).toHaveCount(0);
  await expect(composer()).toHaveValue("Keep this follow-up draft.");
  assert.equal(await realpath(documentPath), path.join(await realpath(path.dirname(documentPath)), path.basename(documentPath)));
  report.steps.documentAttachment = { unavailableIds: unavailable.unavailableDocumentIds, sameDocumentRestored: true, draftPreserved: true };

  traceStep("Unlink and verify the user files");
  await showModels();
  await library().getByRole("button", { name: `Unlink ${relocated.name}`, exact: true }).click();
  await confirmRemoval("Unlink model", relocated.id);
  assert.equal(await digest(relocatedPath), weights.digest);
  report.steps.removal = { managedWeightsRemoved: true, linkedWeightsPreserved: true };
  report.replies = [first.partialText.trim(), repairedReply.partialText.trim(), linkedReply.partialText.trim(), resumed.partialText.trim()];

  if (photoSpec.platforms.includes(process.platform)) {
    traceStep("First photo with the managed vision starter");
    await app.close();
    await launch("first-photo-profile");
    await page.evaluate(() => {
      localStorage.setItem("fern-compute-preference:v1", JSON.stringify({ allowCpu: true, device: "CPU" }));
      localStorage.setItem("fern-last-workspace:v1", "text");
    });
    await page.reload();
    const fresh = await status();
    assert.deepEqual(fresh.models, []);
    await newChat();
    const photoStarter = page.getByRole("region", { name: "Starter chat model" });
    await expect(photoStarter).toContainText(spec.name, { timeout: 60_000 });
    await composer().fill(visionDraft);
    await attachSquare("red");
    await expect(photoStarter).toContainText(photoSpec.name);
    const setup = photoStarter.getByRole("button", { name: "Download & start chatting", exact: true });
    await expect(setup).toHaveAccessibleDescription(/1\.55 GB.*CPU.*2\.09 GB.*Vision projector.*445 MB/);
    await page.screenshot({ path: path.join(artifacts, "first-photo-starter.png") });
    const previousJob = (await status()).job.id;
    await setup.press("Enter");
    const installed = await waitForInstall("install", photoStarterId);
    await expect(send()).toBeEnabled();
    await expect(composer()).toHaveValue(visionDraft);
    await expect(composer()).toBeFocused();
    await expect(page.getByAltText("Image to send")).toBeVisible();
    assert.equal((await status()).job.id, previousJob, "Starting model setup must never send the draft.");
    const photo = await reply(/^\s*Red\.?\s*$/i, installed.id);
    assert.equal(photo.result.context.images, 1);
    assert(installed.projectorPath, "Fern registered the managed projector with the language weights.");
    report.steps.firstPhoto = { modelId: installed.id, threadId: photo.threadId, answer: photo.partialText.trim(),
      device: photo.result.device, images: photo.result.context.images, waitedForSend: true };
    await unload(installed);
  }
  console.log("First chat, switching models, restart, projector recovery, and managed and linked model ownership passed.");
} catch (error) {
  report.failure = { step, message: error.message };
  if (page) {
    await page.screenshot({ path: path.join(artifacts, "model-recovery-failure.png") }).catch(() => {});
    const workspace = await savedTextWorkspace(page).catch(() => null);
    if (workspace) report.failure.workspace = { activeId: workspace.activeId,
      threads: workspace.threads.map(({ id, title, draft, modelId }) => ({ id, title, draft, modelId })) };
  }
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    await writeFile(path.join(artifacts, "model-recovery.json"), JSON.stringify(report, null, 2) + "\n");
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
