import { beforeEach, describe, expect, it } from "vitest";
import {
  chatModelShortcut,
  chatUndoShortcut,
  matchesShortcut,
  shortcutLabel,
  shortcuts,
} from "../workspaceNavigation";

describe("workspaceNavigation shortcuts", () => {
  beforeEach(() => {
    (globalThis as unknown as { window?: unknown }).window = {
      studio: { platform: "win32" },
    };
  });

  it("assigns a unique modifier + key combination to every global and chat shortcut", () => {
    const all = [
      ...Object.entries(shortcuts).map(([name, sc]) => ({ name, sc })),
      { name: "chatModelShortcut", sc: chatModelShortcut },
      { name: "chatUndoShortcut", sc: chatUndoShortcut },
    ];
    const seen = new Map<string, string>();
    for (const { name, sc } of all) {
      const signature = `${sc.shift ? "Shift+" : ""}${sc.alt ? "Alt+" : ""}${sc.key.toLowerCase()}`;
      expect(seen.has(signature), `Shortcut collision on ${signature}: ${name} vs ${seen.get(signature)}`).toBe(false);
      seen.set(signature, name);
    }
  });

  it("formats labels for Windows and macOS", () => {
    expect(shortcutLabel(shortcuts.video)).toBe("Ctrl Alt V");
    expect(shortcutLabel(chatModelShortcut)).toBe("Ctrl Shift L");
    (globalThis as unknown as { window: { studio: { platform: string } } }).window.studio.platform = "darwin";
    expect(shortcutLabel(shortcuts.video)).toBe("Cmd Alt V");
  });

  it("matches KeyboardEvent modifiers accurately without false positives", () => {
    const videoEvent = {
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: true,
      key: "v",
      code: "KeyV",
      isComposing: false,
      keyCode: 86,
    } as unknown as KeyboardEvent;

    expect(matchesShortcut(videoEvent, shortcuts.video)).toBe(true);
    expect(matchesShortcut(videoEvent, chatModelShortcut)).toBe(false);

    const modelEvent = {
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      key: "L",
      code: "KeyL",
      isComposing: false,
      keyCode: 76,
    } as unknown as KeyboardEvent;

    expect(matchesShortcut(modelEvent, chatModelShortcut)).toBe(true);
    expect(matchesShortcut(modelEvent, shortcuts.video)).toBe(false);
    expect(matchesShortcut(modelEvent, shortcuts.images)).toBe(false);
  });
});
