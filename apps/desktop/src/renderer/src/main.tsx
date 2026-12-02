import "./styles/layers.css";
import { StrictMode, lazy, Suspense, useState } from "react";
import { createRoot } from "react-dom/client";
import { IconContext } from "@phosphor-icons/react/dist/lib/context";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Button } from "./components/ui/controls";
const App = lazy(() => import("./App").then((m) => ({ default: m.App })));
const QuickChatOverlay = lazy(() =>
  import("./components/QuickChatOverlay").then((m) => ({ default: m.QuickChatOverlay })),
);
import "@fontsource-variable/inter/opsz.css";
import "@fontsource-variable/geist/wght.css";
import "@fontsource-variable/geist-mono/wght.css";
import { applyUiFont, loadUiFontPreference } from "./hooks/useFontPreference";
import "./styles/globals.css"; 
import "./styles/studio.css";
import "./styles/design-system.css";

const ICON_CONTEXT = { size: 16, weight: "regular" as const };

document.documentElement.dataset.platform = window.studio.platform;
applyUiFont(loadUiFontPreference());
if (document.documentElement.dataset.theme !== "dark" && document.documentElement.dataset.theme !== "light") {
  let initialTheme: "dark" | "light" =
    window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  try {
    const saved =
      localStorage.getItem("fern-studio-settings:v3") ??
      localStorage.getItem("fern-settings:v1");
    if (saved) {
      const parsed = JSON.parse(saved) as { theme?: string };
      if (parsed?.theme === "dark" || parsed?.theme === "light") initialTheme = parsed.theme;
    }
  } catch {
    // Ignore storage read issues.
  }
  document.documentElement.dataset.theme = initialTheme;
}

function RestoreFailure() {
  const [returning, setReturning] = useState(false);
  const [error, setError] = useState(false);
  const returnToWorkspace = async () => {
    setReturning(true);
    setError(false);
    try { await window.studio.returnFromFailedRestore(); }
    catch { setReturning(false); setError(true); }
  };
  return <main className="dashboard-loading">
    <div role="alert">Fern could not open this backup. Your previous workspace is still available.</div>
    <Button variant="secondary" disabled={returning} onClick={() => void returnToWorkspace()}>Return to previous workspace</Button>
    {error && <p role="alert">Could not reopen the workspace. Try again.</p>}
  </main>;
}

const isQuickChatMode =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("mode") === "quick-chat";

const root = createRoot(document.getElementById("root")!);
const openApp = () => root.render(
  <StrictMode>
    <IconContext.Provider value={ICON_CONTEXT}>
      <ErrorBoundary scope={isQuickChatMode ? "Quick-Chat" : "Fern"}>
        {isQuickChatMode ? (
          <Suspense fallback={<div className="dashboard-loading" />}>
            <QuickChatOverlay />
          </Suspense>
        ) : (
          <Suspense fallback={<div className="dashboard-loading" role="status">Starting Fern…</div>}>
            <App />
          </Suspense>
        )}
      </ErrorBoundary>
    </IconContext.Provider>
  </StrictMode>,
);

if (window.studio.hasWorkspaceSeed === true) {
  root.render(<div className="dashboard-loading" role="status">Restoring workspace…</div>);
  void import("./lib/workspaceBackup").then(({ restoreWorkspaceSeed }) => restoreWorkspaceSeed()).then(openApp, () => {
    root.render(<RestoreFailure />);
  });
} else {
  openApp();
}
