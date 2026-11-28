import { RELEASES_URL, UPDATE_REPO, type UpdateCheck, type UpdateState } from '../shared/ipcTypes';

/**
 * Self-update state machine over Electron's built-in `autoUpdater`, fed by update.electronjs.org.
 * Pure on purpose (the e2e.ts pattern): no runtime Electron import, so it runs under Vitest's node
 * environment; main.ts passes in the real `autoUpdater` and wires `onState` and `onCheck` to the
 * renderer.
 *
 * Automatic checks run on a timer and are silent unless they find something. A manual check
 * (`checkNow`, from the menu or Settings) runs the same check straight away and also reports how it
 * went through `onCheck`. Only one check is ever in flight: a manual request while an automatic
 * check is outstanding waits for that check's answer, and a timer tick while a manual check is
 * outstanding is skipped. A manual check never moves the timers.
 */

export const UPDATE_INITIAL_DELAY_MS = 30_000;
// update-electron-app's default; update.electronjs.org asks clients to check at most once every
// five minutes.
export const UPDATE_INTERVAL_MS = 10 * 60 * 1000;
/** How long a manual check waits for the feed before reporting `error`. Squirrel's check is one
 * HTTP request, so an answer this late means it is not coming. */
export const UPDATE_CHECK_TIMEOUT_MS = 30_000;
// One slug for the feed and the Releases page: defined in shared (RELEASES_URL derives from it),
// re-exported here so the updater's own callers and tests keep importing it from this module.
export { UPDATE_REPO };

/** darwin always asks for the universal feed — the only Mac asset published (make:mac) —
 * whatever arch this process runs as; every other platform asks for its own arch. */
export function feedArchFor(platform: string, arch: string): string {
  return platform === 'darwin' ? 'universal' : arch;
}

export function feedUrlFor(a: { platform: string; arch: string; version: string }): string {
  return `https://update.electronjs.org/${UPDATE_REPO}/${a.platform}-${a.arch}/${a.version}`;
}

/** Packaged darwin/win32 builds only: a dev run has no signed bundle to replace, Linux has no
 * Squirrel backend, and an e2e run must never phone home or swap the binary under test. */
export function shouldRunUpdater(a: {
  isPackaged: boolean;
  platform: string;
  env: NodeJS.ProcessEnv;
}): boolean {
  return (
    a.isPackaged && (a.platform === 'darwin' || a.platform === 'win32') && a.env.NTWINE_E2E !== '1'
  );
}

/** Squirrel.Mac rejects an update whose code signature does not match the running app's:
 * "Code signature at URL … did not pass validation". Retrying cannot fix that, so it is the one
 * error the user is told about. Keyed on "did not pass validation", not "code signature": an
 * unsigned/ad-hoc local `yarn package` build fails with "Could not get code signature for running
 * application", and that must stay silent ('other') rather than show a download link. */
export function classifyUpdateError(err: unknown): 'signature' | 'other' {
  const message = err instanceof Error ? err.message : String(err);
  return /did not pass validation/i.test(message) ? 'signature' : 'other';
}

/** The slice of Electron's `autoUpdater` this module drives. `any[]` (not `unknown[]`) so the real
 * object, whose `on` is a set of per-event typed overloads, stays assignable to it. */
export interface AutoUpdaterLike {
  setFeedURL(o: { url: string }): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(ev: string, cb: (...a: any[]) => void): this;
}

export interface UpdaterDeps {
  autoUpdater: AutoUpdaterLike;
  feedUrl: string;
  /** Called once per transition — never for a repeat of the current state. */
  onState: (s: UpdateState) => void;
  /** Called only for a manual check: `checking` when it starts, then its outcome. Repeats are
   * reported too, since each request is one the user is waiting to see answered. */
  onCheck?: (c: UpdateCheck) => void;
  setTimeout?: typeof setTimeout;
  setInterval?: typeof setInterval;
  /** Must match the injected setters (a handle is only meaningful to its own timer source). */
  clearTimeout?: typeof clearTimeout;
  clearInterval?: typeof clearInterval;
  log?: (msg: string) => void;
}

export interface Updater {
  start(): void;
  state(): UpdateState;
  install(): void;
  /** A manual check. Resolves `update` without checking when an update is already downloading,
   * ready or failed; otherwise checks now and resolves `up-to-date`, `update` or `error`. A request
   * while a check is in flight shares its outcome. Before `start()` it resolves `error`. */
  checkNow(): Promise<Extract<UpdateCheck, 'up-to-date' | 'update' | 'error'>>;
}

type CheckOutcome = Extract<UpdateCheck, 'up-to-date' | 'update' | 'error'>;

function sameState(a: UpdateState, b: UpdateState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function createUpdater(deps: UpdaterDeps): Updater {
  const { autoUpdater, feedUrl, onState } = deps;
  const setTimeoutFn = deps.setTimeout ?? setTimeout;
  const setIntervalFn = deps.setInterval ?? setInterval;
  const clearTimeoutFn = deps.clearTimeout ?? clearTimeout;
  const clearIntervalFn = deps.clearInterval ?? clearInterval;
  const log = deps.log ?? ((msg: string) => console.error(msg));
  const onCheck = deps.onCheck ?? (() => {});

  let current: UpdateState = { kind: 'idle' };
  let started = false;
  let firstCheck: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  // A `checkForUpdates()` has been issued and Squirrel has not answered it yet.
  let inFlight = false;
  // The manual check waiting for that answer, if any, and its give-up timer.
  let manual: { promise: Promise<CheckOutcome>; resolve: (c: CheckOutcome) => void } | null = null;
  let manualTimeout: ReturnType<typeof setTimeout> | null = null;

  function setState(next: UpdateState): void {
    if (sameState(current, next)) return;
    current = next;
    onState(next);
  }

  /** Cancel every pending check: once an update is downloaded (another check would re-download
   * it; `install()` is all that is left) or once the updater can never succeed (signature failure). */
  function stop(): void {
    if (firstCheck !== null) clearTimeoutFn(firstCheck);
    if (interval !== null) clearIntervalFn(interval);
    firstCheck = null;
    interval = null;
  }

  /** `ready` and `failed` end polling for good; `downloading` does not, since a download that
   * fails falls back to `idle` and the next tick must try again. */
  function isTerminal(s: UpdateState): boolean {
    return s.kind === 'ready' || s.kind === 'failed';
  }

  /** Polling only ever happens from `idle`. A tick in a terminal state cancels the timers (the
   * backstop for any path where a transition lands before or between timer arming); a tick while
   * `downloading` is skipped, because a second check would start a second download; and a tick
   * while a manual check is waiting is skipped, because that check is already the one in flight. */
  function check(): void {
    if (isTerminal(current)) {
      stop();
      return;
    }
    if (current.kind === 'downloading' || manual !== null) return;
    inFlight = true;
    autoUpdater.checkForUpdates();
  }

  /** Squirrel answered the check in flight (or a manual check gave up on it). Only a waiting
   * manual check reports anything; an automatic check's answer has already done its work through
   * `setState`, or was meant to stay silent. */
  function settle(outcome: CheckOutcome): void {
    inFlight = false;
    if (manualTimeout !== null) clearTimeoutFn(manualTimeout);
    manualTimeout = null;
    const waiting = manual;
    if (waiting === null) return;
    manual = null;
    onCheck(outcome);
    waiting.resolve(outcome);
  }

  return {
    start() {
      if (started) return;
      started = true;
      // Emitted once an update is found; Squirrel starts downloading it straight away.
      // Each handler sets the state first and settles second, so the renderer hears about the
      // new state before the check that found it.
      autoUpdater.on('update-available', () => {
        if (current.kind === 'idle') setState({ kind: 'downloading' });
        settle('update');
      });
      autoUpdater.on('update-not-available', () => {
        settle('up-to-date');
      });
      autoUpdater.on(
        'update-downloaded',
        (_event: unknown, _notes: unknown, releaseName: string) => {
          stop();
          setState({ kind: 'ready', version: releaseName });
          settle('update');
        },
      );
      autoUpdater.on('error', (err: unknown) => {
        if (classifyUpdateError(err) === 'signature') {
          stop();
          setState({ kind: 'failed', reason: 'signature', downloadUrl: RELEASES_URL });
          settle('update');
          return;
        }
        // Offline, feed down, rate-limited, download cut off…: silent for an automatic check, and
        // the next tick simply tries again. A failed download is no longer downloading, so it
        // drops back to idle; no check is in flight then (both kinds skip while downloading).
        // Otherwise the check itself failed, which a waiting manual check reports.
        if (current.kind === 'downloading') setState({ kind: 'idle' });
        else settle('error');
        log(`[updater] update check failed: ${err instanceof Error ? err.message : String(err)}`);
      });
      autoUpdater.setFeedURL({ url: feedUrl });
      // setFeedURL can itself emit a signature error synchronously; stop() then had nothing to
      // cancel, so never arm timers from a terminal state.
      if (isTerminal(current)) return;
      firstCheck = setTimeoutFn(() => {
        firstCheck = null;
        if (isTerminal(current)) return;
        // Interval armed BEFORE the first check so a synchronously-emitted signature error can
        // still cancel it.
        interval = setIntervalFn(check, UPDATE_INTERVAL_MS);
        check();
      }, UPDATE_INITIAL_DELAY_MS);
    },
    state: () => current,
    install() {
      if (current.kind === 'ready') autoUpdater.quitAndInstall();
    },
    checkNow() {
      if (!started) return Promise.resolve('error');
      // Already downloading, ready or failed: checking again could only start a second download.
      // Report `update` so the notice that is already there is brought back to the user.
      if (current.kind !== 'idle') {
        onCheck('update');
        return Promise.resolve('update');
      }
      if (manual !== null) return manual.promise;
      let resolve!: (c: CheckOutcome) => void;
      const promise = new Promise<CheckOutcome>((r) => {
        resolve = r;
      });
      manual = { promise, resolve };
      onCheck('checking');
      // Armed before checkForUpdates, which may answer synchronously and settle (clearing it).
      // Giving up also forgets the outstanding check, so the next request issues a fresh one.
      manualTimeout = setTimeoutFn(() => {
        manualTimeout = null;
        log('[updater] update check timed out');
        settle('error');
      }, UPDATE_CHECK_TIMEOUT_MS);
      if (!inFlight) {
        inFlight = true;
        autoUpdater.checkForUpdates();
      }
      return promise;
    },
  };
}

/** An `Updater` that never touches `autoUpdater`: it always reports `state`, and `start`/`install`
 * do nothing. Its manual check answers at once, as a real one would from that state with nothing
 * newer on the feed: `up-to-date` when idle, `update` otherwise. Only for an e2e run that pins the
 * update state (e2e.ts's `updateState`). */
export function fixedStateUpdater(state: UpdateState): Updater {
  return {
    start() {},
    state: () => state,
    install() {},
    checkNow: () => Promise.resolve(state.kind === 'idle' ? 'up-to-date' : 'update'),
  };
}

/** What the menu item and the Settings button run. With no updater (dev run, Linux) there is
 * nothing to check with, so it answers `unsupported` rather than pretending. */
export function checkNowOrUnsupported(updater: Updater | null): Promise<UpdateCheck> {
  return updater ? updater.checkNow() : Promise.resolve('unsupported');
}

export interface UpdaterIpcDeps {
  /** `ipcMain.handle.bind(ipcMain)` in main.ts; injected so this stays Electron-free and testable. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handle: (channel: string, fn: (...a: any[]) => unknown) => void;
  /** `null` whenever `shouldRunUpdater` is false (dev, e2e, Linux): the bridge still answers. An
   * e2e run that pins its update state passes a `fixedStateUpdater` instead. */
  updater: Updater | null;
  openExternal: (url: string) => Promise<void>;
  version: string;
}

/** The five update invokes behind NtwineApi's `getUpdateState`/`installUpdate`/`checkForUpdates`/
 * `openReleasesPage`/`getAppVersion`. The `'ntwine:update-state'` and `'ntwine:update-check'`
 * broadcasts are not here: main.ts wires `onState` and `onCheck` to the window directly. With no
 * updater the renderer simply sees a permanent `idle`, and a check answers `unsupported`. */
export function registerUpdaterIpc(deps: UpdaterIpcDeps): void {
  const { handle, updater, openExternal, version } = deps;
  handle('ntwine:getUpdateState', (): UpdateState => updater?.state() ?? { kind: 'idle' });
  handle('ntwine:installUpdate', (): void => updater?.install());
  handle('ntwine:checkForUpdates', () => checkNowOrUnsupported(updater));
  // Fixed URL, never renderer-supplied: this channel must not become an arbitrary-URL opener.
  handle('ntwine:openReleasesPage', () => openExternal(RELEASES_URL));
  handle('ntwine:getAppVersion', () => version);
}
