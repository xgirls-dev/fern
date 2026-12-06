import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import { defaultClientConditions, type Plugin } from "vite";

/**
 * Electron bundles Chromium 136+, which natively supports woff2 fonts.
 * Dropping legacy .woff and .ttf fallbacks from KaTeX CSS cuts ~1.1 MB of redundant font assets.
 */
function stripLegacyKaTeXFonts(): Plugin {
  return {
    name: "fern-strip-legacy-katex-fonts",
    enforce: "pre",
    transform(code, id) {
      if (!/katex.*\.css(\?|$)/i.test(id)) return null;
      const cleaned = code.replace(
        /,?\s*url\([^)]+\.(?:woff|ttf)(?:\?[^)]*)?\)\s*format\(["'](?:woff|truetype)["']\)/gi,
        "",
      );
      return cleaned === code ? null : { code: cleaned, map: null };
    },
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ["electron-updater"] })],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/main/index.ts"),
        },
        output: {
          format: "cjs",
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/preload/index.ts"),
        },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    // Markdown is shared with a worker, where its DOM-based decoder cannot run.
    resolve: { conditions: ["worker", ...defaultClientConditions] },
    optimizeDeps: { entries: ["index.html", "src/components/TextMarkdown.tsx", "src/lib/textCodeHighlight.ts"] },
    build: {
      minify: true,
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/renderer/index.html"),
        },
        output: {
          manualChunks(id) {
            if (!id.includes("node_modules")) return undefined;
            // Keep rehype-katex with the Markdown parser and its HAST helpers.
            if (/node_modules[\\/]katex[\\/]/.test(id)) {
              return "vendor-katex";
            }
            if (id.includes("highlight.js") || id.includes("lowlight")) {
              return "vendor-syntax";
            }
            if (
              id.includes("unified") ||
              id.includes("remark-") ||
              id.includes("rehype-") ||
              id.includes("hast-") ||
              id.includes("mdast-") ||
              id.includes("micromark") ||
              id.includes("remend") ||
              id.includes("vfile") ||
              id.includes("unist-")
            ) {
              return "vendor-markdown";
            }
            if (id.includes("@phosphor-icons")) {
              return "vendor-icons";
            }
            if (
              id.includes("@base-ui") ||
              id.includes("@floating-ui") ||
              id.includes("react-dom") ||
              id.includes("scheduler") ||
              /node_modules[\\/]react[\\/]/.test(id)
            ) {
              return "vendor-react";
            }
            return undefined;
          },
        },
      },
    },
    plugins: [stripLegacyKaTeXFonts(), react()],
  },
});
