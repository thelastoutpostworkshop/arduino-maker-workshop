import { test, expect } from '@playwright/test';
import { ARDUINO_ERRORS, ARDUINO_MESSAGES, PROFILES_STATUS } from '../../src/shared/messages';
import configuration from '../public/mock/arduino_configuration.json';
import projectStatus from '../public/mock/project_status.json';

test.describe('webview dev server', () => {
  test('refreshes an open Home when the main sketch appears, is renamed and returns', async ({ page }) => {
    await page.route('**/mock/project_status.json', route => route.fulfill({
      json: { ...projectStatus, status: ARDUINO_ERRORS.NO_INO_FILES },
    }));
    await page.goto('/');
    await expect(page.getByText('No sketch folder found')).toBeVisible();

    // Simulate the status and configuration pushed by refreshActiveProject.
    const project = {
      ...configuration, board: 'arduino:avr:uno', configuration: '', configurationRequired: false,
      port: 'COM5', programmer: 'arduinoasisp',
    };
    const refresh = (status: ARDUINO_ERRORS, info = project) => page.evaluate(async ({ status, commands, info, valid }) => {
      const storeUrl = '/src/stores/useVsCodeStore.ts';
      const { useVsCodeStore } = await import(storeUrl);
      const store = useVsCodeStore();
      store.handleMessage({ command: commands.ARDUINO_PROJECT_STATUS, payload: { status }, errorMessage: '' });
      store.handleMessage({
        command: commands.ARDUINO_PROJECT_INFO,
        payload: valid ? info : '', errorMessage: valid ? '' : 'Not an Arduino Project',
      });
    }, { status, commands: ARDUINO_MESSAGES, info, valid: status === ARDUINO_ERRORS.NO_ERRORS });

    type TestWindow = typeof window & { projectCommands: string[] };
    await page.evaluate(() => {
      const sent: string[] = [];
      (window as TestWindow).projectCommands = sent;
      window.addEventListener('message', event => {
        if (event.source === window && event.data?.command) {
          sent.push(event.data.command);
        }
      });
    });
    const board = page.getByTestId('board-name').locator('input').first();
    await refresh(ARDUINO_ERRORS.NO_ERRORS, { ...project, board: '', port: '', programmer: '' });
    await expect(page.getByRole('button', { name: 'Select your board' })).toBeVisible();
    await expect(page.getByTestId('serial-monitor-settings')).toBeHidden();
    await expect(page.getByText('No sketch folder found')).toBeHidden();
    await refresh(ARDUINO_ERRORS.NO_ERRORS);
    await expect(board).toHaveValue('Arduino Uno');
    await refresh(ARDUINO_ERRORS.WRONG_FOLDER_NAME);
    await expect(page.getByText('Sketch name and folder name do not match')).toBeVisible();
    await expect(board).toBeHidden();
    const cleared = await page.evaluate(async command => {
      const storeUrl = '/src/stores/useVsCodeStore.ts';
      const { useVsCodeStore } = await import(storeUrl);
      const store = useVsCodeStore();
      store.handleMessage({ command, errorMessage: '', payload: '{"name":"Stale board"}' });
      return { project: store.projectInfo, board: store.boardOptions };
    }, ARDUINO_MESSAGES.CLI_BOARD_OPTIONS);
    expect(cleared).toEqual({ project: null, board: null });
    await refresh(ARDUINO_ERRORS.NO_ERRORS);
    await expect(board).toHaveValue('Arduino Uno');
    await expect(page.getByTestId('upload-port').locator('input').first()).toHaveValue('COM5');
    await expect(page.getByLabel('Use programmer')).toBeChecked();
    const sent = await page.evaluate(() => (window as TestWindow).projectCommands);
    expect(sent.filter(command => command === ARDUINO_MESSAGES.ARDUINO_PROJECT_INFO || /^set/i.test(command))).toEqual([]);
  });

  test('loads the home view with mock data', async ({ page }) => {
    await page.goto('/');

    await expect(
      page.getByText('Arduino Maker Workshop', { exact: true })
    ).toBeVisible();

    await expect(page.getByTestId('cli-version')).toContainText(
      `Built-in CLI v${projectStatus.cli_status.VersionString} (${projectStatus.cli_status.Date})`
    );

    await expect(
      page.getByTestId('board-name').locator('input').first()
    ).toHaveValue('Arduino Uno');

    await expect(
      page.getByTestId('upload-port').locator('input').first()
    ).toHaveValue('COM5');

    await expect(page.getByLabel('Use programmer')).toBeChecked();
    await expect(
      page.getByLabel('Optimize compile output for debugging, rather than for release')
    ).toBeChecked();
  });

  test('Home expands and collapses Serial Monitor without changing the saved settings', async ({ page }) => {
    await page.goto('/');
    const toggle = page.getByTestId('serial-monitor-toggle');
    const port = page.getByTestId('monitor-serial-port');
    const baudRate = page.getByTestId('monitor-baud-rate');
    await expect(toggle).toHaveText('Serial Monitor');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(port).toBeHidden();
    await expect(baudRate).toBeHidden();

    const messages = await page.evaluateHandle(() => {
      const sent: string[] = [];
      window.addEventListener('message', event => {
        if (event.source === window && event.data?.command) { sent.push(event.data.command); }
      });
      return sent;
    });
    await toggle.click();
    await expect(port).toBeVisible();
    await expect(port.locator('input').first()).toHaveValue('COM5');
    await expect(baudRate.locator('input').first()).toHaveValue('9600');
    await toggle.click();
    await expect(port).toBeHidden();
    await expect(baudRate).toBeHidden();
    expect(await messages.jsonValue()).not.toContain(ARDUINO_MESSAGES.SET_MONITOR_PORT_SETTINGS);
  });

  test('Home hides Serial Monitor while build profiles are active', async ({ page }) => {
    await page.goto('/');
    const panel = page.getByTestId('serial-monitor-settings');
    const toggle = page.getByTestId('serial-monitor-toggle');
    await toggle.click();
    await expect(page.getByTestId('monitor-serial-port')).toBeVisible();
    const refresh = (buildProfileStatus: PROFILES_STATUS, board = configuration.board) =>
      page.evaluate(async ({ commands, buildProfileStatus, board }) => {
        const storeUrl = '/src/stores/useVsCodeStore.ts';
        const { useVsCodeStore } = await import(storeUrl);
        const store = useVsCodeStore();
        store.handleMessage({
          command: commands.GET_BUILD_PROFILES, payload: { ...store.sketchProject, buildProfileStatus }, errorMessage: '',
        });
        store.handleMessage({
          command: commands.ARDUINO_PROJECT_INFO, payload: { ...store.projectInfo, board }, errorMessage: '',
        });
      }, { commands: ARDUINO_MESSAGES, buildProfileStatus, board });

    await refresh(PROFILES_STATUS.ACTIVE);
    await expect(page.getByTestId('board-name')).toBeVisible();
    await expect(panel).toBeHidden();
    await refresh(PROFILES_STATUS.INACTIVE);
    await expect(panel).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await refresh(PROFILES_STATUS.ACTIVE, '');
    await expect(page.getByRole('button', { name: 'Select your board' })).toBeVisible();
    await expect(panel).toBeHidden();
  });

  test('updates the CLI source, version and executable path while Home is open', async ({ page }) => {
    await page.goto('/');
    const version = page.getByTestId('cli-version');
    await expect(version).toContainText('Built-in CLI');

    for (const [source, label, executablePath] of [
      ['system', 'System CLI', '/home/user/.local/bin/arduino-cli'],
      ['configured', 'Configured CLI', '/opt/custom/arduino-cli'],
      [undefined, 'Arduino CLI', undefined],
    ] as const) {
      const cli = { ...projectStatus.cli_status, source, executablePath, VersionString: '1.6.0' };
      await page.evaluate(async ({ command, cli }) => {
        const storeUrl = '/src/stores/useVsCodeStore.ts';
        const { useVsCodeStore } = await import(storeUrl);
        useVsCodeStore().handleMessage({ command, payload: { status: 0, cli_status: cli }, errorMessage: '' });
      }, { command: ARDUINO_MESSAGES.ARDUINO_PROJECT_STATUS, cli });

      await expect(version).toHaveText(`${label} v${cli.VersionString} (${cli.Date})`);
      expect(await version.getAttribute('title')).toBe(executablePath ?? null);
    }
  });

  test('reports a CLI failure on Home without assuming a built-in CLI', async ({ page }) => {
    await page.route('**/mock/project_status.json', route => route.fulfill({
      json: { status: ARDUINO_ERRORS.CLI_NOT_WORKING },
    }));
    await page.goto('/');

    await expect(page.getByText('The Arduino CLI is not responding')).toBeVisible();
    await expect(page.getByTestId('cli-version')).toBeHidden();
  });

  test('renders other tools and decodes a backtrace', async ({ page }) => {
    await page.goto('/');

    await page.getByTestId('nav-other-tools').click();
    await expect(
      page.getByRole('main').getByText('Other Tools', { exact: true })
    ).toBeVisible();
    await expect(
      page.getByText('ESP32 Partition Builder', { exact: true })
    ).toBeVisible();
    const makerTools = page.getByText('Maker Tools', { exact: true });
    await expect(makerTools).toBeVisible();
    const openMakerTools = page.getByRole('listitem').filter({ has: makerTools }).getByRole('link', { name: 'Open' });
    await expect(openMakerTools).toHaveAttribute('href', 'https://thelastoutpostworkshop.github.io/makertools/');
    await expect(openMakerTools).toHaveAttribute('target', '_blank');

    await page
      .getByLabel('Paste ESP32 crash log from Serial Monitor')
      .fill('Backtrace line 1\nBacktrace line 2');

    await page.getByRole('button', { name: 'Decode Backtrace' }).click();

    await expect(page.getByText('Decoded Frames', { exact: true })).toBeVisible();
    await expect(page.getByText('panic_abort')).toBeVisible();
  });

  test('shows board selection platforms from mock data', async ({ page }) => {
    await page.goto('/');

    await page.getByTestId('nav-board-selection').click();
    await expect(
      page.getByRole('main').getByText('Board Selection', { exact: true })
    ).toBeVisible();

    await expect(
      page.getByTestId('board-selection-current-board').locator('input').first()
    ).toHaveValue('Arduino Uno');

    const rpPlatform = page.getByRole('button', {
      name: 'Raspberry Pi Pico/RP2040/RP2350 by Earle F. Philhower, III',
    });
    await expect(rpPlatform).toBeVisible();

    const esp32Platform = page.getByRole('button', {
      name: 'esp32 by Espressif Systems',
    });
    await expect(esp32Platform).toBeVisible();

    await rpPlatform.click();
    await expect(
      page.locator('a[href="https://github.com/earlephilhower/arduino-pico"]')
    ).toBeVisible();
  });

  test('shows boards manager statuses from mock data', async ({ page }) => {
    await page.goto('/');

    await page.getByTestId('nav-board-manager').click();
    await expect(
      page.getByRole('main').getByText('Boards Manager', { exact: true })
    ).toBeVisible();

    const installedFilter = page.getByTestId('boards-filter-installed');
    const updatableFilter = page.getByTestId('boards-filter-updatable');
    const notInstalledFilter = page.getByTestId('boards-filter-not-installed');
    const deprecatedFilter = page.getByTestId('boards-filter-deprecated');
    const boardsTable = page.getByTestId('boards-table');

    await expect(installedFilter).toBeVisible();
    await expect(updatableFilter).toBeVisible();
    await expect(boardsTable.getByRole('cell', { name: 'Arduino AVR Boards' })).toBeVisible();
    await expect(updatableFilter.getByText(/\d+/)).toBeVisible();

    await updatableFilter.click();
    await expect(
      boardsTable.getByRole('cell', {
        name: 'Arduino SAMD Boards (32-bits ARM Cortex-M0+)',
      })
    ).toBeVisible();

    await notInstalledFilter.click();
    await expect(
      boardsTable.getByRole('cell', { name: 'Arduino ESP32 Boards' })
    ).toBeVisible();

    await deprecatedFilter.click();
    await expect(
      boardsTable.getByRole('cell', {
        name: '[DEPRECATED - Please install standalone packages] Arduino Mbed OS Boards',
      })
    ).toBeVisible();
  });

  test('shows library manager statuses from mock data', async ({ page }) => {
    await page.goto('/');

    await page.getByTestId('nav-library-manager').click();
    await expect(
      page.getByRole('main').getByText('Library Manager', { exact: true })
    ).toBeVisible();

    const installedFilter = page.getByTestId('libraries-filter-installed');
    const updatableFilter = page.getByTestId('libraries-filter-updatable');
    const notInstalledFilter = page.getByTestId('libraries-filter-not-installed');
    const deprecatedFilter = page.getByTestId('libraries-filter-deprecated');
    const librariesTable = page.getByTestId('libraries-table');
    const sketchbookSettings = page.getByTestId('library-sketchbook-settings');

    await expect(sketchbookSettings).toContainText('Sketchbook Folder');
    await expect(
      page.getByTestId('library-sketchbook-folder').locator('input').first()
    ).toHaveValue('C:\\Users\\Charles\\Documents\\Arduino');
    await expect(
      page.getByTestId('library-libraries-folder').locator('input').first()
    ).toHaveValue('C:\\Users\\Charles\\Documents\\Arduino\\libraries');
    await expect(installedFilter).toBeVisible();
    await expect(updatableFilter).toBeVisible();
    await expect(
      librariesTable.getByRole('cell', { name: 'Adafruit BusIO' })
    ).toBeVisible();
    await expect(updatableFilter.getByText(/\d+/)).toBeVisible();

    await updatableFilter.click();
    await expect(
      librariesTable.getByRole('cell', { name: 'Async TCP' })
    ).toBeVisible();

    await notInstalledFilter.click();
    await expect(
      librariesTable.getByRole('cell', { name: '107-Arduino-24LCxx' })
    ).toBeVisible();

    await deprecatedFilter.click();
    await expect(
      librariesTable.getByRole('cell', { name: 'Arduino_MachineControl' })
    ).toBeVisible();
  });
});
