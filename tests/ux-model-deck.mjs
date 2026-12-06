import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chatModelLoader } from "./chat-model-loader.mjs";
import { chooseSelectOption } from "./select-option.mjs";
import { fixture } from "./ui-fixture.mjs";

const GB = 1024 ** 3;
const models = [
  { id: "qwen3-8b", name: "Qwen3 8B", format: "gguf", installed: true, supportsReasoning: true, weightsBytes: Math.round(4.9 * GB) },
  { id: "gemma-4b", name: "Gemma 4 E4B", format: "gguf", installed: true, supportsVision: true, weightsBytes: Math.round(3.1 * GB) },
  { id: "mistral-24b", name: "Mistral Small 24B", format: "gguf", installed: true, weightsBytes: Math.round(13.8 * GB) },
];

const loads = [];
const estimates = [];
let reportGpuBudget = true;
const slotState = {
  "slot-a": {
    slotId: "slot-a",
    label: "Slot A · Primary",
    status: "loaded",
    modelId: "qwen3-8b",
    modelName: "Qwen3 8B",
    format: "gguf",
    device: "GPU",
    backend: "vulkan",
    contextSize: 8192,
    weightsBytes: Math.round(4.9 * GB),
    kvCacheBytes: Math.round(0.9 * GB),
    estimatedTotalBytes: Math.round(6.3 * GB),
    phase: null,
    error: null,
    loadedAt: Date.now() / 1000,
  },
  "slot-b": {
    slotId: "slot-b",
    label: "Slot B · Secondary",
    status: "empty",
    modelId: null,
    modelName: null,
    format: null,
    device: null,
    backend: null,
    contextSize: 8192,
    weightsBytes: 0,
    kvCacheBytes: 0,
    estimatedTotalBytes: 0,
    phase: null,
    error: null,
    loadedAt: null,
  },
};

function buildDeckSnapshot() {
  const gpuAvail = reportGpuBudget ? Math.round(14.5 * GB) : 0;
  const slotA = slotState["slot-a"];
  const slotB = slotState["slot-b"];
  const aBytes = slotA.status === "loaded" && slotA.device === "GPU" ? (slotA.estimatedGpuBytes ?? slotA.estimatedTotalBytes) : 0;
  const bBytes = slotB.status === "loaded" && slotB.device === "GPU" ? (slotB.estimatedGpuBytes ?? slotB.estimatedTotalBytes) : 0;
  const used = aBytes + bBytes;
  const remaining = Math.max(0, gpuAvail - used);
  const loadedByModel = new Map();
  if (slotA.modelId && slotA.status === "loaded") loadedByModel.set(slotA.modelId, "slot-a");
  if (slotB.modelId && slotB.status === "loaded") loadedByModel.set(slotB.modelId, "slot-b");

  return {
    budget: {
      gpuName: reportGpuBudget ? "Intel Arc B390" : "System Memory (CPU)",
      gpuVendor: reportGpuBudget ? "intel" : "cpu",
      gpuDeviceType: reportGpuBudget ? "INTEL_GPU" : "CPU",
      gpuTotalBytes: reportGpuBudget ? 16 * GB : 0,
      gpuAvailableBytes: gpuAvail,
      ramTotalBytes: 32 * GB,
      ramAvailableBytes: (reportGpuBudget ? 20 : 8) * GB,
      slotABytes: aBytes,
      slotBBytes: bBytes,
      usedByModelsBytes: used,
      remainingGpuBytes: remaining,
      utilizationPct: gpuAvail > 0 ? Math.round((used / gpuAvail) * 100) : 0,
      overBudget: used > gpuAvail,
      loadedCount: (slotA.status === "loaded" ? 1 : 0) + (slotB.status === "loaded" ? 1 : 0),
    },
    slots: [slotA, slotB],
    installedModels: models.map((m) => {
      const est8k = Math.round(m.weightsBytes + 0.9 * GB + 0.5 * GB);
      const loadedSlot = loadedByModel.get(m.id) ?? null;
      const remainingFit = loadedSlot ? { verdict: "loaded", label: loadedSlot === "slot-a" ? "In Slot A" : "In Slot B" }
        : est8k <= remaining ? { verdict: "fits-remaining", label: "Fits remaining GPU" }
        : reportGpuBudget || est8k <= 8 * GB ? { verdict: "cpu-only", label: "Fits available RAM" }
        : { verdict: "too-large", label: "Exceeds available RAM" };
      return {
        id: m.id,
        name: m.name,
        format: m.format,
        supportsVision: Boolean(m.supportsVision),
        supportsReasoning: Boolean(m.supportsReasoning),
        weightsBytes: m.weightsBytes,
        kvCacheBytes: Math.round(0.9 * GB),
        estimatedTotalBytes: est8k,
        contextEstimates: {
          "4096": Math.round(m.weightsBytes + 0.45 * GB + 0.5 * GB),
          "8192": est8k,
          "16384": Math.round(m.weightsBytes + 1.8 * GB + 0.5 * GB),
          "32768": Math.round(m.weightsBytes + 3.6 * GB + 0.5 * GB),
        },
        loadedSlot,
        remainingFit,
      };
    }),
    idleTtlSeconds: 0,
    timestamp: Date.now() / 1000,
  };
}

const { page, errors, close } = await fixture({
  textStatus: {
    models: models.map(({ weightsBytes: _, ...m }) => m),
    runtimeAvailable: true,
    ggufAvailable: true,
    supportsModelLoad: true,
    supportsModelUnload: true,
    residentModel: { modelId: "qwen3-8b", backend: "vulkan", device: "GPU" },
    devices: ["AUTO", "GPU", "CPU"],
    job: { id: null, status: "idle" },
  },
  legacyTextWorkspace: {
    activeId: "text-thread-deck-defaults",
    threads: [{ id: "text-thread-deck-defaults", title: "Model Deck defaults", messages: [] }],
    modelDefaults: { "gemma-4b": { contextSize: 6144, loadOptions: { gpuLayers: 8 } } },
  },
});

try {
  await page.route("**/api/deck**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "GET" && url.pathname === "/api/deck") {
      return route.fulfill({ json: buildDeckSnapshot() });
    }
    if (req.method() === "POST" && url.pathname === "/api/deck/estimate") {
      const body = req.postDataJSON();
      estimates.push(body);
      return route.fulfill({ json: { totalBytes: 4.5 * GB, gpuBytes: 2 * GB, ramBytes: 2.5 * GB,
        gpuBudgetBytes: 14.5 * GB, gpuHeadroomBytes: 8.2 * GB, retainedGpuBytes: 6.3 * GB, mode: "gpu",
        textSlotImpact: { slotId: body.slotId, keeps: "Qwen3 8B" } } });
    }
    if (req.method() === "POST" && url.pathname === "/api/deck/load") {
      const body = req.postDataJSON();
      loads.push(body);
      const target = models.find((m) => m.id === body.modelId);
      const est = Math.round((target?.weightsBytes ?? 3 * GB) + 0.9 * GB + 0.5 * GB);
      const gpuBytes = 2 * GB;
      slotState[body.slotId] = {
        slotId: body.slotId,
        label: body.slotId === "slot-a" ? "Slot A · Primary" : "Slot B · Secondary",
        status: "loaded",
        modelId: body.modelId,
        modelName: target?.name ?? body.modelId,
        format: "gguf",
        device: body.device === "CPU" ? "CPU" : "GPU",
        backend: "vulkan",
        contextSize: body.contextSize || 8192,
        loadOptions: body.loadOptions,
        weightsBytes: target?.weightsBytes ?? 3 * GB,
        kvCacheBytes: Math.round(0.9 * GB),
        estimatedTotalBytes: est,
        estimatedGpuBytes: gpuBytes,
        estimatedRamBytes: est - gpuBytes,
        phase: null,
        error: null,
        loadedAt: Date.now() / 1000,
      };
      return route.fulfill({ status: 202, json: buildDeckSnapshot() });
    }
    if (req.method() === "POST" && url.pathname === "/api/deck/swap") {
      const a = { ...slotState["slot-a"] };
      const b = { ...slotState["slot-b"] };
      slotState["slot-a"] = { ...b, slotId: "slot-a", label: "Slot A · Primary" };
      slotState["slot-b"] = { ...a, slotId: "slot-b", label: "Slot B · Secondary" };
      return route.fulfill({ json: buildDeckSnapshot() });
    }
    if (req.method() === "POST" && url.pathname === "/api/deck/eject") {
      const body = req.postDataJSON();
      const ids = body.slotId === "all" ? ["slot-a", "slot-b"] : [body.slotId];
      for (const id of ids) {
        slotState[id] = {
          slotId: id,
          label: id === "slot-a" ? "Slot A · Primary" : "Slot B · Secondary",
          status: "empty",
          modelId: null,
          modelName: null,
          format: null,
          device: null,
          backend: null,
          contextSize: 8192,
          weightsBytes: 0,
          kvCacheBytes: 0,
          estimatedTotalBytes: 0,
          phase: null,
          error: null,
          loadedAt: null,
        };
      }
      return route.fulfill({ json: buildDeckSnapshot() });
    }
    return route.continue();
  });

  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await expect(page.getByRole("heading", { name: "GPU Memory & Active Slots", exact: true })).toBeVisible();
  await expect(page.getByText("Intel Arc B390")).toBeVisible();
  await expect(page.getByText("Active Slots (1 / 2)")).toBeVisible();
  const largeRow = page.locator(".deck-model-row", { hasText: "Mistral Small 24B" });
  await expect(largeRow).toContainText("Fits available RAM");

  // Hovering an unloaded model projects a live What-If ghost slice onto the GPU bar.
  const gemmaRow = page.locator(".deck-model-row", { hasText: "Gemma 4 E4B" });
  await gemmaRow.hover();
  await expect(page.locator(".deck-bar-seg--preview")).toBeVisible();
  await expect(page.locator(".deck-preview-caption")).toContainText("Gemma 4 E4B");

  // Load Gemma 4 E4B into Slot B alongside Qwen3 8B in Slot A.
  await gemmaRow.getByRole("button", { name: "Load B", exact: true }).click();
  const loader = chatModelLoader(page);
  await expect(loader.getByRole("region", { name: "Memory estimate" })).toContainText("8.80 GB available for this load");
  await expect(loader.getByRole("region", { name: "Memory estimate" })).toContainText("Loads in Slot B. Qwen3 8B stays loaded.");
  assert.equal(estimates[0]?.slotId, "slot-b");
  const context = loader.getByRole("spinbutton", { name: "Context length (tokens)" });
  const layers = loader.getByRole("spinbutton", { name: "Layers on GPU" });
  await expect(context).toHaveValue("6144");
  await expect(layers).toHaveValue("8");
  await context.fill("4096");
  const advanced = loader.getByText("Advanced model loading", { exact: true });
  await advanced.click();
  const promptBatch = loader.getByRole("spinbutton", { name: "Prompt batch size" });
  const microBatch = loader.getByRole("spinbutton", { name: "Microbatch size" });
  const loadInB = loader.getByRole("button", { name: "Load in Slot B", exact: true });
  await microBatch.fill("0");
  await advanced.click();
  await expect(loadInB).toBeDisabled();
  await expect(loader.getByRole("status")).toHaveText("Correct the highlighted load settings to continue.");
  await advanced.click();
  await expect(microBatch).toHaveValue("0");
  await loader.getByRole("button", { name: "Reset loading options", exact: true }).click();
  await expect(microBatch).toHaveValue("");
  await expect(loadInB).toBeEnabled();
  await chooseSelectOption(loader.getByRole("combobox", { name: "GPU offload" }), "Custom layer count");
  await layers.fill("12");
  await microBatch.fill("512");
  await promptBatch.fill("256");
  await expect(microBatch).toHaveValue("256");
  await expect.poll(() => estimates.at(-1)?.loadOptions).toEqual({ gpuLayers: 12, promptBatch: 256, microBatch: 256 });
  await loadInB.click();
  await expect(page.getByText("Active Slots (2 / 2)")).toBeVisible();
  await expect(page.getByRole("article", { name: "Slot B · Secondary" })).toContainText("2.0 GB GPU · 2.5 GB RAM estimated");
  await expect(page.getByRole("meter", { name: "Estimated GPU memory use" })).toHaveAttribute("aria-valuenow", "57");
  await expect(page.getByText("6.2 GB free · 57%")).toBeVisible();
  assert.deepEqual(loads, [
    { slotId: "slot-b", modelId: "gemma-4b", device: "AUTO", contextSize: 4096,
      loadOptions: { gpuLayers: 12, promptBatch: 256, microBatch: 256 } },
  ]);
  const openSplit = page.getByRole("button", { name: "Open Split Chat", exact: true });
  await expect(openSplit).toBeEnabled();

  // Swap A / B without reloading.
  await page.getByRole("button", { name: "Swap A / B", exact: true }).click();
  await expect(page.getByRole("article", { name: "Slot A · Primary" })).toContainText("Gemma 4 E4B");
  await expect(page.getByRole("article", { name: "Slot B · Secondary" })).toContainText("Qwen3 8B");

  // Launch dual-model Split Chat directly from consolidated Models & Memory view!
  await openSplit.click();
  await expect(page.locator(".chat-split-layout.is-split")).toBeVisible();
  const left = page.getByRole("region", { name: "Left chat" });
  await left.getByRole("button", { name: "Chat settings", exact: true }).click();
  await left.getByRole("button", { name: "Configure chat model", exact: true }).click();
  await expect(loader.getByRole("spinbutton", { name: "Context length (tokens)" })).toHaveValue("4096");
  await expect(loader.getByRole("spinbutton", { name: "Layers on GPU" })).toHaveValue("12");
  await expect(loader.getByRole("region", { name: "Memory estimate" })).toContainText("8.80 GB available for this load");
  assert.equal(estimates.at(-1)?.slotId, undefined);
  await loader.getByRole("button", { name: "Close chat model loader" }).click();

  // Return to Models and eject Slot B.
  await page.locator(".studio-sidebar").getByRole("button", { name: "Models", exact: true }).click();
  await page.getByRole("article", { name: "Slot B · Secondary" }).getByRole("button", { name: "Eject", exact: true }).click();
  await expect(page.getByText("Active Slots (1 / 2)")).toBeVisible();

  reportGpuBudget = false;
  slotState["slot-a"].device = "CPU";
  await expect(page.getByText("GPU memory unavailable", { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("meter", { name: "Estimated GPU memory use" })).toHaveCount(0);
  await expect(page.getByText(/System RAM: .* free/)).toBeVisible();
  const qwenRow = page.locator(".deck-model-row", { hasText: "Qwen3 8B" });
  await expect(qwenRow).toContainText("Fits available RAM");
  await expect(largeRow).toContainText("Exceeds available RAM");
  await qwenRow.hover();
  await expect(page.locator(".deck-bar-seg--preview")).toHaveCount(0);

  assert.deepEqual(errors, []);
  console.log("Model Deck passed: GPU fuel gauge, hover ghost preview, dual-slot load, A/B swap, Split Chat handoff, and slot eject.");
} finally {
  await close();
}
