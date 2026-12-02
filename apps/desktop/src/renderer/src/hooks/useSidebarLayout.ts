import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

const compactSidebarMedia = window.matchMedia("(max-width: 900px)");
function subscribeToCompactSidebar(listener: () => void) {
  compactSidebarMedia.addEventListener("change", listener);
  return () => compactSidebarMedia.removeEventListener("change", listener);
}

export function useSidebarLayout(autoCollapsed = false) {
  const [wideSidebarCollapsed, setWideSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem("fern-sidebar-collapsed") === "true";
    } catch {
      return false;
    }
  });
  const [expandedWhileAutoCollapsed, setExpandedWhileAutoCollapsed] = useState(false);
  useEffect(() => {
    setExpandedWhileAutoCollapsed(false);
  }, [autoCollapsed]);
  const compactLayout = useSyncExternalStore(subscribeToCompactSidebar, () => compactSidebarMedia.matches);
  const [compactSidebarOpen, setCompactSidebarOpen] = useState(false);
  const sidebarOverlayOpen = compactLayout && compactSidebarOpen;
  const effectiveWideCollapsed = autoCollapsed
    ? !expandedWhileAutoCollapsed
    : wideSidebarCollapsed;
  const sidebarIsCollapsed = compactLayout ? !sidebarOverlayOpen : effectiveWideCollapsed;
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const sidebarOpenerRef = useRef<HTMLElement | null>(null);
  const closeSidebarOverlay = useCallback((destination: "opener" | "workspace" | "current") => {
    setCompactSidebarOpen(false);
    if (destination === "current") return;
    if (destination === "opener") {
      const opener = sidebarOpenerRef.current;
      const target = opener?.isConnected && opener.getClientRects().length ? opener : sidebarToggleRef.current;
      target?.focus({ preventScroll: true });
      return;
    }
    requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (focused === document.body || sidebarRef.current?.contains(focused)) {
        document.getElementById("main-content")?.focus({ preventScroll: true });
      }
    });
  }, []);
  const toggleWideSidebar = useCallback(() => setWideSidebarCollapsed((value) => !value), []);
  const collapseSidebar = useCallback(() => {
    if (!compactLayout) {
      if (autoCollapsed) {
        setExpandedWhileAutoCollapsed(false);
      } else {
        setWideSidebarCollapsed(true);
      }
    } else if (sidebarOverlayOpen) {
      closeSidebarOverlay("workspace");
    }
  }, [autoCollapsed, compactLayout, sidebarOverlayOpen, closeSidebarOverlay]);
  const toggleSidebar = useCallback(() => {
    if (!compactLayout) {
      if (autoCollapsed) {
        setExpandedWhileAutoCollapsed((value) => !value);
      } else {
        toggleWideSidebar();
      }
    } else if (sidebarOverlayOpen) {
      closeSidebarOverlay("opener");
    } else {
      const focused = document.activeElement;
      sidebarOpenerRef.current = focused instanceof HTMLElement && focused !== document.body &&
        !sidebarRef.current?.contains(focused) && !focused.closest('[aria-modal="true"]')
        ? focused : sidebarToggleRef.current;
      setCompactSidebarOpen(true);
    }
  }, [autoCollapsed, compactLayout, sidebarOverlayOpen, closeSidebarOverlay, toggleWideSidebar]);

  useLayoutEffect(() => {
    if (!sidebarOverlayOpen) return;
    const sidebar = sidebarRef.current;
    const target = sidebar?.querySelector<HTMLElement>(".sidebar-new-options button")
      ?? sidebar?.querySelector<HTMLElement>('.sidebar-thread-button[aria-current="page"]')
      ?? sidebar?.querySelector<HTMLElement>(".sidebar-search-button");
    target?.focus();
  }, [sidebarOverlayOpen]);

  useLayoutEffect(() => {
    if (compactLayout || !compactSidebarOpen) return;
    setCompactSidebarOpen(false);
    if (wideSidebarCollapsed && (document.activeElement === document.body ||
      sidebarRef.current?.contains(document.activeElement))) {
      sidebarToggleRef.current?.focus({ preventScroll: true });
    }
  }, [compactLayout, compactSidebarOpen, wideSidebarCollapsed]);

  useEffect(() => {
    if (!sidebarOverlayOpen) return;
    const nestedOverlay = '[aria-modal="true"], .sidebar-thread-actions-menu, .sidebar-new-options[role="menu"]';
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target === document.body || sidebarRef.current?.contains(target) ||
        sidebarToggleRef.current?.contains(target) ||
        target.closest('[data-base-ui-focus-guard]') || document.querySelector(nestedOverlay)) return;
      closeSidebarOverlay("current");
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
        document.querySelector(nestedOverlay)) return;
      event.preventDefault();
      event.stopPropagation();
      closeSidebarOverlay("opener");
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onEscape);
    };
  }, [sidebarOverlayOpen, closeSidebarOverlay]);

  useEffect(() => {
    try {
      localStorage.setItem("fern-sidebar-collapsed", String(wideSidebarCollapsed));
    } catch {
      // Layout preference is optional.
    }
  }, [wideSidebarCollapsed]);

  return {
    compactLayout,
    sidebarIsCollapsed,
    wideSidebarCollapsed,
    sidebarOverlayOpen,
    sidebarRef,
    sidebarToggleRef,
    toggleSidebar,
    toggleWideSidebar,
    collapseSidebar,
    closeSidebarOverlay,
  };
}
