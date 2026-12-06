import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const { page, errors, close } = await fixture({
  builtRenderer: true,
  firstRun: true,
  viewport: { width: 1280, height: 820 },
});

const button = (name) => page.getByRole("button", { name, exact: true });

try {
  // 1. Unified compact 44px workspace header in Chat
  const chatInput = page.getByRole("textbox", { name: "Message", exact: true });
  await chatInput.waitFor();
  const headerBox = await page.locator(".workspace-header.text-header").boundingBox();
  assert(headerBox && headerBox.height <= 48, `Expected compact ~44px header, got ${headerBox?.height}px`);

  // 2. Keyboard Shortcut Sheet (Ctrl+/) + Escape close
  await page.keyboard.press("Control+/");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);

  // 3. Slash command /persona:engineer applies persona cleanly
  await chatInput.fill("/persona");
  const slashMenu = page.getByRole("listbox", { name: "Slash commands", exact: true });
  await expect(slashMenu).toBeVisible();
  const engineerItem = slashMenu.getByRole("option", { name: /persona:engineer/i });
  await expect(engineerItem).toBeVisible();
  await engineerItem.click();
  await expect(chatInput).toHaveValue("");

  // 3b. Custom Persona Manager dialog (/persona:manage) creates and persists custom persona
  await chatInput.fill("/persona:manage");
  await expect(slashMenu).toBeVisible();
  await slashMenu.getByRole("option", { name: /persona:manage/i }).click();
  const personaDialog = page.getByRole("dialog", { name: "Chat Personas" });
  await expect(personaDialog).toBeVisible();
  await personaDialog.getByLabel("Name").fill("Rust Reviewer");
  await personaDialog.getByLabel("Slash slug").fill("rust");
  await personaDialog.getByLabel("System prompt").fill("Review Rust code concisely.");
  await personaDialog.getByRole("button", { name: "Save & apply" }).click();
  await expect(personaDialog).toHaveCount(0);

  // 4. Chat Tools popover (Web search grounding + Local MCP servers) + Voice Mic button
  const voiceBtn = button("Voice dictation");
  await expect(voiceBtn).toBeVisible();
  await page.evaluate(() => {
    window.voiceTest = { errorName: "NotAllowedError", browserStarts: 0, microphoneRequests: 0 };
    navigator.mediaDevices.getUserMedia = () => new Promise((_, reject) => {
      window.voiceTest.microphoneRequests += 1;
      window.voiceTest.rejectMicrophone = () => reject(new DOMException("Test microphone unavailable", window.voiceTest.errorName));
    });
    window.SpeechRecognition = class {
      start() { window.voiceTest.browserStarts += 1; }
    };
    window.webkitSpeechRecognition = window.SpeechRecognition;
  });
  await voiceBtn.press("Enter");
  const openingMicrophone = button("Opening microphone");
  await expect(openingMicrophone).toBeFocused();
  await expect(openingMicrophone).toHaveAttribute("aria-busy", "true");
  await expect(openingMicrophone).toBeDisabled();
  await expect(openingMicrophone.locator("svg.spinner")).toHaveCSS("width", "14px");
  await expect(openingMicrophone.locator("svg.spinner")).toHaveCSS("animation-name", "none");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+Shift+M");
  assert.equal(await page.evaluate(() => window.voiceTest.microphoneRequests), 1);
  await page.evaluate(() => window.voiceTest.rejectMicrophone());
  await expect(page.getByText("Allow microphone access in system settings to use local dictation.", { exact: true })).toBeVisible();
  await expect(voiceBtn).toBeFocused();
  await expect(voiceBtn).toHaveAttribute("aria-pressed", "false");
  await page.evaluate(() => { window.voiceTest.errorName = "NotFoundError"; });
  await voiceBtn.press("Enter");
  await expect(openingMicrophone).toBeVisible();
  await page.evaluate(() => window.voiceTest.rejectMicrophone());
  await expect(page.getByText("Connect a microphone to use local dictation.", { exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => window.voiceTest.browserStarts), 0);
  const toolsBtn = button("Chat tools and MCP servers");
  await expect(toolsBtn).toBeVisible();
  await toolsBtn.click();
  const webChip = page.getByRole("button", { name: "Web search", exact: true });
  await expect(webChip).toBeVisible();
  await webChip.click();
  await expect(webChip).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  const voiceModeBtn = button("Enable read replies aloud");
  await expect(voiceModeBtn).toBeVisible();
  await voiceModeBtn.click();
  const voiceBanner = page.getByRole("region", { name: "Voice mode status" });
  await expect(voiceBanner).toBeVisible();
  await voiceBanner.getByRole("button", { name: "Exit", exact: true }).click();
  await expect(voiceBanner).toHaveCount(0);

  // 5. Pasted URL auto-fetch chip appears cleanly in composer
  await chatInput.fill("Summarize https://example.com/docs please");
  const urlRegion = page.getByRole("region", { name: "Fetch pasted URL" });
  await expect(urlRegion).toBeVisible();
  await expect(urlRegion).toContainText("example.com");
  await chatInput.fill("");
  await expect(urlRegion).toHaveCount(0);

  // 6. Structured output (JSON Schema) disclosure inside Chat settings + reload persistence
  await button("Chat settings").click();
  const schemaSummary = page.getByText("Structured output (JSON Schema)", { exact: true });
  await expect(schemaSummary).toBeVisible();
  await schemaSummary.click();
  const schemaBox = page.getByLabel("JSON Schema (GGUF strict grammar)");
  await expect(schemaBox).toBeVisible();
  await schemaBox.fill('{"type":"object","properties":{"ok":{"type":"boolean"}}}');
  await button("Chat settings").click();

  // Wait briefly for debounced persistence, then reload and confirm webGrounding + jsonSchemaText survive!
  await page.waitForTimeout(350);
  await page.reload();
  await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
  await button("Chat tools and MCP servers").click();
  await expect(page.getByRole("button", { name: "Web search", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await button("Chat settings").click();
  await page.getByText("Structured output (JSON Schema)", { exact: true }).click();
  await expect(page.getByLabel("JSON Schema (GGUF strict grammar)")).toHaveValue(
    '{"type":"object","properties":{"ok":{"type":"boolean"}}}',
  );
  await button("Chat settings").click();

  // 6b. Storage view resilience (never crashes even on minimal mock payload)
  await page.locator(".studio-sidebar").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-rail").getByRole("button", { name: "Local data", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Local data" })).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("c");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();

  // 7. Start model comparison from an ordinary split chat.
  await button("Open split chat").click();
  const newSplitBtn = page.getByRole("button", { name: /New chat/i }).last();
  if (await newSplitBtn.isVisible().catch(() => false)) {
    await newSplitBtn.click();
  }
  const arenaBar = page.getByRole("region", { name: "Split arena controls" });
  await expect(arenaBar).toHaveCount(0);
  const compare = button("Compare models");
  await compare.press("Enter");
  await expect(arenaBar).toBeVisible();
  await expect(compare).toHaveAttribute("aria-pressed", "true");
  const arenaPrompt = page.getByRole("textbox", { name: "Arena broadcast prompt", exact: true });
  await expect(arenaPrompt).toBeFocused();
  await arenaPrompt.fill("Keep this comparison draft.");
  await compare.press("Enter");
  await expect(arenaBar).toHaveCount(0);
  await expect(compare).toBeFocused();
  await compare.press("Enter");
  await expect(arenaPrompt).toHaveValue("Keep this comparison draft.");
  await expect(button("Broadcast prompt to both panes")).toBeDisabled();
  await expect(arenaPrompt).toHaveAccessibleDescription("Choose a ready model in both chats.");
  await arenaPrompt.press("Enter");
  await expect(arenaPrompt).toHaveValue("Keep this comparison draft.");
  await arenaBar.getByRole("button", { name: "Keep Left" }).click();
  await expect(arenaBar).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeFocused();

  // 8. G-Chord navigation: G then X -> Developer (1-Click MCP Recipes)
  await page.locator(".text-conversation").click();
  await page.keyboard.press("g");
  await page.keyboard.press("x");
  await expect(page.getByText("1-Click local recipes")).toBeVisible();
  await expect(page.getByRole("button", { name: "Filesystem", exact: true })).toBeVisible();

  // 9. G-Chord navigation: G then P -> Preferences (System Tray toggle + 1-Click Whisper STT)
  await page.keyboard.press("g");
  await page.keyboard.press("p");
  await expect(page.getByText("Keep running in system tray")).toBeVisible();
  await expect(page.getByText("Local Voice Dictation (Whisper CPU)")).toBeVisible();

  // 9b. G-Chord navigation: G then D -> Model Deck (Speculative Decoding Draft Pairing)
  await page.keyboard.press("g");
  await page.keyboard.press("d");
  await expect(page.getByRole("region", { name: "Speculative decoding" })).toBeVisible();

  // 10. G-Chord navigation back to Chat: G then C
  await page.keyboard.press("g");
  await page.keyboard.press("c");
  await expect(chatInput).toBeVisible();

  // 10b. Interactive JS Artifact Runner executes sandboxed script and captures console output
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("fern-open-artifact", {
      detail: { language: "js", source: "console.log('fern-sandbox-ok');" },
    }));
  });
  const artifactCanvas = page.getByRole("complementary", { name: "Interactive artifact canvas" });
  await expect(artifactCanvas).toBeVisible();
  const consoleRegion = artifactCanvas.getByRole("region", { name: "Artifact console output" });
  await expect(consoleRegion).toBeVisible();
  await expect(consoleRegion).toContainText("fern-sandbox-ok");
  await artifactCanvas.getByRole("button", { name: "Close artifact preview" }).click();
  await expect(artifactCanvas).toHaveCount(0);

  // 11. Quick-Chat Overlay (?mode=quick-chat) initializes theme tokens cleanly
  const qcUrl = new URL(page.url());
  qcUrl.searchParams.set("mode", "quick-chat");
  await page.goto(qcUrl.toString());
  await page.waitForSelector(".quick-chat-shell");
  const qcTheme = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    bg: getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
  }));
  assert(qcTheme.theme === "dark" || qcTheme.theme === "light", `Quick-Chat theme must be dark or light, got ${qcTheme.theme}`);
  assert(qcTheme.bg.length > 0, `Quick-Chat --background token must be populated, got "${qcTheme.bg}"`);

  assert.deepEqual(errors, [], `Unexpected console/page errors: ${errors.join("; ")}`);
  console.log("PASS ux-chat-tools-and-shortcuts");
} finally {
  await close();
}
