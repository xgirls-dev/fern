import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { fixture } from './ui-fixture.mjs';

const { page, state, errors, close } = await fixture({ imageCount: 4 });
try {
  const sampleImage = state.images[0];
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
  const imagePrompt = page.getByRole('textbox', { name: 'Image prompt' });
  const sourceImageDraft = 'Unsent draft from the original Image thread';
  const createImage = async () => {
    await button('Create').click();
    await page.getByRole('menuitem', { name: 'Image', exact: true }).click();
    await expect(imagePrompt).toHaveValue('');
  };
  await createImage();
  await imagePrompt.fill(sourceImageDraft);
  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('fern-threads:v1'));
    return saved?.threads.find((item) => item.id === saved.activeId)?.settings.prompt;
  })).toBe(sourceImageDraft);
  const imageThreadId = await page.evaluate(() => JSON.parse(localStorage.getItem('fern-threads:v1')).activeId);
  state.images = [
    { ...sampleImage, name: 'newer.png', prompt: 'Newer Image render', threadId: imageThreadId, mtime: 100 },
    { ...sampleImage, name: 'older.png', prompt: 'Older Image render', threadId: imageThreadId, mtime: 90 },
    { ...sampleImage, name: 'orphan.png', prompt: 'Orphan Image render', threadId: 'removed-thread', mtime: 80 },
    { ...sampleImage, name: 'import.png', prompt: 'Imported Image', threadId: undefined, mtime: 70 },
  ];
  await button('Thread images 2').click();
  state.job = { id: 'previous-image-job', threadId: imageThreadId, status: 'complete', logs: [], output: state.images[0] };
  await createImage();
  await imagePrompt.fill('Unrelated Image draft');
  await expect.poll(() => page.evaluate(() => {
    const { activeId, threads } = JSON.parse(localStorage.getItem('fern-threads:v1'));
    return threads.find((item) => item.id === activeId)?.settings.prompt;
  })).toBe('Unrelated Image draft');
  const savedDrafts = await page.evaluate((originalId) => {
    const { activeId, threads } = JSON.parse(localStorage.getItem('fern-threads:v1'));
    return { anotherThread: activeId !== originalId, originalDraft: threads.find((thread) => thread.id === originalId)?.settings.prompt };
  }, imageThreadId);
  assert.deepEqual(savedDrafts, { anotherThread: true, originalDraft: sourceImageDraft });
  await button('Library').click();
  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible();
  await page.reload();
  await button('Images 4').click();
  await expect(page.getByRole('button', { name: /^Review image.*Orphan Image render/ })).toBeVisible();
  await expect(button('Open Image thread for Orphan Image render · orphan.png')).toHaveCount(0);
  await expect(button('Open Image thread for Imported Image · import.png')).toHaveCount(0);
  await button('Open Image thread for Older Image render · older.png').press('Enter');
  await expect(imagePrompt).toHaveValue(sourceImageDraft);
  const olderPreview = button('Open preview of Older Image render');
  await expect(olderPreview).toBeFocused();
  await page.reload();
  await expect(olderPreview).toBeVisible({ timeout: 30_000 });
  await expect(imagePrompt).toHaveValue(sourceImageDraft);
  await button('Library').click();
  await button('Images 4').click();
  await button('Open Image thread for Newer Image render · newer.png').press('Enter');
  await expect(button('Open preview of Newer Image render')).toBeFocused();
  await expect(imagePrompt).toHaveValue(sourceImageDraft);

  const setImageAvailable = (name, available) => {
    state.images = state.images.map((image) => image.name === name ? { ...image, unavailable: !available } : image);
  };
  const openLibraryImages = async () => {
    await button('Library').click();
    await button('Images 4').click();
  };
  setImageAvailable('older.png', false);
  await openLibraryImages();
  await page.reload();
  await button('Images 4').click();
  const missingImage = page.locator('.library-card--image').filter({ hasText: 'Older Image render' });
  await expect(missingImage.getByText('PNG file unavailable')).toBeVisible();
  await expect(missingImage.locator('img')).toHaveCount(0);
  await button('Open Image thread for Older Image render · older.png').press('Enter');
  await expect(imagePrompt).toHaveValue(sourceImageDraft);
  await expect(button('Check again')).toBeFocused();
  await expect(button('Save image')).toHaveCount(0);
  await expect(button('Remix')).toHaveCount(0);

  await openLibraryImages();
  const recheckImage = button('Check again for Older Image render · older.png');
  await expect(recheckImage).toBeVisible();
  const recheckUrl = '**/api/flux2/status?*recheck=1*';
  await page.route(recheckUrl, (route) => {
    setImageAvailable('older.png', true);
    return route.fallback();
  }, { times: 1 });
  await recheckImage.press('Enter');
  await expect(missingImage.getByRole('button', { name: /^Review image .*Older Image render/ })).toBeFocused();

  setImageAvailable('older.png', false);
  await page.reload();
  await button('Images 4').click();
  await expect(recheckImage).toBeVisible();
  await button('Image actions for older.png').click();
  await expect(page.getByRole('menuitem', { name: 'Save image' })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Remove image entry', exact: true }).click();
  const removeEntry = page.getByRole('alertdialog', { name: 'Remove image entry?', exact: true });
  await expect(removeEntry).toBeVisible();
  setImageAvailable('older.png', true);
  await removeEntry.getByRole('button', { name: 'Remove entry', exact: true }).click();
  await expect(removeEntry).toHaveCount(0);
  assert(!state.trashedImages.includes('older.png'));
  assert.deepEqual(state.dismissedImageRecords.at(-1), { name: 'older.png', recordOnly: true });
  assert(state.images.some((image) => image.name === 'older.png' && image.url && !image.threadId));

  setImageAvailable('newer.png', false);
  await page.reload();
  await button('Images 4').click();
  await expect(button('Check again for Newer Image render · newer.png')).toBeVisible();
  await button('Select').click();
  await page.getByRole('button', { name: /^Select image .*Newer Image render/ }).click();
  await deleteSelected.click();
  const removeSelected = page.getByRole('alertdialog', { name: 'Delete 1 item?', exact: true });
  await expect(removeSelected).toBeVisible();
  setImageAvailable('newer.png', true);
  await removeSelected.getByRole('button', { name: 'Delete items', exact: true }).click();
  await expect(removeSelected).toHaveCount(0);
  assert(!state.trashedImages.includes('newer.png'));
  assert.deepEqual(state.dismissedImageRecords.at(-1), { name: 'newer.png', recordOnly: true });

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
  console.log('Library restores focus, recovers unavailable images safely, and opens original Image and Video threads.');
} finally { await close(); }
