import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { chatModelLoader } from "./chat-model-loader.mjs";
import { fixture } from "./ui-fixture.mjs";

const models = Array.from({ length: 360 }, (_, index) => ({
  id: "model-" + index, name: "Model " + String(index).padStart(4, "0"),
  path: "/models/library/model-" + index + ".gguf", quantization: "Q4_K_M", bytes: 4.5e9,
  format: "gguf", installed: true, blockCount: 28, maxContextSize: 32768,
}));
const variants = models.filter((_, index) => index % 10 === 0).map((model) => ({
  ...model, id: model.id + "-q8", path: model.path.replace(".gguf", "-q8.gguf"), quantization: "Q8_0",
}));
const thread = { id: "text-thread-large-model-library", title: "Large local library", modelId: models[0].id, messages: [] };
const { page, close, errors } = await fixture({
  firstRun: true, textStatus: { models: [...models, ...variants], supportsModelLoad: true, runtimeAvailable: true,
    ggufAvailable: true, job: { id: null, status: "idle" } },
  legacyTextWorkspace: { activeId: thread.id, threads: [thread] },
});

try {
  const titleControl = page.locator(".titlebar-runtime-pill--chat");
  await titleControl.click();
  const dialog = chatModelLoader(page);
  const grid = dialog.getByRole("grid", { name: "Local chat models" });
  const search = dialog.getByRole("combobox", { name: "Search chat models" });
  const activeCell = grid.locator('[role="gridcell"][aria-selected="true"]');
  await expect(grid).toHaveAttribute("aria-rowcount", String(models.length + variants.length));
  await expect(search).toBeFocused();
  await expect.poll(async () => {
    const anchor = await titleControl.boundingBox();
    const popup = await dialog.boundingBox();
    return !!anchor && !!popup && Math.abs(popup.y - (anchor.y + anchor.height + 8)) < 2
      && Math.abs(popup.x + popup.width / 2 - (anchor.x + anchor.width / 2)) < 2;
  }).toBe(true);
  const mountedRows = grid.getByRole("row");
  assert.ok(await mountedRows.count() < 32);

  await search.press("ArrowUp");
  await expect(activeCell).toHaveAccessibleName("Model 0359");
  await expect(activeCell).toBeInViewport();
  await expect(activeCell.getByRole("button")).toBeVisible();
  await expect(grid.getByRole("row").last()).toHaveAttribute("aria-rowindex", "396");

  await search.press("PageUp");
  await expect(activeCell).not.toHaveAccessibleName("Model 0359");
  await expect(activeCell).toBeInViewport();
  const activeId = await search.getAttribute("aria-activedescendant");
  await grid.evaluate((element) => { element.scrollTop = element.scrollHeight / 2; });
  await expect.poll(async () => Number(await mountedRows.first().getAttribute("aria-rowindex"))).toBeGreaterThan(100);
  await expect(search).toHaveAttribute("aria-activedescendant", activeId);
  await expect(activeCell).toHaveAttribute("id", activeId);
  assert.ok(await mountedRows.count() < 32);

  await search.fill("model-359.gguf");
  await expect(grid).toHaveAttribute("aria-rowcount", "1");
  await expect(activeCell).toHaveAccessibleName("Model 0359");
  await expect(activeCell).toBeInViewport();
  await search.press("Shift+Enter");
  await expect(dialog.getByText("Model 0359", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Back to chat models", exact: true }).click();
  await expect(search).toBeFocused();
  await search.fill("q8 0");
  await expect(grid).toHaveAttribute("aria-rowcount", String(variants.length));
  await expect(activeCell).toHaveAccessibleDescription(/Q8_0/);
  await page.setViewportSize({ width: 425, height: 640 });
  await expect.poll(async () => {
    const popup = await dialog.boundingBox();
    return !!popup && popup.x >= 15 && popup.x + popup.width <= 410;
  }).toBe(true);
  assert.deepEqual(errors, []);
  console.log("Large model picker keeps search, scrolling, keyboard selection and accessible row positions intact.");
} finally {
  await close();
}
