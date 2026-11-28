import type { MenuItemConstructorOptions } from 'electron';
import type { UpdateCheck } from '../shared/ipcTypes';
import { updateCheckText, type UpdateCheckText } from '../shared/updateCheckText';

/**
 * The application menu. Pure on purpose (the e2e.ts pattern): only Electron's types are imported,
 * so the template runs under Vitest; main.ts builds it and calls `Menu.setApplicationMenu`.
 *
 * It is Electron's own default menu (lib/browser/default-menu.ts: the macOS app menu, then File,
 * Edit, View and Window, all stock roles) plus one item, Check for Updates…, where macOS and
 * Windows apps conventionally put it: on macOS directly below About in the app menu, elsewhere in
 * a Help menu. The default has no Help menu, so off macOS this adds one holding only that item.
 * The stock View menu keeps Reload and Toggle Developer Tools in every build, as the default does.
 */

export const CHECK_FOR_UPDATES_LABEL = 'Check for Updates…';
export const CHECKING_FOR_UPDATES_LABEL = 'Checking for Updates…';

export interface AppMenuOptions {
  platform: string;
  /** A manual check is waiting for its answer: the item says so and cannot be chosen again. */
  checking: boolean;
  onCheckForUpdates: () => void;
}

export function appMenuTemplate(o: AppMenuOptions): MenuItemConstructorOptions[] {
  const checkForUpdates: MenuItemConstructorOptions = {
    id: 'check-for-updates',
    label: o.checking ? CHECKING_FOR_UPDATES_LABEL : CHECK_FOR_UPDATES_LABEL,
    enabled: !o.checking,
    click: () => o.onCheckForUpdates(),
  };
  const stock: MenuItemConstructorOptions[] = [
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  if (o.platform === 'darwin') {
    return [
      {
        // The stock `appMenu` submenu, with the update check inserted after About.
        role: 'appMenu',
        submenu: [
          { role: 'about' },
          checkForUpdates,
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      ...stock,
    ];
  }
  return [...stock, { role: 'help', submenu: [checkForUpdates] }];
}

export interface MenuCheckDeps {
  /** updater.ts's `checkNowOrUnsupported`. */
  checkNow: () => Promise<UpdateCheck>;
  /** Brings the window forward (recreating it if macOS kept the app running with none), so the
   * update banner is in view. */
  revealUpdate: () => void;
  /** A native message box with an OK button; resolves once it is closed. */
  showMessage: (text: UpdateCheckText) => Promise<unknown>;
  version: string;
  log: (...a: unknown[]) => void;
}

/** The menu item's click handler. A menu-triggered check ends in a native message box, the
 * convention for this item on both platforms; it works with no window open and needs nothing
 * from the renderer. An update found or already in hand shows no box: the window comes forward
 * and its banner (brought back by the `update` report) is the answer. Clicks are ignored until
 * the previous click's check is answered and its box is closed. Never rejects. */
export function createMenuCheck(d: MenuCheckDeps): () => Promise<void> {
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const result = await d.checkNow();
      if (result === 'update') {
        d.revealUpdate();
        return;
      }
      const text = updateCheckText(result, d.version);
      if (text !== null) await d.showMessage(text);
    } catch (err) {
      d.log('[updater] menu update check failed', err);
    } finally {
      busy = false;
    }
  };
}
