import { useEffect, useRef } from "react";
import { XIcon as X } from "@phosphor-icons/react/dist/csr/X";
import { IconButton } from "./ui/controls";
import "./ShortcutSheet.css";

interface ShortcutSheetProps {
  open: boolean;
  onClose: () => void;
}

const isMac = typeof window !== "undefined" && window.studio?.platform === "darwin";
const mod = isMac ? "Cmd" : "Ctrl";

const GROUPS: Array<{
  title: string;
  items: Array<{ label: string; keys: string[] }>;
}> = [
  {
    title: "Navigation & Global",
    items: [
      { label: "Command palette", keys: [mod, "K"] },
      { label: "Open Settings", keys: [mod, ","] },
      { label: "Keyboard shortcuts", keys: [mod, "/"] },
      { label: "Keyboard shortcuts (quick)", keys: ["?"] },
      { label: "Toggle sidebar", keys: [mod, "B"] },
      { label: "Quick-Chat spotlight", keys: [mod, "Shift", "Space"] },
      { label: "New thread", keys: [mod, "N"] },
      { label: "New chat thread", keys: [mod, "Alt", "N"] },
      { label: "New speech thread", keys: [mod, "Shift", "N"] },
      { label: "Open Library", keys: [mod, "L"] },
      { label: "Open Video", keys: [mod, "Alt", "V"] },
    ],
  },
  {
    title: "Go To Chords",
    items: [
      { label: "Go to Chat", keys: ["G", "C"] },
      { label: "Go to Image Studio", keys: ["G", "I"] },
      { label: "Go to Speech Studio", keys: ["G", "S"] },
      { label: "Go to Video Studio", keys: ["G", "V"] },
      { label: "Go to Library", keys: ["G", "L"] },
      { label: "Go to Model Deck", keys: ["G", "D"] },
      { label: "Go to Models", keys: ["G", "M"] },
      { label: "Settings · Developer & MCP", keys: ["G", "X"] },
      { label: "Settings · General", keys: ["G", "P"] },
    ],
  },
  {
    title: "Chat & Transcript",
    items: [
      { label: "Send message", keys: ["Enter"] },
      { label: "New line in composer", keys: ["Shift", "Enter"] },
      { label: "Choose chat model", keys: [mod, "Shift", "L"] },
      { label: "Copy latest reply", keys: [mod, "Shift", "C"] },
      { label: "Next / Previous message", keys: ["J", "K"] },
      { label: "Find in conversation", keys: [mod, "F"] },
      { label: "Undo deleted message", keys: [mod, "Z"] },
    ],
  },
  {
    title: "Studio & Composer",
    items: [
      { label: "Generate image", keys: [mod, "Enter"] },
      { label: "Slash commands / Personas", keys: ["/"] },
      { label: "Attach files or context", keys: ["@"] },
      { label: "Push-to-talk voice input", keys: [mod, "Shift", "M"] },
      { label: "Close modal or inspector", keys: ["Esc"] },
    ],
  },
];

export function ShortcutSheet({ open, onClose }: ShortcutSheetProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const focusableSelector =
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "Tab" && sheetRef.current) {
        const nodes = Array.from(sheetRef.current.querySelectorAll<HTMLElement>(focusableSelector));
        if (!nodes.length) return;
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      previousFocus?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="shortcut-sheet-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={sheetRef}
        className="shortcut-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcut-sheet-title"
      >
        <div className="shortcut-sheet-header">
          <div>
            <h2 id="shortcut-sheet-title">Keyboard shortcuts</h2>
            <p className="shortcut-sheet-subtitle">
              Navigate Fern without leaving the keyboard. Press <kbd>G</kbd> then a destination key for instant workspace chords.
            </p>
          </div>
          <IconButton
            ref={closeRef}
            aria-label="Close keyboard shortcuts"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </IconButton>
        </div>

        <div className="shortcut-sheet-grid">
          {GROUPS.map((group) => (
            <section key={group.title} className="shortcut-sheet-group">
              <h3>{group.title}</h3>
              <ul className="shortcut-sheet-list">
                {group.items.map((item) => (
                  <li key={item.label} className="shortcut-sheet-row">
                    <span>{item.label}</span>
                    <span className="shortcut-sheet-keys">
                      {item.keys.map((key, idx) => (
                        <span key={`${item.label}-${key}-${idx}`} className="shortcut-sheet-key-wrap">
                          {idx > 0 && group.title === "Go To Chords" ? (
                            <span className="shortcut-sheet-then">then</span>
                          ) : null}
                          <kbd>{key}</kbd>
                        </span>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
