import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

const DIRECT_RENDER_LIMIT = 48;
const ROW_HEIGHT = 48;
const VARIANT_ROW_HEIGHT = 64;
const OVERSCAN = 4;

function rowAtOffset(offsets: number[], pixel: number) {
  let first = 0;
  let last = offsets.length - 1;
  while (first < last) {
    const middle = Math.ceil((first + last) / 2);
    if (offsets[middle] <= pixel) first = middle;
    else last = middle - 1;
  }
  return first;
}

export function useChatModelPickerWindow(choices: readonly { source?: string }[], activeIndex: number, activeId?: string) {
  const list = useRef<HTMLDivElement>(null);
  const lastSelection = useRef<{ node: HTMLDivElement; index: number; id?: string }>(undefined);
  const [viewport, setViewport] = useState({ top: 0, height: 720 });
  const virtual = choices.length > DIRECT_RENDER_LIMIT;
  const offsets = useMemo(() => {
    if (!virtual) return [];
    let total = 0;
    const starts = choices.map(({ source }) => {
      const start = total;
      total += source ? VARIANT_ROW_HEIGHT : ROW_HEIGHT;
      return start;
    });
    return [...starts, total];
  }, [choices, virtual]);

  const readViewport = useCallback((node: HTMLDivElement) => {
    const { scrollTop: top, clientHeight: height } = node;
    setViewport((previous) => previous.top === top && previous.height === height ? previous : { top, height });
  }, []);

  useLayoutEffect(() => {
    const node = list.current;
    if (!virtual || !node) return;
    const update = () => readViewport(node);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [readViewport, virtual]);

  useLayoutEffect(() => {
    const node = list.current;
    if (!virtual || !node || activeIndex < 0) {
      lastSelection.current = undefined;
      return;
    }
    const previous = lastSelection.current;
    if (previous?.node === node && previous.index === activeIndex && previous.id === activeId) return;
    lastSelection.current = { node, index: activeIndex, id: activeId };
    const top = offsets[activeIndex];
    const bottom = offsets[activeIndex + 1];
    if (top < node.scrollTop) node.scrollTop = top;
    else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight;
    readViewport(node);
  }, [activeId, activeIndex, offsets, readViewport, virtual]);

  const first = virtual ? Math.max(0, rowAtOffset(offsets, viewport.top) - OVERSCAN) : 0;
  const last = virtual ? Math.min(choices.length, rowAtOffset(offsets, viewport.top + viewport.height) + 1 + OVERSCAN)
    : choices.length;
  const indices = Array.from({ length: last - first }, (_, offset) => first + offset);
  // Keep the active descendant in the accessibility tree when the user scrolls independently.
  if (activeIndex >= 0 && activeIndex < first) indices.unshift(activeIndex);
  else if (activeIndex >= last) indices.push(activeIndex);

  return { list, readViewport, virtual, offsets, indices,
    pageSize: () => Math.max(1, Math.floor((list.current?.clientHeight ?? viewport.height) / ROW_HEIGHT) - 1),
    resetScroll: () => {
      if (list.current) {
        list.current.scrollTop = 0;
        readViewport(list.current);
      }
    },
  };
}
