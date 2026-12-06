import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chooseSelectOption } from "./select-option.mjs";
import { fixture } from "./ui-fixture.mjs";

const { page, errors, close } = await fixture({ firstRun: true, viewport: { width: 960, height: 720 } });
const result = {
  modelId: "local", modelName: "Local GGUF", format: "gguf", backend: "llama.cpp CPU",
  device: "CPU", gpuName: "Intel Arc B390", ttftMs: 640.1, totalMs: 1200,
  inputTokens: 12, outputTokens: 10, tokensPerSecond: 9.4,
};

try {
  let runs = 0;
  await page.route("**/api/developer/benchmark", async route => {
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(route.request().postDataJSON(), { modelId: "", maxTokens: 128, device: runs === 0 ? "CPU" : "AUTO" });
    runs++;
    await route.fulfill({ json: runs === 1 ? { ...result, decodeTokensPerSecond: 18.25 } : result });
  });
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", { value: async text => { window.copiedBenchmark = text; } });
  });
  await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).press("Enter");
  await page.locator(".settings-rail").getByRole("button", { name: "Developer & MCP", exact: true }).press("Enter");
  const run = page.getByRole("button", { name: "Run benchmark", exact: true });
  const copy = page.getByRole("button", { name: "Copy result", exact: true });
  const device = page.getByRole("combobox", { name: "Benchmark device", exact: true });
  const tile = label => page.locator(".dev-hw-tile").filter({ has: page.getByText(label, { exact: true }) });

  await chooseSelectOption(device, "CPU");
  await run.press("Enter");
  await expect(tile("Decode speed")).toContainText("18.3 tok/s");
  await expect(tile("Model & Accelerator")).toContainText("CPU · llama.cpp CPU");
  await expect(tile("Model & Accelerator")).not.toContainText("Intel Arc B390");
  await copy.press("Enter");
  await expect.poll(() => page.evaluate(() => window.copiedBenchmark)).toContain("Decode speed `18.3 tok/s`");
  assert.match(await page.evaluate(() => window.copiedBenchmark), /on CPU · llama.cpp CPU/);

  await chooseSelectOption(device, "Auto");
  await run.press("Enter");
  await expect(tile("Overall generation speed")).toContainText("9.4 tok/s");
  await expect(tile("Decode speed")).toHaveCount(0);
  await copy.press("Enter");
  await expect.poll(() => page.evaluate(() => window.copiedBenchmark)).toContain("Overall generation speed `9.4 tok/s`");
  assert.equal(runs, 2);
  assert.deepEqual(errors, []);
  console.log("The Developer benchmark and copied report distinguish decode throughput, overall speed, and the measured compute target.");
} finally {
  await close();
}
