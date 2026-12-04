import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const longModelName = "Local engineering assistant · Quantized multilingual checkpoint · project-notes-with-extended-context-" + "v2".repeat(24);
const { page, state, errors, dir, close } = await fixture({
  firstRun: true,
  textStatus: {
    models: [
      { id: "local", name: "Local model", installed: true, format: "gguf", supportsReasoning: true },
      { id: "missing", name: "Missing model", installed: false, format: "gguf" },
      ...Array.from({ length: 20 }, (_, index) => ({
        id: `installed-${index}`, name: `Installed model ${index + 1}`, installed: true, format: "gguf",
      })),
      { id: "long-model", name: longModelName, installed: true, format: "gguf" },
    ],
    ggufAvailable: true, job: { id: null, status: "idle" },
  },
});
const button = (name) => page.getByRole("button", { name, exact: true });
const mode = page.getByRole("combobox", { name: "Response mode" });
const options = page.getByRole("listbox");
const composer = page.getByRole("textbox", { name: "Message", exact: true });

try {
  const sidebarToggle = button("Collapse sidebar");
  const commands = page.getByRole("button", { name: "Commands Ctrl K", exact: true });
  await sidebarToggle.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: "Toggle sidebar · Ctrl B" })).toBeVisible();
  await page.mouse.move(0, 0);
  await sidebarToggle.press("Tab");
  await expect(button("Chat models: Local model")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(commands).toBeFocused();
  await expect(page.getByRole("tooltip").filter({ hasText: "Open command palette · Ctrl K" })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(button("Toggle theme")).toBeFocused();
  await expect(page.getByRole("tooltip").filter({ hasText: "Switch to dark theme" })).toBeVisible();
  await expect(page.locator(".titlebar button[title]")).toHaveCount(0);
  await expect(mode).toHaveText("Instant");
  await mode.focus();
  await page.keyboard.press("ArrowDown");
  await expect(options).toBeVisible();
  await expect(options.getByRole("option", { name: "Instant" })).toHaveAttribute("aria-selected", "true");
  await page.screenshot({ path: `${dir}/chat-select-keyboard.png` });
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(mode).toHaveText("Reasoning");
  await expect(mode).toBeFocused();

  await mode.press("Space");
  await expect(options).toBeVisible();
  await page.keyboard.press("Home");
  await page.keyboard.press("Escape");
  await expect(options).toHaveCount(0);
  await expect(mode).toHaveText("Reasoning");
  await expect(mode).toBeFocused();
  await expect(page.locator("select")).toHaveCount(0);

  await button("Settings").hover();
  await expect(page.getByRole("tooltip").filter({ hasText: /Settings · (Ctrl|Cmd) ,/ })).toBeVisible();
  const modelButton = button("Chat models: Local model");
  await modelButton.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: /^Chat model loader · Ctrl Shift L$/ })).toBeVisible();
  await modelButton.press("Enter");
  const loader = page.getByRole("dialog", { name: "Chat model loader" });
  const search = loader.getByRole("combobox", { name: "Search chat models" });
  await expect(search).toBeFocused();
  const localModel = loader.getByRole("gridcell", { name: "Local model", exact: true });
  const missingModel = loader.getByRole("gridcell", { name: "Missing model", exact: true });
  await expect(localModel).toHaveAttribute("aria-selected", "true");
  await expect(missingModel).toHaveAccessibleDescription(/Files unavailable/);
  const scroller = loader.getByRole("grid", { name: "Local chat models" });
  const browse = loader.getByRole("button", { name: "Browse models", exact: true });
  const footerBefore = await browse.boundingBox();
  await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  const footerAfter = await browse.boundingBox();
  assert(footerBefore && footerAfter && Math.abs(footerBefore.y - footerAfter.y) < 1);
  await search.fill("missing");
  await expect(missingModel).toHaveAttribute("aria-selected", "true");
  state.textStatus.models[1].installed = true;
  await expect(missingModel).toHaveAccessibleDescription(/Ready to load/, { timeout: 10_000 });
  await expect(search).toBeFocused();
  state.textStatus.models.splice(1, 1);
  await expect(missingModel).toHaveCount(0, { timeout: 10_000 });
  await expect(loader.getByText("No models match your search.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(loader).toHaveCount(0);
  await expect(modelButton).toBeFocused();
  await button("New chat").hover();
  await expect(page.locator(".ui-tooltip")).toHaveText("New chat");
  await expect(page.locator(".ui-tooltip")).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(page.locator(".ui-tooltip")).toHaveCount(0);
  await button("Open split chat").focus();
  await page.keyboard.press("Tab");
  await expect(button("New chat")).toBeFocused();
  await expect(page.locator(".ui-tooltip")).toHaveText("New chat");
  await composer.fill("Keep the selected mode.");
  await button("Attach documents").hover();
  await expect(page.getByText("Attach documents for this chat", { exact: true })).toBeVisible();
  await button("Send message").click();
  assert.equal(state.textRequests[0].mode, "reasoning");
  await expect(mode).toBeDisabled();

  state.textStatus.job = { ...state.textStatus.job, status: "complete", partialText: "A complete reply.",
    partialReasoning: "Check that the controls are consistent." };
  const response = page.getByRole("article", { name: "Model response" });
  const copy = response.getByRole("button", { name: "Copy message", exact: true });
  const actions = response.getByRole("button", { name: "More message actions" });
  const reasoning = response.locator(".ui-disclosure");
  const reasoningTrigger = reasoning.locator("summary");
  await response.focus();
  await page.keyboard.press("Tab");
  await expect(reasoningTrigger).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(copy).toBeFocused();
  await expect(page.locator(".ui-tooltip").filter({ hasText: /^Copy message$/ })).toBeVisible();
  await copy.blur();
  await actions.hover();
  const menuHint = page.locator(".ui-tooltip").filter({ hasText: /^More message actions$/ });
  await expect(menuHint).toBeVisible();
  await actions.press("ArrowDown");
  const menu = page.getByRole("menu", { name: "Message actions" });
  await expect(menu).toBeVisible();
  await expect(menuHint).toBeHidden();
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(actions).toBeFocused();

  await reasoningTrigger.press("Enter");
  await expect(reasoning).toHaveAttribute("open", "");
  await expect(reasoning.getByText("Check that the controls are consistent.")).toBeVisible();
  await expect(reasoningTrigger).toBeFocused();
  await reasoningTrigger.press("Space");
  await expect(reasoning).not.toHaveAttribute("open");
  await expect(reasoningTrigger).toBeFocused();

  await button("Duplicate chat").hover();
  await expect(page.getByRole("tooltip").filter({ hasText: /^Duplicate chat$/ })).toBeVisible();
  await button("Collapse sidebar").click();
  const threadSwitcher = button("Open text thread");
  await threadSwitcher.hover();
  await expect(page.getByRole("tooltip").filter({ hasText: /^Open text thread$/ })).toBeVisible();
  await threadSwitcher.press("ArrowDown");
  const threadPicker = page.getByRole("dialog", { name: "Search chats", exact: true });
  await expect(threadPicker.getByRole("searchbox", { name: "Find a chat", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(threadPicker).toHaveCount(0);
  await expect(threadSwitcher).toBeFocused();
  await button("Expand sidebar").click();
  await button("Chat settings").press("Enter");
  const settings = page.getByRole("complementary", { name: "Chat settings panel" });
  const views = settings.getByRole("group", { name: "Chat inspector views" });
  await expect(views.getByRole("button", { name: "Response", exact: true })).toHaveAttribute("aria-pressed", "true");
  await button("Configure chat model").click();
  const advanced = loader.locator(".ui-disclosure--section", { hasText: "Advanced model loading" });
  await advanced.locator("summary").press("Enter");
  await expect(advanced).toHaveAttribute("open", "");
  const precision = loader.getByRole("combobox", { name: "KV key precision" });
  await expect(precision).toHaveText("Runtime default");
  await precision.press("ArrowDown");
  await expect(options).toBeVisible();
  await expect(options.getByRole("option", { name: "Runtime default", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(options).toHaveCount(0);
  await expect(loader).toBeVisible();
  await expect(precision).toBeFocused();
  await expect(precision).toHaveText("Runtime default");
  await expect(advanced).toHaveAttribute("open", "");
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${dir}/chat-disclosure-keyboard.png` });
  await button("Close chat model loader").click();
  const imageView = views.getByRole("button", { name: "Image", exact: true });
  await imageView.press("Space");
  await expect(imageView).toHaveAttribute("aria-pressed", "true");
  await expect(imageView).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(button("Chat settings")).toBeFocused();

  await page.setViewportSize({ width: 768, height: 740 });
  await button("Toggle theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await modelButton.press("Enter");
  await search.fill(longModelName.slice(0, 24));
  const lastModel = loader.getByRole("gridcell", { name: longModelName, exact: true });
  await expect(lastModel).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => lastModel.evaluate((option) => {
    const label = option.querySelector("strong");
    const list = option.closest("[role=grid]");
    const viewport = list.getBoundingClientRect();
    return label.scrollWidth > label.clientWidth &&
      list.scrollWidth <= list.clientWidth && viewport.left >= 0 && viewport.right <= window.innerWidth;
  })).toBe(true);
  await page.screenshot({ path: `${dir}/chat-select-long-options-dark.png` });
  await page.keyboard.press("Escape");
  await expect(modelButton).toBeFocused();
  await button("Chat settings").press("Enter");
  const sampling = settings.locator(".ui-disclosure--section", { hasText: "Advanced sampling" });
  await sampling.locator("summary").press("Space");
  await expect(sampling).toHaveAttribute("open", "");
  await expect(sampling.locator(".ui-disclosure-caret")).toHaveCSS("transform", "matrix(0, 1, -1, 0, 0, 0)");
  await expect(sampling.getByLabel("Top K", { exact: true })).toBeVisible();
  await page.screenshot({ path: `${dir}/chat-disclosure-compact-dark.png` });
  assert.deepEqual(errors, []);
  console.log("Shared select, menu, tooltip, disclosure, and segmented controls support keyboard navigation and focus through model availability updates.");
} finally {
  await close();
}
