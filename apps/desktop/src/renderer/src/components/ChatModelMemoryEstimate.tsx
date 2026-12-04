import { useEffect, useState } from "react";
import { estimateModelLoad, type DeckSlotId, type ModelLoadEstimate } from "../lib/api";
import { formatTextModelDownloadSize as formatBytes, type ChatModelLoadSettings } from "../lib/textThreads";
import { Button } from "./ui/controls";

export function ChatModelMemoryEstimate({ settings, cpuOnly, slotId, residencyKey, paused = false, showLoadImpact, onChooseLayers }: {
  settings: ChatModelLoadSettings;
  cpuOnly: boolean;
  slotId?: DeckSlotId;
  residencyKey?: string;
  paused?: boolean;
  showLoadImpact: boolean;
  onChooseLayers?: (count: number) => void;
}) {
  const device = cpuOnly ? "CPU" : "AUTO";
  const [request, setRequest] = useState<{
    settings: ChatModelLoadSettings;
    device: typeof device;
    slotId?: DeckSlotId;
    residencyKey?: string;
    estimate: ModelLoadEstimate | null;
  }>();

  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    const settle = (estimate: ModelLoadEstimate | null) => {
      if (!controller.signal.aborted) setRequest({ settings, device, estimate, slotId, residencyKey });
    };
    const timer = window.setTimeout(() => {
      void estimateModelLoad(settings, device, controller.signal, slotId).then(settle, () => settle(null));
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [device, settings, slotId, residencyKey, paused]);

  const settled = request?.settings === settings && request.device === device
    && request.slotId === slotId && request.residencyKey === residencyKey;
  const estimate = settled ? request.estimate : null;
  const gpu = estimate?.gpuBytes;
  const ram = estimate?.ramBytes;
  const headroom = estimate?.gpuHeadroomBytes;
  const budget = headroom ?? estimate?.gpuBudgetBytes;
  const retained = estimate?.retainedGpuBytes ?? 0;
  const available = estimate?.ramAvailableBytes;
  const automatic = estimate?.mode === "automatic";
  const requiredRam = estimate?.sharedMemory && estimate.mode !== "cpu" ? estimate.totalBytes : ram;
  const aboveGpuBudget = gpu != null && budget != null && gpu > budget;
  const aboveAvailableRam = requiredRam != null && available != null && requiredRam > available;
  const fit = estimate?.gpuFit;
  const impact = showLoadImpact ? estimate?.textSlotImpact : undefined;
  const destination = impact?.slotId === "slot-b" ? "Slot B" : "Slot A";
  const projector = estimate?.visionProjector;
  const projectorOnGpu = projector?.device === "GPU";
  const imageExceedsGpu = projectorOnGpu && !aboveGpuBudget && gpu != null && budget != null
    && gpu + projector.bytes > budget;
  const imageExceedsRam = projector && (!projectorOnGpu || estimate?.sharedMemory) && !aboveAvailableRam
    && requiredRam != null && available != null && requiredRam + projector.bytes > available;

  return <section className="chat-model-memory" aria-label="Memory estimate" aria-busy={!paused && !settled}>
    <h3>Memory estimate</h3>
    {paused ? <p>Memory estimate paused.</p> : estimate ? <>
      {impact && (impact.replaces || impact.keeps) && <p>
        {impact.replaces ? `Replaces ${impact.replaces} in ${destination}.` : `Loads in ${destination}.`}
        {impact.keeps && ` ${impact.keeps} stays loaded.`}
      </p>}
      <dl>
        {gpu != null && gpu > 0 && <div>
          <dt>GPU{automatic ? " at full offload" : ""}</dt>
          <dd>{formatBytes(gpu)}{budget != null && <small>{formatBytes(budget)} available for this load</small>}</dd>
        </div>}
        {ram != null && <div>
          <dt>System RAM</dt>
          <dd>{formatBytes(ram)}{available != null && <small>{formatBytes(available)} available</small>}</dd>
        </div>}
        {gpu == null && ram == null && <div><dt>Model and context</dt><dd>{formatBytes(estimate.totalBytes)}</dd></div>}
      </dl>
      {estimate.kvCacheBytes > 0 && <p>
        KV cache {formatBytes(estimate.kvCacheBytes)} estimated.
        {estimate.kvContextTokens != null && estimate.kvContextTokens > settings.contextSize
          && ` Full-context allocation reserves ${estimate.kvContextTokens.toLocaleString()} tokens.`}
      </p>}
      {automatic && gpu != null && <p>Automatic fit chooses the GPU layers at load time.</p>}
      {gpu == null && ram == null && <p>A GPU and RAM breakdown is unavailable for this model.</p>}
      {estimate.sharedMemory && gpu != null && gpu > 0 && <p>The GPU shares system RAM.</p>}
      {retained > 0 && <p>Models staying loaded account for {formatBytes(retained)} on the GPU.</p>}
      {aboveGpuBudget && <p className="chat-model-memory-warning">
        {automatic ? "Full offload" : "Estimated GPU use"} exceeds the GPU memory available for this load.
      </p>}
      {aboveAvailableRam && <p className="chat-model-memory-warning">Estimated RAM use exceeds currently available memory.</p>}
      {fit && <div className="chat-model-memory-fit">
        <p>{fit.layers > 0
          ? `For text, up to ${fit.layers} of ${fit.totalLayers} layers are estimated to fit on the GPU.`
          : "No GPU layer count fits the estimated memory budget for text."}</p>
        {fit.layers > 0 && (aboveGpuBudget || aboveAvailableRam) && onChooseLayers &&
          <Button onClick={() => onChooseLayers(fit.layers)}>Use {fit.layers} {fit.layers === 1 ? "layer" : "layers"}</Button>}
      </div>}
      {projector && <p>Images also load a {formatBytes(projector.bytes)} vision projector {projectorOnGpu ? "on the GPU" : "in system RAM"}.</p>}
      {imageExceedsGpu && <p className="chat-model-memory-warning">
        {automatic ? "With images, full offload exceeds the GPU budget." : "With images, estimated GPU use exceeds the budget."}
      </p>}
      {imageExceedsRam && <p className="chat-model-memory-warning">With images, estimated RAM use exceeds currently available memory.</p>}
    </> : <p>{settled ? "Memory estimate unavailable." : "Estimating memory…"}</p>}
  </section>;
}
