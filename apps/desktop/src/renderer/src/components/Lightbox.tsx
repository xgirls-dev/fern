import { CaretLeftIcon as ChevronLeft } from "@phosphor-icons/react/dist/csr/CaretLeft";
import { CaretRightIcon as ChevronRight } from "@phosphor-icons/react/dist/csr/CaretRight";
import { MagnifyingGlassPlusIcon as ZoomIn } from "@phosphor-icons/react/dist/csr/MagnifyingGlassPlus";
import { MagnifyingGlassMinusIcon as ZoomOut } from "@phosphor-icons/react/dist/csr/MagnifyingGlassMinus";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { InfoIcon as Info } from "@phosphor-icons/react/dist/csr/Info";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModalFocus } from "../hooks/useModalFocus";
import type { ImageRecord } from "../lib/types";
import { resolveAssetUrl } from "../lib/api";
import { ImageActions } from "./ImageActions";
import { PreviewMetadataHud } from "./PreviewMetadataHud";
import { Button, SegmentedControl } from "./ui/controls";
import { TooltipIconButton, TooltipScope } from "./ui/Tooltip";
export function Lightbox({
  image,
  images,
  onSelect,
  onClose,
  onRemix,
  onRemixInNewThread,
  onDelete,
  onRecheckImages,
}: {
  image: ImageRecord;
  images: ImageRecord[];
  onSelect: (image: ImageRecord) => void;
  onClose: () => void;
  onRemix: (image: ImageRecord) => void;
  onRemixInNewThread: (image: ImageRecord) => void;
  onDelete: (image: ImageRecord, recordOnly?: boolean) => Promise<void>;
  onRecheckImages: () => Promise<boolean | undefined>;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const panState = useRef<{ active: boolean; x: number; y: number; scrollLeft: number; scrollTop: number }>({
    active: false, x: 0, y: 0, scrollLeft: 0, scrollTop: 0,
  });
  const [dragging, setDragging] = useState(false);
  const menuLayer = useRef<HTMLDivElement>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [zoom, setZoom] = useState(0);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useModalFocus(true, dialog, onClose);
  const index = images.findIndex((item) => item.name === image.name);
  useEffect(() => {
    setFailed(false);
    setZoom(0);
  }, [image.name, image.mtime, image.unavailable]);
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const delta = event.deltaY < 0 ? 0.25 : -0.25;
      setZoom((v) => {
        const next = Math.round(((v || 1) + delta) * 4) / 4;
        return Math.max(0.25, Math.min(4, next));
      });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  function move(delta: number) {
    const next = images[index + delta];
    if (next) onSelect(next);
  }
  return createPortal(
    <div className="lightbox-backdrop" onMouseDown={onClose}>
      <div
        ref={dialog}
        className="lightbox image-viewer"
        role="dialog"
        aria-modal="true"
        aria-label={`Review image ${Math.max(1, index + 1)} of ${images.length || 1}: ${image.prompt?.trim().slice(0, 140) || image.name}`}
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (
            (event.target as HTMLElement).closest(
              'input,select,textarea,[role="alertdialog"],[role="menu"],[aria-haspopup="menu"][aria-expanded="true"]',
            )
          )
            return;
          if (zoom <= 1 && event.key === "ArrowLeft") {
            event.preventDefault();
            move(-1);
          }
          if (zoom <= 1 && event.key === "ArrowRight") {
            event.preventDefault();
            move(1);
          }
          if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            setZoom((v) => Math.min(4, (v || 1) + 0.25));
          } else if (event.key === "-") {
            event.preventDefault();
            setZoom((v) => Math.max(0.25, (v || 1) - 0.25));
          } else if (event.key === "0") {
            event.preventDefault();
            setZoom(0);
          }
        }}
      >
        <TooltipScope><div className="viewer-toolbar" role="group" aria-label="Image review controls">
          <div className="viewer-navigation">
            <TooltipIconButton
              className="viewer-icon"
              tooltip="Previous image"
              aria-label="Previous"
              disabled={index <= 0}
              onClick={() => move(-1)}
            >
              <ChevronLeft size={16} />
            </TooltipIconButton>
            <span className="viewer-count">
              {Math.max(1, index + 1)} / {images.length || 1}
            </span>
            <TooltipIconButton
              className="viewer-icon"
              tooltip="Next image"
              aria-label="Next"
              disabled={index < 0 || index >= images.length - 1}
              onClick={() => move(1)}
            >
              <ChevronRight size={16} />
            </TooltipIconButton>
          </div>
          <div className="viewer-zoom">
            <SegmentedControl label="Image zoom" value={zoom === 0 ? "fit" : zoom === 1 ? "100" : "custom"} options={[{ value: "fit", label: "Fit" }, { value: "100", label: "100%" }]} onChange={(value) => setZoom(value === "fit" ? 0 : 1)} />
            <TooltipIconButton
              className="viewer-icon"
              aria-label="Zoom out"
              tooltip="Zoom out"
              disabled={zoom === 0.25}
              onClick={() => setZoom((v) => Math.max(0.25, (v || 1) - 0.25))}
            >
              <ZoomOut size={16} />
            </TooltipIconButton>
            {zoom > 0 && zoom !== 1 ? (
              <span className="viewer-zoom-value">
                {Math.round(zoom * 100)}%
              </span>
            ) : null}
            <TooltipIconButton
              className="viewer-icon"
              aria-label="Zoom in"
              tooltip="Zoom in"
              disabled={zoom === 4}
              onClick={() => setZoom((v) => Math.min(4, (v || 1) + 0.25))}
            >
              <ZoomIn size={16} />
            </TooltipIconButton>
          </div>
          <div className="viewer-utilities">
            <TooltipIconButton
              className="viewer-icon"
              aria-label="Render info"
              tooltip="Render info"
              aria-expanded={infoOpen}
              onClick={() => setInfoOpen((v) => !v)}
            >
              <Info size={16} />
            </TooltipIconButton>
            <TooltipIconButton
              className="viewer-icon"
              aria-label="Close preview"
              tooltip="Close preview"
              onClick={onClose}
            >
              <X size={20} />
            </TooltipIconButton>
          </div>
        </div></TooltipScope>
        <div className={`viewer-body${infoOpen ? " has-info" : ""}`}>
          <div
            ref={canvasRef}
            className={`viewer-canvas${zoom ? " is-zoomed" : ""}`}
            style={zoom ? { cursor: dragging ? "grabbing" : "grab" } : undefined}
            tabIndex={0}
            role="group"
            aria-label="Image canvas. Use arrow keys or drag to pan when zoomed, scroll with Ctrl to zoom, double-click to toggle 100%."
            onMouseDown={(event) => {
              if (!zoom || event.button !== 0 || !canvasRef.current) return;
              event.preventDefault();
              panState.current = {
                active: true,
                x: event.clientX,
                y: event.clientY,
                scrollLeft: canvasRef.current.scrollLeft,
                scrollTop: canvasRef.current.scrollTop,
              };
              setDragging(true);
            }}
            onMouseMove={(event) => {
              if (!panState.current.active || !canvasRef.current) return;
              canvasRef.current.scrollLeft = panState.current.scrollLeft - (event.clientX - panState.current.x);
              canvasRef.current.scrollTop = panState.current.scrollTop - (event.clientY - panState.current.y);
            }}
            onMouseUp={() => {
              if (!panState.current.active) return;
              panState.current.active = false;
              setDragging(false);
            }}
            onMouseLeave={() => {
              if (!panState.current.active) return;
              panState.current.active = false;
              setDragging(false);
            }}
            onDoubleClick={() => setZoom((v) => (v ? 0 : 1))}
          >
            {image.unavailable ? (
              <div className="empty-state">
                <strong>PNG file unavailable</strong>
                <Button variant="secondary" onClick={() => void onRecheckImages()}>Check again</Button>
              </div>
            ) : failed ? (
              <div className="empty-state">
                <strong>Image unavailable</strong>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setFailed(false);
                    setRetry((v) => v + 1);
                  }}
                >
                  Retry image
                </Button>
              </div>
            ) : (
              <img
                src={resolveAssetUrl(image.url, `${image.mtime}-${retry}`)}
                alt={image.prompt ?? image.name}
                width={image.width}
                height={image.height}
                style={
                  zoom
                    ? {
                        width: (image.width ?? 1024) * zoom,
                        maxWidth: "none",
                        maxHeight: "none",
                      }
                    : undefined
                }
                onError={() => setFailed(true)}
              />
            )}
          </div>
          {infoOpen ? (
            <aside className="viewer-info" aria-label="Render info">
              <h3>Render info</h3>
              <PreviewMetadataHud image={image} />
            </aside>
          ) : null}
        </div>
        {images.length > 1 ? (
          <div className="viewer-filmstrip" role="listbox" aria-label="Image filmstrip">
            {images.slice(Math.max(0, index - 8), Math.min(images.length, index + 9)).map((item) => (
              <button
                key={item.name}
                type="button"
                role="option"
                aria-selected={item.name === image.name}
                aria-label={`Select image: ${item.prompt?.slice(0, 60) || item.name}`}
                className={`viewer-filmstrip-item${item.name === image.name ? " is-active" : ""}`}
                onClick={() => onSelect(item)}
              >
                <img src={resolveAssetUrl(item.url, item.mtime)} alt="" aria-hidden="true" loading="lazy" />
              </button>
            ))}
          </div>
        ) : null}
        <footer className="viewer-details">
          <span className="viewer-filename" title={image.name}>
            {image.prompt?.trim() || image.name}
          </span>
          <ImageActions
            menuContainer={menuLayer}
            image={image}
            onRemix={onRemix}
            onRemixInNewThread={onRemixInNewThread}
            onDelete={onDelete}
          />
        </footer>
        <div ref={menuLayer} className="viewer-menu-layer" />
      </div>
    </div>,
    document.body,
  );
}
