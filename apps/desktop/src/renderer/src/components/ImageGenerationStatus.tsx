import { GenerationTimer } from "./GenerationTimer";
import { Button } from "./ui/controls";

interface Props {
  logs: string[];
  phase?: string;
  startedAt: number | null;
  stopping: boolean;
  onStop: () => void;
}

function renderProgress(logs: string[]) {
  let image = 1,
    count = 1,
    current = 0,
    total = 0;
  let stage: "preparing" | "generating" | "decoding" | "saving" | undefined;
  for (const entry of logs) {
    const line = entry.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, "");
    const batch = line.match(/Batch image (\d+)\/(\d+)/i);
    if (batch) {
      image = Number(batch[1]);
      count = Number(batch[2]);
      current = 0;
      total = 0;
      stage = undefined;
    }
    if (stage === undefined && /^preparing image\b/i.test(line)) stage = "preparing";
    if (stage !== "saving" && /^decoding image\b/i.test(line)) stage = "decoding";
    if (/^saving image\b/i.test(line)) stage = "saving";
    if (stage === "decoding" || stage === "saving") continue;
    if (/^generating\b/i.test(line)) stage = "generating";
    const step = line.match(/\bStep\s+(\d+)\s*(?:\/\s*|of\s+)(\d+)/i);
    if (step) {
      current = Number(step[1]);
      total = Number(step[2]);
      stage = "generating";
    }
  }
  let label = "Generating image…";
  if (stage === "saving") label = "Saving image…";
  else if (stage === "decoding") label = "Decoding image…";
  else if (total) label = `Step ${current} of ${total}`;
  else if (stage === "preparing") label = "Preparing image…";
  return {
    label: count > 1 ? `Image ${image} of ${count} · ${label}` : label,
    rendering: stage === "generating" || stage === "decoding" || stage === "saving",
    percent: total || image > 1 ? Math.min(
      99,
      Math.round(((image - 1 + (total ? current / total : 0)) / count) * 100),
    ) : null,
  };
}
export function ImageGenerationStatus({ logs, phase, startedAt, stopping, onStop }: Props) {
  const progress = renderProgress(logs);
  return <div className="generation-progress-strip">
    <div className="generation-progress-header">
      <span className="generation-phase" role="status">
        {stopping ? "Stopping generation…" : progress.rendering || progress.percent !== null ? progress.label : phase ?? progress.label}
      </span>
      {startedAt != null && <GenerationTimer startedAt={startedAt} />}
      <Button className="generation-stop" variant="danger" disabled={stopping} aria-label="Stop generation" onClick={onStop}>
        {stopping ? "Stopping…" : "Stop"}
      </Button>
    </div>
    {progress.percent !== null && !stopping && <div
      className="render-progress-track"
      role="progressbar"
      aria-label={progress.label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={progress.percent}
    >
      <span style={{ width: `${progress.percent}%` }} />
    </div>}
  </div>;
}
