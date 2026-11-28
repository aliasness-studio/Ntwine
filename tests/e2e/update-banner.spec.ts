import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { importAndWait, openSettings } from './harness/actions';
import { buildFixtureLibrary } from './fixture/library';
import { expect, test } from './harness/fixtures';
import { launchNtwine } from './harness/launch';

// An e2e run never starts the real updater, so the update state is pinned through
// NTWINE_E2E_UPDATE_STATE (src/main/e2e.ts): `ntwine:getUpdateState` then answers the pinned
// state and UpdateStore renders the banner from that alone. The pinned updater's install is a
// no-op, so clicking "Restart to update" here never quits the app, and its manual check answers
// at once from the pinned state without touching the network (`idle` → up to date).
async function withPinnedUpdate(
  updateState: string,
  body: (page: Page, app: ElectronApplication) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), 'ntwine-e2e-update-'));
  const fixture = buildFixtureLibrary(root);
  const l = await launchNtwine({
    userData: fixture.userData,
    appData: fixture.appData,
    libraryRoot: fixture.libraryRoot,
    extraEnv: { NTWINE_E2E_UPDATE_STATE: updateState },
  });
  try {
    await importAndWait(l.page);
    await body(l.page, l.app);
  } finally {
    await l.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('while an update downloads, the banner shows above the search row; dismissed, a top-bar button brings it back', async () => {
  await withPinnedUpdate('downloading', async (page) => {
    const banner = page.getByTestId('update-banner');
    const message = page.getByTestId('update-banner-message');
    const reminder = page.getByTestId('update-reminder');
    await expect(banner).toBeVisible();
    await expect(message).toHaveRole('status');
    await expect(message).toHaveAttribute('aria-live', 'polite');
    await expect(message).toContainText('Downloading update…');
    await expect(message).toContainText('You can keep working.');
    await expect(reminder).toHaveCount(0);

    // A strip above the search row, not an overlay on it.
    const bannerBox = await banner.boundingBox();
    const searchBox = await page.getByLabel('Search samples').boundingBox();
    expect(bannerBox).not.toBeNull();
    expect(searchBox).not.toBeNull();
    expect(bannerBox!.y + bannerBox!.height).toBeLessThanOrEqual(searchBox!.y);

    await banner.getByRole('button', { name: 'Dismiss update notice' }).click();
    await expect(banner).toHaveCount(0);
    await expect(reminder).toBeVisible();
    await expect(reminder).toHaveAttribute('title', 'Downloading update');

    await reminder.click();
    await expect(banner).toBeVisible();
    await expect(message).toContainText('Downloading update…');
    await expect(reminder).toHaveCount(0);
  });
});

test('a ready update names the release and offers a restart; dismissed, the top-bar button takes over', async () => {
  await withPinnedUpdate('ready:Ntwine v9.9.9 (beta)', async (page) => {
    const banner = page.getByTestId('update-banner');
    const reminder = page.getByTestId('update-reminder');
    await expect(banner).toBeVisible();
    await expect(page.getByTestId('update-banner-message')).toHaveText('Ntwine v9.9.9 (beta) is ready.');
    const restart = banner.getByRole('button', { name: 'Restart to update' });
    await expect(restart).toBeVisible();
    await expect(reminder).toHaveCount(0);

    // Harmless under the pinned updater: the click reaches main and nothing happens.
    await restart.click();
    await expect(banner).toBeVisible();

    await banner.getByRole('button', { name: 'Dismiss update notice' }).click();
    await expect(banner).toHaveCount(0);
    await expect(reminder).toBeVisible();
    await expect(reminder).toHaveAccessibleName('Restart to update');
    await expect(reminder).toHaveAttribute('title', 'Ntwine v9.9.9 (beta) is ready — restart to update');
  });
});

test('with no update in flight, there is no banner and no top-bar button', async ({ ntwine }) => {
  const { page } = ntwine;
  await importAndWait(page);

  // UpdateStore.init() applies the version and the update state together, so once Settings shows
  // a version the (idle) update state has landed too and the absence below is not a race.
  await openSettings(page);
  await expect(page.getByTestId('settings-version')).toHaveText(/^\d+\.\d+\.\d+/);
  await page.getByRole('button', { name: 'Close settings' }).click();

  await expect(page.getByTestId('update-banner')).toHaveCount(0);
  await expect(page.getByTestId('update-reminder')).toHaveCount(0);
});

// --- Check for Updates -------------------------------------------------------------------------

test('Settings: Check for Updates says Ntwine is up to date, with the version, in a polite live region', async () => {
  await withPinnedUpdate('idle', async (page) => {
    await openSettings(page);
    const version = page.getByTestId('settings-version');
    await expect(version).toHaveText(/^\d+\.\d+\.\d+/);
    const status = page.getByTestId('settings-update-status');
    await expect(status).toHaveRole('status');
    await expect(status).toHaveAttribute('aria-live', 'polite');
    await expect(status).toHaveText('');

    const button = page.getByRole('button', { name: 'Check for Updates' });
    await button.click();
    await expect(status).toHaveText(
      `Ntwine is up to date. You have the latest version, ${await version.textContent()}.`,
    );
    await expect(button).toBeEnabled();
    await expect(page.getByTestId('update-banner')).toHaveCount(0);
  });
});

test('Settings: with no updater in this build, Check for Updates says so instead of checking', async ({
  ntwine,
}) => {
  const { page } = ntwine;
  await importAndWait(page);
  await openSettings(page);

  await page.getByRole('button', { name: 'Check for Updates' }).click();
  await expect(page.getByTestId('settings-update-status')).toHaveText(
    'Updates are only available in the installed app.',
  );
  await expect(page.getByTestId('update-banner')).toHaveCount(0);
});

test('Settings: while an update downloads, Check for Updates brings a dismissed banner back', async () => {
  await withPinnedUpdate('downloading', async (page) => {
    const banner = page.getByTestId('update-banner');
    await banner.getByRole('button', { name: 'Dismiss update notice' }).click();
    await expect(banner).toHaveCount(0);

    await openSettings(page);
    await expect(page.getByTestId('settings-update-status')).toHaveText('Downloading update…');
    await page.getByRole('button', { name: 'Check for Updates' }).click();
    await expect(banner).toHaveCount(1);
    await expect(page.getByTestId('update-reminder')).toHaveCount(0);
    await expect(page.getByTestId('settings-update-status')).toHaveText('Downloading update…');
  });
});

test('menu: Check for Updates… sits where the platform expects it and answers in a message box', async () => {
  await withPinnedUpdate('idle', async (_page, app) => {
    const layout = await app.evaluate(({ Menu }) =>
      (Menu.getApplicationMenu()?.items ?? []).map((menu) => ({
        role: menu.role,
        items: menu.submenu?.items.map((i) => i.id || i.role || i.type) ?? [],
      })),
    );
    if (process.platform === 'darwin') {
      expect(layout[0].role).toBe('appmenu');
      expect(layout[0].items.slice(0, 2)).toStrictEqual(['about', 'check-for-updates']);
    } else {
      expect(layout.at(-1)).toStrictEqual({ role: 'help', items: ['check-for-updates'] });
    }

    // dialog.showMessageBox is read off the module at call time (main.ts), so this stub, set in
    // the main process, catches the box the click opens instead of showing a real one.
    const shown = await app.evaluate(async ({ dialog, Menu }) => {
      const boxes: unknown[] = [];
      dialog.showMessageBox = (async (options: unknown) => {
        boxes.push(options);
        return { response: 0, checkboxChecked: false };
      }) as unknown as typeof dialog.showMessageBox;
      const item = Menu.getApplicationMenu()?.getMenuItemById('check-for-updates');
      if (!item) throw new Error('no check-for-updates menu item');
      item.click();
      for (let i = 0; i < 50 && boxes.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return { label: item.label, boxes };
    });
    expect(shown.label).toBe('Check for Updates…');
    expect(shown.boxes).toHaveLength(1);
    expect(shown.boxes[0]).toMatchObject({
      type: 'info',
      message: 'Ntwine is up to date.',
      detail: expect.stringMatching(/^You have the latest version, \d+\.\d+\.\d+/),
      buttons: ['OK'],
    });
  });
});
