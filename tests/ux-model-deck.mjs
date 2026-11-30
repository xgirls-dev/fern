import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const GB = 1024 ** 3;
const models = [
  { id: "qwen3-8b", name: "Qwen3 8B", format: "gguf", installed: true, supportsReasoning: true, weightsBytes: Math.round(4.9 * GB) },
  { id: "gemma-4b", name: "Gemma 4 E4B", format: "gguf", installed: true, supportsVision: true, weightsBytes: Math.round(3.1 * GB) },
  { id: "mistral-24b", name: "Mistral Small 24B", format: "gguf", installed: true, weightsBytes: Math.round(13.8 * GB) },
];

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
  const gpuAvail = Math.round(14.5 * GB);
  const slotA = slotState["slot-a"];
  const slotB = slotState["slot-b"];
  const aBytes = slotA.status === "loaded" ? slotA.estimatedTotalBytes : 0;
  const bBytes = slotB.status === "loaded" ? slotB.estimatedTotalBytes : 0;
  const used = aBytes + bBytes;
  const remaining = Math.max(0, gpuAvail - used);
  const loadedByModel = new Map();
  if (slotA.modelId && slotA.status === "loaded") loadedByModel.set(slotA.modelId, "slot-a");
  if (slotB.modelId && slotB.status === "loaded") loadedByModel.set(slotB.modelId, "slot-b");

  return {
    budget: {
      gpuName: "Intel Arc B390",
      gpuVendor: "intel",
      gpuDeviceType: "INTEL_GPU",
      gpuTotalBytes: 16 * GB,
      gpuAvailableBytes: gpuAvail,
      ramTotalBytes: 32 * GB,
      ramAvailableBytes: 20 * GB,
      slotABytes: aBytes,
      slotBBytes: bBytes,
      usedByModelsBytes: used,
      remainingGpuBytes: remaining,
      utilizationPct: Math.round((used / gpuAvail) * 100),
      overBudget: used > gpuAvail,
      loadedCount: (slotA.status === "loaded" ? 1 : 0) + (slotB.status === "loaded" ? 1 : 0),
    },
    slots: [slotA, slotB],
    installedModels: models.map((m) => {
      const est8k = Math.round(m.weightsBytes + 0.9 * GB + 0.5 * GB);
      const loadedSlot = loadedByModel.get(m.id) ?? null;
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
        remainingFit: {
          verdict: loadedSlot ? "loaded" : est8k <= remaining ? "fits-remaining" : "needs-eject",
          label: loadedSlot ? (loadedSlot === "slot-a" ? "In Slot A" : "In Slot B") : est8k <= remaining ? "Fits remaining GPU" : "Fits after eject",
        },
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
});

try {
  await page.route("**/api/deck**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "GET" && url.pathname === "/api/deck") {
      return route.fulfill({ json: buildDeckSnapshot() });
    }
    if (req.method() === "POST" && url.pathname === "/api/deck/load") {
      const body = req.postDataJSON();
      const target = models.find((m) => m.id === body.modelId);
      const est = Math.round((target?.weightsBytes ?? 3 * GB) + 0.9 * GB + 0.5 * GB);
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
        weightsBytes: target?.weightsBytes ?? 3 * GB,
        kvCacheBytes: Math.round(0.9 * GB),
        estimatedTotalBytes: est,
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

  await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-rail").getByRole("button", { name: /^Models/ }).click();
  await expect(page.getByRole("heading", { name: "GPU Memory & Active Slots", exact: true })).toBeVisible();
  await expect(page.getByText("Intel Arc B390")).toBeVisible();
  await expect(page.getByText("Active Slots (1 / 2)")).toBeVisible();

  // Hovering an unloaded model projects a live What-If ghost slice onto the GPU bar.
  const gemmaRow = page.locator(".deck-model-row", { hasText: "Gemma 4 E4B" });
  await gemmaRow.hover();
  await expect(page.locator(".deck-bar-seg--preview")).toBeVisible();
  await expect(page.locator(".deck-preview-caption")).toContainText("Gemma 4 E4B");

  // Load Gemma 4 E4B into Slot B alongside Qwen3 8B in Slot A.
  await gemmaRow.getByRole("button", { name: "Load B", exact: true }).click();
  await expect(page.getByText("Active Slots (2 / 2)")).toBeVisible();
  const openSplit = page.getByRole("button", { name: "Open Split Chat", exact: true });
  await expect(openSplit).toBeEnabled();

  // Swap A / B without reloading.
  await page.getByRole("button", { name: "Swap A / B", exact: true }).click();
  await expect(page.getByRole("article", { name: "Slot A · Primary" })).toContainText("Gemma 4 E4B");
  await expect(page.getByRole("article", { name: "Slot B · Secondary" })).toContainText("Qwen3 8B");

  // Launch dual-model Split Chat directly from consolidated Models & Memory view!
  await openSplit.click();
  await expect(page.locator(".chat-split-layout.is-split")).toBeVisible();

  // Return to Settings -> Models and eject Slot B.
  await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-rail").getByRole("button", { name: /^Models/ }).click();
  await page.getByRole("article", { name: "Slot B · Secondary" }).getByRole("button", { name: "Eject", exact: true }).click();
  await expect(page.getByText("Active Slots (1 / 2)")).toBeVisible();

  assert.deepEqual(errors, []);
  console.log("Model Deck passed: GPU fuel gauge, hover ghost preview, dual-slot load, A/B swap, Split Chat handoff, and slot eject.");
} finally {
  await close();
}
