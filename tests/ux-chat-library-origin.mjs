import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const sourceThread = "text-thread-library-source";
const copyThread = "text-thread-library-copy";
const createdAt = 1_760_000_000_000;
const prompt = "Two renders with one prompt";
const image = (name, subject = prompt) => ({
  name, originThreadId: sourceThread, prompt: subject, modelLabel: "Klein 4B", width: 512, height: 512,
});
const first = image("source-first.png");
const second = image("source-second.png");
const retry = image("source-retry.png", "Poster from another response");
const archived = image("source-archived.png", "Poster from the earlier conversation");
const formerPrompt = image("source-prompt-version.png", "Poster from an earlier prompt");
const orphan = image("source-orphan.png", "Poster with a removed reply");
const user = (id, content) => ({ id, role: "user", content, createdAt });
const reply = (id, content, images) => ({
  id, role: "assistant", status: "complete", content, createdAt,
  ...(images.length ? { generatedImage: images[0], generatedImages: images } : {}),
});
const current = { ...reply("reply", "Both images are ready.", [first, second]),
  alternatives: [{ ...reply("retry", "This is the earlier response.", [retry]), createdAt: createdAt - 1 }] };
const history = { activeId: copyThread, secondaryId: sourceThread, activePane: "primary", threads: [
  {
    id: sourceThread, title: "Originating chat", draft: "Keep the original draft.", updatedAt: createdAt,
    messages: [
      user("request", prompt), current,
      ...Array.from({ length: 160 }, (_, i) => user(`history-${i}`, `A later prompt ${i}.`)),
      { ...user("edited-request", "Current prompt"), promptAlternatives: [{
        id: "prior-prompt", content: "The original prompt before editing.", createdAt,
        response: reply("prior-prompt-reply", "The original prompt's response.", [formerPrompt]),
      }] },
      reply("latest", "The newest reply stays selected.", []),
    ],
    versions: [{ id: "earlier", label: "Earlier conversation", messages: [
      user("archive-request", "Put a poster in the archive."),
      reply("archive-reply", "The archived answer is still here.", [archived]),
    ] }],
  },
  {
    id: copyThread, title: "Copied chat", draft: "The other pane keeps its draft.", updatedAt: createdAt + 1,
    sourceThreadId: sourceThread, messages: [user("request", prompt), current],
  },
] };

const { page, state, close, errors } = await fixture({ legacyTextWorkspace: history, imageCount: 1 });
try {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const all = [first, second, retry, archived, formerPrompt, orphan];
  const svg = state.images[0].url;
  state.images = all.map((item, index) => ({
    ...item, url: svg, threadId: sourceThread, mtime: createdAt + index,
    ...(item === archived && { unavailable: true }),
  }));
  for (const item of all) {
    await page.route(`**/outputs/${item.name}*`, (route) => item === archived
      ? route.fulfill({ status: 404 })
      : route.fulfill({
        contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="green"/></svg>',
      }));
  }
  const openLibrary = async () => {
    await button("Library").click();
    await button("Images 6").click();
  };
  const openSource = (item) => button(`Open original chat for ${item.prompt} · ${item.name}`).press("Enter");
  const original = page.locator('[data-chat-pane="secondary"]');
  const copied = page.locator('[data-chat-pane="primary"]');
  const originalDraft = original.getByRole("textbox", { name: "Message", exact: true });
  const card = (item) => original.locator(`[data-chat-message="reply"] [data-chat-image="${item.name}"]`);

  await page.setViewportSize({ width: 864, height: 576 });
  await openLibrary();
  await expect(button(`Open original chat for ${orphan.prompt} · ${orphan.name}`)).toHaveCount(0);
  await openSource(second);
  await expect(card(second).getByRole("button", { name: `Review image 2: ${prompt}` })).toBeFocused();
  await expect(card(second)).toBeInViewport();
  await expect(originalDraft).toHaveValue("Keep the original draft.");
  await expect(page.getByRole("dialog", { name: "Image source" })).toHaveCount(0);
  await original.getByRole("button", { name: "Previous response version", exact: true }).click();
  await expect(card(retry).getByRole("img")).toBeVisible();

  await openLibrary();
  await openSource(first);
  await expect(card(first).getByRole("button", { name: `Review image 1: ${prompt}` })).toBeFocused();

  const earlier = [
    { item: retry, label: "Earlier response", text: "This is the earlier response.", prompt, missing: false },
    { item: formerPrompt, label: "Earlier prompt", text: "The original prompt's response.", prompt: "The original prompt before editing.", missing: false },
    { item: archived, label: "Earlier conversation", text: "The archived answer is still here.", prompt: "Put a poster in the archive.", missing: true },
  ];
  for (const entry of earlier) {
    await openLibrary();
    await openSource(entry.item);
    const dialog = page.getByRole("dialog", { name: "Image source", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`${entry.label} · ${entry.item.name}`);
    await expect(dialog).toContainText(entry.text);
    await expect(dialog).toContainText(entry.prompt);
    const artifact = dialog.locator(`[data-chat-image="${entry.item.name}"]`);
    if (entry.missing) await expect(artifact.getByText(/Image unavailable/)).toBeVisible();
    else await expect(artifact.getByRole("img")).toBeVisible();
    await dialog.getByRole("button", { name: "Back to chat", exact: true }).press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(originalDraft).toBeFocused();
    await expect(originalDraft).toHaveValue("Keep the original draft.");
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(copied.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("The other pane keeps its draft.");
  const workspace = await savedTextWorkspace(page);
  const saved = workspace.threads.find((thread) => thread.id === sourceThread);
  assert.equal(saved.messages.at(-1).id, "latest");
  assert.equal(saved.messages[1].id, "reply");
  assert.equal(saved.messages[1].alternatives[0].id, "retry");
  assert.equal(saved.versions[0].id, "earlier");
  assert.equal(state.textRequests.length, 0);
  assert.deepEqual(errors, []);
  console.log("Library opens the precise Chat image and previews earlier sources while preserving the original chat and split drafts.");
} finally {
  await close();
}
