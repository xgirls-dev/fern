import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const { page, errors, close } = await fixture({
  firstRun: true,
  viewport: { width: 1280, height: 820 },
});

const button = (name) => page.getByRole("button", { name, exact: true });

try {
  // 1. CHAT MASTER COMPOSER
  const chatInput = page.getByRole("textbox", { name: "Message", exact: true });
  await chatInput.waitFor();
  const chatComposer = page.locator(".ui-composer.ui-composer--dock.text-composer");
  await expect(chatComposer).toBeVisible();

  // Upgraded Slash Command popover with header & footer
  await chatInput.fill("/");
  const slashMenu = page.getByRole("listbox", { name: "Slash commands", exact: true });
  await expect(slashMenu).toBeVisible();
  await expect(slashMenu.locator(".ui-composer-popover-header")).toBeVisible();
  await expect(slashMenu.locator(".ui-composer-popover-footer")).toBeVisible();
  await chatInput.press("Escape");
  await expect(slashMenu).toHaveCount(0);

  // Clear draft button appears on non-empty text, clears and restores focus
  await chatInput.fill("Draft to clear");
  const clearChat = button("Clear draft");
  await expect(clearChat).toBeVisible();
  await clearChat.click();
  await expect(chatInput).toHaveValue("");
  await expect(chatInput).toBeFocused();

  // Expand / collapse editor on multi-line chat draft
  await chatInput.fill("Line 1\nLine 2\nLine 3\nLine 4");
  const expandChat = button("Expand editor");
  await expect(expandChat).toBeVisible();
  const compactChatBox = await chatInput.boundingBox();
  await expandChat.click();
  await expect(chatComposer).toHaveClass(/is-expanded/);
  const expandedChatBox = await chatInput.boundingBox();
  assert(
    expandedChatBox.height > compactChatBox.height + 40,
    `Expected expanded chat editor to grow: ${compactChatBox.height} -> ${expandedChatBox.height}`,
  );
  await button("Collapse editor").click();
  await expect(chatComposer).not.toHaveClass(/is-expanded/);

  // Zero focus outline / background shift in both themes
  for (const theme of ["light", "dark"]) {
    if ((await page.locator("html").getAttribute("data-theme")) !== theme) {
      await button("Toggle theme").click();
    }
    const resting = await chatComposer.evaluate((el) => getComputedStyle(el).backgroundColor);
    await chatInput.focus();
    await expect(chatComposer).toHaveCSS("background-color", resting);
    await expect(chatComposer).toHaveCSS("outline-style", "none");
  }
  if ((await page.locator("html").getAttribute("data-theme")) !== "light") {
    await button("Toggle theme").click();
  }

  // 2. IMAGE MASTER COMPOSER
  await page.locator(".sidebar-new-button").click();
  await page.getByRole("menuitem", { name: "Image", exact: true }).click();
  const imageInput = page.getByRole("textbox", { name: "Image prompt", exact: true });
  await imageInput.waitFor();
  const imageComposer = page.locator(".ui-composer.ui-composer--dock.prompt-composer");
  await expect(imageComposer).toBeVisible();

  // Compact single-line height check (< 100px)
  await imageInput.fill("Ceramic vase on oak table");
  const imgBox = await imageComposer.boundingBox();
  assert(imgBox.height < 100, `Image Master Composer 1-line height too tall: ${imgBox.height}`);

  // Prompt modifiers popover toggles ON and OFF cleanly
  await button("Prompt modifiers").click();
  const lightingChip = page.getByRole("button", { name: "Natural daylight", exact: true });
  await expect(lightingChip).toBeVisible();
  await lightingChip.click();
  await expect(imageInput).toHaveValue("Ceramic vase on oak table, soft natural daylight");
  await expect(lightingChip).toHaveAttribute("aria-pressed", "true");
  await lightingChip.click();
  await expect(imageInput).toHaveValue("Ceramic vase on oak table");
  await expect(lightingChip).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");

  // Live spec pill opens Image settings inspector
  const specPill = imageComposer.locator("button.ui-composer-spec-pill");
  await expect(specPill).toBeVisible();
  await specPill.click();
  await expect(page.locator("#generation-inspector")).toBeVisible();

  // Clear prompt button resets and focuses #prompt
  await button("Clear prompt").click();
  await expect(imageInput).toHaveValue("");
  await expect(imageInput).toBeFocused();
  await imageInput.fill("Ceramic vase\nOak table\nWindow light");
  const compactImage = await imageInput.boundingBox();
  await button("Expand editor").click();
  await expect(imageInput).toHaveCSS("field-sizing", "fixed");
  await expect.poll(async () => (await imageInput.boundingBox()).height).toBeGreaterThan(compactImage.height + 40);
  await button("Collapse editor").click();
  await expect.poll(async () => (await imageInput.boundingBox()).height).toBe(compactImage.height);

  // 3. SPEECH MASTER COMPOSER
  await page.locator(".sidebar-new-button").click();
  await page.getByRole("menuitem", { name: "Speech", exact: true }).click();
  const speechInput = page.getByRole("textbox", { name: "Text to speak", exact: true });
  await speechInput.waitFor();
  const speechComposer = page.locator(".ui-composer.ui-composer--embedded.tts-script-composer");
  await expect(speechComposer).toBeVisible();

  await speechInput.fill("Welcome to Fern local studio. Everything stays private on your device.");
  await expect(speechComposer.locator(".ui-composer-metric")).toContainText("11w · ~4s · 70 / 10,000");

  // Delivery presets popover applies direction
  await button("Delivery presets").click();
  await page.getByRole("button", { name: "Warm & calm", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("For example: calm, warm, and measured")).toHaveValue("calm, warm, and measured");

  await button("Clear script").click();
  await expect(speechInput).toHaveValue("");
  await expect(speechInput).toBeFocused();

  // 4. VIDEO MASTER COMPOSER
  await page.locator(".sidebar-new-menu > button").click();
  await page.getByRole("menuitem", { name: "Video", exact: true }).click();
  const videoInput = page.locator("#video-prompt");
  await videoInput.waitFor();
  const videoComposer = page.locator(".ui-composer.ui-composer--embedded.video-prompt-composer");
  await expect(videoComposer).toBeVisible();

  await videoInput.fill("Morning mist over pine trees");
  await expect(videoComposer.locator(".ui-composer-metric")).toContainText("28 / 2,000");
  await button("Camera & motion cues").click();
  const dollyChip = page.getByRole("button", { name: "Slow dolly in", exact: true });
  await dollyChip.click();
  await expect(videoInput).toHaveValue("Morning mist over pine trees, slow smooth dolly in");
  await dollyChip.click();
  await expect(videoInput).toHaveValue("Morning mist over pine trees");
  await page.keyboard.press("Escape");

  await button("Clear motion prompt").click();
  await expect(videoInput).toHaveValue("");
  await videoInput.fill("Pan across the pines\nPause at the bridge\nFollow the river");
  const compactVideo = await videoInput.boundingBox();
  await button("Expand editor").click();
  await expect(videoComposer).toHaveClass(/is-expanded/);
  await expect.poll(async () => (await videoInput.boundingBox()).height).toBeGreaterThan(compactVideo.height + 40);
  await button("Collapse editor").click();
  await expect.poll(async () => (await videoInput.boundingBox()).height).toBe(compactVideo.height);

  assert.deepEqual(errors, []);
  console.log("Master Composer passed across Chat, Image, Speech, and Video (modifiers, telemetry, expand/collapse, clear, slash popover, and zero focus glare).");
} finally {
  await close();
}
