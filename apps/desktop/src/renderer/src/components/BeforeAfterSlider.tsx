import { useRef, useState } from "react";
import { ArrowsLeftRightIcon as ArrowsLeftRight } from "@phosphor-icons/react/dist/csr/ArrowsLeftRight";
import "./BeforeAfterSlider.css";

export function BeforeAfterSlider({
  beforeSrc,
  afterSrc,
  alt,
}: {
  beforeSrc: string;
  afterSrc: string;
  alt: string;
}) {
  const [split, setSplit] = useState(50);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragging = useRef(false);

  const updateFromClientX = (clientX: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplit(Math.max(0, Math.min(100, Math.round(pct))));
  };

  return (
    <div
      ref={containerRef}
      role="slider"
      tabIndex={0}
      aria-label="Compare reference and generated image"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={split}
      className="before-after-slider"
      onPointerDown={(event) => {
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        updateFromClientX(event.clientX);
      }}
      onPointerMove={(event) => {
        if (!dragging.current) return;
        updateFromClientX(event.clientX);
      }}
      onPointerUp={(event) => {
        dragging.current = false;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onPointerCancel={(event) => {
        dragging.current = false;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          setSplit((v) => Math.max(0, v - 5));
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          setSplit((v) => Math.min(100, v + 5));
        }
      }}
    >
      <img
        src={afterSrc}
        alt={alt}
        className="stage-image before-after-image"
        draggable={false}
      />
      <img
        src={beforeSrc}
        alt="Reference image"
        className="stage-image before-after-image"
        draggable={false}
        style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
      />
      <div
        aria-hidden="true"
        className="before-after-divider"
        style={{ left: `${split}%` }}
      >
        <span className="before-after-handle">
          <ArrowsLeftRight size={14} aria-hidden="true" />
        </span>
      </div>
      <span aria-hidden="true" className="before-after-badge before-after-badge--left">
        Reference
      </span>
      <span aria-hidden="true" className="before-after-badge before-after-badge--right">
        Output
      </span>
    </div>
  );
}
