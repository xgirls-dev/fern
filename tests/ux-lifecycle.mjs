import assert from "node:assert/strict";
import { fixture } from "./ui-fixture.mjs";
const { page, state, errors, dir, close } = await fixture({ sourceModules: true });
const button = (name) => page.getByRole("button", { name, exact: true });
try {
  state.runtime = {
    status: "idle",
    message: "Model loads on first generation",
    logs: [],
  };
  assert.equal(await page.getByRole("dialog").count(), 0);
  await button("Seed settings").click();
  await page.getByRole("textbox", { name: "Seed", exact: true }).fill("123456");
  await page.keyboard.press("Escape");
  await button("Generate image").click();
  assert.equal(state.payloads.at(-1).seed, 123456);
  state.runtime = { status: "loading", message: "Loading model", logs: [] };
  state.job = {
    id: "loading",
    threadId: "study",
    status: "running",
    startedAt: Date.now() / 1000,
    logs: ["Loading model"],
    output: null,
  };
  await page.waitForTimeout(3300);
  assert.equal(await page.getByRole("dialog").count(), 0);
  await button("Library").click();
  await page.locator(".library-grid").waitFor();
  await button("Stop generation").click();
  assert.equal(state.job.status, "cancelled");
  state.runtime = { status: "idle", message: "Ready", logs: [] };
  const selectedPng = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 32;
    canvas.height = 32;
    return canvas.toDataURL("image/png");
  });
  await page.route("**/outputs/audit-2.png*", (route) =>
    route.fulfill({
      contentType: "image/png",
      body: Buffer.from(selectedPng.split(",")[1], "base64"),
    }),
  );
  state.images[1].url = "/outputs/audit-2.png";
  const listing = page.waitForResponse(
    (response) =>
      response.url().includes("/api/flux2/status") &&
      response.url().includes("images=1"),
  );
  await page.evaluate(async () => (await import("/src/lib/api.ts")).invalidateImages());
  await listing;
  const card = page
    .locator(".thumb-wrap")
    .filter({ has: button(/^Review.*audit-2\.png$/) });
  await card.hover();
  await card.getByRole("button", { name: "Image actions for audit-2.png", exact: true }).click();
  await page.getByRole("menu", { name: "Image actions", exact: true }).getByRole("menuitem", { name: "Copy prompt", exact: true }).click();
  await card.getByRole("button", { name: "Image actions for audit-2.png", exact: true }).click();
  await page.getByRole("menu", { name: "Image actions", exact: true }).getByRole("menuitem", { name: "Remix", exact: true }).click();
  await page.locator("#prompt").waitFor();
  assert.equal(
    await page.locator("#prompt").inputValue(),
    "Original image prompt 2",
  );
  await page.locator(".stage-image").waitFor();
  assert.equal(
    await page.locator(".stage-image").getAttribute("alt"),
    "Original image prompt 2",
  );
  await page.waitForTimeout(3300);
  assert.equal(
    await page.locator(".stage-image").getAttribute("alt"),
    "Original image prompt 2",
  );
  await page.locator(".workspace-header").getByRole("button", { name: "Image settings", exact: true }).click();
  const inspectorViews = page.getByRole('group', { name: 'Inspector view' });
  const settingsView = inspectorViews.getByRole('button', { name: 'Next image' });
  const infoView = inspectorViews.getByRole('button', { name: 'Selected image' });
  assert.equal(await settingsView.getAttribute('aria-pressed'), 'true');
  assert.equal(Math.round((await settingsView.boundingBox()).height), 32, 'inspector selectors use the shared control height');
  await infoView.click();
  assert.equal(await infoView.getAttribute('aria-pressed'), 'true');
  await settingsView.click();
  await page.locator("summary").filter({ hasText: "References" }).click();
  assert.equal(
    await page.getByRole("button", { name: /Use Current Output/i }).isEnabled(),
    true,
  );
  await page.getByRole("button", { name: /Use Current Output/i }).click();
  await page.locator(".composer-reference img").waitFor();
  await button("Close image settings").click();
  await page.screenshot({ path: `${dir}/selected-image-seed.png` });
  const title = await page.locator("#create-heading").innerText();
  await button(`Actions for image thread ${title}`).click();
  await page.getByRole("menu", { name: `Actions for ${title}` }).getByRole("menuitem", { name: "Delete", exact: true }).click();
  assert.match(
    await page.locator(".thread-delete-confirm").innerText(),
    /permanently deleted/,
  );
  await button("Delete thread").click();
  await page.waitForTimeout(400);
  assert.equal(state.images.length, 0);
  assert.equal(await page.locator("#prompt").inputValue(), "");
  const workspace = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("fern-threads:v1")),
  );
  assert.equal(workspace.threads.length, 1);
  assert.notEqual(workspace.threads[0].id, "study");
  assert.equal(workspace.threads[0].settings.seed, 42);
  await button("Library").click();
  await page.locator("#library-view").waitFor();
  assert.equal(await page.locator(".thumb-wrap").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: lazy/nonmodal runtime, Stop while viewing Library, composer seed payload, full/copy prompt, persistent image selection, editing access and complete thread deletion.",
  );
} catch (error) {
  await page.screenshot({ path: `${dir}/lifecycle-failure.png` });
  throw error;
} finally {
  await close();
}
