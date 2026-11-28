import {
  app,
  autoUpdater,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  screen,
  shell,
} from 'electron';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import started from 'electron-squirrel-startup';
import { openCatalog } from './main/catalog/db';
import { resolveWindowIcon } from './main/appIcon';
import { appMenuTemplate, createMenuCheck } from './main/appMenu';
import { computeDefaultBounds } from './main/defaultBounds';
import { registerDragHandler } from './main/drag';
import { makeE2EEmitter, readE2EConfig, type E2EConfig } from './main/e2e';
import { currentLibraryRoot, libraryRootDeps, registerIpc } from './main/ipc';
import {
  applicationsCopyPath,
  MOVE_DECLINED_META,
  offerMove,
  openAfterExit,
  promptText,
  shouldOfferMove,
  type InstalledCopy,
} from './main/moveToApplications';
import { dataDirFrom } from './main/paths';
import {
  registerProtocols,
  registerProtocolSchemes,
  resolveSampleAbsPath,
  resolveSampleFile,
} from './main/protocol';
import { registerSampleFileHandlers } from './main/sampleFile';
import { claimStartup, revealPrimary } from './main/singleInstance';
import {
  checkNowOrUnsupported,
  createUpdater,
  feedArchFor,
  fixedStateUpdater,
  feedUrlFor,
  registerUpdaterIpc,
  shouldRunUpdater,
} from './main/updater';
import { openUserDb } from './main/user/userDb';
import type { ImportProgress, UpdateCheck, UpdateState } from './shared/ipcTypes';

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

// E2E mode. Read BEFORE whenReady: app.setPath must precede any getPath, and a
// config error must never reach Electron's "JavaScript error in main process" dialog (a modal
// that would hang a headless run) — log and exit instead.
let e2e: E2EConfig | null = null;
let e2eConfigFailed = false;
try {
  e2e = readE2EConfig(process.env);
  if (e2e) {
    // app.setPath throws when the directory does not exist (Electron docs) — create first.
    mkdirSync(e2e.userData, { recursive: true });
    app.setPath('userData', e2e.userData);
    if (e2e.appData) {
      mkdirSync(e2e.appData, { recursive: true });
      app.setPath('appData', e2e.appData);
    }
  }
} catch (err) {
  console.error(String(err));
  e2eConfigFailed = true;
  app.exit(2);
}

// Single instance (singleInstance.ts has the full rationale). Requested only here: after the
// Squirrel check, whose install/update/uninstall launches do electron-squirrel-startup's shortcut
// work and quit without ever taking the lock, and after the E2E app.setPath('userData') above,
// because the lock lives in the user-data directory. A second launch has already told the first
// to come forward by the time requestSingleInstanceLock returns false; it quits before
// registering protocols and before whenReady opens the catalog, registers IPC or starts the
// updater.
const role = claimStartup({
  squirrelEvent: started,
  configFailed: e2eConfigFailed,
  requestLock: () => app.requestSingleInstanceLock(),
});
if (role === 'secondary') app.quit();

// protocol.registerSchemesAsPrivileged has its own hard constraint (Electron: "can only be used
// before the ready event... and can be called only once") — module scope is the only point in
// this file guaranteed to run before app.whenReady(), so it happens here. registerProtocols
// (the REST of the protocol wiring — protocol.handle, which needs a live app) runs down in
// whenReady() below, alongside everything else.
if (role === 'primary') registerProtocolSchemes();

// Hidden-mode throughput (module scope on purpose: commandLine switches must land before app
// ready). Chromium treats a never-shown window as occluded and BACKGROUNDS its renderer —
// compositor frames drop to ~1/s, and Playwright's actionability check (which waits for a
// stable bounding box across two consecutive animation frames) then costs ~2s per click:
// measured, interaction-heavy specs ran 5-8x slower hidden (filters 3.9s → 24.9s) while
// passive specs were unchanged. webPreferences.backgroundThrottling only governs in-page
// timers/visibility; these process-level switches stop the occlusion/backgrounding itself.
// E2E-hidden only — the production app is untouched.
if (e2e?.hidden) {
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
}
const e2eEmit = makeE2EEmitter(app, e2e);

let mainWindow: BrowserWindow | null = null;
// Set by whenReady immediately before it creates the first window; until then `activate` is a
// no-op. Electron can fire `activate` during first launch while whenReady is still awaiting the
// move-to-Applications prompt or its failure warning (both modal, both before any window).
let startupDone = false;

// Every main -> renderer broadcast goes through this guard, not a bare
// `mainWindow?.webContents.send(...)`: a still-running background pass (e.g. queue.ts's peaks
// queue) or an update check can deliver well after the window is gone — closing the WINDOW on
// macOS leaves the app (and these callbacks) alive, and `.webContents` on a destroyed
// BrowserWindow throws. Uncaught inside a worker-message callback, that would wedge
// runPeaksQueue: it never resolves, workers never get killed, 'done' never fires.
const sendToWindow = (channel: string, payload: unknown): void => {
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
};

// Resolved once: app.getAppPath() is the project root unpackaged and app.asar packaged, and
// neither moves while the app runs.
const windowIcon = resolveWindowIcon(app.getAppPath());

const createWindow = (): BrowserWindow => {
  // 90% of the work area, centered (BrowserWindow centers itself when x/y are omitted). Only
  // callable after app ready — the `screen` module throws before that, and createWindow's one
  // call site is inside whenReady() below.
  const { width, height } = computeDefaultBounds(screen.getPrimaryDisplay().workAreaSize);
  // E2E quiet mode (NTWINE_E2E_HIDDEN=1, e2e.ts): the window must not pop up, steal focus, or
  // make noise while the dev works — WITHOUT costing test fidelity or speed. A plain
  // `show:false` window is NOT usable here: measured on this exact suite, Chromium drops a
  // never-shown window's compositor surface once the post-import library view lands, after
  // which requestAnimationFrame limps at ~1.5 Hz (probe: 482 rAF/2s pre-import → 3/2s after;
  // renderer 99.9% idle in a CPU profile, so it's frame *scheduling*, not load; un-muting,
  // removing canvases, and the backgrounding switches all changed nothing — only show()
  // restored 482/2s). Playwright's actionability check waits for a stable box across two
  // consecutive frames, so at 1.5 Hz EVERY click pays ~2 s (filters spec: 3.9 s → 24.9 s).
  // The strategy that keeps real compositor frames with nothing on screen:
  //   x/y −32000           — parked far off every display (where Windows parks minimized
  //                          windows); can never sit under the cursor or be seen
  //   opacity 0            — belt-and-braces: even a mis-positioned window draws nothing
  //   skipTaskbar          — no taskbar entry flicker per spec launch
  //   showInactive()       — presented WITHOUT activation, so keyboard focus stays wherever
  //                          the dev is typing (probe: isFocused() === false)
  //   backgroundThrottling — off, so in-page timers/rAF never get background-clamped
  //   setAudioMuted        — WebAudio still plays in an unseen window; preview specs would be
  //                          audible without it
  // Measured after the switch: 482 rAF/2s and 204 ms row-clicks — identical to a headed run.
  const win = new BrowserWindow({
    width,
    height,
    // Dev-run only; a packaged build gets its icon from the executable itself (appIcon.ts).
    ...(windowIcon ? { icon: windowIcon } : {}),
    // Quiet mode creates unshown then presents via showInactive() below; headed e2e and
    // production keep the default constructor show — the unarmed app stays byte-for-byte v1.
    ...(e2e?.hidden ? { show: false, x: -32000, y: -32000, opacity: 0, skipTaskbar: true } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: e2e ? ['--ntwine-e2e'] : [],
      ...(e2e?.hidden ? { backgroundThrottling: false } : {}),
    },
  });
  if (e2e?.hidden) {
    win.webContents.setAudioMuted(true);
    // macOS clamps the -32000 placement back onto a display (CI: bounds.x read 0), so there the
    // quiet window sits ON-screen, merely transparent — and a transparent window still hit-tests,
    // i.e. it would swallow the dev's real clicks. Forward OS mouse input straight through it on
    // every platform (belt-and-braces on win32 too). Test input is unaffected: Playwright drives
    // the page via CDP, which bypasses OS hit-testing entirely — verified by the full suite.
    win.setIgnoreMouseEvents(true);
    win.showInactive();
  }

  // macOS keeps the app process alive after its one-and-only window closes (see
  // window-all-closed below) — a background pass (e.g. the waveform peaks queue, queue.ts) can
  // easily still be mid-flight at that point and deliver another worker reply afterwards. Null
  // out the module-level ref here so sendProgress's isDestroyed() guard below has "no window" to
  // check against, instead of a dangling reference to a destroyed BrowserWindow. Guarded against
  // a second window's 'closed' racing an already-newer `mainWindow` (activate can recreate one).
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  const indexPath = path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`);

  // and load the index.html of the app.
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    win.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    win.loadFile(indexPath);
  }

  // Fuse-safe packaged boot probe (packaged.spec): the packaged binary's fuses disable
  // the Node inspector Playwright's driver needs, so the probe is "boot, load, write a marker, quit".
  if (e2e?.bootMarker) {
    const marker = e2e.bootMarker;
    win.webContents.once('did-finish-load', () => {
      writeFileSync(marker, app.getPath('userData'));
      app.quit();
    });
  }

  // Enforces protocol.ts's `corsEnabled: true` invariant (see the trip-wire comment beside it):
  // sample://cover:// become fetchable cross-origin by ANY origin this BrowserWindow ever
  // renders, so this app must never render remote/untrusted content. No popup/new-window feature
  // exists, so every window.open is denied outright.
  win.webContents.setWindowOpenHandler(({ url }) => {
    e2eEmit?.('ntwine:e2e:window-open-denied', { url });
    return { action: 'deny' };
  });

  // Same invariant, for top-level navigation (a stray external <a href>, a compromised
  // dependency setting location.href, ...) — denies anything that isn't the app's own single
  // page. Dev and packaged loads are compared differently on purpose: the Vite dev server is a
  // real http origin (`URL#origin` is meaningful there), but a packaged file:// load has an
  // OPAQUE origin per the URL spec (`.origin` is the literal string "null" for every file: URL,
  // which would make an origin compare wrongly treat ANY local file as "the app") — the packaged
  // case compares the exact decoded path instead.
  win.webContents.on('will-navigate', (event) => {
    // `event.url` (the modern `Event<WebContentsWillNavigateEventParams>` merged-object form),
    // not the legacy second positional `url` argument electron.d.ts marks `@deprecated`.
    const target = new URL(event.url);
    const isAppOrigin = MAIN_WINDOW_VITE_DEV_SERVER_URL
      ? target.origin === new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin
      : target.protocol === 'file:' && fileURLToPath(target) === indexPath;
    if (!isAppOrigin) {
      event.preventDefault();
      e2eEmit?.('ntwine:e2e:nav-denied', { url: event.url });
    }
  });

  // No devtools auto-open, even on dev-server loads: they ate half the
  // window on every `yarn start`. Cmd+Option+I / the View menu toggles them on demand.
  return win;
};

const execFileAsync = promisify(execFile);

/** The version of the copy a move would replace. PlistBuddy ships with every macOS and reads both
 * XML and binary property lists; a missing or unreadable Info.plist (or a blank value) is a copy of
 * unknown version, which is never overwritten without asking. The plist's existence is checked
 * first because PlistBuddy treats a missing file as one to create. */
async function inspectApplicationsCopy(bundle: string): Promise<InstalledCopy> {
  if (!existsSync(bundle)) return { kind: 'none' };
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  if (!existsSync(plist)) return { kind: 'present', version: null };
  try {
    const { stdout } = await execFileAsync(
      '/usr/libexec/PlistBuddy',
      ['-c', 'Print :CFBundleShortVersionString', plist],
      { timeout: 5_000 },
    );
    return { kind: 'present', version: stdout.trim() || null };
  } catch (err) {
    console.error('[move-to-applications] reading', plist, err);
    return { kind: 'present', version: null };
  }
}

// Restores, shows and focuses the window, or recreates it if macOS kept the app alive with none
// (singleInstance.ts's revealPrimary).
const bringWindowForward = (): void => {
  revealPrimary({
    window: mainWindow,
    startupDone,
    createWindow: () => (mainWindow = createWindow()),
    focusApp: () => {
      // macOS only (`steal` is ignored elsewhere): raises the app, including an app-modal
      // startup dialog, which a window-level focus cannot reach.
      if (app.isReady()) app.focus({ steal: true });
    },
  });
};

// A later launch of any copy that shares this user data (singleInstance.ts) has just quit and
// asked this one to come forward. Registered only by the lock holder. A quiet E2E run reports the
// hand-over without raising its window: showing or focusing it would steal the developer's focus.
if (role === 'primary') {
  app.on('second-instance', () => {
    e2eEmit?.('ntwine:e2e:second-instance', {});
    if (e2e?.hidden) return;
    bringWindowForward();
  });
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  // Only the lock holder starts up: a secondary instance is quitting, a Squirrel event launch is
  // quit by electron-squirrel-startup once its shortcut work is done, and an aborted E2E boot is
  // exiting.
  if (role !== 'primary') return;

  // All catalog state lives in a subdirectory of userData: catalog.db (incl. waveform
  // peaks), the Splice DB snapshot, and downloaded cover art. better-sqlite3's Database
  // constructor does NOT create missing parent directories (unlike snapshotSpliceDb/
  // downloadCovers, which mkdirSync their own target dirs) — discovered via a `yarn start`
  // manual smoke test ("Cannot open database because the directory does not exist" on a fresh
  // userData), so this wiring layer is what has to ensure the directory exists first.
  const dataDir = dataDirFrom(app.getPath('userData'));
  mkdirSync(dataDir, { recursive: true });
  const catalog = openCatalog(path.join(dataDir, 'catalog.db'));
  // Sidecar user.db, ATTACHed onto the SAME connection as catalog.db —
  // precious curation must not share blast radius with importer/FTS-rebuild bugs, and this is
  // the one call site every render of the user layer (ipc.ts's user-layer handlers) depends on running
  // before registerIpc below.
  const userDb = openUserDb(catalog, path.join(dataDir, 'user.db'));
  const snapshotDir = path.join(dataDir, 'splice-snapshot');
  const coversDir = path.join(dataDir, 'covers');
  // A getter, not a resolved string: the library root can change at runtime
  // (NtwineApi.pickLibraryRoot), and everything below is wired up once — each consumer re-reads
  // the current value at request time instead of resolving against a startup snapshot.
  const getLibraryRoot = () => currentLibraryRoot(catalog, libraryRootDeps(e2e?.libraryRoot));

  // Move-to-Applications offer: a bundle run from ~/Downloads is App
  // Translocated and Squirrel.Mac cannot update it. Asked before any window exists. The
  // macOS-only app.isInApplicationsFolder / moveToApplicationsFolder never run on win32: the
  // first is darwin-gated inline, the second runs only once shouldOfferMove (darwin-only) passed.
  // A copy already in Applications is inspected first, and only an older one (or one of unknown
  // version, after asking) is ever replaced — moveToApplications.ts has the cases.
  // Any rejection here (a dialog, the catalog meta write) is logged and startup falls through to
  // createWindow() — never a headless process with no window. Only 'moved' and a launched
  // 'open-installed' return early.
  try {
    if (
      shouldOfferMove({
        platform: process.platform,
        isPackaged: app.isPackaged,
        inApplications: process.platform === 'darwin' && app.isInApplicationsFolder(),
        declined: catalog.getMeta(MOVE_DECLINED_META) === '1',
        e2e: e2e !== null,
      })
    ) {
      const installedPath = applicationsCopyPath(process.execPath);
      const outcome = await offerMove({
        running: app.getVersion(),
        inspect: () => inspectApplicationsCopy(installedPath),
        ask: async (prompt) => {
          // Esc presses cancelId (always the decline), so dismissing the move or replace prompt is
          // a remembered decline too — intended: an unwanted question is never asked again
          // (docs/RELEASING.md notes the reset).
          const { response } = await dialog.showMessageBox({ type: 'question', ...promptText(prompt) });
          return response === 0 ? 'accept' : 'decline';
        },
        move: (conflictHandler) => app.moveToApplicationsFolder({ conflictHandler }),
        remember: () => catalog.setMeta(MOVE_DECLINED_META, '1'),
        log: console.error,
      });
      // Electron relaunches from /Applications and quits this instance itself — no window, IPC
      // or updater for a process that is about to exit.
      if (outcome === 'moved') return;
      if (outcome === 'open-installed') {
        // Opened only once this process has exited (openAfterExit): the copy in Applications
        // shares this one's user data and would otherwise find the single-instance lock held.
        // A spawn that throws falls through to starting this copy instead.
        try {
          const { file, args } = openAfterExit(process.pid, installedPath);
          const child = spawn(file, args, { detached: true, stdio: 'ignore' });
          child.on('error', (err) => console.error('[move-to-applications] open', err));
          child.unref();
          app.quit();
          return;
        } catch (err) {
          console.error('[move-to-applications] open', err);
        }
      }
      if (outcome === 'failed') {
        await dialog.showMessageBox({
          type: 'warning',
          message: "Ntwine couldn't move itself.",
          detail: 'Drag Ntwine to your Applications folder and open it from there.',
          buttons: ['OK'],
        });
      }
      if (outcome === 'installed-running') {
        await dialog.showMessageBox({
          type: 'warning',
          message: 'Ntwine is already open from your Applications folder.',
          detail: 'Quit it, then open this copy again to replace it.',
          buttons: ['OK'],
        });
      }
    }
  } catch (err) {
    console.error('[move-to-applications]', err);
  }

  // From here on `activate` may create windows; before this, whenReady may still be awaiting the
  // move prompt or the "couldn't move itself" warning, and Electron can fire `activate` during a
  // first launch — a window opened then would race (or outlive) the one created here.
  startupDone = true;
  mainWindow = createWindow();

  registerProtocols({ catalog, getLibraryRoot, coversDir, e2eEmit });

  // Points resolvePath at the real catalog lookup (drag.ts's own doc comment has the full
  // rationale).
  registerDragHandler(
    (sampleId) => resolveSampleAbsPath(catalog, getLibraryRoot(), sampleId),
    e2eEmit,
  );

  // The row menu's reveal / copy-path actions (sampleFile.ts has the rationale).
  registerSampleFileHandlers({
    resolve: (sampleId) => resolveSampleFile(catalog, getLibraryRoot(), sampleId),
    showItemInFolder: (file) => shell.showItemInFolder(file),
    writeClipboardText: (text) => clipboard.writeText(text),
    e2eEmit,
  });

  registerIpc({
    catalog,
    userDb,
    snapshotDir,
    coversDir,
    defaultLibraryRoot: e2e?.libraryRoot ?? undefined,
    e2eEmit,
    sendProgress: (p: ImportProgress) => sendToWindow('ntwine:import-progress', p),
  });

  // Self-update: packaged darwin/win32 only (shouldRunUpdater) — dev,
  // e2e and Linux runs never construct it, never touch `autoUpdater`, and the bridge's update
  // methods answer from `updater: null` (permanent idle) — or, in an e2e run that pins
  // NTWINE_E2E_UPDATE_STATE, from a fixed-state stub that never touches `autoUpdater`.
  // feedArchFor maps every Mac to the universal feed (the only Mac asset published).
  const version = app.getVersion();
  // True while a manual check waits for its answer; the menu item reads "Checking for Updates…".
  let menuChecking = false;
  const updater = shouldRunUpdater({
    isPackaged: app.isPackaged,
    platform: process.platform,
    env: process.env,
  })
    ? createUpdater({
        autoUpdater,
        feedUrl: feedUrlFor({
          platform: process.platform,
          arch: feedArchFor(process.platform, process.arch),
          version,
        }),
        onState: (s: UpdateState) => sendToWindow('ntwine:update-state', s),
        onCheck: (c: UpdateCheck) => {
          sendToWindow('ntwine:update-check', c);
          if ((c === 'checking') !== menuChecking) {
            menuChecking = c === 'checking';
            setAppMenu();
          }
        },
      })
    : e2e?.updateState
      ? fixedStateUpdater(e2e.updateState)
      : null;
  registerUpdaterIpc({
    handle: ipcMain.handle.bind(ipcMain),
    updater,
    openExternal: (url) => shell.openExternal(url),
    version,
  });

  // The application menu (appMenu.ts): Electron's default plus Check for Updates…. Set only now,
  // once the updater exists; until then (the move prompt) Electron's own default is showing.
  // The message box has no parent window: it must show even when macOS has no window open, and a
  // sheet on a minimized or hidden window would not be seen.
  const menuCheck = createMenuCheck({
    checkNow: () => checkNowOrUnsupported(updater),
    revealUpdate: bringWindowForward,
    showMessage: ({ message, detail }) =>
      dialog.showMessageBox({
        type: 'info',
        message,
        ...(detail !== null ? { detail } : {}),
        buttons: ['OK'],
      }),
    version,
    log: console.error,
  });
  const setAppMenu = (): void => {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        appMenuTemplate({
          platform: process.platform,
          checking: menuChecking,
          onCheckForUpdates: () => void menuCheck(),
        }),
      ),
    );
  };
  setAppMenu();
  updater?.start();
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  // Ignored until whenReady has finished its awaits (see startupDone): whenReady creates the
  // first window itself, and a pending 'moved' outcome must not get a window at all.
  if (!startupDone) return;
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (BrowserWindow.getAllWindows().length === 0) {
    mainWindow = createWindow();
  }
});

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.
