import { useCallback, useEffect, useState } from "react";

export type UiFontPreference = "inter" | "geist";

const KEY = "fern-ui-font:v1";

export function loadUiFontPreference(): UiFontPreference {
  try {
    return localStorage.getItem(KEY) === "inter" ? "inter" : "geist";
  } catch {
    return "geist";
  }
}

export function applyUiFont(font: UiFontPreference): void {
  document.documentElement.dataset.font = font;
}

export function useFontPreference() {
  const [font, setFont] = useState<UiFontPreference>(loadUiFontPreference);

  useEffect(() => {
    applyUiFont(font);
  }, [font]);

  const updateFont = useCallback((next: UiFontPreference) => {
    const normalized: UiFontPreference = next === "inter" ? "inter" : "geist";
    setFont(normalized);
    applyUiFont(normalized);
    try {
      localStorage.setItem(KEY, normalized);
    } catch {
      // Keep the in-session choice if local storage is unavailable.
    }
  }, []);

  return { font, updateFont };
}
