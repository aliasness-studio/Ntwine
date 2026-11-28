import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import type { UpdateCheck } from '../shared/ipcTypes';
import {
  appMenuTemplate,
  CHECK_FOR_UPDATES_LABEL,
  CHECKING_FOR_UPDATES_LABEL,
  createMenuCheck,
} from './appMenu';

// A template entry reduced to what a person sees: its role, its label, or a separator.
function shape(items: MenuItemConstructorOptions[]): unknown[] {
  return items.map((item) => {
    if (item.type === 'separator') return '---';
    const name = item.role ?? item.label;
    return Array.isArray(item.submenu) ? { [String(name)]: shape(item.submenu) } : name;
  });
}

function findCheckItem(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.flatMap((item) => [
    ...(item.id === 'check-for-updates' ? [item] : []),
    ...(Array.isArray(item.submenu) ? findCheckItem(item.submenu) : []),
  ]);
}

function template(platform: string, checking = false) {
  const onCheckForUpdates = vi.fn();
  return { items: appMenuTemplate({ platform, checking, onCheckForUpdates }), onCheckForUpdates };
}

describe('appMenuTemplate', () => {
  it('labels use a real ellipsis and title case', () => {
    expect(CHECK_FOR_UPDATES_LABEL).toBe('Check for Updates…');
    expect(CHECKING_FOR_UPDATES_LABEL).toBe('Checking for Updates…');
  });

  it('macOS: the default menus, with Check for Updates… right below About in the app menu', () => {
    expect(shape(template('darwin').items)).toStrictEqual([
      {
        appMenu: [
          'about',
          CHECK_FOR_UPDATES_LABEL,
          '---',
          'services',
          '---',
          'hide',
          'hideOthers',
          'unhide',
          '---',
          'quit',
        ],
      },
      'fileMenu',
      'editMenu',
      'viewMenu',
      'windowMenu',
    ]);
  });

  it('Windows: the default menus plus a Help menu holding only Check for Updates…', () => {
    expect(shape(template('win32').items)).toStrictEqual([
      'fileMenu',
      'editMenu',
      'viewMenu',
      'windowMenu',
      { help: [CHECK_FOR_UPDATES_LABEL] },
    ]);
  });

  it('Linux gets the Windows layout', () => {
    expect(shape(template('linux').items)).toStrictEqual(shape(template('win32').items));
  });

  it('the update check is the one item that is not a stock role', () => {
    for (const platform of ['darwin', 'win32']) {
      const custom: unknown[] = [];
      const walk = (items: MenuItemConstructorOptions[]) => {
        for (const item of items) {
          if (Array.isArray(item.submenu)) walk(item.submenu);
          else if (item.role === undefined && item.type !== 'separator') custom.push(item.id);
        }
      };
      walk(template(platform).items);
      expect(custom).toStrictEqual(['check-for-updates']);
    }
  });

  it('clicking the item runs the check', () => {
    for (const platform of ['darwin', 'win32']) {
      const { items, onCheckForUpdates } = template(platform);
      const [item] = findCheckItem(items);
      expect(item.enabled).toBe(true);
      (item.click as () => void)();
      expect(onCheckForUpdates).toHaveBeenCalledTimes(1);
    }
  });

  it('while a check is in flight the item reads Checking for Updates… and is disabled', () => {
    for (const platform of ['darwin', 'win32']) {
      const [item] = findCheckItem(template(platform, true).items);
      expect(item.label).toBe(CHECKING_FOR_UPDATES_LABEL);
      expect(item.enabled).toBe(false);
    }
  });
});

describe('createMenuCheck', () => {
  function setup(result: UpdateCheck | Promise<UpdateCheck>) {
    const checkNow = vi.fn(() => Promise.resolve(result));
    const revealUpdate = vi.fn();
    const showMessage = vi.fn(async () => {});
    const log = vi.fn();
    const run = createMenuCheck({ checkNow, revealUpdate, showMessage, version: '0.1.3', log });
    return { run, checkNow, revealUpdate, showMessage, log };
  }

  it('up to date: a message box naming the version, and nothing else', async () => {
    const { run, revealUpdate, showMessage } = setup('up-to-date');
    await run();
    expect(showMessage).toHaveBeenCalledWith({
      message: 'Ntwine is up to date.',
      detail: 'You have the latest version, 0.1.3.',
    });
    expect(revealUpdate).not.toHaveBeenCalled();
  });

  it('a failed check: a plain message box', async () => {
    const { run, showMessage } = setup('error');
    await run();
    expect(showMessage).toHaveBeenCalledWith({
      message: "Couldn't check for updates.",
      detail: 'Ntwine will keep checking in the background.',
    });
  });

  it('no updater in this build: says so, without checking anything else', async () => {
    const { run, showMessage, revealUpdate } = setup('unsupported');
    await run();
    expect(showMessage).toHaveBeenCalledWith({
      message: 'Updates are only available in the installed app.',
      detail: null,
    });
    expect(revealUpdate).not.toHaveBeenCalled();
  });

  it('an update (found, or already in hand): brings the window and its banner forward, no message box', async () => {
    const { run, revealUpdate, showMessage } = setup('update');
    await run();
    expect(revealUpdate).toHaveBeenCalledTimes(1);
    expect(showMessage).not.toHaveBeenCalled();
  });

  it('ignores clicks until the previous one has been answered and its message box closed', async () => {
    let answer: (c: UpdateCheck) => void = () => {};
    const checkNow = vi.fn(() => new Promise<UpdateCheck>((r) => (answer = r)));
    let closeBox: () => void = () => {};
    const showMessage = vi.fn(() => new Promise<void>((r) => (closeBox = r)));
    const run = createMenuCheck({
      checkNow,
      revealUpdate: vi.fn(),
      showMessage,
      version: '0.1.3',
      log: vi.fn(),
    });

    const first = run();
    void run();
    expect(checkNow).toHaveBeenCalledTimes(1);

    answer('up-to-date');
    await vi.waitFor(() => expect(showMessage).toHaveBeenCalledTimes(1));
    void run(); // the box is still open
    expect(checkNow).toHaveBeenCalledTimes(1);

    closeBox();
    await first;
    void run();
    expect(checkNow).toHaveBeenCalledTimes(2);
  });

  it('a check that throws is logged, never rejects, and does not wedge later clicks', async () => {
    const checkNow = vi.fn(() => Promise.reject(new Error('boom')));
    const log = vi.fn();
    const run = createMenuCheck({
      checkNow,
      revealUpdate: vi.fn(),
      showMessage: vi.fn(async () => {}),
      version: '0.1.3',
      log,
    });
    await expect(run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    await run();
    expect(checkNow).toHaveBeenCalledTimes(2);
  });
});
