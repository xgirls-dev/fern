import { cloneElement, memo, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { flushSync } from "react-dom";

import type { TextMessage } from "../lib/textThreads";

const rowHeights = new WeakMap<TextMessage, number>();

export function estimateTextRowHeight(message: TextMessage) {
  const remembered = rowHeights.get(message);
  if (remembered !== undefined) return remembered;
  const sample = message.content.slice(0, 30_000);
  const lines = sample.split("\n").reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 84)), 0);
  const illustration = message.generatedImage ? 420 : message.image ? 220 : 0;
  const estimate = 64 + lines * 25 + illustration + (message.reasoning ? 26 : 0) + (message.error ? 24 : 0);
  rowHeights.set(message, estimate);
  return estimate;
}

const PAGE_SIZE = 12;
const PAGES_PER_GROUP = 32;
export const TEXT_TRANSCRIPT_WINDOW_THRESHOLD = 72;
const PAGE_OVERSCAN = 640;
const GROUP_OVERSCAN = 2400;
const CACHED_CHATS = 20;

export interface TextTranscriptItem {
  key: string;
  estimatedHeight: number;
}

interface Measurement {
  first: string;
  last: string;
  height: number;
}

interface ChatWindowCache {
  pages: Map<number, Measurement>;
  nearby: Set<number>;
}

// Reuse measured heights when the user returns to the same scroll position.
const measurements = new Map<string, ChatWindowCache>();

function measurementsFor(threadId: string) {
  const cached = measurements.get(threadId) ?? { pages: new Map(), nearby: new Set<number>() };
  measurements.delete(threadId);
  measurements.set(threadId, cached);
  if (measurements.size > CACHED_CHATS) {
    const oldest = measurements.keys().next().value;
    if (oldest !== undefined) measurements.delete(oldest);
  }
  return cached;
}

// Include the neighboring pages so their estimates cannot move a jump target.
function nearTarget(index: number, target: number) {
  return target >= 0 && Math.abs(target - index) <= 1;
}

function pageOf(node: Node | null, container: HTMLElement | null): number | null {
  const element = node instanceof Element ? node : node?.parentElement;
  const page = element?.closest<HTMLElement>("[data-chat-page]");
  return page && container?.contains(page) ? Number(page.dataset.chatPage) : null;
}

function transcriptPageAt(container: Element, index: number): Element {
  return container.children[Math.floor(index / PAGES_PER_GROUP)].children[index % PAGES_PER_GROUP];
}

interface TranscriptPageProps {
  index: number;
  first: string;
  last: string;
  estimate: number;
  windowed: boolean;
  cache: Map<number, Measurement>;
  renderItem?: (index: number) => ReactElement;
  storedCount: number;
  liveReply?: ReactElement;
}

function deferredPageHeight({ index, first, last, estimate, cache }: TranscriptPageProps) {
  const cached = cache.get(index);
  return cached?.first === first && cached.last === last ? cached.height : estimate;
}

const TranscriptPage = memo(function TranscriptPage(props: TranscriptPageProps) {
  const { index, first, last, windowed, cache, renderItem, storedCount, liveReply } = props;
  const element = useRef<HTMLDivElement>(null);
  const mounted = !!renderItem;
  const rows = useMemo(() => renderItem ? Array.from({ length: storedCount }, (_, offset) => renderItem(index * PAGE_SIZE + offset)) : [],
    [index, renderItem, storedCount]);

  useLayoutEffect(() => {
    const page = element.current;
    if (!windowed || !mounted || !page) return;
    const observer = new ResizeObserver(([entry]) => {
      const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
      if (height > 0) cache.set(index, { first, last, height });
    });
    observer.observe(page);
    return () => observer.disconnect();
  }, [cache, first, index, last, mounted, windowed]);

  return <div ref={element} className="text-transcript-page" data-chat-page={index} data-deferred={!mounted || undefined}
    aria-hidden={mounted ? undefined : true} style={mounted ? undefined : { height: deferredPageHeight(props) }}>
    {liveReply ? [...rows, liveReply] : rows}
  </div>;
});

const TranscriptPageGroup = memo(function TranscriptPageGroup({ index, pages, deferred, liveReply }: {
  index: number;
  pages: readonly ReactElement<TranscriptPageProps>[];
  deferred: boolean;
  liveReply?: ReactElement;
}) {
  if (deferred) {
    // Reserve the same height as the page placeholders, including their gaps.
    const intrinsicSize = {
      "--chat-group-page-height": `${pages.reduce((height, page) => height + deferredPageHeight(page.props), 0)}px`,
      "--chat-group-gap-count": pages.length - 1,
    } as CSSProperties;
    return <div className="text-transcript-page-group" data-chat-group={index} data-deferred style={intrinsicSize} aria-hidden />;
  }
  const children = liveReply ? [...pages.slice(0, -1), cloneElement(pages[pages.length - 1], { liveReply })] : pages;
  return <div className="text-transcript-page-group" data-chat-group={index}>{children}</div>;
});

export const TextTranscriptWindow = memo(function TextTranscriptWindow({ threadId, items, revealIndex, restoreIndex, renderItem, liveReply, keepFollowingTail }: {
  threadId: string;
  items: readonly TextTranscriptItem[];
  revealIndex: number;
  restoreIndex: number;
  renderItem: (index: number) => ReactElement;
  liveReply?: ReactElement;
  keepFollowingTail: () => void;
}) {
  const windowed = items.length > TEXT_TRANSCRIPT_WINDOW_THRESHOLD;
  const pageCount = Math.ceil(items.length / PAGE_SIZE);
  const groupCount = Math.ceil(pageCount / PAGES_PER_GROUP);
  const restorePage = Math.floor(restoreIndex / PAGE_SIZE);
  const root = useRef<HTMLDivElement>(null);
  const pageObserver = useRef<IntersectionObserver | null>(null);
  const groupObserver = useRef<IntersectionObserver | null>(null);
  const observedPages = useRef(new Set<Element>());
  const observedGroups = useRef<Element[]>([]);
  const committedPages = useRef<readonly ReactElement<TranscriptPageProps>[]>([]);
  const [cache] = useState(() => measurementsFor(threadId));
  const [nearby, setNearby] = useState(() => restorePage < 0 ? cache.nearby
    : new Set([...cache.nearby, restorePage - 1, restorePage, restorePage + 1].filter((index) => index >= 0 && index < pageCount)));
  const [nearbyGroups, setNearbyGroups] = useState<Set<number>>(() => new Set());
  const [canDeferPages, setCanDeferPages] = useState(windowed);
  const [focused, setFocused] = useState<number | null>(null);
  const [selection, setSelection] = useState<[number, number] | null>(null);
  const [pinnedTailPages, setPinnedTailPages] = useState(1);
  const previousPinnedTailPages = useRef(pinnedTailPages);
  const previousWindowed = useRef(windowed);
  const pages = useMemo(() => Array.from({ length: pageCount }, (_, index) => {
    const start = index * PAGE_SIZE;
    const page = items.slice(start, start + PAGE_SIZE);
    return { first: page[0].key, last: page[page.length - 1].key, count: page.length,
      estimatedHeight: page.reduce((height, item) => height + item.estimatedHeight, 0) };
  }), [items, pageCount]);

  useLayoutEffect(() => {
    if (!windowed) {
      setCanDeferPages(false);
      return;
    }
    const container = root.current;
    const feed = container?.closest(".text-conversation");
    if (!container || !feed) return;
    const observer = new IntersectionObserver((entries) => {
      setNearby((current) => {
        let next = current;
        for (const entry of entries) {
          const page = Number((entry.target as HTMLElement).dataset.chatPage);
          if (next.has(page) === entry.isIntersecting) continue;
          if (next === current) next = new Set(current);
          if (entry.isIntersecting) next.add(page);
          else next.delete(page);
        }
        return next;
      });
      setCanDeferPages(true);
    }, { root: feed, rootMargin: `${PAGE_OVERSCAN}px 0px` });
    const groups = new IntersectionObserver((entries) => {
      setNearbyGroups((current) => {
        let next = current;
        for (const { target, isIntersecting } of entries) {
          const index = Number((target as HTMLElement).dataset.chatGroup);
          if (next.has(index) === isIntersecting) continue;
          if (next === current) next = new Set(current);
          if (isIntersecting) next.add(index);
          else next.delete(index);
        }
        return next;
      });

      // A scrollbar jump can enter a deferred group directly. Use its stored
      // heights to open the nearby pages in the same render.
      const opening = entries.filter(({ target, isIntersecting }) => isIntersecting && target.hasAttribute("data-deferred"));
      if (!opening.length) return;
      const { top, bottom } = feed.getBoundingClientRect();
      const visible = new Set<number>();
      for (const { target, boundingClientRect } of opening) {
        const gap = Number.parseFloat(getComputedStyle(target).rowGap);
        const first = Number((target as HTMLElement).dataset.chatGroup) * PAGES_PER_GROUP;
        const end = Math.min(first + PAGES_PER_GROUP, committedPages.current.length);
        let pageTop = boundingClientRect.top;
        for (let index = first; index < end; index += 1) {
          const pageBottom = pageTop + deferredPageHeight(committedPages.current[index].props);
          if (pageTop > bottom + PAGE_OVERSCAN) break;
          if (pageBottom >= top - PAGE_OVERSCAN) visible.add(index);
          pageTop = pageBottom + gap;
        }
      }
      if (visible.size) setNearby((current) => new Set([...current, ...visible]));
    }, { root: feed, rootMargin: `${GROUP_OVERSCAN}px 0px` });
    pageObserver.current = observer;
    groupObserver.current = groups;
    return () => {
      observer.disconnect();
      groups.disconnect();
      pageObserver.current = null;
      groupObserver.current = null;
      observedPages.current.clear();
      observedGroups.current = [];
    };
  }, [windowed]);

  useLayoutEffect(() => { cache.nearby = nearby; }, [cache, nearby]);

  useLayoutEffect(() => {
    const wasUnwindowed = !previousWindowed.current;
    previousWindowed.current = windowed;
    if (!windowed) return;
    const trackSelection = () => {
      const selected = window.getSelection();
      const from = selected && !selected.isCollapsed ? pageOf(selected.anchorNode, root.current) : null;
      const to = selected && !selected.isCollapsed ? pageOf(selected.focusNode, root.current) : null;
      setSelection((current) => {
        if (from === null || to === null) return null;
        const first = Math.min(from, to);
        const last = Math.max(from, to);
        return current?.[0] === first && current[1] === last ? current : [first, last];
      });
    };
    // Only an existing transcript can already contain a selection when windowing starts.
    if (wasUnwindowed) trackSelection();
    document.addEventListener("selectionchange", trackSelection);
    return () => document.removeEventListener("selectionchange", trackSelection);
  }, [windowed]);

  const revealPage = Math.floor(revealIndex / PAGE_SIZE);
  const hasLiveReply = Boolean(liveReply);
  const initialTailPages = hasLiveReply || items.length % PAGE_SIZE !== 0 ? 2 : 1;
  const tailPages = Math.max(pinnedTailPages, initialTailPages);
  useLayoutEffect(() => {
    const container = root.current;
    const feed = container?.closest(".text-conversation");
    if (!windowed || !container || !feed) return;

    // The tail moves when a placeholder is replaced with its real rows.
    if (pinnedTailPages > previousPinnedTailPages.current) keepFollowingTail();
    previousPinnedTailPages.current = pinnedTailPages;
    if (pageCount <= tailPages) return;

    const tailFits = (height: number) => {
      const first = transcriptPageAt(container, pageCount - tailPages).getBoundingClientRect();
      const last = transcriptPageAt(container, pageCount - 1).getBoundingClientRect();
      return last.bottom - first.top >= height;
    };
    let height = feed.clientHeight;
    let width = feed.clientWidth;
    if (!height && pinnedTailPages === 1) {
      // A compact split pane can open before it has a measurable viewport.
      setPinnedTailPages(2);
      return;
    }
    if (height && !tailFits(height)) {
      setPinnedTailPages(tailPages + 1);
      return;
    }

    const onResize = () => {
      const nextHeight = feed.clientHeight;
      const nextWidth = feed.clientWidth;
      if (height === nextHeight && width === nextWidth) return;
      height = nextHeight;
      width = nextWidth;
      if (height && !tailFits(height)) {
        // Fill newly exposed space before paint, then let the scroll hook anchor the tail.
        flushSync(() => setPinnedTailPages(tailPages + 1));
      }
    };
    const resizeObserver = new ResizeObserver(onResize);
    resizeObserver.observe(feed);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      resizeObserver.disconnect();
    };
  }, [keepFollowingTail, pageCount, pinnedTailPages, tailPages, windowed]);

  // A token only changes the tail. Reuse page elements until their inputs change.
  const pageElements = useMemo(() => pages.map((page, index) => {
    const mounted = !windowed || !canDeferPages || index >= pageCount - tailPages || nearby.has(index) || nearTarget(index, revealPage) ||
      nearTarget(index, restorePage) || index === focused || !!selection && index >= selection[0] && index <= selection[1];
    const hasTail = hasLiveReply && index === pageCount - 1;
    return <TranscriptPage key={index} index={index} first={page.first} last={page.last}
      estimate={page.estimatedHeight} cache={cache.pages} windowed={windowed} renderItem={mounted ? renderItem : undefined}
      storedCount={page.count - (hasTail ? 1 : 0)} />;
  }), [cache, canDeferPages, focused, hasLiveReply, nearby, pageCount, pages, renderItem, restorePage, revealPage, selection, tailPages, windowed]);
  // Keep each page in the same group as the chat grows so its rows can retain focus and selection.
  useLayoutEffect(() => { committedPages.current = pageElements; }, [pageElements]);

  const groups = useMemo(() => Array.from({ length: groupCount }, (_, index) => {
    const start = index * PAGES_PER_GROUP;
    const pages = pageElements.slice(start, start + PAGES_PER_GROUP);
    const deferred = index > 0 && !nearbyGroups.has(index) && pages.every(({ props }) => !props.renderItem);
    return <TranscriptPageGroup key={index} index={index} pages={pages} deferred={deferred} />;
  }), [groupCount, nearbyGroups, pageElements]);
  const groupLayout = groups.map(({ props }) => props.deferred ? "0" : "1").join("");
  useLayoutEffect(() => {
    const observer = pageObserver.current;
    const groupTargets = groupObserver.current;
    const container = root.current;
    if (!observer || !groupTargets || !container) return;
    const targets = new Set(Array.from(container.children).flatMap((group) => [...group.children]));
    for (const page of observedPages.current) {
      if (!targets.has(page)) observer.unobserve(page);
    }
    for (const page of targets) {
      if (!observedPages.current.has(page)) observer.observe(page);
    }
    observedPages.current = targets;

    const trackedGroups = observedGroups.current;
    for (const group of trackedGroups.splice(groupCount)) groupTargets.unobserve(group);
    for (let index = trackedGroups.length; index < groupCount; index += 1) {
      const group = container.children[index];
      groupTargets.observe(group);
      trackedGroups.push(group);
    }
  }, [groupCount, groupLayout, pageCount, windowed]);
  if (!pageCount) return null;

  // A stream update needs only the last group and its final page.
  const children = liveReply ? groups.slice() : groups;
  if (liveReply) children[children.length - 1] = cloneElement(children[children.length - 1], { liveReply });
  return <div ref={root} className="text-transcript-pages" onFocusCapture={(event) => setFocused(pageOf(event.target, root.current))}
    onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null); }}>
    {children}
  </div>;
});
