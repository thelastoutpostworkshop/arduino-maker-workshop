import { expect, test, type Page } from '@playwright/test';
import { ARDUINO_MESSAGES, PROFILES_STATUS } from '../../src/shared/messages';

const savedFlag = 'compiler.cpp.extra_flags=-DEXISTING=1';
const nextFlag = 'compiler.cpp.extra_flags=-DDEV=1';
const board = 'esp32:esp32:esp32s3';
const checkbox = 'Remove local paths from firmware';
type TestWindow = Window & { profileRequests: { command: string; payload: unknown }[] };

async function refresh(page: Page, flag: string, fqbn = board) {
  await page.evaluate(async ({ command, payload }) => {
    const storeUrl = '/src/stores/useVsCodeStore.ts';
    const { useVsCodeStore } = await import(storeUrl);
    useVsCodeStore().handleMessage({ command, errorMessage: '', payload });
  }, {
    command: ARDUINO_MESSAGES.GET_BUILD_PROFILES,
    payload: {
      buildProfileStatus: PROFILES_STATUS.ACTIVE, error: '',
      yaml: { profiles: {
        dev: { fqbn, build_properties: [flag], remove_local_paths: true },
        release: { fqbn: board },
      } },
    },
  });
}

test.beforeEach(async ({ page }) => {
  await page.route('**/mock/sketch-local-libraries.yaml', route => route.fulfill({
    body: JSON.stringify({ profiles: {
      dev: { fqbn: board, build_properties: [savedFlag] },
      release: { fqbn: board },
    } }),
  }));
  await page.goto('/');
  await page.getByTestId('nav-profiles-manager').click();
  await page.getByText('Profile: dev', { exact: true }).click();
  await expect(page.getByLabel(checkbox)).toBeVisible();
  await page.evaluate(() => {
    const sent: TestWindow['profileRequests'] = [];
    (window as TestWindow).profileRequests = sent;
    window.addEventListener('message', ({ data }) => {
      if (data?.command?.startsWith('updateBuildProfile')) sent.push({ command: data.command, payload: data.payload });
    });
  });
});

test('path removal changes only the chosen profile and preserves compiler properties', async ({ page }) => {
  const toggle = page.getByLabel(checkbox);
  const properties = page.getByRole('textbox', { name: 'Build properties, one per line' });
  await expect(toggle).not.toBeChecked();
  await properties.focus();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(properties).toHaveValue(savedFlag);
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  expect(await page.evaluate(() => (window as TestWindow).profileRequests)).toEqual([true, false].map(enabled => ({
    command: ARDUINO_MESSAGES.UPDATE_BUILD_PROFILE_REMOVE_LOCAL_PATHS,
    payload: { profile_name: 'dev', remove_local_paths: enabled },
  })));
});

test('MCP refresh updates clean fields and protects a draft from concurrent edits', async ({ page }) => {
  const properties = page.getByRole('textbox', { name: 'Build properties, one per line' });
  await expect(properties).toHaveValue(savedFlag);
  await refresh(page, nextFlag);
  await expect(page.getByLabel(checkbox)).toBeChecked();
  await expect(properties).toHaveValue(nextFlag);
  await properties.fill('compiler.cpp.extra_flags=-DUNSAVED=1');
  await refresh(page, savedFlag);
  await expect(properties).toHaveValue('compiler.cpp.extra_flags=-DUNSAVED=1');
  await page.getByRole('button', { name: 'Load saved properties' }).click();
  await expect(properties).toHaveValue(savedFlag);
  expect(await page.evaluate(() => (window as TestWindow).profileRequests)).toEqual([]);
});

test('opening board options sends no edits and a changed board invalidates cached selections', async ({ page }) => {
  await page.getByRole('button', { name: 'Change board options for dev' }).click();
  const heading = page.getByRole('heading', { name: 'Board Options', exact: true });
  await expect(heading).toBeVisible();
  await refresh(page, nextFlag, board + ':CPUFreq=240');
  await expect(heading).toBeHidden();
  expect(await page.evaluate(() => (window as TestWindow).profileRequests)).toEqual([]);
});
