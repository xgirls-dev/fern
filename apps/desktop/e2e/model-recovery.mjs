import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import electronPath from "electron";
import { chatApi } from "./chat-reply-timing.mjs";
import { verifyMediaAvailability } from "./media-availability.mjs";
import { savedTextWorkspace } from "../../../tests/ui-fixture.mjs";

const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repo = path.resolve(desktop, "../..");
const catalogId = "qwen2.5-0.5b-instruct-gguf";
const catalog = JSON.parse(await readFile(path.join(repo, "scripts/text_model_catalog.json"), "utf8"));
const spec = catalog[catalogId];
const weights = spec.files.find(file => file.path === spec.modelFile);
const artifacts = path.resolve(process.env.FERN_E2E_ARTIFACTS ?? path.join(repo, "artifacts/model-recovery"));
const packaged = process.env.FERN_E2E_EXECUTABLE;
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

const copyWeights = (source, target) => copyFile(source, target, constants.COPYFILE_FICLONE);
const firstDraft = "Name only the capital of France.";
const repairDraft = "Name only the capital of Italy.";
const linkedDraft = "Answer in one word. What is the capital of France?";
const relinkDraft = "Name only the capital of Japan.";

async function digest(file) {
  const checksum = createHash("sha256");
  for await (const bytes of createReadStream(file)) checksum.update(bytes);
  return checksum.digest("hex");
}

let app;
let page;
let step = "startup";
function traceStep(name) {
  step = name;
  console.log(name);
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
  app = await electron.launch({
    executablePath: packaged ?? electronPath,
    args: [...(packaged ? [] : [desktop]), `--user-data-dir=${path.join(scratch, "profile")}`,
      "--disable-gpu", "--use-angle=swiftshader", ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    cwd: repo,
    env,
    timeout: 180_000,
  });
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), Boolean(packaged));
  await expect.poll(async () => {
    for (const window of app.windows()) {
      if (await window.evaluate(() => typeof window.studio?.getApiBaseUrl === "function").catch(() => false)) {
        page = window;
        return true;
      }
    }
    return false;
  }, { timeout: 180_000 }).toBe(true);
  const window = await app.browserWindow(page);
  await window.evaluate(browser => browser.webContents.setBackgroundThrottling(false));
  await page.evaluate(() => {
    localStorage.setItem("fern-compute-preference:v1", JSON.stringify({ allowCpu: true, device: "CPU" }));
    localStorage.setItem("fern-last-workspace:v1", "text");
  });
  await page.reload();
  const api = await page.evaluate(() => window.studio.getApiBaseUrl());
  const status = () => chatApi(page, api, "/api/text/status");
  const button = name => page.getByRole("button", { name, exact: true });
  const sidebar = page.locator(".studio-sidebar");
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  const send = button("Send message");
  const library = page.getByRole("region", { name: "Text models", exact: true });
  const recommendedCard = library.getByRole("article").filter({
    has: page.getByRole("heading", { name: spec.name, exact: true }),
  });

  const expandSidebar = async () => {
    if (await button("Expand sidebar").isVisible()) await button("Expand sidebar").click();
  };
  const showModels = async () => {
    await expandSidebar();
    await sidebar.getByRole("button", { name: "Models", exact: true }).click();
    await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Text", exact: true }).click();
  };
  const newChat = async () => {
    await expandSidebar();
    await button("Create").click();
    const item = page.getByRole("menuitem", { name: "Chat", exact: true });
    await item.click();
    await expect(item).toBeHidden();
    // The menu hands focus back before the next frame creates and focuses the chat.
    await expect(composer).toBeFocused();
  };
  const reopenChat = async (prompt) => {
    await expandSidebar();
    await sidebar.getByRole("button", { name: `Chat: ${prompt}`, exact: true }).click();
  };
  const setFilePicker = async (file, title) => app.evaluate(({ dialog }, { file, title }) => {
    dialog.showOpenDialog = async (...args) => {
      const options = args.at(-1);
      assertPicker(options);
      return { canceled: false, filePaths: [file] };
    };
    function assertPicker(options) {
      if (options.title !== title || !options.filters?.some(filter => filter.extensions.includes("gguf"))) {
        throw new Error("Unexpected GGUF file picker");
      }
    }
  }, { file, title });
  const waitForInstall = async (operation) => {
    const started = performance.now();
    let snapshot;
    await expect.poll(async () => {
      snapshot = await status();
      const install = snapshot.modelInstall;
      if (install.operation === operation && install.status === "failed") throw Error(install.error);
      return install.operation === operation && install.status === "complete";
    }, { timeout: 720_000, intervals: [1_000, 2_000, 5_000] }).toBe(true);
    const elapsedMs = Math.round(performance.now() - started);
    const timings = snapshot.modelInstall.timings;
    assert(timings?.elapsedMs > 0, "The completed install should include backend timings");
    assert.equal(timings.downloadedBytes, operation === "install" && !seed ? weights.size : 0);
    const catalogEntry = snapshot.recommendedModels.find(model => model.id === catalogId);
    const model = snapshot.models.find(model => model.id === catalogEntry?.registeredModelId);
    assert.equal(model?.ownership, "managed");
    assert(model.installed);
    assert.equal(await digest(model.path), weights.digest, "Installed GGUF checksum");
    report.steps[operation] = { elapsedMs, timings, checksum: weights.digest };
    console.log(`${operation} backend timings ${JSON.stringify(timings)}`);
    return model;
  };
  const reply = async (expected, modelId) => {
    const before = (await status()).job.id;
    let job;
    await send.click();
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
    return job;
  };
  const unload = async model => {
    await chatApi(page, api, "/api/text/models/unload", { modelId: model.id });
    assert(!(await status()).residentModels?.some(resident => resident.modelId === model.id));
  };
  const confirmRemoval = async (action) => {
    const response = page.waitForResponse(reply => reply.url() === api + "/api/text/models/remove");
    await library.getByRole("group", { name: "Confirm removal" }).getByRole("button", { name: action, exact: true }).click();
    const completed = await response;
    assert(completed.ok(), `${action} returned HTTP ${completed.status()}: ${await completed.text()}`);
    await expect.poll(async () => (await status()).models.length).toBe(0);
  };

  traceStep("Native Speech and Video availability");
  report.steps.mediaAvailability = await verifyMediaAvailability(page, api);
  await newChat();

  traceStep("Fresh draft and recommended installation");
  await expect.poll(async () => (await status()).ggufAvailable, { timeout: 120_000 }).toBe(true);
  assert.deepEqual((await status()).models, []);
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await composer.fill(firstDraft);
  await expect(composer).toHaveValue(firstDraft);
  const starter = page.getByRole("region", { name: "Starter chat model" });
  await expect(starter.getByText(spec.name, { exact: true })).toBeVisible();
  await expect(starter.getByText(/491 MB.*Matched to your CPU/)).toBeVisible();
  await starter.getByRole("button", { name: /^(Download & start chatting|Resume download)$/ }).press("Enter");
  await expect(composer).toBeFocused();
  const managed = await waitForInstall("install");
  assert.equal((await status()).job.status, "idle");
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue(firstDraft);
  const first = await reply(/\bParis\b/i, managed.id);

  traceStep("Damaged managed download and repair");
  await composer.fill(repairDraft);
  await unload(managed);
  await mkdir(stage, { recursive: true });
  // Preserve a known-good payload so the repair exercises checksum verification without a second network transfer.
  await copyWeights(managed.path, staged);
  await truncate(managed.path, weights.size - 2 * 1024 ** 2);
  await showModels();
  await expect(recommendedCard.getByText("Needs repair", { exact: true })).toBeVisible();
  await reopenChat(firstDraft);
  await expect(send).toBeDisabled();
  await button("Repair model").click();
  await recommendedCard.getByRole("button", { name: /^(Repair model|Resume repair)$/ }).click();
  const repaired = await waitForInstall("repair");
  assert.equal(repaired.id, managed.id);
  await button("Use model in draft").click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue(repairDraft);
  await expect(page.getByText(/\bParis\b/i)).toBeVisible();
  const repairedReply = await reply(/\bRome\b/i, managed.id);
  assert.equal(repairedReply.threadId, first.threadId);

  traceStep("Managed removal and linked import");
  await unload(managed);
  await copyWeights(managed.path, linkedPath);
  await showModels();
  await library.getByRole("button", { name: `Remove download for ${managed.name}`, exact: true }).click();
  await confirmRemoval("Remove download");
  await assert.rejects(realpath(managed.path), { code: "ENOENT" });
  assert.equal(await digest(linkedPath), weights.digest);
  await setFilePicker(linkedPath, "Choose a GGUF model and optional vision projector");
  await library.getByRole("button", { name: "Add local model", exact: true }).click();
  if (process.platform !== "darwin") {
    await page.getByRole("menuitem", { name: "Import GGUF file (.gguf)", exact: true }).click();
  }
  await expect(library.getByText("Ready to load", { exact: true })).toBeVisible();
  const linked = (await status()).models[0];
  assert.equal(linked.ownership, "linked");
  assert.notEqual(linked.id, managed.id);
  await newChat();
  await composer.fill(linkedDraft);
  const linkedReply = await reply(/\bParis\b/i, linked.id);
  await composer.fill(relinkDraft);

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
  await expect(library.getByRole("button", { name: `Locate files for ${linked.name}`, exact: true })).toBeVisible();
  await reopenChat(linkedDraft);
  await expect(composer).toHaveValue(relinkDraft);
  await expect(send).toBeDisabled();
  await setFilePicker(relocatedPath, "Locate the model or its vision projector");
  await button("Locate model files").click();
  await expect(send).toBeEnabled();
  const linkedStatus = await status();
  assert.equal(linkedStatus.models.length, 1);
  const relocated = linkedStatus.models[0];
  assert.equal(relocated.id, linked.id);
  assert.equal(relocated.path, await realpath(relocatedPath));
  assert.equal(linkedStatus.residentModel, null);
  await expect(composer).toHaveValue(relinkDraft);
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
  await composer.fill(prompt);
  await send.click();
  const replace = button(`Replace ${document.name}`);
  await expect(replace).toBeVisible({ timeout: 30_000 });
  const unavailable = (await status()).job;
  assert.equal(unavailable.status, "failed");
  assert.deepEqual(unavailable.unavailableDocumentIds, [document.id]);
  await composer.fill("Keep this follow-up draft.");
  const restored = await attachDocument(replace);
  assert.equal(restored.id, document.id);
  await expect(replace).toHaveCount(0);
  await expect(composer).toHaveValue("Keep this follow-up draft.");
  assert.equal(await realpath(documentPath), path.join(await realpath(path.dirname(documentPath)), path.basename(documentPath)));
  report.steps.documentAttachment = { unavailableIds: unavailable.unavailableDocumentIds, sameDocumentRestored: true, draftPreserved: true };

  traceStep("Unlink and verify the user files");
  await showModels();
  await library.getByRole("button", { name: `Unlink ${relocated.name}`, exact: true }).click();
  await confirmRemoval("Unlink model");
  assert.equal(await digest(relocatedPath), weights.digest);
  report.steps.removal = { managedWeightsRemoved: true, linkedWeightsPreserved: true };
  report.replies = [first.partialText.trim(), repairedReply.partialText.trim(), linkedReply.partialText.trim(), resumed.partialText.trim()];
  console.log("First chat, managed repair and removal, linked GGUF recovery, and unlink passed.");
} catch (error) {
  report.failure = { step, message: error.message };
  if (page) {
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
    await rm(scratch, { recursive: true, force: true });
  }
}
