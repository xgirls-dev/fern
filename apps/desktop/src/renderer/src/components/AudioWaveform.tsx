import { useEffect, useRef, useState } from "react";
import { Slider } from "./ui/Slider";

const PEAK_COUNT = 56;
const MAX_CONCURRENT_DECODES = 2;
const peakCache = new Map<string, number[]>();
const failedPeakUrls = new Set<string>();

let sharedAudioContext: AudioContext | null = null;
let activeDecodes = 0;
const decodeWaiters: Array<() => void> = [];

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctx =
    window.AudioContext
    || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    try {
      sharedAudioContext = new Ctx();
    } catch {
      return null;
    }
  }
  return sharedAudioContext;
}

async function acquireDecodeSlot(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (activeDecodes < MAX_CONCURRENT_DECODES) {
    activeDecodes += 1;
    return true;
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      const idx = decodeWaiters.indexOf(wake);
      if (idx >= 0) decodeWaiters.splice(idx, 1);
      resolve(false);
    };
    const wake = () => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        resolve(false);
        return;
      }
      activeDecodes += 1;
      resolve(true);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    decodeWaiters.push(wake);
  });
}

function releaseDecodeSlot(): void {
  activeDecodes = Math.max(0, activeDecodes - 1);
  const next = decodeWaiters.shift();
  if (next) next();
}

async function decodePeaks(url: string, signal: AbortSignal): Promise<number[] | null> {
  if (peakCache.has(url)) return peakCache.get(url) ?? null;
  if (failedPeakUrls.has(url)) return null;
  const ctx = getSharedAudioContext();
  if (!ctx) return null;
  const acquired = await acquireDecodeSlot(signal);
  if (!acquired) return null;
  try {
    const response = await fetch(url, { signal });
    if (!response.ok) {
      if (response.status === 404 || response.status === 410) {
        failedPeakUrls.add(url);
      }
      return null;
    }
    const buffer = await response.arrayBuffer();
    if (signal.aborted) return null;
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
  } catch {
    return null;
  } finally {
    releaseDecodeSlot();
  }
}

export function AudioWaveform({
  src,
  progress,
  onSeekRatio,
  label,
  decorative = false,
  enabled = true,
}: {
  src: string;
  progress: number;
  onSeekRatio: (ratio: number) => void;
  label?: string;
  decorative?: boolean;
  enabled?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const colorsRef = useRef<{ active: string; idle: string }>({
    active: "#2dd4a3",
    idle: "rgba(128,128,128,0.35)",
  });
  const [visible, setVisible] = useState(() => peakCache.has(src));
  const [peaks, setPeaks] = useState<number[] | null>(() => peakCache.get(src) ?? null);
  const [paintTick, setPaintTick] = useState(0);

  useEffect(() => {
    if (visible || peakCache.has(src)) {
      setVisible(true);
      return;
    }
    const node = rootRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "120px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [src, visible]);

  useEffect(() => {
    if (peakCache.has(src)) {
      setPeaks(peakCache.get(src) ?? null);
      return;
    }
    if (!enabled || !visible || failedPeakUrls.has(src)) {
      setPeaks(null);
      return;
    }
    setPeaks(null);
    const controller = new AbortController();
    void decodePeaks(src, controller.signal).then((result) => {
      if (!controller.signal.aborted && result) setPeaks(result);
    });
    return () => controller.abort();
  }, [enabled, src, visible]);

  useEffect(() => {
    const refreshColors = () => {
      const target = canvasRef.current ?? document.documentElement;
      const styles = getComputedStyle(target);
      colorsRef.current = {
        active: styles.getPropertyValue("--brand").trim() || "#2dd4a3",
        idle: styles.getPropertyValue("--border-strong").trim() || "rgba(128,128,128,0.35)",
      };
      setPaintTick((tick) => tick + 1);
    };
    refreshColors();
    const themeObserver = new MutationObserver(refreshColors);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    let resizeObserver: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && canvasRef.current) {
      resizeObserver = new ResizeObserver(() => setPaintTick((tick) => tick + 1));
      resizeObserver.observe(canvasRef.current);
    }
    return () => {
      themeObserver.disconnect();
      resizeObserver?.disconnect();
    };
  }, [peaks]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !peaks) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth || 240;
    const height = canvas.clientHeight || 28;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const { active: activeColor, idle: idleColor } = colorsRef.current;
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
  }, [paintTick, peaks, progress]);

  const clampedProgress = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  const seekPercent = Math.round(clampedProgress * 100);

  if (!peaks) {
    if (decorative) return <div ref={rootRef} className="audio-waveform-sentinel" aria-hidden="true" />;
    return (
      <div ref={rootRef} className="audio-waveform-scrubber audio-waveform-scrubber--fallback">
        <Slider
          compact
          min={0}
          max={1000}
          step={1}
          value={Math.round(clampedProgress * 1000)}
          aria-label={label ? `Seek ${label}` : "Seek audio"}
          aria-valuetext={`${seekPercent}%`}
          onChange={(next) => onSeekRatio(next / 1000)}
        />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="audio-waveform-scrubber">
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
      {!decorative ? (
        <Slider
          compact
          className="audio-waveform-range"
          min={0}
          max={1000}
          step={1}
          value={Math.round(clampedProgress * 1000)}
          aria-label={label ? `Seek ${label}` : "Seek audio"}
          aria-valuetext={`${seekPercent}%`}
          onChange={(next) => onSeekRatio(next / 1000)}
        />
      ) : null}
    </div>
  );
}
