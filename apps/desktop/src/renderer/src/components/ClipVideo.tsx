import { useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";

type ClipVideoProps = ComponentPropsWithoutRef<"video"> & { src: string; poster: string };

export function ClipVideo({ src, poster, onLoadedMetadata, onLoadedData, onError, ...props }: ClipVideoProps) {
  const [decodedSource, setDecodedSource] = useState<string>();

  return (
    <video {...props} src={src} poster={decodedSource === src ? undefined : poster}
      onLoadedMetadata={(event) => {
        const video = event.currentTarget;
        // Metadata preloading can stop before decoding a frame. Seek within the first frame to request it.
        if (video.paused && video.currentTime === 0 && video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
          && Number.isFinite(video.duration) && video.duration > 0) {
          video.currentTime = Math.min(0.001, video.duration / 2);
        }
        onLoadedMetadata?.(event);
      }}
      onLoadedData={(event) => {
        setDecodedSource(src);
        onLoadedData?.(event);
      }}
      onError={(event) => {
        setDecodedSource(undefined);
        onError?.(event);
      }}
    />
  );
}

export function ClipThumbnail({ src, poster }: Pick<ClipVideoProps, "src" | "poster">) {
  const preview = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const node = preview.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: "80px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <span ref={preview} className="video-history-thumbnail" aria-hidden="true">
      {visible
        ? <ClipVideo src={src} poster={poster} preload="metadata" muted playsInline tabIndex={-1} />
        : <img src={poster} alt="" loading="lazy" />}
    </span>
  );
}
