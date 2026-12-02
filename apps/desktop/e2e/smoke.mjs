import { chooseSelectOption, openSelect } from "../../../tests/select-option.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect } from "@playwright/test";
import { verifyChatHistory } from "./chat-history.mjs";
import { verifyChatComposer } from "./chat-composer.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(desktopRoot, "..", "..");
const scratchRoot = await mkdtemp(path.join(os.tmpdir(), "fern-electron-e2e-"));
const dataRoot = path.join(scratchRoot, "data");
const customModelPath = path.join(scratchRoot, "fixture-sdxl-openvino");
const modelIndexPath = path.join(customModelPath, "model_index.json");
const profilePath = path.join(scratchRoot, "profile");
const packagedExecutable = process.env.FERN_E2E_EXECUTABLE;
const visible = process.env.FERN_E2E_VISIBLE === "1";
let electronApp;
const pageErrors = [];
const consoleErrors = [];
let validatingRejectedRepository = false;
let succeeded = false;

async function captureWindow(page, targetPath) {
  if (!packagedExecutable) {
    await page.screenshot({ path: targetPath });
    return;
  }
  // Native capture keeps a packaged window hidden while waking its compositor.
  // CDP screenshots can stall when production DevTools are disabled.
  const window = await electronApp.browserWindow(page);
  const png = await window.evaluate(async (browserWindow) => {
    const image = await browserWindow.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
    return image.toPNG().toString("base64");
  });
  await writeFile(targetPath, Buffer.from(png, "base64"));
}

try {
  await mkdir(path.join(customModelPath, "unet"), { recursive: true });
  await writeFile(modelIndexPath, JSON.stringify({ _class_name: "StableDiffusionXLPipeline" }));
  await writeFile(path.join(customModelPath, "unet", "openvino_model.xml"), '<net name="fern-e2e" version="11"><layers/><edges/></net>');
  await writeFile(path.join(customModelPath, "unet", "openvino_model.bin"), Buffer.from([0]));

  const env = {
    ...process.env,
    FERN_ROOT: dataRoot,
    INTEL_IRIS_ROOT: dataRoot,
    FERN_E2E_HEADLESS: visible ? "0" : "1",
    FERN_CUSTOM_IMAGE_REGISTRY: path.join(scratchRoot, "custom-image-models.json"),
    FERN_TEXT_MODEL_REGISTRY: path.join(scratchRoot, "text-models.json"),
    HF_HOME: path.join(scratchRoot, "huggingface"),
  };
  delete env.ELECTRON_RUN_AS_NODE;

  electronApp = await electron.launch({
    ...(packagedExecutable ? { executablePath: packagedExecutable } : {}),
    chromiumSandbox: process.env.FERN_E2E_CHROMIUM_SANDBOX === "1",
    args: [...(packagedExecutable ? [] : [path.join(desktopRoot, "out", "main", "index.js")]), `--user-data-dir=${profilePath}`, "--fern-software-rendering", "--disable-gpu-compositing", "--use-gl=swiftshader", "--use-angle=swiftshader", "--disable-features=Vulkan"],
    cwd: repoRoot,
    env,
    timeout: packagedExecutable ? 180_000 : 90_000,
  });
  electronApp.process().stderr?.on("data", (chunk) => process.stderr.write(`[electron] ${chunk}`));
  electronApp.process().on("exit", (code, signal) => console.error(`Electron exited: code=${code} signal=${signal}`));

  let page = await electronApp.firstWindow();
  if (packagedExecutable) {
    const deadline = Date.now() + 180_000;
    let found = false;
    while (Date.now() < deadline && !found) {
      for (const candidate of electronApp.windows()) {
        try {
          if (await candidate.evaluate(() => typeof window.studio?.getApiBaseUrl === "function")) { page = candidate; found = true; break; }
        } catch { /* Runtime setup windows close when the main window opens. */ }
      }
      if (!found) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(found, "Packaged Fern should start its runtime and open its main renderer");
    assert.equal(await electronApp.evaluate(({ app }) => app.isPackaged), true, "This run must use the packaged executable");
  }
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const browserWindow = await electronApp.browserWindow(page);
  await browserWindow.evaluate((window) => window.webContents.setBackgroundThrottling(false));
  page.on("requestfailed", (request) => {
    const failure = request.failure()?.errorText;
    if (failure && failure !== "net::ERR_ABORTED") console.error(`[requestfailed] ${request.url()} (${failure})`);
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      const text = message.text();
      if (validatingRejectedRepository && text.includes("status of 400 (Bad Request)")) return;
      consoleErrors.push(text);
    }
  });

  const apiBaseUrl = await page.evaluate(() => window.studio.getApiBaseUrl());
  const apiDeadline = Date.now() + (packagedExecutable ? 180_000 : 65_000);
  let healthStatus = 0;
  let lastHealthError = "";
  while (Date.now() < apiDeadline) {
    try {
      const response = await fetch(`${apiBaseUrl}/api/health`);
      healthStatus = response.status;
      if (response.ok) break;
      lastHealthError = `HTTP ${response.status}`;
    } catch (error) {
      lastHealthError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const bridge = await page.evaluate(async () => ({
    url: await window.studio.getApiBaseUrl(),
    platform: window.studio.platform,
    version: window.studio.appVersion,
    architecture: window.studio.architecture,
    isolated: typeof window.studio === "object" && typeof process === "undefined" && typeof require === "undefined",
  }));
  assert.equal(bridge.url, apiBaseUrl, "The preload bridge should keep the assigned API URL");
  assert.equal(bridge.version, await electronApp.evaluate(({ app }) => app.getVersion()), "Diagnostics should carry the app build");
  assert.equal(bridge.architecture, await electronApp.evaluate(() => process.arch), "Diagnostics should carry the app architecture");
  assert.equal(healthStatus, 200, `Fern backend should become healthy (${lastHealthError})`);
  assert.ok(bridge.isolated, "Renderer should expose only the context-isolated preload bridge");
  await expect.poll(() => browserWindow.evaluate((window) => window.isVisible())).toBe(visible);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await page.locator(".sidebar-new-menu > button").click();
  await page.getByRole("menuitem", { name: "Image", exact: true }).click();
  await captureWindow(page, path.join(scratchRoot, "electron-create.png"));
  let coverage;
  if (bridge.platform === "darwin") {
    await verifyMacControls(page);
    coverage = "MLX canvas settings, seed popover, Models navigation, and chat creation";
  } else {
    await verifyOpenVinoControls(page, modelIndexPath, customModelPath, bridge.platform);
    coverage = "multi-reference persistence, Models navigation, family and repository controls, dialog IPC, local model add/remove, composer model selection, cancellation, and source preservation";
  }
  await verifyChatHistory(page);
  await verifyChatComposer(page);
  assert.deepEqual(pageErrors, [], `Renderer errors: ${pageErrors.join(" | ")}`);
  assert.deepEqual(consoleErrors, [], `Console errors: ${consoleErrors.join(" | ")}`);
  assert.equal(await electronApp.evaluate(({ app }) => app.isHardwareAccelerationEnabled()), false);
  const rendererPid = await browserWindow.evaluate((window) => window.webContents.getOSProcessId());
  await browserWindow.evaluate((window) => window.webContents.forcefullyCrashRenderer());
  // Read through the main process because Playwright's original page crashed.
  await expect.poll(() => browserWindow.evaluate(async (window, previousPid) => {
    const contents = window.webContents;
    const pid = contents.getOSProcessId();
    if (!pid || pid === previousPid || contents.isLoading()) return null;
    try {
      return await contents.executeJavaScript(`document.querySelector('textarea[aria-label="Message"]')
        ? window.studio.getApiBaseUrl() : null`);
    } catch {
      return null;
    }
  }, rendererPid), { timeout: 15_000, message: "Restore Chat against the same running local service" }).toBe(apiBaseUrl);

  console.log(`Electron smoke passed: ${visible ? "visible" : "hidden"} main window, real preload/API bridge, ${coverage}, and renderer crash recovery.`);
  console.log(`Isolated profile: ${profilePath}`);
  succeeded = true;
} finally {
  if (electronApp) await electronApp.close().catch(() => {});
  if (succeeded) await rm(scratchRoot, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
  else console.error(`Electron smoke artifacts retained for debugging: ${scratchRoot}`);
}


async function verifyMacControls(page) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  await expect(page.getByRole("textbox", { name: "Image prompt", exact: true })).toBeVisible();
  await expect(page.getByLabel("Reference image file")).toHaveCount(0);
  await page.locator(".workspace-header").getByRole("button", { name: "Image settings", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Resolution", exact: true })).toHaveText("512 × 512");
  await button("Close image settings").click();
  const seedTrigger = button("Seed settings");
  const seedPanel = page.getByRole("dialog", { name: "Seed settings", exact: true });
  const seed = seedPanel.getByRole("textbox", { name: "Seed", exact: true });
  await seedTrigger.press("Enter");
  await expect(seed).toBeFocused();
  await seed.fill("8726");
  await seed.press("Escape");
  await expect(seedPanel).toHaveCount(0);
  await expect(seedTrigger).toBeFocused();
  await seedTrigger.click();
  await expect(seed).toHaveValue("8726");
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Image", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Image models", exact: true })).toBeVisible();
  await expect(page.getByText("Add custom model", { exact: true })).toHaveCount(0);
  await page.locator(".sidebar-new-menu").getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("menuitem", { name: "Chat", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeFocused();
}

async function verifyGgufFileLink(page, familyPicker) {
  const folder = path.join(scratchRoot, "fixture-sdxl-gguf");
  await mkdir(folder);
  const header = Buffer.alloc(24);
  header.write("GGUF");
  header.writeUInt32LE(3, 4);
  header.writeBigUInt64LE(1n, 8);
  const checkpoint = path.join(folder, "fern-pony-Q8_0.gguf");
  await writeFile(checkpoint, header);
  await writeFile(path.join(folder, "fern-pony-Q4_0.gguf"), header);

  await chooseSelectOption(familyPicker, "Stable Diffusion XL · GGUF");
  await electronApp.evaluate(({ dialog }, selectedPath) => {
    dialog.showOpenDialog = async (...args) => {
      const options = args.at(-1);
      if (options.properties?.join(",") !== "openFile" || options.filters?.[0]?.extensions?.join(",") !== "gguf") {
        throw new Error("The GGUF picker must accept a single .gguf file");
      }
      return { canceled: false, filePaths: [selectedPath] };
    };
  }, checkpoint);
  await page.getByRole("button", { name: "Add GGUF file", exact: true }).click();
  const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "fern-pony-Q8_0", exact: true }) });
  await expect(card.getByRole("status")).toHaveText("Installed · local GGUF linked");
  await expect(page.getByRole("heading", { name: "fern-pony-Q4_0", exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Remove", exact: true }).click();
  await card.getByRole("button", { name: "Remove model", exact: true }).click();
  await expect(card).toHaveCount(0);
  assert.deepEqual(await readFile(checkpoint), header, "Removing a GGUF link must preserve the source model file");
}

async function verifyOpenVinoControls(page, modelIndexPath, customModelPath, platform) {
  const referencePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
  await page.getByLabel("Reference image file").setInputFiles([{ name: "reference-one.png", mimeType: "image/png", buffer: referencePng }, { name: "reference-two.png", mimeType: "image/png", buffer: referencePng }]);
  await expect(page.locator(".composer-reference")).toHaveCount(2);
  for (let reload = 0; reload < 3; reload += 1) {
    await page.reload();
    await expect(page.locator(".composer-reference")).toHaveCount(2);
  }
  await page.getByRole("button", { name: "Remove reference 2", exact: true }).click();
  await page.getByRole("button", { name: "Remove reference 1", exact: true }).click();

  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.getByRole("heading", { name: "Models", exact: true }).waitFor();
  await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Image", exact: true }).click();
  await page.getByRole("heading", { name: "Image models" }).waitFor();
  const modelsWidth = await page.locator(".models-view").evaluate((view) => ({ page: view.getBoundingClientRect().width, pane: view.closest(".dashboard").getBoundingClientRect().width }));
  assert(Math.abs(modelsWidth.page - modelsWidth.pane) <= 2, "Model management must fill the main workspace pane");
  await page.getByText("Add custom model", { exact: true }).click();

  const familyPicker = page.getByRole("combobox", { name: "Custom image model family" });
  await expect(familyPicker).toHaveText("Stable Diffusion XL");
  const families = ["Stable Diffusion 1.x / 2.x", "Stable Diffusion XL", "Stable Diffusion 3",
    "FLUX.1", "FLUX.2 Klein", "Latent Consistency Model"];
  if (platform === "win32") families.push("Stable Diffusion XL · GGUF", "Stable Diffusion XL · split GGUF");
  await expect((await openSelect(familyPicker)).getByRole("option")).toHaveText(families);
  await familyPicker.press("Escape");
  if (platform === "win32") await verifyGgufFileLink(page, familyPicker);
  await chooseSelectOption(familyPicker, "FLUX.2 Klein");
  await chooseSelectOption(familyPicker, "Stable Diffusion XL");
  const repoInput = page.getByRole("textbox", { name: "Hugging Face repository" });
  await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
  await repoInput.fill("https://example.com/owner/model");
  await expect(page.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
  const rejectedRepoResponse = page.waitForResponse((response) =>
    response.url().endsWith("/api/models/custom/download") && response.request().method() === "POST",
  );
  validatingRejectedRepository = true;
  await page.getByRole("button", { name: "Download", exact: true }).click();
  assert.equal((await rejectedRepoResponse).status(), 400, "An untrusted Hugging Face host must be rejected by the API");
  await page.getByRole("alert").getByText("Paste a Hugging Face model URL or enter owner/model.").waitFor();
  validatingRejectedRepository = false;
  await repoInput.fill("");

  // Playwright patches Electron's real dialog API in the main process. This
  // drives Fern's actual preload IPC and renderer flow without OS-level UI.
  await electronApp.evaluate(({ dialog }, selectedPath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedPath] });
  }, customModelPath);
  await page.getByRole("button", { name: "Add local folder" }).click();

  const modelCard = page.locator("article.model-library-card").filter({ has: page.getByRole("heading", { name: path.basename(customModelPath) }) });
  await modelCard.waitFor({ state: "visible", timeout: 30_000 });
  await modelCard.getByText("Installed · local OpenVINO export linked").waitFor();
  await modelCard.scrollIntoViewIfNeeded();
  await captureWindow(page, path.join(scratchRoot, "electron-custom-model-installed.png"));
  await mkdir(path.join(repoRoot, "artifacts", "ux-verification"), { recursive: true });
  await captureWindow(page, path.join(repoRoot, "artifacts", "ux-verification", "electron-models.png"));

  await page.locator(".sidebar-new-menu > button").click();
  await page.getByRole("menuitem", { name: "Image", exact: true }).click();
  const modelTrigger = page.getByRole("button", { name: "Image model: FLUX.2 Klein 9B" });
  await modelTrigger.waitFor();
  await modelTrigger.click();
  const customChoice = page.getByRole("menuitemradio", { name: path.basename(customModelPath) });
  await customChoice.waitFor();
  await customChoice.click();
  await expect(page.getByRole("button", { name: `Image model: ${path.basename(customModelPath)}` })).toBeVisible();
  const expandSidebar = page.getByRole("button", { name: "Expand sidebar", exact: true });
  const sidebarWasCollapsed = await expandSidebar.isVisible();
  if (sidebarWasCollapsed) await expandSidebar.click();
  const imageThreads = page.getByRole("region", { name: "Image threads", exact: true });
  const selectedImageThreadId = await imageThreads.locator('.sidebar-thread-button[aria-current="page"]').getAttribute("data-thread-id");
  assert.ok(selectedImageThreadId, "The custom model selection should belong to an active image thread");
  if (sidebarWasCollapsed) await page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
  await page.getByRole("button", { name: "Image settings" }).last().click();
  await expect(page.getByRole("spinbutton", { name: "Width", exact: true })).toHaveValue("1024");
  await expect(page.getByRole("spinbutton", { name: "Height", exact: true })).toHaveValue("1024");
  await expect(page.getByLabel("Step count")).toHaveValue("30");
  await expect(page.getByLabel("Guidance value")).toHaveValue("7");
  await expect(page.locator("#width")).toHaveAttribute("min", "512");
  await expect(page.locator("#width")).toHaveAttribute("max", "1536");
  await expect(page.locator("#width")).toHaveAttribute("step", "8");
  await page.getByRole("button", { name: "Close image settings", exact: true }).click();
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.getByRole("group", { name: "Model categories" }).getByRole("button", { name: "Image", exact: true }).click();
  await page.getByRole("heading", { name: "Image models" }).waitFor();
  if (!(await page.getByRole("button", { name: "Add local folder" }).isVisible())) {
    await page.getByText("Add custom model", { exact: true }).click();
  }
  await expect(modelCard).toBeVisible();

  // Cancel is exercised through the same native-dialog IPC boundary and must
  // leave the library unchanged without presenting an error.
  await electronApp.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  });
  await page.getByRole("button", { name: "Add local folder" }).click();
  await expect(page.getByRole("button", { name: "Add local folder" })).toBeEnabled();
  await expect(modelCard).toHaveCount(1);
  assert.equal(await page.getByRole("alert").count(), 0, "Cancelling the picker should not show an error");

  await modelCard.getByRole("button", { name: "Remove" }).click();
  await modelCard.getByRole("button", { name: "Remove model", exact: true }).click();
  await modelCard.waitFor({ state: "detached", timeout: 30_000 });
  assert.ok((await readFile(modelIndexPath)).length > 0, "Removing a local link must preserve the source model files");
  // Return to the thread that selected this model. A new thread correctly
  // starts without a model selection on a clean CI runner.
  if (await expandSidebar.isVisible()) await expandSidebar.click();
  await imageThreads.locator(`.sidebar-thread-button[data-thread-id="${selectedImageThreadId}"]`).click();
  await expect(page.getByRole("button", { name: "Image model: Custom model · Missing" })).toBeVisible();
}
