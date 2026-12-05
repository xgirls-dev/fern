import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { fixture } from './ui-fixture.mjs';

const { page, state, errors, close } = await fixture({ imageCount: 4 });
try {
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await page.getByRole('button', { name: /^Select.*audit-1\.png$/, exact: true }).click();
  await page.getByRole('button', { name: /^Select.*audit-2\.png$/, exact: true }).click();
  await page.getByText('2 selected', { exact: true }).waitFor();
  const deleteSelected = page.getByRole('button', { name: 'Delete selected' });
  await deleteSelected.click();
  const dialog = page.getByRole('alertdialog', { name: 'Delete 2 items?', exact: true });
  const cancel = dialog.getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeFocused();
  await cancel.click();
  await expect(deleteSelected).toBeFocused();
  assert.equal(state.images.length, 4, 'cancelling leaves all images in place');
  await deleteSelected.click();
  const confirm = dialog.getByRole('button', { name: 'Delete items', exact: true });
  const select = page.getByRole('button', { name: 'Select', exact: true });
  await expect(confirm).toBeVisible();
  const resumeFrames = await page.evaluateHandle(() => {
    const { requestAnimationFrame } = window;
    let id = 0;
    window.requestAnimationFrame = () => --id;
    return () => { window.requestAnimationFrame = requestAnimationFrame; };
  });
  try {
    await confirm.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(select).toBeFocused();
    assert.deepEqual(state.images.map(image => image.name).sort(), ['audit-3.png', 'audit-4.png']);
  } finally {
    await resumeFrames.evaluate(restore => restore());
    await resumeFrames.dispose();
  }

  await select.press('Enter');
  await page.getByRole('button', { name: 'Select all results', exact: true }).press('Enter');
  await deleteSelected.press('Enter');
  await confirm.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create an image', exact: true })).toBeFocused();
  assert.equal(state.images.length, 0, 'confirming the remaining images empties the library');

  const button = (name) => page.getByRole('button', { name, exact: true });
  const motion = page.getByRole('textbox', { name: 'Motion prompt' });
  const createVideo = async () => {
    await button('Create').click();
    await page.getByRole('menuitem', { name: 'Video', exact: true }).click();
    await expect(motion).toBeVisible();
  };
  const originalDraft = 'Original video thread draft';
  let clips = [];
  const job = { id: null, status: 'idle', phase: null, output: null, error: null };
  const model = { id: 'wan22-turbo', label: 'Wan 2.2 Turbo', platformSupported: true, installed: true, runtimeReady: true };
  await page.route('**/api/video/status*', (route) => route.fulfill({ json: { job, clips, model } }));
  await page.route('**/outputs/*.webm', (route) => route.fulfill({ status: 204 }));
  await createVideo();
  await motion.fill(originalDraft);
  const threadId = await page.evaluate(() => JSON.parse(localStorage.getItem('fern-video-threads:v1')).activeId);
  await createVideo();
  await expect(motion).toHaveValue('');
  await motion.fill('Unrelated video thread draft');

  const makeClip = (id, prompt, owner, unavailable = false) => ({
    id, threadId: owner, prompt, unavailable, name: `wan-${id}.webm`, url: `/outputs/wan-${id}.webm`, posterUrl: '',
    width: 512, height: 320, seed: 42, duration: 2, generationTime: 2, modelLabel: 'Wan 2.2 Turbo',
  });
  const older = makeClip('1760000000000-12345678', 'Older saved clip', threadId, true);
  const newer = makeClip('1760000001000-12345678', 'Newer saved clip', threadId);
  const orphan = makeClip('1760000002000-12345678', 'Clip from removed thread', 'video-12345678-1234-1234-1234-123456789abc');
  clips = [newer, older, orphan];
  await button('Library').click();
  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible();
  await page.reload();
  await button('Videos 3').click();
  const missingCard = page.getByRole('article').filter({ hasText: older.prompt });
  await expect(missingCard.getByText('Video file unavailable', { exact: true })).toBeVisible();
  await expect(missingCard.getByRole('button', { name: `Save video ${older.prompt}` })).toHaveCount(0);
  await expect(missingCard.locator('video')).toHaveCount(0);
  await expect(button(`Save video ${orphan.prompt}`)).toBeVisible();
  await expect(button(`Open video thread for ${orphan.prompt}`)).toHaveCount(0);
  await button(`Open video thread for ${older.prompt}`).press('Enter');
  await expect(motion).toHaveValue(originalDraft);
  await expect(page.locator('.video-clip-prompt')).toHaveText(older.prompt);
  await expect(button(`${older.prompt} · file unavailable`)).toHaveAttribute('aria-pressed', 'true');

  clips = [newer, { ...older, unavailable: false }, orphan];
  await button('Library').click();
  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible();
  await page.reload();
  await button('Videos 3').click();
  await expect(button(`Save video ${older.prompt}`)).toBeVisible();
  await expect(missingCard.getByText('Video file unavailable', { exact: true })).toHaveCount(0);
  await expect(missingCard.locator('video')).toHaveCount(1);
  assert.deepEqual(errors, []);
  console.log('Library restores focus after deletion and opens the exact saved video in its original thread.');
} finally { await close(); }
