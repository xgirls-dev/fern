import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import { chatApi, verifyReplyStages } from "./chat-reply-timing.mjs";
import { chooseMessageAction, savedTextWorkspace } from "../../../tests/ui-fixture.mjs";
import { chooseSelectOption } from "../../../tests/select-option.mjs";

const [modelFolder, outputFolder] = process.argv.slice(2).map(value => path.resolve(value));
assert(modelFolder && outputFolder, "Pass the native Qwen4 IR folder and the receipt folder.");
const desktop = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repo = path.resolve(desktop, "../..");
const scratch = await mkdtemp(path.join(os.tmpdir(), "fern-qwen4-desktop-"));
const workspace = path.join(scratch, "workspace");
const threadId = "text-thread-qwen4-original";
const title = "Harbor references";
const prompt = "Describe the selected image and give the harbor lighthouse signal.";
const selected = { name: "selected.png", prompt: "A solid red square", modelLabel: "Fixture image", width: 128, height: 128 };
const report = { platform: process.platform, sourceRevision: process.env.GITHUB_SHA ?? null, complete: false };
let app;
let page;

try {
  await mkdir(outputFolder, { recursive: true });
  const outputs = path.join(workspace, "outputs");
  await mkdir(outputs, { recursive: true });
  const env = { ...process.env, FERN_ROOT: workspace, FERN_E2E_HEADLESS: "1" };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({
    args: [desktop, `--user-data-dir=${path.join(scratch, "profile")}`, "--disable-gpu",
      ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    cwd: repo, env, timeout: 120_000,
  });
  await expect.poll(async () => {
    for (const window of app.windows()) {
      if (await window.evaluate(() => typeof window.studio?.getApiBaseUrl === "function").catch(() => false)) {
        page = window;
        return true;
      }
    }
    return false;
  }, { timeout: 90_000 }).toBe(true);
  await (await app.browserWindow(page)).evaluate(browser => browser.webContents.setBackgroundThrottling(false));
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => {
    localStorage.setItem("fern-compute-preference:v1", JSON.stringify({ allowCpu: true, device: "CPU" }));
    localStorage.setItem("fern-last-workspace:v1", "text");
  });
  await expect.poll(() => savedTextWorkspace(page).then(Boolean, () => false), { timeout: 45_000 }).toBe(true);
  const base = await page.evaluate(() => window.studio.getApiBaseUrl());
  const call = (route, body) => chatApi(page, base, `/api/text/${route}`, body);
  const { model } = await call("models/import", { path: modelFolder });
  assert.equal(model.format, "openvino-vlm");
  assert.equal(model.supportsVision, true);
  console.log("Imported the Qwen4 OpenVINO fixture through Fern.");

  if (process.env.FERN_TEST_QWEN4_GPU_UNAVAILABLE === "1") {
    const recoveryId = "text-thread-no-gpu";
    const unsent = "Keep this draft while changing the device.";
    await savedTextWorkspace(page, { activeId: recoveryId, activePane: "primary", threads: [{
      id: recoveryId, title: "Device recovery", modelId: model.id, temperature: 0, maxNewTokens: 8,
      draft: "Reply briefly.", messages: [],
    }] });
    await page.evaluate(() => {
      localStorage.setItem("fern-compute-preference:v1", JSON.stringify({ allowCpu: false, device: "GPU" }));
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    const nextRequest = () => page.waitForRequest(request =>
      request.method() === "POST" && request.url() === `${base}/api/text/generate`);
    const firstSent = nextRequest();
    await button("Send message").press("Enter");
    const firstRequest = (await firstSent).postDataJSON();
    assert.equal(firstRequest.device, "AUTO");
    await composer.fill(unsent);
    const failedReply = page.getByRole("article", { name: "Model response", exact: true }).last();
    const recovery = button("Open compute settings", failedReply);
    await expect(recovery).toBeVisible({ timeout: 90_000 });
    const failed = await call("job");
    assert.equal(failed.id, firstRequest.requestId);
    assert.equal(failed.errorCode, "gpu-unavailable");
    assert.equal(failed.failureDiagnostics?.stage, "selecting-device");
    await page.screenshot({ path: path.join(outputFolder, "gpu-unavailable.png") });
    await recovery.press("Enter");
    const device = page.getByRole("combobox", { name: "Generation device", exact: true });
    await expect(device).toBeFocused();
    await chooseSelectOption(device, "CPU");
    await button("Return to chat").press("Enter");
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue(unsent);
    assert.equal((await call("job")).id, failed.id, "Switching devices must wait for an explicit retry.");
    const retried = nextRequest();
    await button("Retry response", failedReply).press("Enter");
    const retryRequest = (await retried).postDataJSON();
    assert.equal(retryRequest.threadId, recoveryId);
    assert.equal(retryRequest.device, "CPU");
    assert.deepEqual(retryRequest.messages, firstRequest.messages);
    let completed;
    await expect.poll(async () => {
      completed = await call("job");
      return completed.id === retryRequest.requestId && completed.status === "complete";
    }, { timeout: 90_000 }).toBe(true);
    assert.equal(completed.result.device, "CPU");
    assert(completed.result.outputTokens > 0);
    await expect(composer).toHaveValue(unsent);
    const coldTiming = completed.result.runtimeTiming;
    for (const key of ["runtimeSetupMs", "deviceDiscoveryMs", "modelReadyMs"]) {
      assert(Number.isFinite(coldTiming[key]) && coldTiming[key] >= 0, `Cold OpenVINO reply should record ${key}.`);
    }
    await chooseMessageAction(failedReply, "Response details");
    const coldStages = await verifyReplyStages(failedReply.getByRole("region", { name: "Response details" }), coldTiming);
    report.computeRecovery = { code: failed.errorCode, stage: failed.failureDiagnostics.stage,
      originalDevice: firstRequest.device, retryDevice: completed.result.device, outputTokens: completed.result.outputTokens,
      sameThreadAndPrompt: true, draftRetained: true, retryExplicit: true, coldTiming, coldStages };
    console.log("Recovered a native OpenVINO GPU error on CPU from the same chat.");
  }

  const png = color => page.evaluate(color => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 128;
    const context = canvas.getContext("2d");
    context.fillStyle = color;
    context.fillRect(0, 0, 128, 128);
    return canvas.toDataURL("image/png");
  }, color);
  const uploaded = [];
  for (const color of ["blue", "green", "yellow", "purple", "orange", "white"]) {
    uploaded.push((await call("images", { image: await png(color) })).image);
  }
  const [blue, green, yellow, purple, damaged, missing] = uploaded;
  const data = path.join(workspace, "data");
  const references = path.join(data, "references");
  await writeFile(path.join(references, damaged), "damaged chat image");
  await rm(path.join(references, missing));
  await writeFile(path.join(outputs, selected.name), Buffer.from((await png("red")).split(",")[1], "base64"));
  await writeFile(path.join(data, "flux2_gallery.json"), JSON.stringify({
    images: { [selected.name]: { ...selected, source: "chat", threadId } },
  }));
  const document = async (name, content) => (await call("documents", {
    name, content: Buffer.from(content).toString("base64"),
  })).document;
  // The OpenVINO request uses its default document budget. Fill it with
  // matching excerpts so the unrelated attachment is left out of the reply.
  const notes = await document("Harbor.txt", "The harbor lighthouse signal is two green flashes. ".repeat(340));
  const archive = await document("Archive.txt", "Preserved fruit varieties include quince, plum, and apricot.");

  const createdAt = Date.now() - 60_000;
  const largeHistory = Array.from({ length: 4 }, (_, index) => ({
    id: `earlier-${index}`, role: index % 2 ? "assistant" : "user",
    // Long character spans keep the regression close to Fern's request cap.
    // Interior spaces keep the fixture's native prefill small.
    content: `Earlier harbor log ${index}.${" ".repeat(19_300)}End of log.`,
    status: "complete", createdAt,
  }));
  await savedTextWorkspace(page, { activeId: threadId, activePane: "primary", threads: [{
    id: threadId, title, draft: "", modelId: model.id, updatedAt: createdAt,
    systemPrompt: `Use the attached references.${" ".repeat(3_100)}Keep the answer short.`,
    temperature: 0, maxNewTokens: 8, documents: [notes, archive],
    messages: [
      ...largeHistory,
      ...uploaded.flatMap((image, index) => [
        { id: `upload-${index}`, role: "user", image, content: "Look at this image.", createdAt },
        { id: `reply-${index}`, role: "assistant", content: "I reviewed it.", status: "complete", createdAt },
      ]),
      { id: "red-prompt", role: "user", content: "Make a red square.", createdAt },
      { id: "red-reply", role: "assistant", content: "The red square is ready.", status: "complete",
        generatedImage: selected, createdAt },
    ],
  }] });
  await page.reload();
  const button = name => page.getByRole("button", { name, exact: true });
  await button("Duplicate chat").click({ timeout: 30_000 });
  const copiedTitle = page.getByRole("heading", { name: `${title} (copy)`, exact: true });
  await expect(copiedTitle).toBeVisible();
  const artifact = page.locator(`[data-chat-image="${selected.name}"]`);
  await artifact.getByRole("button", { name: "Include this image again", exact: true }).click();
  await page.getByRole("textbox", { name: "Message", exact: true }).fill(prompt);
  const posted = page.waitForResponse(response =>
    response.request().method() === "POST" && response.url() === `${base}/api/text/generate`);
  await button("Send message").press("Enter");
  const response = await posted;
  assert.equal(response.status(), 202, await response.text());
  const request = response.request().postDataJSON();
  assert.notEqual(request.threadId, threadId);
  assert.deepEqual(request.documentIds, [notes.id, archive.id]);
  assert.equal(request.messages[0].content, largeHistory[0].content, "The renderer retained the historical turns.");
  const requestCharacters = request.messages.reduce((count, message) => count + message.content.length, 0);
  assert(requestCharacters < 80_000 && requestCharacters + request.systemPrompt.length > 80_000,
    "The old worker has no room for documents on this request.");
  for (const field of ["generatedImage", "includedImage"]) {
    assert.equal(request.messages.find(message => message[field] === selected.name)?.imageThreadId, threadId);
  }
  console.log("Sent the selected image again from the copied chat.");

  let job;
  await expect.poll(async () => {
    job = await call("job");
    if (job.id !== request.requestId) return false;
    if (job.status === "failed") throw Error(job.error);
    return job.status === "complete";
  }, { timeout: 150_000, intervals: [250, 500, 1000] }).toBe(true);
  const { result, residentModel } = job;
  assert(result.outputTokens > 0);
  const decodeRate = result.runtimeTiming.decodeTokensPerSecond;
  assert(Number.isFinite(decodeRate) && decodeRate > 0, "The native vision reply should report OpenVINO decode throughput.");
  assert.equal(result.backend, "OpenVINO");
  assert.equal(result.device, "CPU");
  assert.equal(residentModel.backend, "openvino");
  assert.match(residentModel.openvinoTarget.runtimeVersion, /^2027\.0\.0/);
  const expected = { omittedMessages: 2, images: 4, imageNames: [green, yellow, purple, selected.name],
    omittedImages: 1, unavailableImages: 2, reusedImageName: selected.name };
  report.context = result.context;
  assert.deepEqual(result.context, expected, `Unexpected image context (oldest upload ${blue}).`);
  const source = result.documentSources?.[0];
  report.documents = { included: source?.name, omitted: result.omittedDocumentNames ?? [] };
  assert.deepEqual(report.documents.omitted, [archive.name]);
  assert(source, "Expected the selected document passage in the response.");
  assert.equal(source.reference.documentId, notes.id);
  assert.match(source.excerpt, /two green flashes/);
  report.runtime = residentModel.openvinoTarget;
  report.backend = result.backend;
  console.log("The native worker returned four distinct images and verified document sources.");

  const reply = page.getByRole("log", { name: "Conversation" }).getByRole("article", { name: "Model response" }).last();
  await expect.poll(async () => {
    const saved = (await savedTextWorkspace(page))?.threads.find(thread => thread.id === request.threadId);
    if (saved) assert.equal(saved.messages[0].content, largeHistory[0].content, "Context fitting keeps the saved transcript.");
    return saved?.messages.at(-1)?.metrics?.context;
  }).toEqual(expected);
  async function checkDetails() {
    await expect(page.getByTitle(/^Estimated context usage:/)).toHaveCount(0);
    await reply.getByRole("button", { name: "Context details", exact: true }).click();
    const details = reply.getByRole("region", { name: "Response details", exact: true });
    await expect(details).toContainText(`OpenVINO · CPU · ${result.inputTokens} in / ${result.outputTokens} out`);
    await expect(details).toContainText(`${decodeRate.toFixed(1)} tokens/s decoding`);
    await expect(details).toContainText("2 earlier messages were left out to make room for documents.");
    await expect(details).toContainText("4 images");
    await expect(details).toContainText("1 earlier image was left out of the model context.");
    await expect(details).toContainText("2 earlier images were unavailable when this reply ran.");
    await expect(details).toContainText(`Selected image used for this reply · ${selected.prompt}`);
    await expect(details).toContainText(`No excerpt was sent from ${archive.name}.`);
    return verifyReplyStages(details, result.runtimeTiming);
  }
  const stages = await checkDetails();
  await page.reload();
  await expect(copiedTitle).toBeVisible();
  assert.deepEqual(await checkDetails(), stages);
  report.replyTiming = { source: result.runtimeTiming, shown: stages, preservedAfterReload: true };
  await reply.getByText("Document sources", { exact: true }).click();
  await reply.locator(".text-document-sources").getByRole("button", {
    name: `Open source [${source.number}], ${source.name}, ${source.location}`, exact: true,
  }).click();
  const sourcePreview = page.getByRole("dialog", { name: notes.name, exact: true });
  await expect(sourcePreview.locator("mark")).toContainText("two green flashes");
  await page.keyboard.press("Escape");
  await expect(sourcePreview).toBeHidden();
  await page.screenshot({ path: path.join(outputFolder, "response-details.png") });
  report.sameDetailsAfterReload = true;
  report.openedExactSourceAfterReload = true;
  report.complete = true;
  console.log(JSON.stringify(report));
} finally {
  await app?.close().catch(() => {});
  await writeFile(path.join(outputFolder, "desktop-context.json"), JSON.stringify(report, null, 2) + "\n");
  await rm(scratch, { recursive: true, force: true });
}
