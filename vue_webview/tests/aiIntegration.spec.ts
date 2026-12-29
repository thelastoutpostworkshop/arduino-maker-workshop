import { test, expect, type Page } from '@playwright/test';
import { AI_CONNECTION_TEST_PROMPT, ARDUINO_MESSAGES, type AiIntegrationState } from '../../src/shared/messages';

type ClipboardWindow = Window & {
  pendingClipboardWrite?: { text: string; complete: (succeeded: boolean) => void };
};

async function publishBridgeState(page: Page, state: AiIntegrationState): Promise<void> {
  await page.evaluate(async ({ command, payload }) => {
    // Simulate a status push from VS Code through the same handler used by the webview.
    const storeUrl = '/src/stores/useVsCodeStore.ts';
    const { useVsCodeStore } = await import(storeUrl);
    useVsCodeStore().handleMessage({ command, payload, errorMessage: '' });
  }, { command: ARDUINO_MESSAGES.AI_GET_STATE, payload: state });
}

test.describe('AI integration setup', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('ai-manage').click();
    await expect(page.getByTestId('ai-status')).toContainText('Disabled');
  });

  test('shows the independent firmware permission and opens user settings without enabling writes', async ({ page }) => {
    const state = page.getByTestId('ai-firmware-status');
    await expect(state).toContainText('disabled');
    await page.getByTestId('ai-firmware-settings').click();
    await expect(page.getByTestId('ai-busy')).toBeHidden();
    await expect(state).toContainText('disabled');
    await publishBridgeState(page, {
      enabled: true, status: 'ready', nativeMcpAvailable: true, firmwareTestsEnabled: true,
      message: 'The local bridge is ready.',
    });
    await expect(state).toContainText('allowed');
  });

  test('requires the local bridge for client setup and offers Copilot fallback', async ({ page }) => {
    const setupButtons = ['ai-setup-codex', 'ai-setup-claude', 'ai-setup-copilot'];
    for (const id of setupButtons) {
      await expect(page.getByTestId(id)).toBeDisabled();
    }

    await publishBridgeState(page, {
      enabled: true, status: 'waiting', nativeMcpAvailable: true,
      message: 'Waiting for Arduino CLI setup. Open Arduino Home to finish setup.',
    });
    await expect(page.getByTestId('ai-status')).toContainText('Waiting for Arduino CLI setup');
    for (const id of setupButtons) {
      await expect(page.getByTestId(id)).toBeDisabled();
    }
    await expect(page.getByTestId('ai-show-setup')).toBeEnabled();

    await publishBridgeState(page, {
      enabled: true, status: 'error', nativeMcpAvailable: true,
      message: 'Could not start the AI bridge.',
    });
    await expect(page.getByTestId('ai-status')).toContainText('Could not start the AI bridge');
    for (const id of setupButtons) {
      await expect(page.getByTestId(id)).toBeDisabled();
    }

    await publishBridgeState(page, {
      enabled: true, status: 'ready', nativeMcpAvailable: false, clientSetup: { client: 'copilot' },
      message: 'The local bridge is ready.',
    });
    await expect(page.getByTestId('ai-status')).toContainText('Ready in VS Code');
    await expect(page.getByTestId('ai-client-next-step')).toHaveText('Finish setup in Copilot');
    await expect(page.getByText('Update VS Code if MCP commands are unavailable.', { exact: false })).toBeVisible();
    await expect(page.getByTestId('ai-copy-test-prompt')).toBeEnabled();

    await publishBridgeState(page, {
      enabled: true, status: 'ready', nativeMcpAvailable: true, clientSetup: { client: 'copilot', manual: true },
      message: 'The native picker was unavailable.',
    });
    await expect(page.getByText('Follow the manual setup instructions opened in VS Code.', { exact: false })).toBeVisible();
    await expect(page.getByText('MCP: List Servers', { exact: true })).toBeHidden();
  });

  test('offers Linux client setup in a ready WSL window', async ({ page }) => {
    const wsl = { enabled: true, isWsl: true, nativeMcpAvailable: true };
    await publishBridgeState(page, { ...wsl, status: 'waiting', message: 'Waiting for Arduino CLI setup.' });
    await expect(page.getByTestId('ai-setup-codex')).toBeDisabled();
    await publishBridgeState(page, { ...wsl, status: 'ready', message: 'The bridge is ready.' });
    await expect(page.getByText(/same Linux user/)).toBeVisible();
    await page.getByTestId('ai-setup-codex').click();
    await expect(page.getByText('~/.codex/config.toml', { exact: true })).toBeVisible();
    await expect(page.getByText(/Reload this WSL window/)).toBeVisible();
    await expect(page.getByText(/Codex desktop/)).toHaveCount(0);
    await page.getByTestId('ai-setup-claude').click();
    await expect(page.getByText(/new WSL Claude Code session/)).toBeVisible();
    await page.getByTestId('ai-setup-copilot').click();
    await expect(page.getByText('MCP: List Servers', { exact: true })).toBeVisible();
    await expect(page.getByTestId('ai-copy-test-prompt')).toBeEnabled();
  });

  test('shows client-specific next steps and confirms only successful copies', async ({ page }) => {
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: (text: string) => new Promise<void>((resolve, reject) => {
            (window as ClipboardWindow).pendingClipboardWrite = {
              text, complete: (succeeded) => {
                delete (window as ClipboardWindow).pendingClipboardWrite;
                if (succeeded) { resolve(); }
                else { reject(new Error('Clipboard unavailable')); }
              },
            };
          }),
        },
      });
    });

    await page.getByLabel('Enable AI integration').check();
    await expect(page.getByTestId('ai-status')).toContainText('Ready in VS Code');
    await expect(page.getByTestId('ai-copy-test-prompt')).toBeEnabled();

    await page.getByTestId('ai-setup-codex').click();
    await expect(page.getByTestId('ai-client-next-step')).toHaveText('Finish setup in Codex');
    await expect(page.getByText('Settings > MCP servers', { exact: true })).toBeVisible();
    await expect(page.getByText('~/.codex/config.toml', { exact: true })).toBeVisible();

    await page.getByTestId('ai-setup-claude').click();
    await expect(page.getByTestId('ai-client-next-step')).toHaveText('Finish setup in Claude Code');
    await expect(page.getByText('Start a new local Claude Code session', { exact: false })).toBeVisible();

    await page.getByTestId('ai-setup-copilot').click();
    await expect(page.getByTestId('ai-client-next-step')).toHaveText('Finish setup in Copilot');
    await expect(page.getByText('MCP: List Servers', { exact: true })).toBeVisible();

    await page.getByTestId('nav-home').click();
    await expect(page.getByTestId('ai-home-summary')).toContainText('Ready in VS Code');
    await page.getByTestId('ai-manage').click();
    await expect(page.getByTestId('ai-client-next-step')).toHaveText('Finish setup in Copilot');
    await page.getByText('Connection troubleshooting', { exact: true }).click();
    await expect(page.getByText('Developer: Reload Window', { exact: true })).toBeVisible();

    const copy = page.getByTestId('ai-copy-test-prompt');
    const confirmed = page.getByText('Test prompt copied.', { exact: true });
    await copy.click();
    await expect(copy).toBeDisabled();
    await expect(confirmed).toBeHidden();
    await expect.poll(() => page.evaluate(() => (
      window as ClipboardWindow
    ).pendingClipboardWrite?.text)).toBe(AI_CONNECTION_TEST_PROMPT);
    await page.evaluate(() => (window as ClipboardWindow).pendingClipboardWrite?.complete(true));
    await expect(confirmed).toBeVisible();

    await copy.click();
    await expect(confirmed).toBeHidden();
    await expect.poll(() => page.evaluate(() => (
      window as ClipboardWindow
    ).pendingClipboardWrite?.text)).toBe(AI_CONNECTION_TEST_PROMPT);
    await page.evaluate(() => (window as ClipboardWindow).pendingClipboardWrite?.complete(false));
    await expect(page.getByTestId('ai-action-error')).toContainText('Could not copy the test prompt');
    await expect(confirmed).toBeHidden();
  });
});
