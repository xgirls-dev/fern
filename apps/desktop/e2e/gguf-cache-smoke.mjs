import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import { chooseSelectOption } from "../../../tests/select-option.mjs";
import { chatApi, measureCachedConversation } from "./chat-reply-timing.mjs";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backend = process.env.FERN_E2E_GGUF_TEXT_BACKEND ?? "llama.cpp CPU";
assert(["llama.cpp CPU", "Metal", "OpenVINO", "Vulkan"].includes(backend), "Choose an expected GGUF backend.");
assert(process.env.FERN_E2E_GGUF_MODEL, "Set FERN_E2E_GGUF_MODEL to a local GGUF file.");
const modelPath = await realpath(process.env.FERN_E2E_GGUF_MODEL);
const device = backend === "llama.cpp CPU" ? "CPU" : "GPU";
const executable = process.env.FERN_E2E_EXECUTABLE;
const sourceApp = process.env.FERN_E2E_APP_SOURCE ?? (executable ? undefined : path.join(desktop, "out/main/index.js"));
const artifacts = process.env.FERN_E2E_ARTIFACTS ?? path.join(desktop, "../../artifacts/gguf-cache-smoke");
const reportPath = path.join(artifacts, `gguf-cache-${backend.toLowerCase().replaceAll(/[^a-z]+/g, "-")}.json`);
await mkdir(artifacts, { recursive: true });
const scratch = await mkdtemp(path.join(os.tmpdir(), "fern-gguf-cache-"));
const dataRoot = path.join(scratch, "workspace");
const env = {
  ...process.env,
  FERN_ROOT: dataRoot,
  INTEL_IRIS_ROOT: dataRoot,
  FERN_TEXT_MODEL_REGISTRY: path.join(scratch, "text-models.json"),
  FERN_E2E_HEADLESS: "1",
};
delete env.ELECTRON_RUN_AS_NODE;

const report = { platform: process.platform, architecture: process.arch, model: path.basename(modelPath),
  expectedBackend: backend, status: "running", turns: [] };
const save = () => writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
let app;
try {
  app = await electron.launch({
    executablePath: executable,
    args: [...(sourceApp ? [sourceApp] : []), `--user-data-dir=${path.join(scratch, "profile")}`],
    cwd: path.resolve(desktop, "../.."),
    env,
    timeout: 120_000,
  });
  if (!sourceApp) assert(await app.evaluate(({ app }) => app.isPackaged));
  const page = await app.firstWindow({ timeout: 120_000 });
  await page.waitForFunction(() => typeof window.studio?.getApiBaseUrl === "function", null, { timeout: 120_000 });
  const window = await app.browserWindow(page);
  await window.evaluate((window) => window.webContents.setBackgroundThrottling(false));
  const api = await page.evaluate(() => window.studio.getApiBaseUrl());
  const status = () => chatApi(page, api, "/api/text/status");
  assert((await status()).ggufAvailable, "This Fern build does not expose a GGUF runtime.");
  const { model } = await chatApi(page, api, "/api/text/models/import", { ggufPaths: [modelPath] });
  assert(model?.id, "The fixture model must import successfully.");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await chooseSelectOption(page.getByLabel("Generation device", { exact: true }), device === "CPU" ? "CPU" : "Available GPU");
  await page.locator(".sidebar-new-menu > button").click();
  await page.getByRole("menuitem", { name: "Chat", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeFocused();
  await expect(page.getByRole("button", { name: `Text model: ${model.name}`, exact: true })).toBeVisible();

  await measureCachedConversation(page, async () => (await status()).job, {
    modelId: model.id, backend, device, supportsReasoning: model.supportsReasoning,
    onTurn: async (turns) => {
      report.turns = turns;
      await save();
    },
  });
  report.status = "passed";
  console.log(`Verified ${backend} cached conversation. Report saved to ${reportPath}`);
} catch (error) {
  report.status = "failed";
  report.error = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  if (app) await app.close().catch(() => {});
  if (report.status === "passed") await rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  else console.error(`GGUF test scratch files retained at ${scratch}`);
  await save();
}
