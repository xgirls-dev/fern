import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture } from "./ui-fixture.mjs";

const { page, state, errors, dir, close } = await fixture({threadCount: 2});
const prompt = "Keep Image 1 left of Image 2 and use the colors of Image 3.";
const button = (name) => page.getByRole("button", { name, exact: true });
const generate = button("Generate image");
const promptBox = page.getByRole("textbox", { name: "Image prompt", exact: true });
const chips = page.locator(".composer-reference");
const sourceFiles = ["left.png", "middle.png", "colors.png"];

async function changeReferences(action) {
  await page.evaluate((action) => new Promise((resolve, reject) => {
    const open = indexedDB.open("fern-thread-references", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("images", "readwrite");
      const store = transaction.objectStore("images");
      if (action === "delete") store.delete("study");
      else {
        const request = store.get("study");
        request.onsuccess = () => {
          const refs = request.result;
          refs[1].dataUrl = "data:image/png;base64,QUJD";
          store.put(refs, "study");
        };
      }
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onabort = () => { db.close(); reject(transaction.error); };
    };
  }), action);
}

try {
  const bitmaps = await page.evaluate((colors) => colors.map((color) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 16;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 16, 16);
    return canvas.toDataURL("image/png");
  }), ["red", "green", "blue", "purple"]);
  const file = (name, index) => ({ name, mimeType: "image/png", buffer: Buffer.from(bitmaps[index].split(",")[1], "base64") });
  await promptBox.fill(prompt);
  await page.getByLabel("Reference image file").setInputFiles(sourceFiles.map(file));
  await expect(chips.locator("small")).toHaveText(sourceFiles);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("fern-threads:v1")).threads
    .find(({ id }) => id === "study").referenceLabel)).toBe("3 reference images");

  await changeReferences("corrupt");
  await page.reload();
  await expect(promptBox).toHaveValue(prompt, { timeout: 30_000 });
  await expect(chips.locator("strong")).toHaveText(["Image 1", "Image 2 unavailable", "Image 3"]);
  await expect(chips.locator("small")).toHaveText(sourceFiles);
  await expect(generate).toBeDisabled();
  await promptBox.press("Control+Enter");
  assert.equal(state.payloads.length, 0);
  await page.screenshot({ path: `${dir}/image-reference-unavailable.png` });

  await page.locator('.sidebar-thread-button[data-thread-id="thread-1"]').click();
  await expect(chips).toHaveCount(0);
  await page.locator('.sidebar-thread-button[data-thread-id="study"]').click();
  await expect(chips.nth(1).locator("strong")).toHaveText("Image 2 unavailable");
  const [picker] = await Promise.all([page.waitForEvent("filechooser"), button("Replace reference 2").click()]);
  assert.equal(picker.isMultiple(), false);
  await picker.setFiles(file("repaired-middle.png", 3));
  await expect(chips.locator("small")).toHaveText(["left.png", "repaired-middle.png", "colors.png"]);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("fern-threads:v1")).threads
    .find(({ id }) => id === "study").referenceLabels)).toEqual(["left.png", "repaired-middle.png", "colors.png"]);
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect.poll(() => state.payloads.length).toBe(1);
  assert.deepEqual(state.payloads[0].reference_images, [bitmaps[0], bitmaps[3], bitmaps[2]]);
  assert.equal(state.payloads[0].prompt, prompt);

  await changeReferences("delete");
  await page.reload();
  await expect(chips.locator("strong")).toHaveText(["Image 1 unavailable", "Image 2 unavailable", "Image 3 unavailable"], { timeout: 30_000 });
  await expect(chips.locator("small")).toHaveText(["left.png", "repaired-middle.png", "colors.png"]);
  await expect(generate).toBeDisabled();
  for (const remaining of [2, 1, 0]) {
    await button("Remove reference 1").click();
    await expect(chips).toHaveCount(remaining);
  }
  await expect(generate).toBeEnabled();
  await expect(promptBox).toHaveValue(prompt);

  const original = state.images[0];
  original.referenceUsed = true;
  original.referenceUrls = ["/references/still-present.png", "/references/removed.png"];
  await page.route("**/references/still-present.png", (route) => route.fulfill({ contentType: "image/png", body: file("left.png", 0).buffer }));
  await page.route("**/references/removed.png", (route) => route.fulfill({ status: 404, body: "Missing" }));
  await page.reload();
  await button("Library").click();
  const card = page.locator(".thumb-wrap").filter({ has: page.getByRole("button", { name: /Review image.*audit-1\.png/ }) });
  await card.hover();
  await card.getByRole("button", { name: "Image actions for audit-1.png", exact: true }).click();
  await page.getByRole("menu", { name: "Image actions", exact: true }).getByRole("menuitem", { name: "Remix in new thread", exact: true }).click();
  await expect(promptBox).toHaveValue(original.prompt);
  await expect(chips.locator("strong")).toHaveText(["Image 1", "Image 2 unavailable"]);
  await expect(chips.first().locator("img")).toHaveAttribute("src", bitmaps[0]);
  await expect(generate).toBeDisabled();
  assert.deepEqual(errors, []);
} finally {
  await close();
}
