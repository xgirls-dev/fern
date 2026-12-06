import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "@playwright/test";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const backend = process.env.FERN_QWEN4_BACKEND ?? "openvino";
assert(["vulkan", "openvino"].includes(backend), "Choose vulkan or openvino as FERN_QWEN4_BACKEND.");
const openvino = backend === "openvino";
const artifact = path.resolve(process.env.FERN_BENCH_OUTPUT ??
  (openvino ? "artifacts/qwen4-openvino-arc-b390.json" : "artifacts/qwen4-arc-b390.json"));
const setup = process.env.FERN_BENCH_INSTALLER;
const exe = process.env.FERN_E2E_EXECUTABLE;
const assets = process.env.FERN_QWEN4_ASSETS;
assert(process.platform === "win32" && exe && assets,
  "Set FERN_E2E_EXECUTABLE and FERN_QWEN4_ASSETS on the Windows Arc machine.");
const modelId = openvino ? "qwen4-35b-a3b-openvino" : "qwen4-35b-a3b-gguf";
const catalog = JSON.parse(await readFile(path.join(root, "scripts/text_model_catalog.json"), "utf8"));
const model = catalog[modelId];
await mkdir(path.dirname(artifact), { recursive: true });
const threadId = `text-thread-qwen4-benchmark-${randomUUID()}`;
const report = { backend, modelRepo: model.repo, modelRevision: model.revision, contextTokens: 4096, samples: [] };
if (openvino) report.contextPolicy = "Fern request context. The OpenVINO scheduler batches up to 4096 tokens.";
const saveReport = () => writeFile(artifact, JSON.stringify(report, null, 2) + "\n");

async function sha256(file) {
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(file)) digest.update(bytes);
  return digest.digest("hex");
}

async function until(task, deadline, label) {
  while (Date.now() < deadline) {
    const value = await task();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(label + " timed out");
}

let stage;
let app;
try {
  stage = await mkdtemp(path.join(os.tmpdir(), "fern-qwen4-bench-"));
  const data = path.join(stage, "data");
  const textModels = path.join(data, "models", "text");
  const downloads = path.join(textModels, model.folder + ".download");
  await mkdir(downloads, { recursive: true });
  for (const { path: file } of model.files) {
    // The managed installer verifies the pinned files before registration.
    const source = path.join(assets, file);
    const target = path.join(downloads, file);
    try {
      await link(source, target);
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      await copyFile(source, target);
    }
  }
  const env = {
    ...process.env, FERN_ROOT: data, INTEL_IRIS_ROOT: data, FERN_E2E_HEADLESS: "1",
    FERN_TEXT_MODEL_ROOT: textModels,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({
    executablePath: exe,
    args: [`--user-data-dir=${path.join(stage, "profile")}`, "--fern-software-rendering", "--disable-gpu-compositing"],
    env, cwd: root, timeout: 180_000,
  });
  assert(await app.evaluate(({ app }) => app.isPackaged), "Benchmark requires packaged Fern.");
  report.version = await app.evaluate(({ app }) => app.getVersion());
  report.appSha256 = await sha256(exe);
  if (setup) report.installerSha256 = await sha256(setup);
  const page = await until(async () => {
    for (const window of app.windows()) {
      if (await window.evaluate(() => typeof window.studio?.getApiBaseUrl === "function").catch(() => false)) return window;
    }
  }, Date.now() + 180_000, "Packaged app startup");
  const base = await page.evaluate(() => window.studio.getApiBaseUrl());
  const api = (route, body) => page.evaluate(async ({ base, route, body }) => {
    const reply = await fetch(base + "/api/" + route, body ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    } : {});
    const result = await reply.json();
    if (!reply.ok) throw new Error(`HTTP ${reply.status}: ${JSON.stringify(result)}`);
    return result;
  }, { base, route, body });
  const hardware = await api("hardware?refresh=1&openvino=0");
  report.system = {
    gpu: hardware.primaryGpu?.name, driverVersion: hardware.primaryGpu?.driverVersion,
    intelAdapters: hardware.gpus?.filter(adapter => adapter.vendor === "intel").map(adapter => adapter.name),
    ramBytes: hardware.memory?.totalBytes,
  };
  assert(/\bb390\b/i.test(report.system.gpu ?? ""), "The Arc B390 benchmark requires an Arc B390 as the primary GPU.");
  const before = await api("text/status");
  const entry = before.recommendedModels.find(model => model.id === modelId);
  assert(entry, `Fern ${report.version} does not list ${model.name}. Use a package built from the same revision as this benchmark.`);
  assert(!entry.installed, "The benchmark requires a fresh Fern profile.");
  assert.equal(entry.bytes, model.files.reduce((total, file) => total + file.size, 0),
    "The packaged and benchmark model catalogs disagree about the pinned download size.");
  const installStart = performance.now();
  await api("text/models/install", { modelId });
  const installation = await until(async () => {
    const snapshot = await api("text/status");
    if (snapshot.modelInstall.status === "failed") throw new Error(snapshot.modelInstall.error);
    return snapshot.modelInstall.status === "complete" && snapshot;
  }, Date.now() + (openvino ? 600_000 : 240_000), "Managed model checksum and registration");
  const curated = installation.recommendedModels.find(model => model.id === modelId);
  const installed = installation.models.find(model => model.id === curated.registeredModelId);
  assert(curated.installed && installed.ownership === "managed" && installed.supportsVision);
  report.downloadBytes = entry.bytes;
  report.setupSeconds = (performance.now() - installStart) / 1000;
  report.setupTimings = installation.modelInstall.timings;
  await saveReport();

  async function run(name, content, verify, image) {
    const begin = performance.now();
    const requestId = randomUUID();
    await api("text/generate", {
      modelId: installed.id, device: "GPU", threadId, requestId, contextSize: report.contextTokens,
      jobOnly: true, temperature: 0, seed: 42, maxNewTokens: 100,
      messages: [{ role: "user", content, ...(image && { image }) }],
    });
    const job = await until(async () => {
      const response = await api("text/job");
      const status = response.status ? response : response.job;
      return status?.id === requestId && ["complete", "failed", "stopped"].includes(status.status) && status;
    }, Date.now() + (openvino ? 600_000 : 180_000), name);
    assert.equal(job.status, "complete", JSON.stringify(job));
    assert(verify(job.result.text), job.result.text);
    const resident = job.residentModel;
    assert.equal(resident.backend, backend);
    assert.equal(resident.device, "GPU");
    if (openvino) {
      const target = resident.openvinoTarget;
      assert(target?.name && target.runtimeVersion, "The OpenVINO worker did not identify its GPU target and runtime build.");
      if (report.openvinoTarget) assert.deepEqual(target, report.openvinoTarget);
      report.openvinoTarget = target;
    } else {
      assert.deepEqual(resident.modelPlacement, { gpuLayers: 41, totalLayers: 41 });
    }
    const timing = job.result.runtimeTiming;
    const sample = {
      name, seconds: (performance.now() - begin) / 1000,
      answer: job.result.text, inputTokens: job.result.inputTokens, outputTokens: job.result.outputTokens,
      tokensPerSecond: job.result.tokensPerSecond, decodeTokensPerSecond: timing?.decodeTokensPerSecond ?? null,
      timing, layers: resident.modelPlacement,
      ...(resident.projectorDevice && { projectorDevice: resident.projectorDevice }),
    };
    report.samples.push(sample);
    await saveReport();
    console.log(JSON.stringify(sample));
    return sample;
  }

  const cold = await run("cold text", "Name only the capital of France.", answer => /\bparis\b/i.test(answer));
  assert(cold.timing.modelReadyMs > 0);
  for (const [start, end] of [[1, 20], [21, 40], [41, 60]]) {
    const warm = await run(`warm stream ${start}–${end}`, `Give the integers from ${start} to ${end} inclusive, separated by commas. Output only the numbers.`,
      answer => answer.match(/\d+/g)?.map(Number).join(",") === Array.from({ length: 20 }, (_, index) => index + start).join(","));
    assert.equal(warm.timing.modelReadyMs, undefined, "Warm sample reloaded the model");
  }
  for (const color of ["green", "blue"]) {
    const pixels = await page.evaluate((color) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 384;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, 384, 384);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(192, 192, 120, 0, 2 * Math.PI);
      ctx.fill();
      return canvas.toDataURL("image/png");
    }, color);
    const { image } = await api("text/images", { image: pixels });
    await run(`vision ${color}`, "What color is the circle? Give only one color.", answer => new RegExp(`\\b${color}\\b`, "i").test(answer), image);
  }
  report.complete = true;
  await saveReport();
} catch (error) {
  report.complete = false;
  report.error = error.message;
  await saveReport();
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
