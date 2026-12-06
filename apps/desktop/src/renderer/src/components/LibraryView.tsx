import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowSquareOutIcon as OpenThread } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { DownloadSimpleIcon as Download } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { FilmSlateIcon as Clapperboard } from "@phosphor-icons/react/dist/csr/FilmSlate";
import { FolderOpenIcon as FolderOpen } from "@phosphor-icons/react/dist/csr/FolderOpen";
import { ImagesIcon as Images } from "@phosphor-icons/react/dist/csr/Images";
import { PauseIcon as Pause } from "@phosphor-icons/react/dist/csr/Pause";
import { PlayIcon as Play } from "@phosphor-icons/react/dist/csr/Play";
import { TrashIcon as Trash2 } from "@phosphor-icons/react/dist/csr/Trash";
import { WaveformIcon as AudioLines } from "@phosphor-icons/react/dist/csr/Waveform";
import { resolveAssetUrl, videoPosterUrl, type VideoClip } from "../lib/api";
import { notify } from "../lib/notifications";
import { trashName } from "../lib/trash";
import type { AudioOutput } from "../lib/ttsThreads";
import type { ImageRecord } from "../lib/types";
import type { ChatImageSource, ChatImageSourceRequest } from "../lib/chatImageSource";
import { PREVIOUS_VIDEO_THREAD } from "../lib/videoThreads";
import { AudioWaveform } from "./AudioWaveform";
import { ClipVideo } from "./ClipVideo";
import { GalleryImageActions, GalleryImageActionTrigger } from "./ImageActions";
import { Button, IconButton, InlineConfirmation, Input, PageHeader, SegmentedControl, Select } from "./ui/controls";
import { Dialog, DialogDescription, DialogTitle } from "./ui/Dialog";
import "./LibraryView.css";

export type LibraryFilter = "all" | "images" | "videos" | "audio";
export type LibraryAudioTake = AudioOutput & { threadId: string; threadTitle: string; unavailable: boolean };

type LibrarySort = "newest" | "oldest";

type LibraryItem =
  | { kind: "image"; key: string; timestamp: number; searchText: string; image: ImageRecord }
  | { kind: "video"; key: string; timestamp: number; searchText: string; clip: VideoClip }
  | { kind: "audio"; key: string; timestamp: number; searchText: string; take: LibraryAudioTake };

interface LibraryViewProps {
  filter: LibraryFilter;
  onFilterChange: (filter: LibraryFilter) => void;
  images: ImageRecord[];
  imageThreadIds: ReadonlySet<string>;
  chatImageSources: ReadonlyMap<string, ChatImageSource>;
  videos: VideoClip[];
  videoThreadIds: ReadonlySet<string>;
  audioTakes: LibraryAudioTake[];
  onOpenImage: (image: ImageRecord, images: ImageRecord[]) => void;
  onOpenImageThread: (image: ImageRecord) => void;
  onOpenChatImageSource: (request: ChatImageSourceRequest) => void;
  onOpenVideoClip: (threadId: string, clipId: string) => void;
  onOpenAudioTake: (threadId: string, name: string) => void;
  onRecheckAudio: () => Promise<boolean>;
  onRecheckImages: () => Promise<boolean | undefined>;
  onRemixImage: (image: ImageRecord) => void;
  onRemixImageInNewThread: (image: ImageRecord) => void;
  onDeleteImage: (image: ImageRecord, recordOnly?: boolean) => Promise<void>;
  onDeleteVideo: (id: string) => Promise<void>;
  onDeleteAudio: (threadId: string, name: string, recordOnly?: boolean) => Promise<void>;
  onCreateImage: () => void;
  onCreateVideo: () => void;
  onCreateAudio: () => void;
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function normalizeTimestamp(raw: number | undefined, fallbackName?: string): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // Convert seconds-based mtimes to milliseconds so images, videos, and audio sort on one timeline.
    return raw < 1e11 ? raw * 1000 : raw;
  }
  const match = fallbackName?.match(/(\d{13})/);
  return match ? Number(match[1]) : 0;
}

function LibraryImageTile({
  image,
  ordinal,
  selecting,
  selected,
  onToggleSelect,
  onOpen,
  onOpenThread,
  chatSource,
  onRecheck,
}: {
  image: ImageRecord;
  ordinal: number;
  selecting: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onOpen: () => void;
  onOpenThread?: () => void;
  chatSource?: boolean;
  onRecheck: () => Promise<boolean | undefined>;
}) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const [failedThumbnail, setFailedThumbnail] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [copied, setCopied] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const thumbnail = image.thumbnailUrl !== failedThumbnail ? image.thumbnailUrl : undefined;
  const original = resolveAssetUrl(image.url, `${image.mtime}-${retry}`);
  const source = thumbnail ? resolveAssetUrl(thumbnail) : original;
  const failed = !thumbnail && failedUrl === original;
  const subject = image.prompt?.trim().replace(/\s+/g, " ").slice(0, 140);
  const label = subject ? `${subject} · ${image.name}` : image.name;
  const copyTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copyTimer.current !== null) window.clearTimeout(copyTimer.current); }, []);

  return (
    <article className="library-card library-card--image thumb-wrap">
      <button
        type="button"
        className="library-card-media thumb"
        onClick={selecting ? onToggleSelect : image.unavailable ? () => {
          if (rechecking) return;
          setRechecking(true);
          void onRecheck().finally(() => setRechecking(false));
        } : onOpen}
        aria-label={!selecting && image.unavailable ? `Check again for ${label}` : `${selecting ? "Select" : "Review"} image ${ordinal}: ${label}`}
        aria-busy={rechecking || undefined}
        aria-pressed={selecting ? selected : undefined}
      >
        {selecting ? (
          <span className={`gallery-select-indicator${selected ? " is-selected" : ""}`} aria-hidden="true">
            {selected ? <Check size={14} /> : null}
          </span>
        ) : null}
        {image.unavailable ? (
          <span className="library-card-fallback library-card-fallback--image">
            <span>PNG file unavailable</span>
            {!selecting && <span>{rechecking ? "Checking…" : "Check again"}</span>}
          </span>
        ) : failed ? (
          <span className="library-card-fallback">Image unavailable</span>
        ) : (
          <img
            key={source}
            src={source}
            alt={image.prompt ?? image.name}
            width={image.width ?? 256}
            height={image.height ?? 256}
            loading="lazy"
            decoding="async"
            onError={() => {
              if (thumbnail) setFailedThumbnail(thumbnail);
              else setFailedUrl(original);
            }}
          />
        )}
      </button>
      <div className="library-card-footer">
        <div className="library-card-copy">
          <span className="library-card-title" title={image.prompt || image.name}>
            {image.prompt || image.name}
          </span>
          <span className="library-card-sub">
            Image
            {image.modelLabel ? ` · ${image.modelLabel}` : ""}
            {image.width && image.height ? ` · ${image.width} × ${image.height}` : ""}
          </span>
        </div>
        <div className="library-card-actions">
          {!selecting && onOpenThread ? <IconButton
            aria-label={`${chatSource ? "Open original chat" : "Open Image thread"} for ${label}`}
            title={chatSource ? "Open original chat" : "Open original thread"}
            onClick={onOpenThread}
          ><OpenThread size={14} aria-hidden="true" /></IconButton> : null}
          <IconButton
            className={`prompt-copy${copied ? " is-copied" : ""}`}
            onClick={async (event) => {
              event.stopPropagation();
              try {
                await window.studio.copyText(image.prompt ?? image.name);
                setCopied(true);
                if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
                copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
              } catch {
                notify("Could not copy the prompt. Select the text and copy it manually.", "error");
              }
            }}
            aria-label={copied ? "Prompt copied" : "Copy prompt to clipboard"}
          >
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          </IconButton>
          {!selecting ? <GalleryImageActionTrigger image={image} /> : null}
        </div>
      </div>
      {failed && !image.unavailable ? (
        <Button
          variant="secondary"
          className="ui-button--sm"
          onClick={() => {
            setFailedUrl(undefined);
            setFailedThumbnail(undefined);
            setRetry((v) => v + 1);
          }}
        >
          Retry image
        </Button>
      ) : null}
    </article>
  );
}

function LibraryVideoTile({
  clip,
  selecting,
  selected,
  onToggleSelect,
  onOpenThread,
  onDelete,
}: {
  clip: VideoClip;
  selecting: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onOpenThread?: () => void;
  onDelete: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);

  return (
    <article className="library-card library-card--video">
      <div className="library-card-media library-card-media--video">
        {selecting ? (
          <button
            type="button"
            className="library-card-select-overlay"
            aria-label={`Select video: ${clip.prompt || clip.name}`}
            aria-pressed={selected}
            onClick={onToggleSelect}
          >
            <span className={`gallery-select-indicator${selected ? " is-selected" : ""}`} aria-hidden="true">
              {selected ? <Check size={14} /> : null}
            </span>
          </button>
        ) : null}
        {clip.unavailable ? <span className="library-card-fallback">Video file unavailable</span> : <ClipVideo
          controls={!selecting}
          playsInline
          preload={clip.posterFromClip ? "none" : "metadata"}
          src={resolveAssetUrl(clip.url)}
          poster={videoPosterUrl(clip)}
          aria-label={clip.prompt || clip.name}
        />}
        <span className="library-card-badge" aria-hidden="true">
          <Clapperboard size={12} /> {clip.duration.toFixed(1)}s
        </span>
      </div>
      <div className="library-card-footer">
        <div className="library-card-copy">
          <span className="library-card-title" title={clip.prompt || clip.name}>
            {clip.prompt || clip.name}
          </span>
          <span className="library-card-sub">
            {clip.width} × {clip.height} · Video
          </span>
        </div>
        {!selecting && !confirming ? (
          <div className="library-card-actions">
            {onOpenThread ? <IconButton
              aria-label={`Open video thread for ${clip.prompt || clip.name}`}
              title="Open original thread"
              onClick={onOpenThread}
            ><OpenThread size={14} aria-hidden="true" /></IconButton> : null}
            {!clip.unavailable ? <IconButton
              aria-label={`Save video ${clip.prompt || clip.name}`}
              title="Save video"
              loading={saving}
              onClick={() => {
                if (saving) return;
                setSaving(true);
                void window.studio
                  .saveOutputVideo(clip.name)
                  .then((p) => { if (p) notify("Saved video."); })
                  .catch((err) => notify(String(err), "error"))
                  .finally(() => setSaving(false));
              }}
            >
              <Download size={14} aria-hidden="true" />
            </IconButton> : null}
            <IconButton
              aria-label={`Delete video ${clip.prompt || clip.name}`}
              title="Delete video"
              onClick={() => setConfirming(true)}
            >
              <Trash2 size={14} aria-hidden="true" />
            </IconButton>
          </div>
        ) : null}
      </div>
      {confirming ? (
        <InlineConfirmation
          confirmLabel="Delete video"
          disabled={busy}
          onCancel={() => setConfirming(false)}
          onConfirm={async () => {
            setBusy(true);
            try {
              await onDelete();
              setConfirming(false);
              notify("Video deleted.");
            } catch (err) {
              notify(err instanceof Error ? err.message : "Could not delete video.", "error");
            } finally {
              setBusy(false);
            }
          }}
        >
          Permanently delete this video?
        </InlineConfirmation>
      ) : null}
    </article>
  );
}

function LibraryAudioTile({
  take,
  active,
  selecting,
  selected,
  onToggleSelect,
  onActivate,
  onDeactivate,
  onOpenThread,
  onRecheck,
  onDelete,
}: {
  take: LibraryAudioTake;
  active: boolean;
  selecting: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onActivate: () => void;
  onDeactivate: () => void;
  onOpenThread: () => void;
  onRecheck: () => Promise<boolean>;
  onDelete: (recordOnly: boolean) => Promise<void>;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const recheckTrigger = useRef<HTMLButtonElement | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(take.duration ?? 0);
  const [confirming, setConfirming] = useState<"file" | "record" | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const src = resolveAssetUrl(take.url);
  const label = take.title || take.prompt || take.name;

  useEffect(() => {
    if (take.unavailable && active) onDeactivate();
    const el = audioRef.current;
    if (!active && el && !el.paused) el.pause();
  }, [active, onDeactivate, take.unavailable]);

  useLayoutEffect(() => {
    if (rechecking || !recheckTrigger.current) return;
    const previous = recheckTrigger.current;
    recheckTrigger.current = null;
    if (document.activeElement !== document.body && document.activeElement !== previous) return;
    (take.unavailable ? previous : playButton.current)?.focus({ preventScroll: true });
  }, [rechecking, take.unavailable]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      onActivate();
      void el.play().catch(() => {
        onDeactivate();
        notify("Could not play this audio file.", "error");
      });
    } else {
      el.pause();
      onDeactivate();
    }
  };

  const seekRatio = (ratio: number) => {
    const el = audioRef.current;
    const total = Number.isFinite(el?.duration) && (el?.duration ?? 0) > 0 ? el!.duration : duration;
    if (!el || total <= 0) return;
    el.currentTime = Math.max(0, Math.min(total, ratio * total));
    setCurrentTime(el.currentTime);
  };

  return (
    <article className="library-card library-card--audio">
      <div className="library-card-media library-card-media--audio">
        {selecting ? (
          <button
            type="button"
            className="library-card-select-overlay"
            aria-label={`Select audio: ${label}`}
            aria-pressed={selected}
            onClick={onToggleSelect}
          >
            <span className={`gallery-select-indicator${selected ? " is-selected" : ""}`} aria-hidden="true">
              {selected ? <Check size={14} /> : null}
            </span>
          </button>
        ) : null}
        {take.unavailable ? <div className="library-audio-stage">
          <span className="library-card-sub" role="status">WAV file unavailable</span>
          {!selecting ? <Button variant="secondary" className="ui-button--sm" loading={rechecking} onClick={(event) => {
            if (rechecking) return;
            recheckTrigger.current = event.currentTarget;
            setRechecking(true);
            void onRecheck()
              .then((checked) => { if (!checked) notify("Could not check the output folder. Try again.", "error"); })
              .finally(() => setRechecking(false));
          }}>Check again</Button> : null}
        </div> : <>
        <audio
          ref={audioRef}
          preload="none"
          src={src}
          aria-label={label}
          onLoadedMetadata={(event) => {
            setCurrentTime(event.currentTarget.currentTime);
            if (Number.isFinite(event.currentTarget.duration) && event.currentTarget.duration > 0) {
              setDuration(event.currentTarget.duration);
            }
          }}
          onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
          onEnded={() => {
            setCurrentTime(0);
            onDeactivate();
          }}
          onPause={() => {
            if (active) onDeactivate();
          }}
          onError={() => {
            if (active) onDeactivate();
          }}
        />
        <div className="library-audio-stage">
          <IconButton
            ref={playButton}
            variant="primary"
            shape="circle"
            className="library-audio-play"
            aria-label={active ? `Pause ${label}` : `Play ${label}`}
            onClick={togglePlay}
          >
            {active ? <Pause size={14} weight="fill" aria-hidden="true" /> : <Play size={14} weight="fill" aria-hidden="true" />}
          </IconButton>
          <div className="library-audio-wave">
            <AudioWaveform src={src} label={label} progress={duration > 0 ? currentTime / duration : 0} onSeekRatio={seekRatio} />
          </div>
          <span className="library-audio-time">
            {formatClock(currentTime)} / {formatClock(duration)}
          </span>
        </div>
        </>}
        <span className="library-card-badge" aria-hidden="true">
          <AudioLines size={12} /> {duration ? `${duration.toFixed(1)}s` : "WAV"}
        </span>
      </div>
      <div className="library-card-footer">
        <div className="library-card-copy">
          <span className="library-card-title" title={label}>{label}</span>
          <span className="library-card-sub">
            Audio{take.speaker ? ` · ${take.speaker}` : ""}{take.threadTitle ? ` · ${take.threadTitle}` : ""}
          </span>
        </div>
        {!selecting && !confirming ? (
          <div className="library-card-actions">
            <IconButton aria-label={`Open Speech thread for ${label}`} title="Open original thread" onClick={onOpenThread}>
              <OpenThread size={14} aria-hidden="true" />
            </IconButton>
            {!take.unavailable ? <IconButton
              aria-label={`Save audio ${label}`}
              title="Save audio"
              loading={saving}
              onClick={() => {
                if (saving) return;
                setSaving(true);
                void window.studio
                  .saveOutputAudio(take.name)
                  .then((p) => { if (p) notify("Saved audio."); })
                  .catch((err) => notify(String(err), "error"))
                  .finally(() => setSaving(false));
              }}
            >
              <Download size={14} aria-hidden="true" />
            </IconButton> : null}
            <IconButton
              aria-label={`${take.unavailable ? "Remove audio entry" : "Delete audio"} ${label}`}
              title={take.unavailable ? "Remove audio entry" : "Delete audio"}
              onClick={() => setConfirming(take.unavailable ? "record" : "file")}
            >
              <Trash2 size={14} aria-hidden="true" />
            </IconButton>
          </div>
        ) : null}
      </div>
      {confirming ? (
        <InlineConfirmation
          confirmLabel={confirming === "record" ? "Remove take" : "Delete audio"}
          disabled={busy}
          onCancel={() => setConfirming(null)}
          onConfirm={async () => {
            setBusy(true);
            try {
              await onDelete(confirming === "record");
              notify(confirming === "record" ? "Take removed." : "Audio file deleted.");
              setConfirming(null);
            } catch (err) {
              notify(err instanceof Error ? err.message : "Could not delete audio.", "error");
            } finally {
              setBusy(false);
            }
          }}
        >
          {confirming === "record" ? "Remove this take’s record from Library and Speech?" : `Move this audio file to ${trashName}?`}
        </InlineConfirmation>
      ) : null}
    </article>
  );
}

let savedLibraryQuery = "";
let savedLibrarySort: LibrarySort = "newest";
let savedLibraryScrollTop = 0;

export function LibraryView({
  filter,
  onFilterChange,
  images,
  imageThreadIds,
  chatImageSources,
  videos,
  videoThreadIds,
  audioTakes,
  onOpenImage,
  onOpenImageThread,
  onOpenChatImageSource,
  onOpenVideoClip,
  onOpenAudioTake,
  onRecheckAudio,
  onRecheckImages,
  onRemixImage,
  onRemixImageInNewThread,
  onDeleteImage,
  onDeleteVideo,
  onDeleteAudio,
  onCreateImage,
  onCreateVideo,
  onCreateAudio,
}: LibraryViewProps) {
  const [query, setQuery] = useState(() => savedLibraryQuery);
  const [sort, setSort] = useState<LibrarySort>(() => savedLibrarySort);
  const [limit, setLimit] = useState(48);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [recordOnlyItems, setRecordOnlyItems] = useState<Set<string> | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [playingAudioKey, setPlayingAudioKey] = useState<string | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const libraryFocus = useRef<HTMLElement>(null);
  const selectTrigger = useRef<HTMLButtonElement>(null);
  const emptyActionRef = useRef<HTMLButtonElement>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const completedBulkDelete = useRef(false);

  useEffect(() => {
    savedLibraryQuery = query;
  }, [query]);

  useEffect(() => {
    savedLibrarySort = sort;
  }, [sort]);

  useLayoutEffect(() => {
    if (scrollRef.current && savedLibraryScrollTop > 0) {
      scrollRef.current.scrollTop = savedLibraryScrollTop;
    }
  }, []);

  useLayoutEffect(() => {
    if (selecting || !completedBulkDelete.current) return;
    completedBulkDelete.current = false;
    const target = selectTrigger.current && !selectTrigger.current.disabled
      ? selectTrigger.current
      : emptyActionRef.current ?? libraryFocus.current;
    target?.focus({ preventScroll: true });
  }, [selecting]);

  const allItems = useMemo<LibraryItem[]>(() => {
    const list: LibraryItem[] = [];
    for (const image of images) {
      list.push({
        kind: "image",
        key: `image:${image.name}`,
        timestamp: normalizeTimestamp(image.mtime),
        searchText: `${image.name} ${image.prompt ?? ""} image`.toLowerCase(),
        image,
      });
    }
    for (const clip of videos) {
      list.push({
        kind: "video",
        key: `video:${clip.id}`,
        timestamp: normalizeTimestamp(clip.createdAt ?? clip.mtime, clip.name),
        searchText: `${clip.name} ${clip.prompt ?? ""} video`.toLowerCase(),
        clip,
      });
    }
    for (const take of audioTakes) {
      list.push({
        kind: "audio",
        key: `audio:${take.threadId}:${take.name}`,
        timestamp: normalizeTimestamp(take.createdAt),
        searchText: `${take.name} ${take.title ?? ""} ${take.prompt ?? ""} ${take.speaker ?? ""} ${take.threadTitle ?? ""} audio speech`.toLowerCase(),
        take,
      });
    }
    return list;
  }, [audioTakes, images, videos]);

  const tabItems = useMemo(() => {
    if (filter === "all") return allItems;
    const target = filter === "images" ? "image" : filter === "videos" ? "video" : "audio";
    return allItems.filter((item) => item.kind === target);
  }, [allItems, filter]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    const matched = term ? tabItems.filter((item) => item.searchText.includes(term)) : tabItems;
    return [...matched].sort((a, b) =>
      sort === "newest" ? b.timestamp - a.timestamp : a.timestamp - b.timestamp,
    );
  }, [query, sort, tabItems]);

  const visibleImages = useMemo(
    () => filtered.filter((item): item is Extract<LibraryItem, { kind: "image" }> => item.kind === "image").map((item) => item.image),
    [filtered],
  );

  const resetScroll = () => {
    savedLibraryScrollTop = 0;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  const toggleSelection = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const allFilteredSelected = filtered.length > 0 && filtered.every((item) => selected.has(item.key));

  const unitLabel =
    filter === "images"
      ? tabItems.length === 1 ? "image" : "images"
      : filter === "videos"
        ? tabItems.length === 1 ? "video" : "videos"
        : filter === "audio"
          ? tabItems.length === 1 ? "audio clip" : "audio clips"
          : tabItems.length === 1 ? "item" : "items";

  const emptyConfig =
    filter === "videos"
      ? { Icon: Clapperboard, title: "No videos yet", copy: "Videos you create will appear here.", cta: "Create a video", onCta: onCreateVideo }
      : filter === "audio"
        ? { Icon: AudioLines, title: "No audio clips yet", copy: "Speech and audio clips you create will appear here.", cta: "Create speech", onCta: onCreateAudio }
        : filter === "images"
          ? { Icon: Images, title: "No images yet", copy: "Images you create will appear here.", cta: "Create an image", onCta: onCreateImage }
          : { Icon: Images, title: "Your library is empty", copy: "Images, videos, and audio you create will appear here.", cta: "Create an image", onCta: onCreateImage };

  return (
    <section
      id="library-view"
      className="library-view"
      aria-labelledby="library-view-heading"
    >
      <PageHeader
        className="library-view-header"
        id="library-view-heading"
        title="Library"
        actions={
          <div className="workspace-header-actions">
            <SegmentedControl
              label="Library media filter"
              value={filter}
              onChange={(next) => {
                onFilterChange(next);
                setLimit(48);
                resetScroll();
              }}
              options={[
                { value: "all", label: `All ${allItems.length}` },
                { value: "images", label: `Images ${images.length}` },
                { value: "videos", label: `Videos ${videos.length}` },
                { value: "audio", label: `Audio ${audioTakes.length}` },
              ]}
            />
            <Button
              variant="ghost"
              onClick={() =>
                void window.studio
                  .openOutputsFolder()
                  .then((error) => {
                    if (error) throw new Error(error);
                    notify("Opened output folder.");
                  })
                  .catch((error) => notify(String(error), "error"))
              }
            >
              <FolderOpen size={14} aria-hidden="true" /> Open folder
            </Button>
          </div>
        }
      />

      <section
        className="library-section"
        id="recent-renders"
        aria-label="Library media"
        ref={libraryFocus}
        tabIndex={-1}
      >
        <div className="library-toolbar">
          <div className="library-toolbar-controls">
            {selecting ? (
              <>
                <span className="gallery-selection-count" role="status">{selected.size} selected</span>
                <Button
                  disabled={!filtered.length}
                  onClick={() =>
                    setSelected((previous) => {
                      const next = new Set(previous);
                      for (const item of filtered) {
                        if (allFilteredSelected) next.delete(item.key);
                        else next.add(item.key);
                      }
                      return next;
                    })
                  }
                >
                  {allFilteredSelected ? "Deselect results" : "Select all results"}
                </Button>
                <Button
                  ref={deleteTrigger}
                  variant="danger"
                  disabled={!selected.size || deleting}
                  onClick={() => {
                    setDeleteError("");
                    setRecordOnlyItems(new Set(allItems.flatMap((item) => (
                      selected.has(item.key) && (item.kind === "image" && item.image.unavailable ||
                        item.kind === "audio" && item.take.unavailable) ? [item.key] : []
                    ))));
                  }}
                >
                  Delete selected
                </Button>
                <Button onClick={() => { setSelecting(false); setSelected(new Set()); }}>
                  Done
                </Button>
              </>
            ) : (
              <Button
                ref={selectTrigger}
                disabled={!tabItems.length}
                onClick={() => {
                  completedBulkDelete.current = false;
                  setSelecting(true);
                }}
              >
                Select
              </Button>
            )}
            <Input
              ref={searchRef}
              className="library-search"
              type="search"
              aria-label="Filter library"
              placeholder={filter === "all" ? "Search library…" : `Search ${filter}…`}
              value={query}
              onChange={(event) => {
                resetScroll();
                setQuery(event.target.value);
                setLimit(48);
              }}
            />
            <Select<LibrarySort>
              aria-label="Sort library"
              value={sort}
              options={[
                { value: "newest", label: "Newest" },
                { value: "oldest", label: "Oldest" },
              ]}
              onChange={(nextSort) => {
                if (sort === nextSort) return;
                resetScroll();
                setSort(nextSort);
              }}
            />
          </div>
          <span className="library-toolbar-count" role="status">
            {query.trim()
              ? `${filtered.length} of ${tabItems.length} ${unitLabel}`
              : `${tabItems.length} ${unitLabel}`}
          </span>
        </div>

        <div
          className="library-body"
          ref={scrollRef}
          onScroll={(event) => {
            savedLibraryScrollTop = event.currentTarget.scrollTop;
          }}
        >
          {!filtered.length ? (
            <div className="gallery-no-results ui-empty-state">
              <emptyConfig.Icon size={20} aria-hidden="true" />
              <strong>{tabItems.length ? "No matching items" : emptyConfig.title}</strong>
              <p>{tabItems.length ? "Try a different search term or clear your filter." : emptyConfig.copy}</p>
              {tabItems.length && query ? (
                <Button
                  onClick={() => {
                    resetScroll();
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  Clear search
                </Button>
              ) : !tabItems.length ? (
                <Button ref={emptyActionRef} variant="primary" onClick={emptyConfig.onCta}>
                  {emptyConfig.cta}
                </Button>
              ) : null}
            </div>
          ) : (
            <GalleryImageActions
              onRemix={onRemixImage}
              onRemixInNewThread={onRemixImageInNewThread}
              onDelete={onDeleteImage}
            >
              <div className="library-grid">
                {filtered.slice(0, limit).map((item, index) => {
                  if (item.kind === "image") {
                    const source = chatImageSources.get(item.image.name);
                    const openThread = source ? () => onOpenChatImageSource({ source, record: item.image })
                      : item.image.threadId && imageThreadIds.has(item.image.threadId) ? () => onOpenImageThread(item.image) : undefined;
                    return (
                      <LibraryImageTile
                        key={item.key}
                        image={item.image}
                        ordinal={index + 1}
                        selecting={selecting}
                        selected={selected.has(item.key)}
                        onToggleSelect={() => toggleSelection(item.key)}
                        onOpen={() => onOpenImage(item.image, visibleImages)}
                        onRecheck={onRecheckImages}
                        chatSource={Boolean(source)}
                        onOpenThread={openThread}
                      />
                    );
                  }
                  if (item.kind === "video") {
                    const threadId = item.clip.threadId ?? PREVIOUS_VIDEO_THREAD;
                    return (
                      <LibraryVideoTile
                        key={item.key}
                        clip={item.clip}
                        selecting={selecting}
                        selected={selected.has(item.key)}
                        onToggleSelect={() => toggleSelection(item.key)}
                        onOpenThread={videoThreadIds.has(threadId) ? () => onOpenVideoClip(threadId, item.clip.id) : undefined}
                        onDelete={() => onDeleteVideo(item.clip.id)}
                      />
                    );
                  }
                  return (
                    <LibraryAudioTile
                      key={item.key}
                      take={item.take}
                      active={playingAudioKey === item.key}
                      selecting={selecting}
                      selected={selected.has(item.key)}
                      onToggleSelect={() => toggleSelection(item.key)}
                      onActivate={() => setPlayingAudioKey(item.key)}
                      onDeactivate={() => setPlayingAudioKey((cur) => (cur === item.key ? null : cur))}
                      onOpenThread={() => onOpenAudioTake(item.take.threadId, item.take.name)}
                      onRecheck={onRecheckAudio}
                      onDelete={(recordOnly) => onDeleteAudio(item.take.threadId, item.take.name, recordOnly)}
                    />
                  );
                })}
              </div>
            </GalleryImageActions>
          )}
          {filtered.length > limit ? (
            <Button
              variant="secondary"
              className="gallery-load-more"
              onClick={() => setLimit((value) => value + 48)}
            >
              Show more ({filtered.length - limit} remaining)
            </Button>
          ) : null}
        </div>
      </section>

      {recordOnlyItems ? (
        <Dialog
          alert
          initialFocus={cancelDelete}
          finalFocus={() => (completedBulkDelete.current ? false : deleteTrigger.current)}
          onClose={() => { if (!deleting) setRecordOnlyItems(null); }}
        >
          <DialogTitle>
            Delete {selected.size} {selected.size === 1 ? "item" : "items"}?
          </DialogTitle>
          <DialogDescription>
            {recordOnlyItems.size
              ? `Missing selections remove their saved entries. Other selected images and audio move to ${trashName}.`
              : `Selected files will be removed from Library and their threads. Images and audio move to ${trashName}.`}
          </DialogDescription>
          {deleteError ? <p role="alert">{deleteError}</p> : null}
          <div className="ui-dialog-actions">
            <Button ref={cancelDelete} disabled={deleting} onClick={() => setRecordOnlyItems(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={deleting || !selected.size}
              onClick={() =>
                void (async () => {
                  setDeleting(true);
                  setDeleteError("");
                  let deletedCount = 0;
                  try {
                    const targets = allItems.filter((item) => selected.has(item.key));
                    if (!targets.length) throw new Error("The selected items are no longer in the library.");
                    for (const target of targets) {
                      if (target.kind === "image") await onDeleteImage(target.image, recordOnlyItems.has(target.key) || target.image.unavailable);
                      else if (target.kind === "video") await onDeleteVideo(target.clip.id);
                      else await onDeleteAudio(target.take.threadId, target.take.name, recordOnlyItems.has(target.key) || target.take.unavailable);
                      deletedCount += 1;
                      setSelected((previous) => {
                        const next = new Set(previous);
                        next.delete(target.key);
                        return next;
                      });
                    }
                    completedBulkDelete.current = true;
                    setRecordOnlyItems(null);
                    setSelecting(false);
                    notify(`Removed ${deletedCount} ${deletedCount === 1 ? "item" : "items"}.`);
                  } catch (error) {
                    setDeleteError(
                      `${deletedCount ? `${deletedCount} removed. ` : ""}${error instanceof Error ? error.message : "Could not delete the remaining items. Try again."}`,
                    );
                  } finally {
                    setDeleting(false);
                  }
                })()
              }
            >
              {deleting ? "Deleting…" : "Delete items"}
            </Button>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}
