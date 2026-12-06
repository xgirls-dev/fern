import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, savedTextWorkspace } from "./ui-fixture.mjs";

const models = [
  { id: "left-model", name: "Left model", format: "gguf", installed: true },
  { id: "right-model", name: "Right model", format: "gguf", installed: true },
];
const { page, state, errors, close } = await fixture({
  firstRun: true,
  viewport: { width: 864, height: 620 },
  legacyTextWorkspace: { activeId: "text-thread-left-comparison", threads: [
    { id: "text-thread-left-comparison", title: "Left notes", modelId: models[0].id, messages: [] },
    { id: "text-thread-right-comparison", title: "Right notes", modelId: models[1].id, messages: [] },
  ] },
  textStatus: { models, ggufAvailable: true, job: { status: "idle", id: null } },
});

const button = (name, scope = page) => scope.getByRole("button", { name, exact: true });
const left = page.getByRole("region", { name: "Left chat", exact: true });
const right = page.getByRole("region", { name: "Right chat", exact: true });
const prompt = page.getByRole("textbox", { name: "Arena broadcast prompt", exact: true });
const progress = (pane) => pane.getByRole("article", { name: "Response in progress" }).last();
const status = (text) => page.getByRole("status", { name: "Reply status", exact: true }).filter({ hasText: text });
const telemetry = page.getByRole("region", { name: "Split arena controls" }).locator(".chat-arena-telemetry");
const measured = { inputTokens: 25, outputTokens: 6, generationSeconds: 3, tokensPerSecond: 2,
  runtimeTiming: { decodeTokensPerSecond: 36, prefillMs: 2400, decodeMs: 150 } };

function lane(model, fields = {}) {
  return { modelId: model.id, modelName: model.name, status: "running", phase: "Loading model…",
    partialText: "", partialReasoning: "", metrics: null, ...fields };
}

function snapshot(id, leftFields, rightFields, status = "running") {
  return { id, status, left: lane(models[0], leftFields), right: lane(models[1], rightFields) };
}

let current = snapshot("initial");
let starts = 0;
let stops = 0;
let holdPoll;
let resumePoll;
let pollHeld = false;
let holdStart;
let resumeStart;
let startHeld = false;
try {
  await page.route("**/api/text/arena", async route => {
    const { left, right } = route.request().postDataJSON();
    assert.deepEqual([left.modelId, right.modelId], models.map(model => model.id));
    assert.deepEqual([left.maxNewTokens, right.maxNewTokens], [0, 0]);
    starts++;
    if (holdStart) {
      startHeld = true;
      await holdStart;
    }
    await route.fulfill({ status: 202, json: { arena: current } });
  });
  await page.route("**/api/text/arena/*", async route => {
    if (route.request().method() === "POST") {
      assert.equal(route.request().postDataJSON().runId, current.id);
      stops++;
      await route.fulfill({ json: { arena: current } });
      return;
    }
    const result = current;
    if (holdPoll && !pollHeld) {
      pollHeld = true;
      await holdPoll;
    }
    await route.fulfill({ json: { arena: result } });
  });

  await button("Open split chat").press("Enter");
  await page.getByRole("dialog", { name: "Choose a chat" }).getByRole("button", { name: /^Right notes/ }).press("Enter");
  await expect(right).toBeVisible();
  await expect(left).toBeHidden();
  await button("Compare models").press("Enter");
  await expect(prompt).toBeFocused();
  await prompt.fill("Compare these replies.");
  await prompt.press("Enter");
  await expect(progress(right)).toContainText("Loading model…");
  current = snapshot("initial", {}, { partialText: "Right reply in progress", phase: "Responding…", tokensPerSecond: 12 });
  await expect(progress(right)).toContainText("Right reply in progress");
  await expect(telemetry).toContainText("~12.0 tok/s");
  const switcher = page.getByRole("group", { name: "Chat panes" });
  await button("Left chat", switcher).press("Enter");
  await expect(right).toBeHidden();
  await expect(progress(left)).toBeVisible();
  await prompt.focus();
  const rightResult = { status: "complete", phase: null, partialText: "Right answer.", metrics: measured, ttftMs: 2750 };
  current = snapshot("initial", {}, rightResult);
  await expect(status("Right chat. Reply ready.")).toHaveCount(1);
  await expect(telemetry).toContainText("36.0 tok/s decode · 2750 ms TTFT");
  await expect(progress(left)).toBeVisible();
  current = snapshot("initial", { status: "failed", phase: null, partialText: "Left partial answer.", error: "Test engine failure." },
    rightResult, "complete");
  await expect(status("Left chat. Response incomplete. Partial reply available.")).toHaveCount(1);
  await expect(left.getByText("Left partial answer.", { exact: true })).toBeVisible();
  await expect(prompt).toBeFocused();
  await expect.poll(async () => (await savedTextWorkspace(page))?.threads.find(thread => thread.modelId === models[1].id)
    ?.messages.at(-1)?.metrics?.runtimeTiming).toEqual(measured.runtimeTiming);

  current = snapshot("already-finished", { status: "complete", partialText: "Instant left answer." },
    { status: "failed", error: "Test no output." }, "complete");
  await prompt.fill("Compare again.");
  await prompt.press("Enter");
  await expect(status("Left chat. Reply ready.")).toHaveCount(1);
  await expect(status("Right chat. Response failed. Details are in the reply.")).toHaveCount(1);
  await expect(left.getByText("Instant left answer.", { exact: true })).toBeVisible();
  await expect(progress(left)).toHaveCount(0);

  current = snapshot("stopped-with-poll", { partialText: "Left before Stop." }, { partialText: "Right before Stop." });
  holdPoll = new Promise(resolve => { resumePoll = resolve; });
  await prompt.fill("Stop these replies.");
  await prompt.press("Enter");
  await expect(progress(left)).toContainText("Left before Stop.");
  await expect.poll(() => pollHeld).toBe(true);
  await prompt.fill("Unsent next comparison.");
  await prompt.press("Escape");
  await expect.poll(() => stops).toBe(1);
  await expect(status("Left chat. Response stopped. Partial reply available.")).toHaveCount(1);
  await expect(status("Right chat. Response stopped. Partial reply available.")).toHaveCount(1);
  const delayed = page.waitForResponse(response =>
    response.url().endsWith("/api/text/arena/stopped-with-poll"));
  resumePoll();
  await (await delayed).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(prompt).toHaveValue("Unsent next comparison.");
  await expect(prompt).toBeFocused();
  await expect(button("Broadcast prompt to both panes")).toBeEnabled();
  await expect(progress(left)).toHaveCount(0);
  await expect(status("Left chat. Response stopped. Partial reply available.")).toHaveCount(1);
  current = snapshot("closed-before-acceptance");
  holdStart = new Promise(resolve => { resumeStart = resolve; });
  const unsent = "Close before the comparison starts.  ";
  await prompt.fill(unsent);
  await prompt.press("Enter");
  await expect.poll(() => startHeld).toBe(true);
  await button("Close pane", left).press("Enter");
  await expect(prompt).toHaveCount(0);
  resumeStart();
  await expect.poll(() => stops).toBe(2);
  await expect(page.getByText("Close before the comparison starts.", { exact: true })).toHaveCount(0);
  await button("Open split chat").press("Enter");
  await page.getByRole("dialog", { name: "Choose a chat" }).getByRole("button", { name: /^Left notes/ }).press("Enter");
  await button("Compare models").press("Enter");
  await expect(prompt).toHaveValue(unsent);
  assert.equal(starts, 4);
  assert.equal(state.textRequests.length, 0, "The comparison passes without sequential generation.");
  assert.deepEqual(errors, []);
  console.log("PASS ux-chat-comparison-replies");
} finally {
  resumePoll?.();
  resumeStart?.();
  await close();
}
