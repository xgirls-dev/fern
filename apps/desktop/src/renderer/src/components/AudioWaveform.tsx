import { useEffect, useRef, useState } from "react";

const PEAK_COUNT = 56;
const peakCache = new Map<string, number[]>();

async function decodePeaks(url: string, signal: AbortSignal): Promise<number[] | null> {
  if (peakCache.has(url)) return peakCache.get(url) ?? null;
  if (typeof AudioContext === "undefined" && typeof (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext === "undefined") {
    return null;
  }
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    if (signal.aborted) return null;
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    try {
      const decoded = await ctx.decodeAudioData(buffer.slice(0));
      const channel = decoded.getChannelData(0);
      const blockSize = Math.max(1, Math.floor(channel.length / PEAK_COUNT));
      const peaks: number[] = [];
      let maxPeak = 0.01;
      for (let i = 0; i < PEAK_COUNT; i += 1) {
        const start = i * blockSize;
        const end = Math.min(channel.length, start + blockSize);
        let peak = 0;
        for (let j = start; j < end; j += 1) {
          const amp = Math.abs(channel[j]);
          if (amp > peak) peak = amp;
        }
        peaks.push(peak);
        if (peak > maxPeak) maxPeak = peak;
      }
      const normalized = peaks.map((v) => Math.max(0.12, v / maxPeak));
      if (peakCache.size >= 64) {
        const oldest = peakCache.keys().next().value;
        if (oldest) peakCache.delete(oldest);
      }
      peakCache.set(url, normalized);
      return normalized;
    } finally {
      void ctx.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

export function AudioWaveform({
  src,
  progress,
  onSeekRatio,
}: {
  src: string;
  progress: number;
  onSeekRatio: (ratio: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [peaks, setPeaks] = useState<number[] | null>(() => peakCache.get(src) ?? null);

  useEffect(() => {
    if (peakCache.has(src)) {
      setPeaks(peakCache.get(src) ?? null);
      return;
    }
    const controller = new AbortController();
    void decodePeaks(src, controller.signal).then((result) => {
      if (!controller.signal.aborted && result) setPeaks(result);
    });
    return () => controller.abort();
  }, [src]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !peaks) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth || 240;
    const height = canvas.clientHeight || 28;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const styles = getComputedStyle(canvas);
    const activeColor = styles.getPropertyValue("--brand").trim() || "#2dd4a3";
    const idleColor = styles.getPropertyValue("--border-strong").trim() || "rgba(128,128,128,0.35)";

    const gap = 2;
    const barWidth = Math.max(2, (width - gap * (peaks.length - 1)) / peaks.length);
    const clampedProgress = Math.max(0, Math.min(1, progress));
    const cutoffX = width * clampedProgress;

    for (let i = 0; i < peaks.length; i += 1) {
      const x = i * (barWidth + gap);
      const barH = Math.max(3, peaks[i] * (height - 4));
      const y = (height - barH) / 2;
      ctx.fillStyle = x + barWidth * 0.5 <= cutoffX ? activeColor : idleColor;
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, barH, Math.min(2, barWidth / 2));
      ctx.fill();
    }
  }, [peaks, progress]);

  if (!peaks) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="audio-waveform-canvas"
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        if (rect.width <= 0) return;
        const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
        onSeekRatio(ratio);
      }}
    />
  );
}
