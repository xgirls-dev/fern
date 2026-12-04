import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const active = "text-thread-renderer-dependency-proof";
const fence = "`".repeat(3);
const content = [
  "Inline math $E=mc^2$.",
  "$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$",
  `${fence}mermaid\nflowchart LR\n  A[Input] --> B[Review]\n${fence}`,
  `${fence}html\n<main><h1>Local artifact preview</h1></main>\n${fence}`,
].join("\n\n");

const { page, errors, close } = await fixture({
  firstRun: true,
  textStatus: {
    models: [{ id: "local", name: "Local model", installed: true, format: "gguf" }],
    ggufAvailable: true, supportsJobPolling: true, job: { id: null, status: "idle" },
  },
  legacyTextWorkspace: { activeId: active, threads: [{
    id: active, title: "Renderer check", modelId: "local", messages: [
      { id: "prompt", role: "user", content: "Show an equation, chart, and preview.", createdAt: 1 },
      { id: "response", role: "assistant", content, status: "complete", createdAt: 2 },
    ],
  }] },
});

try {
  const reply = page.getByRole("article", { name: "Model response", exact: true });
  await expect(reply.locator(".katex math")).toHaveCount(2, { timeout: 20_000 });
  await expect(reply.locator(".katex-display")).toHaveCount(1);
  await expect(reply.locator(".katex-error")).toHaveCount(0);
  const diagram = reply.getByRole("img", { name: "Rendered Mermaid diagram", exact: true });
  await expect(diagram.locator("svg")).toBeVisible({ timeout: 30_000 });
  await expect(diagram).toContainText("Review");
  await reply.getByRole("button", { name: "Preview html artifact", exact: true }).click();
  const frame = page.frameLocator('iframe[title="Interactive artifact preview"]');
  await expect(frame.getByRole("heading", { name: "Local artifact preview", exact: true })).toBeVisible({ timeout: 20_000 });
  assert.deepEqual(errors, []);
  console.log("Built renderer displayed inline and block math, Mermaid, and sandboxed HTML.");
} finally {
  await close();
}
