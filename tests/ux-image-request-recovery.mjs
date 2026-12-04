import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const { page, state, errors, close } = await fixture();
const button = (name) => page.getByRole("button", { name, exact: true });
const promptBox = page.getByRole("textbox", { name: "Image prompt", exact: true });
const pending = () => page.evaluate(() => JSON.parse(localStorage.getItem("fern-image-pending:v1")));
const draft = "Keep the same image draft after reopening.";
const idle = state.job;

try {
  await page.route("**/api/flux2/generate", async route => {
    const payload = route.request().postDataJSON();
    state.payloads.push(payload);
    state.job = { id: payload.requestId, threadId: payload.thread_id, status: "running", logs: [], output: null, startedAt: Date.now() / 1000 };
    if (state.payloads.length === 1) await route.abort("connectionreset");
    else await route.fulfill({ status: 202, json: { job: state.job } });
  });
  await promptBox.fill(draft);
  await button("Generate image").click();
  await expect(button("Stop generation")).toBeVisible();
  const first = await pending();
  assert.equal(first.id, state.payloads[0].requestId);
  assert.equal(first.threadId, state.payloads[0].thread_id);

  await page.reload();
  await expect(promptBox).toHaveValue(draft, { timeout: 30_000 });
  await expect(button("Stop generation")).toBeVisible();
  assert.equal((await pending()).id, first.id);
  assert.equal(state.payloads.length, 1, "Reload must reattach to the existing request");

  const partial = { ...state.images[0], name: "surviving-render.png", threadId: first.threadId, imageJobId: first.id, prompt: draft };
  state.images.unshift(partial);
  state.imageRequests.set(first.id, { ...state.job, status: "interrupted", output: partial, savedCount: 1 });
  state.job = idle;
  await page.reload();
  await expect(promptBox).toHaveValue(draft, { timeout: 30_000 });
  await expect(button(`Open preview of ${draft}`)).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Image generation was interrupted. 1 image was saved. Generate again to retry.");
  await expect.poll(pending).toBeNull();

  await button("Generate image").click();
  await expect(button("Stop generation")).toBeVisible();
  assert.equal(state.payloads.length, 2);
  assert.notEqual(state.payloads[1].requestId, first.id);
  assert.equal(state.payloads[1].thread_id, first.threadId);
  await expect(page.getByRole("alert")).toHaveCount(0);
  assert.deepEqual(errors, []);
} finally {
  await close();
}
