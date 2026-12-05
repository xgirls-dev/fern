import { trashName } from "../lib/trash";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { resolveAssetUrl } from "../lib/api";
import type { ImageRecord } from "../lib/types";
import { notify } from "../lib/notifications";
import { GalleryImageActions, GalleryImageActionTrigger, ImageActions } from "./ImageActions";
import { BeforeAfterSlider } from "./BeforeAfterSlider";
import { Button, IconButton, Input, Select, SegmentedControl } from "./ui/controls";
import { Dialog, DialogDescription, DialogTitle } from "./ui/Dialog";
interface Props {
  mode: "create" | "library";
  stateKey?: string;
  preview: ImageRecord | null;
  images: ImageRecord[];
  running: boolean;
  onSelectPreview: (image: ImageRecord) => void;
  onRemix: (image: ImageRecord) => void;
  onRemixInNewThread: (image: ImageRecord) => void;
  onOpenLightbox: () => void;
  onDelete: (image: ImageRecord, recordOnly?: boolean) => Promise<void>;
  onRecheckImages: () => Promise<boolean | undefined>;
  onToggleRenderInfo?: () => void;
  onAnimate?: (image: ImageRecord) => void;
  onOpenImage?: (image: ImageRecord, images: ImageRecord[]) => void;
  onSetupModel?: () => void;
  onCreateImage?: () => void;
  referenceImage?: string;
  revealImage?: string;
  onImageRevealed?: () => void;
}
interface View {
  query: string;
  sort: "newest" | "oldest";
  gallery: boolean;
  scroll: number;
  limit: number;
}
const views = new Map<string, View>();
export function OutputWorkspace({
  mode,
  stateKey = mode,
  preview,
  images,
  running,
  onSelectPreview,
  onRemix,
  onRemixInNewThread,
  onOpenLightbox,
  onDelete,
  onRecheckImages,
  onToggleRenderInfo,
  onAnimate,
  onOpenImage,
  onSetupModel,
  onCreateImage,
  referenceImage,
  revealImage,
  onImageRevealed,
}: Props) {
  const [view, setView] = useState<View>(
    () =>
      views.get(stateKey) ?? {
        query: "",
        sort: "newest",
        gallery: mode === "library",
        scroll: 0,
        limit: 48,
      },
  );
  useEffect(() => {
    const show = () => setView((view) => ({ ...view, gallery: false }));
    window.addEventListener("fern-show-preview", show);
    return () => window.removeEventListener("fern-show-preview", show);
  }, []);
  const scroll = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(view.scroll);
  const resetScroll = useRef(false);
  const search = useRef<HTMLInputElement>(null);
  const [retry, setRetry] = useState(0);
  const [failed, setFailed] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const revealButton = useRef<HTMLButtonElement>(null);
  const focusAfterRecheck = useRef(false);
  const galleryFocus = useRef<HTMLElement>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const selectTrigger = useRef<HTMLButtonElement>(null);
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const completedBulkDelete = useRef(false);
  useLayoutEffect(() => {
    if (selecting || !completedBulkDelete.current) return;
    (selectTrigger.current ?? createTrigger.current ?? galleryFocus.current)?.focus({ preventScroll: true });
  }, [selecting]);
  const url = preview
    ? resolveAssetUrl(preview.url, `${preview.mtime}-${retry}`)
    : null;
  useEffect(() => {
    setFailed(false);
    setComparing(false);
  }, [url, preview?.unavailable]);
  useEffect(() => {
    views.set(stateKey, { ...view, scroll: scrollTop.current });
  }, [stateKey, view]);
  useLayoutEffect(() => {
    if (!scroll.current || (!scrollTop.current && !resetScroll.current)) return;
    scroll.current.scrollTop = scrollTop.current;
    resetScroll.current = false;
  }, [stateKey, view.gallery, view.query, view.sort]);
  const resetGalleryScroll = () => {
    scrollTop.current = 0;
    resetScroll.current = true;
  };
  const gallery = mode === "library" || view.gallery;
  useLayoutEffect(() => {
    if (!revealImage || revealImage !== preview?.name) return;
    if (view.gallery) {
      setView((current) => ({ ...current, gallery: false }));
    } else if (comparing) {
      setComparing(false);
    } else if (revealButton.current) {
      revealButton.current.focus({ preventScroll: true });
      onImageRevealed?.();
    }
  }, [comparing, onImageRevealed, preview?.name, revealImage, view.gallery]);
  useLayoutEffect(() => {
    if (preview?.unavailable || !focusAfterRecheck.current) return;
    focusAfterRecheck.current = false;
    if (document.activeElement === document.body) revealButton.current?.focus({ preventScroll: true });
  }, [preview?.unavailable]);
  const sorted = useMemo(() => gallery ? [...images].sort((a, b) =>
    view.sort === "newest" ? b.mtime - a.mtime : a.mtime - b.mtime,
  ) : [], [gallery, images, view.sort]);
  const filtered = useMemo(() => {
    const query = view.query.trim().toLowerCase();
    return query ? sorted.filter((image) => `${image.name} ${image.prompt ?? ""}`.toLowerCase().includes(query)) : sorted;
  }, [sorted, view.query]);
  return (
    <section
      className={`output-workspace${gallery ? " output-workspace--gallery" : ""}${mode === "create" && gallery ? " output-workspace--recent" : ""}`}
      aria-label="Output workspace"
    >
      {mode === "create" && images.length ? (
        <div className="output-top-row">
          <SegmentedControl
            className="output-view-toolbar"
            label="Image workspace view"
            value={view.gallery ? "gallery" : "preview"}
            options={[{ value: "preview", label: "Preview" }, { value: "gallery", label: `Thread images ${images.length}` }]}
            onChange={(value) => {
              const nextGallery = value === "gallery";
              if (nextGallery) {
                window.dispatchEvent(new Event("fern-collapse-activity"));
              }
              setView((current) => ({ ...current, gallery: nextGallery }));
            }}
          />
          {view.gallery ? (
            <div className="output-top-row-tools">
              <Input
                ref={search}
                className="gallery-search"
                type="search"
                aria-label="Filter images"
                placeholder="Search images…"
                value={view.query}
                onChange={(event) => {
                  resetGalleryScroll();
                  setView((v) => ({
                    ...v,
                    query: event.target.value,
                    limit: 48,
                  }));
                }}
              />
              <Select<View["sort"]>
                aria-label="Sort images"
                value={view.sort}
                options={[{ value: "newest", label: "Newest" }, { value: "oldest", label: "Oldest" }]}
                onChange={(sort) => {
                  if (view.sort === sort) return;
                  resetGalleryScroll();
                  setView((v) => ({ ...v, sort }));
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      {!gallery ? (
        <div className="output-preview-area">
          <div className="stage">
            {preview?.unavailable ? (
              <div className="empty-state">
                <strong>PNG file unavailable</strong>
                <span>Return {preview.name} to the output folder to preview it here.</span>
                <Button
                  ref={revealButton}
                  variant="secondary"
                  aria-busy={rechecking || undefined}
                  onClick={() => {
                    if (rechecking) return;
                    focusAfterRecheck.current = document.activeElement === revealButton.current;
                    setRechecking(true);
                    void onRecheckImages().finally(() => setRechecking(false));
                  }}
                >
                  {rechecking ? "Checking…" : "Check again"}
                </Button>
              </div>
            ) : running && (!url || failed) ? (
              <div className="stage-render-placeholder" aria-hidden="true">Generating image…</div>
            ) : url && !failed ? (
              comparing && referenceImage ? (
                <BeforeAfterSlider
                  beforeSrc={referenceImage}
                  afterSrc={url}
                  alt={preview?.prompt ?? preview?.name ?? "Generated output"}
                />
              ) : (
                <button
                  ref={revealButton}
                  className="stage-image-button"
                  type="button"
                  onClick={onOpenLightbox}
                  aria-label={`Open preview of ${preview?.prompt?.trim().slice(0, 140) || preview?.name}`}
                >
                  <img
                    className="stage-image"
                    src={url}
                    alt={preview?.prompt ?? preview?.name}
                    width={preview?.width ?? 1024}
                    height={preview?.height ?? 1024}
                    onError={() => setFailed(true)}
                  />
                </button>
              )
            ) : url ? (
              <div className="empty-state">
                <strong>Preview unavailable</strong>
                <span>Retry, or open the output folder from Image actions.</span>
                <Button
                  ref={revealButton}
                  variant="secondary"
                  onClick={() => {
                    setFailed(false);
                    setRetry((v) => v + 1);
                  }}
                >
                  Retry preview
                </Button>
              </div>
            ) : !running ? (
              <div className="empty-state creation-welcome">
                <h3>
                  {onSetupModel ? "Set up image creation" : "What will you create?"}
                </h3>
                {onSetupModel ? (
                  <>
                    <p>Choose a model to run on this device. Your prompt stays here.</p>
                    <Button variant="primary" onClick={onSetupModel}>Set up an image model</Button>
                  </>
                ) : <p>Describe your image in the prompt below.</p>}
              </div>
            ) : null}
          </div>
          {preview ? (
            <>
              <div className="output-bar">
                <span className="output-name">
                  {running && <span className="output-prior-label">Last completed · </span>}
                  {preview.width} × {preview.height}
                </span>
                <div className="output-bar-actions">
                  {referenceImage && !preview.unavailable ? (
                    <Button
                      variant={comparing ? "primary" : "ghost"}
                      aria-pressed={comparing}
                      onClick={() => setComparing((v) => !v)}
                    >
                      {comparing ? "Exit compare" : "Compare"}
                    </Button>
                  ) : null}
                  <ImageActions
                    image={preview}
                    onRemix={(image) => {
                      setView((current) => ({ ...current, gallery: false }));
                      onRemix(image);
                    }}
                    onRemixInNewThread={onRemixInNewThread}
                    onToggleRenderInfo={onToggleRenderInfo}
                    onAnimate={onAnimate}
                    onDelete={onDelete}
                  />
                </div>
              </div>
            </>
          ) : null}
        </div>
      ) : (
        <section
          className="gallery-panel is-expanded"
          id="recent-renders"
          aria-label="Image gallery"
          ref={galleryFocus}
          tabIndex={-1}
        >
          {mode === "library" && images.length ? <div className="gallery-panel-header">
            <span className="gallery-panel-count" role="status">
              {view.query
                ? `${filtered.length} of ${images.length} images`
                : `${images.length} images`}
            </span>
            <div className="gallery-panel-tools">
              {mode === "library" ? selecting ? <>
                <span className="gallery-selection-count" role="status">{selected.size} selected</span>
                <Button onClick={() => setSelected((previous) => { const next = new Set(previous); const allSelected = filtered.every((image) => next.has(image.name)); for (const image of filtered) { if (allSelected) next.delete(image.name); else next.add(image.name); } return next; })} disabled={!filtered.length}>{filtered.length && filtered.every((image) => selected.has(image.name)) ? "Deselect results" : "Select all results"}</Button>
                <Button ref={deleteTrigger} variant="danger" disabled={!selected.size || deleting} onClick={() => { setDeleteError(""); setConfirmDelete(true); }}>Delete selected</Button>
                <Button onClick={() => { setSelecting(false); setSelected(new Set()); }}>Done</Button>
              </> : <Button ref={selectTrigger} onClick={() => {
                completedBulkDelete.current = false;
                setSelecting(true);
              }} disabled={!images.length}>Select</Button> : null}
              <Input
                ref={search}
                className="gallery-search"
                type="search"
                aria-label="Filter images"
                placeholder="Search images…"
                value={view.query}
                onChange={(event) => {
                  resetGalleryScroll();
                  setView((v) => ({
                    ...v,
                    query: event.target.value,
                    limit: 48,
                  }));
                }}
              />
              <Select<View["sort"]>
                aria-label="Sort images"
                value={view.sort}
                options={[{ value: "newest", label: "Newest" }, { value: "oldest", label: "Oldest" }]}
                onChange={(sort) => {
                  if (view.sort === sort) return;
                  resetGalleryScroll();
                  setView((v) => ({ ...v, sort }));
                }}
              />
            </div>
          </div> : null}
          <div
            className="gallery-panel-body"
            ref={scroll}
            onScroll={(event) => {
              scrollTop.current = event.currentTarget.scrollTop;
              views.set(stateKey, { ...view, scroll: scrollTop.current });
            }}
          >
            {!filtered.length ? (
              <div className="gallery-no-results ui-empty-state">
                <strong>{images.length ? "No matching images" : "No images yet"}</strong>
                <p>{images.length ? "Try another search to find an image." : mode === "library" ? "Images you create will appear here." : "Images created in this thread will appear here."}</p>
                {!images.length && onCreateImage ? <Button ref={createTrigger} variant="primary" onClick={onCreateImage}>Create an image</Button> : images.length && view.query ? (
                  <Button
                    onClick={() => { resetGalleryScroll(); setView((v) => ({ ...v, query: "" })); search.current?.focus(); }}
                  >
                    Clear search
                  </Button>
                ) : null}
              </div>
            ) : (
              <GalleryImageActions onRemix={(image) => {
                setView((current) => ({ ...current, gallery: false }));
                onRemix(image);
              }} onRemixInNewThread={onRemixInNewThread} onDelete={onDelete}>
                <div className="history-grid">
                  {filtered.slice(0, view.limit).map((image, index) => (
                    <ImageCard
                      key={`${image.name}:${image.mtime}`}
                      image={image}
                      ordinal={index + 1}
                      selecting={mode === "library" && selecting}
                      selected={selected.has(image.name)}
                      onToggleSelect={() => setSelected((previous) => { const next = new Set(previous); if (next.has(image.name)) next.delete(image.name); else next.add(image.name); return next; })}
                      onOpen={() => {
                        if (onOpenImage && !image.unavailable) onOpenImage(image, filtered);
                        else {
                          onSelectPreview(image);
                          setView((v) => ({ ...v, gallery: false }));
                        }
                      }}
                    />
                  ))}
                </div>
              </GalleryImageActions>
            )}
            {filtered.length > view.limit ? (
              <Button
                variant="secondary"
                className="gallery-load-more"
                onClick={() => setView((v) => ({ ...v, limit: v.limit + 48 }))}
              >
                Show more images ({filtered.length - view.limit} remaining)
              </Button>
            ) : null}
          </div>
        </section>
      )}
      {confirmDelete && <Dialog alert initialFocus={cancelDelete}
        finalFocus={() => completedBulkDelete.current ? false : deleteTrigger.current}
        onClose={() => { if (!deleting) setConfirmDelete(false); }}>
        <DialogTitle>Move {selected.size} {selected.size === 1 ? "image" : "images"} to {trashName}?</DialogTitle>
        <DialogDescription>They will disappear from Library and their threads. You can restore the files from {trashName}.</DialogDescription>
        {deleteError ? <p role="alert">{deleteError}</p> : null}
        <div className="ui-dialog-actions"><Button ref={cancelDelete} disabled={deleting} onClick={() => setConfirmDelete(false)}>Cancel</Button><Button variant="danger" disabled={deleting || !selected.size} onClick={() => void (async () => {
          setDeleting(true); setDeleteError("");
          let deletedCount = 0;
          try {
            const targets = images.filter((item) => selected.has(item.name));
            if (!targets.length) throw new Error("The selected images are no longer in the library.");
            for (const image of targets) {
              await onDelete(image);
              deletedCount += 1;
              setSelected((previous) => { const next = new Set(previous); next.delete(image.name); return next; });
            }
            completedBulkDelete.current = true;
            setConfirmDelete(false); setSelecting(false);
            notify(`${deletedCount} ${deletedCount === 1 ? "image" : "images"} moved to ${trashName}.`);
          } catch (error) { setDeleteError(`${deletedCount ? `${deletedCount} moved. ` : ""}${error instanceof Error ? error.message : "Could not delete the remaining images. Try again."}`); }
          finally { setDeleting(false); }
        })()}>{deleting ? "Deleting…" : "Delete images"}</Button></div>
      </Dialog>}
    </section>
  );
}
function ImageCard({
  image,
  ordinal,
  selecting,
  selected,
  onToggleSelect,
  onOpen,
}: {
  image: ImageRecord;
  ordinal: number;
  selecting: boolean;
  selected: boolean;
  onToggleSelect: () => void;
  onOpen: () => void;
}) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const [failedThumbnail, setFailedThumbnail] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [copied, setCopied] = useState(false);
  const thumbnail = image.thumbnailUrl !== failedThumbnail ? image.thumbnailUrl : undefined;
  const original = resolveAssetUrl(image.url, `${image.mtime}-${retry}`);
  const source = thumbnail ? resolveAssetUrl(thumbnail) : original;
  const failed = !thumbnail && failedUrl === original;
  const subject = image.prompt?.trim().replace(/\s+/g, " ").slice(0, 140);
  const copyTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copyTimer.current !== null) window.clearTimeout(copyTimer.current); }, []);
  return (
    <article className="thumb-wrap">
      <button
        type="button"
        className="thumb"
        onClick={selecting ? onToggleSelect : onOpen}
        aria-label={`${selecting ? "Select" : "Review"} image ${ordinal}: ${subject ? `${subject} · ` : ""}${image.name}`}
        aria-pressed={selecting ? selected : undefined}
      >
        {selecting ? <span className={`gallery-select-indicator${selected ? " is-selected" : ""}`} aria-hidden="true">{selected ? <Check size={14} /> : null}</span> : null}
        {image.unavailable || failed ? (
          <span className="thumb-error">{image.unavailable ? "PNG file unavailable" : "Image unavailable — open details"}</span>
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
      <div className="thumb-meta">
        <div className="thumb-prompt-container">
          <span
            className="thumb-prompt"
            title={image.prompt}
          >
            {image.prompt || image.name}
          </span>
          <IconButton className={`prompt-copy${copied ? " is-copied" : ""}`} onClick={async (event) => {
            event.stopPropagation();
            try {
              await window.studio.copyText(image.prompt ?? image.name);
              setCopied(true);
              if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
              copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
            } catch {
              notify("Could not copy the prompt. Select the text and copy it manually.", "error");
            }
          }
          } aria-label={copied ? "Prompt copied" : "Copy prompt to clipboard"}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          </IconButton>
        </div>
        {!selecting && <GalleryImageActionTrigger image={image} />}
      </div>
      {failed ? (
        <Button
          variant="secondary"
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
