import { memo, useEffect, useId, useState } from "react";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CodeIcon as Code } from "@phosphor-icons/react/dist/csr/Code";
import { CopyIcon as Copy } from "@phosphor-icons/react/dist/csr/Copy";
import { EyeIcon as Eye } from "@phosphor-icons/react/dist/csr/Eye";
import { FlowArrowIcon as FlowArrow } from "@phosphor-icons/react/dist/csr/FlowArrow";
import { useClipboardCopy } from "../hooks/useClipboardCopy";
import { Button } from "./ui/controls";
import "./MermaidBlock.css";

interface MermaidBlockProps {
  source: string;
  streaming: boolean;
}

function currentTheme(): "dark" | "light" {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

let initializedTheme: "dark" | "light" | null = null;
const BLOCKED_SVG_TAGS = new Set(["script", "iframe", "object", "embed", "link", "meta", "base", "form"]);
const DANGEROUS_URI_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i;

function sanitizeMermaidSvg(rawSvg: string): string {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawSvg, "image/svg+xml");
    if (doc.querySelector("parsererror")) {
      throw new Error("Invalid SVG markup");
    }
    const root = doc.documentElement;
    if (!root || root.tagName.toLowerCase() !== "svg") {
      throw new Error("Rendered output is not an SVG element");
    }
    const elements = Array.from(root.querySelectorAll("*"));
    for (const el of elements) {
      const tag = el.localName.toLowerCase();
      if (BLOCKED_SVG_TAGS.has(tag)) {
        el.remove();
        continue;
      }
      if (tag === "style" && el.textContent) {
        el.textContent = el.textContent
          .replace(/@import\b[^;]*;?/gi, "")
          .replace(/expression\s*\([^)]*\)/gi, "")
          .replace(/url\s*\(\s*['"]?\s*(?:https?:|javascript:|data:text\/html)[^)]*\)/gi, "none");
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value;
        if (name.startsWith("on")) {
          el.removeAttribute(attr.name);
        } else if (
          (name === "href" || name === "xlink:href" || name === "src" || name === "action" || name === "formaction")
          && DANGEROUS_URI_RE.test(value)
        ) {
          el.removeAttribute(attr.name);
        } else if (name === "style" && /url\s*\(\s*['"]?\s*(?:https?:|javascript:)|expression\s*\(/i.test(value)) {
          el.removeAttribute(attr.name);
        }
      }
    }
    return new XMLSerializer().serializeToString(root);
  } catch {
    return "";
  }
}

export const MermaidBlock = memo(function MermaidBlock({ source, streaming }: MermaidBlockProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(currentTheme);
  const { copied: copiedSrc, copy: copySrc } = useClipboardCopy(source, "Could not copy diagram source.");
  const { copied: copiedSvg, copy: copySvg } = useClipboardCopy(svg ?? "", "Could not copy SVG.");

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(currentTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (streaming || !source.trim()) return;
    let cancelled = false;
    void (async () => {
      try {
        const mod = await import("mermaid");
        const mermaid = mod.default;
        const dark = theme === "dark";
        if (initializedTheme !== theme) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: "base",
            fontFamily: 'var(--font-sans, "Geist", sans-serif)',
            themeVariables: dark
              ? {
                  background: "#161616",
                  primaryColor: "#222222",
                  primaryTextColor: "#f4f4f4",
                  primaryBorderColor: "#3a3a3a",
                  lineColor: "#7d7d7d",
                  secondaryColor: "#1c1c1c",
                  tertiaryColor: "#191919",
                  noteBkgColor: "#222222",
                  noteTextColor: "#ededed",
                  noteBorderColor: "#3a3a3a",
                  actorBkg: "#222222",
                  actorBorder: "#3a3a3a",
                  actorTextColor: "#f4f4f4",
                  signalColor: "#a3a3a3",
                  signalTextColor: "#f4f4f4",
                }
              : {
                  background: "#ffffff",
                  primaryColor: "#f5f5f5",
                  primaryTextColor: "#171717",
                  primaryBorderColor: "#d4d4d4",
                  lineColor: "#737373",
                  secondaryColor: "#fafafa",
                  tertiaryColor: "#f0f0f0",
                  noteBkgColor: "#f5f5f5",
                  noteTextColor: "#171717",
                  noteBorderColor: "#d4d4d4",
                  actorBkg: "#f5f5f5",
                  actorBorder: "#d4d4d4",
                  actorTextColor: "#171717",
                  signalColor: "#525252",
                  signalTextColor: "#171717",
                },
          });
          initializedTheme = theme;
        }
        const renderId = `fern-mmd-${uid}-${Date.now()}`;
        const result = await mermaid.render(renderId, source.trim());
        const cleanSvg = sanitizeMermaidSvg(result.svg);
        if (!cleanSvg) {
          throw new Error("Rendered Mermaid SVG failed sanitization.");
        }
        if (!cancelled) {
          setSvg(cleanSvg);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setSvg(null);
          setError(err instanceof Error ? err.message : "Could not render Mermaid diagram.");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, streaming, theme, uid]);

  return (
    <div className="text-code-block text-mermaid-block">
      <div className="text-code-toolbar">
        <span className="text-mermaid-label">
          <FlowArrow size={13} aria-hidden="true" />
          Mermaid diagram
        </span>
        <div className="text-code-actions">
          {svg && !streaming && (
            <Button
              variant="ghost"
              aria-label="Open diagram in artifact canvas"
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent("fern-open-artifact", {
                    detail: { language: "svg", source: svg },
                  }),
                );
              }}
            >
              <Eye size={14} aria-hidden="true" />
              Expand
            </Button>
          )}
          {svg && (
            <Button
              variant="ghost"
              aria-pressed={showSource}
              onClick={() => setShowSource((v) => !v)}
            >
              <Code size={14} aria-hidden="true" />
              {showSource ? "Diagram" : "Source"}
            </Button>
          )}
          {svg && (
            <Button
              variant="ghost"
              onClick={() => void copySvg(svg)}
              aria-label={copiedSvg ? "SVG copied" : "Copy SVG"}
            >
              {copiedSvg ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              {copiedSvg ? "Copied SVG" : "SVG"}
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() => void copySrc(source)}
            aria-label={copiedSrc ? "Diagram source copied" : "Copy diagram source"}
          >
            {copiedSrc ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copiedSrc ? "Copied" : "Copy"}
          </Button>
        </div>
      </div>
      {streaming || showSource || !svg ? (
        <div className="text-mermaid-source-wrap">
          {error && !streaming && (
            <div className="text-mermaid-error" role="status" title={error}>
              Diagram syntax preview unavailable — showing source ({error}).
            </div>
          )}
          <pre className="text-mermaid-source"><code>{source}</code></pre>
        </div>
      ) : (
        <div
          className="text-mermaid-canvas"
          role="img"
          aria-label="Rendered Mermaid diagram"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
    </div>
  );
});
