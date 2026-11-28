import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELEASES_URL, type UpdateState } from '../shared/ipcTypes';
import {
  type AutoUpdaterLike,
  UPDATE_CHECK_TIMEOUT_MS,
  UPDATE_INITIAL_DELAY_MS,
  UPDATE_INTERVAL_MS,
  checkNowOrUnsupported,
  classifyUpdateError,
  createUpdater,
  feedArchFor,
  fixedStateUpdater,
  feedUrlFor,
  registerUpdaterIpc,
  shouldRunUpdater,
  type Updater,
  UPDATE_REPO,
} from './updater';

// Stand-in for Electron's `autoUpdater`: a real EventEmitter (so tests drive it with `emit`,
// exactly as Electron does) whose three commands are spies. Nothing from `electron` is mocked.
class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  setFeedURL = vi.fn();
  checkForUpdates = vi.fn();
  quitAndInstall = vi.fn();
}

// Squirrel.Mac's wording for an update whose signature does not match the running app.
const SIGNATURE_MISMATCH =
  'Code signature at URL file:///private/var/folders/x/Ntwine.app/ did not pass validation: ' +
  'code failed to satisfy specified code requirement(s)';
const UNSIGNED_LOCAL_BUILD = 'Could not get code signature for running application';

const FEED = 'https://update.electronjs.org/aliasness-studio/Ntwine/darwin-universal/0.1.0';

function setup() {
  const autoUpdater = new FakeAutoUpdater();
  const onState = vi.fn();
  const onCheck = vi.fn();
  const log = vi.fn();
  const updater = createUpdater({ autoUpdater, feedUrl: FEED, onState, onCheck, log });
  return { autoUpdater, onState, onCheck, log, updater };
}

// Lets a resolved promise's callbacks run without advancing the fake clock.
const flush = () => Promise.resolve();

describe('updater helpers', () => {
  it('feedUrlFor builds the update.electronjs.org URL', () => {
    expect(feedUrlFor({ platform: 'darwin', arch: 'universal', version: '0.1.0' })).toBe(FEED);
    expect(feedUrlFor({ platform: 'win32', arch: 'x64', version: '1.2.3' })).toBe(
      'https://update.electronjs.org/aliasness-studio/Ntwine/win32-x64/1.2.3',
    );
  });

  it('the feed and RELEASES_URL share the one UPDATE_REPO slug (re-exported from shared)', () => {
    expect(UPDATE_REPO).toBe('aliasness-studio/Ntwine');
    expect(RELEASES_URL).toBe(`https://github.com/${UPDATE_REPO}/releases/latest`);
    expect(feedUrlFor({ platform: 'darwin', arch: 'universal', version: '0.1.0' })).toContain(
      `/${UPDATE_REPO}/`,
    );
  });

  it('feedArchFor asks for the universal feed on every Mac, the process arch elsewhere', () => {
    expect(feedArchFor('darwin', 'arm64')).toBe('universal');
    expect(feedArchFor('darwin', 'x64')).toBe('universal');
    expect(feedArchFor('win32', 'x64')).toBe('x64');
    expect(feedArchFor('win32', 'arm64')).toBe('arm64');
  });

  it('shouldRunUpdater is false unpackaged, under NTWINE_E2E=1, and on linux', () => {
    expect(shouldRunUpdater({ isPackaged: true, platform: 'darwin', env: {} })).toBe(true);
    expect(shouldRunUpdater({ isPackaged: true, platform: 'win32', env: {} })).toBe(true);
    expect(shouldRunUpdater({ isPackaged: false, platform: 'darwin', env: {} })).toBe(false);
    expect(
      shouldRunUpdater({ isPackaged: true, platform: 'darwin', env: { NTWINE_E2E: '1' } }),
    ).toBe(false);
    expect(shouldRunUpdater({ isPackaged: true, platform: 'linux', env: {} })).toBe(false);
  });

  it('classifyUpdateError flags only a Squirrel.Mac signature-validation failure', () => {
    expect(classifyUpdateError(new Error(SIGNATURE_MISMATCH))).toBe('signature');
    expect(classifyUpdateError(new Error('code signature DID NOT PASS VALIDATION'))).toBe(
      'signature',
    );
    // An unsigned / ad-hoc local `yarn package` build: not a signature mismatch, stays silent.
    expect(classifyUpdateError(new Error(UNSIGNED_LOCAL_BUILD))).toBe('other');
    expect(classifyUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED'))).toBe('other');
    expect(classifyUpdateError('not an Error')).toBe('other');
  });
});

describe('createUpdater', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('first checks 30 s after launch, then every 10 minutes (the feed asks for at most one per 5)', () => {
    expect(UPDATE_INITIAL_DELAY_MS).toBe(30_000);
    expect(UPDATE_INTERVAL_MS).toBe(10 * 60 * 1000);
    expect(UPDATE_INTERVAL_MS).toBeGreaterThanOrEqual(5 * 60 * 1000);
  });

  it('checks after the initial delay and then once per interval', () => {
    const { autoUpdater, updater } = setup();
    updater.start();
    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({ url: FEED });
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();

    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS - 1);
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(UPDATE_INTERVAL_MS - 1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it('update-downloaded → ready with the version, reported once', () => {
    const { autoUpdater, onState, updater } = setup();
    updater.start();
    expect(updater.state()).toStrictEqual({ kind: 'idle' });

    // Electron's listener args: (event, releaseNotes, releaseName, releaseDate, updateURL).
    autoUpdater.emit('checking-for-update');
    autoUpdater.emit('update-not-available');
    autoUpdater.emit(
      'update-downloaded',
      {},
      'notes',
      '0.2.0',
      new Date(),
      'https://example.invalid',
    );
    autoUpdater.emit(
      'update-downloaded',
      {},
      'notes',
      '0.2.0',
      new Date(),
      'https://example.invalid',
    );

    expect(updater.state()).toStrictEqual({ kind: 'ready', version: '0.2.0' });
    expect(onState).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenCalledWith({ kind: 'ready', version: '0.2.0' });
  });

  it('update-available → downloading, reported once', () => {
    const { autoUpdater, onState, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);

    autoUpdater.emit('update-available');
    autoUpdater.emit('update-available');

    expect(updater.state()).toStrictEqual({ kind: 'downloading' });
    expect(onState).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenCalledWith({ kind: 'downloading' });
  });

  it('update-not-available changes nothing and reports nothing', () => {
    const { autoUpdater, onState, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);

    autoUpdater.emit('update-not-available');

    expect(updater.state()).toStrictEqual({ kind: 'idle' });
    expect(onState).not.toHaveBeenCalled();
  });

  it('downloading → ready on update-downloaded, each transition reported once, then polling stops', () => {
    const { autoUpdater, onState, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);

    autoUpdater.emit('update-available');
    autoUpdater.emit(
      'update-downloaded',
      {},
      'notes',
      '0.2.0',
      new Date(),
      'https://example.invalid',
    );

    expect(updater.state()).toStrictEqual({ kind: 'ready', version: '0.2.0' });
    expect(onState.mock.calls).toStrictEqual([
      [{ kind: 'downloading' }],
      [{ kind: 'ready', version: '0.2.0' }],
    ]);
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS * 3);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('a tick while downloading neither checks nor cancels polling', () => {
    const { autoUpdater, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    autoUpdater.emit('update-available');
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS * 2);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(updater.state()).toStrictEqual({ kind: 'downloading' });

    // The interval is still armed: once the download fails back to idle, the next tick checks.
    autoUpdater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('a network error while downloading → idle, logged, and the next tick checks again', () => {
    const { autoUpdater, onState, log, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    autoUpdater.emit('update-available');

    autoUpdater.emit('error', new Error('net::ERR_CONNECTION_RESET'));

    expect(updater.state()).toStrictEqual({ kind: 'idle' });
    expect(onState.mock.calls).toStrictEqual([[{ kind: 'downloading' }], [{ kind: 'idle' }]]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/ERR_CONNECTION_RESET/);

    vi.advanceTimersByTime(UPDATE_INTERVAL_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('a code-signature error while downloading → failed, and no further checks', () => {
    const { autoUpdater, onState, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    autoUpdater.emit('update-available');

    autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));

    const failed = { kind: 'failed', reason: 'signature', downloadUrl: RELEASES_URL };
    expect(updater.state()).toStrictEqual(failed);
    expect(onState).toHaveBeenLastCalledWith(failed);
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS * 3);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('update-available never leaves a terminal state (ready or failed)', () => {
    const ready = setup();
    ready.updater.start();
    ready.autoUpdater.emit('update-downloaded', {}, 'notes', '0.2.0', new Date(), 'x');
    ready.autoUpdater.emit('update-available');
    expect(ready.updater.state()).toStrictEqual({ kind: 'ready', version: '0.2.0' });
    expect(ready.onState).toHaveBeenCalledTimes(1);

    const failed = setup();
    failed.updater.start();
    failed.autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));
    failed.autoUpdater.emit('update-available');
    expect(failed.updater.state().kind).toBe('failed');
    expect(failed.onState).toHaveBeenCalledTimes(1);
  });

  it('a network error keeps state idle, reports nothing, and the next tick still checks', () => {
    const { autoUpdater, onState, log, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    autoUpdater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));

    expect(updater.state()).toStrictEqual({ kind: 'idle' });
    expect(onState).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/ERR_INTERNET_DISCONNECTED/);

    vi.advanceTimersByTime(UPDATE_INTERVAL_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('a code-signature error → failed/signature with RELEASES_URL and no further checks', () => {
    const { autoUpdater, onState, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));

    const failed = { kind: 'failed', reason: 'signature', downloadUrl: RELEASES_URL };
    expect(updater.state()).toStrictEqual(failed);
    expect(onState).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenCalledWith(failed);

    vi.advanceTimersByTime(UPDATE_INTERVAL_MS * 3);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    // A repeat of the same failure is not a change, so it is not re-reported.
    autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));
    expect(onState).toHaveBeenCalledTimes(1);
  });

  it('stops polling once an update is ready (re-checking would re-download it)', () => {
    const { autoUpdater, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    autoUpdater.emit(
      'update-downloaded',
      {},
      'notes',
      '0.2.0',
      new Date(),
      'https://example.invalid',
    );
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS * 3);

    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(updater.state()).toStrictEqual({ kind: 'ready', version: '0.2.0' });
  });

  it('a signature error emitted synchronously by setFeedURL still stops all polling', () => {
    const { autoUpdater, onState, updater } = setup();
    autoUpdater.setFeedURL.mockImplementation(() => {
      autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));
    });
    updater.start();
    vi.advanceTimersByTime(12 * 60 * 60 * 1000);

    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(updater.state()).toStrictEqual({
      kind: 'failed',
      reason: 'signature',
      downloadUrl: RELEASES_URL,
    });
    expect(onState).toHaveBeenCalledTimes(1);
  });

  it('start() is idempotent: a second call neither re-registers nor re-schedules', () => {
    const { autoUpdater, log, updater } = setup();
    updater.start();
    updater.start();
    expect(autoUpdater.setFeedURL).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS + UPDATE_INTERVAL_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    autoUpdater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    expect(log).toHaveBeenCalledTimes(1); // one listener, not two
  });

  it('cancels through the injected clear functions, with the handles the injected setters made', () => {
    const autoUpdater = new FakeAutoUpdater();
    // Spies over the (faked) globals. Cast because `typeof setTimeout` is the DOM+Node overload
    // set, which a single-signature mock cannot satisfy structurally.
    const timers = {
      setTimeout: vi.fn(setTimeout),
      setInterval: vi.fn(setInterval),
      clearTimeout: vi.fn(clearTimeout),
      clearInterval: vi.fn(clearInterval),
    };
    const updater = createUpdater({
      autoUpdater,
      feedUrl: FEED,
      onState: vi.fn(),
      setTimeout: timers.setTimeout as unknown as typeof setTimeout,
      setInterval: timers.setInterval as unknown as typeof setInterval,
      clearTimeout: timers.clearTimeout,
      clearInterval: timers.clearInterval,
    });
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    expect(timers.setTimeout).toHaveBeenCalledTimes(1);
    expect(timers.setInterval).toHaveBeenCalledTimes(1);

    autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));
    expect(timers.clearInterval).toHaveBeenCalledWith(timers.setInterval.mock.results[0].value);
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('install() only quits-and-installs when ready', () => {
    const { autoUpdater, updater } = setup();
    updater.start();

    updater.install();
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

    autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));
    updater.install();
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled();

    autoUpdater.emit(
      'update-downloaded',
      {},
      'notes',
      '0.2.0',
      new Date(),
      'https://example.invalid',
    );
    updater.install();
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe('createUpdater: checkNow (a manual check)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('checks straight away, reports checking, then up-to-date when nothing is newer', async () => {
    const { autoUpdater, onState, onCheck, updater } = setup();
    updater.start();

    const result = updater.checkNow();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(onCheck.mock.calls).toStrictEqual([['checking']]);

    autoUpdater.emit('update-not-available');

    await expect(result).resolves.toBe('up-to-date');
    expect(onCheck.mock.calls).toStrictEqual([['checking'], ['up-to-date']]);
    expect(updater.state()).toStrictEqual({ kind: 'idle' });
    expect(onState).not.toHaveBeenCalled();
  });

  it('a failed check reports error, logs it, leaves state idle, and polling carries on', async () => {
    const { autoUpdater, onState, onCheck, log, updater } = setup();
    updater.start();

    const result = updater.checkNow();
    autoUpdater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));

    await expect(result).resolves.toBe('error');
    expect(onCheck).toHaveBeenLastCalledWith('error');
    expect(updater.state()).toStrictEqual({ kind: 'idle' });
    expect(onState).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/ERR_INTERNET_DISCONNECTED/);

    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS + UPDATE_INTERVAL_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it('an update found → downloading (reported first), then the check reports update', async () => {
    const { autoUpdater, onState, onCheck, updater } = setup();
    updater.start();

    const result = updater.checkNow();
    autoUpdater.emit('update-available');

    await expect(result).resolves.toBe('update');
    expect(updater.state()).toStrictEqual({ kind: 'downloading' });
    expect(onState).toHaveBeenCalledWith({ kind: 'downloading' });
    expect(onState.mock.invocationCallOrder[0]).toBeLessThan(
      onCheck.mock.invocationCallOrder[1],
    );
    expect(onCheck.mock.calls).toStrictEqual([['checking'], ['update']]);
  });

  it('a signature error during a manual check → failed as before, reported as update, polling stops', async () => {
    const { autoUpdater, onCheck, updater } = setup();
    updater.start();

    const result = updater.checkNow();
    autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));

    await expect(result).resolves.toBe('update');
    expect(updater.state()).toStrictEqual({
      kind: 'failed',
      reason: 'signature',
      downloadUrl: RELEASES_URL,
    });
    expect(onCheck).toHaveBeenLastCalledWith('update');
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS + UPDATE_INTERVAL_MS * 3);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('while downloading, ready or failed it never checks: it reports update straight away, every time', async () => {
    const downloading = setup();
    downloading.updater.start();
    downloading.updater.checkNow();
    downloading.autoUpdater.emit('update-available');
    downloading.autoUpdater.checkForUpdates.mockClear();
    downloading.onCheck.mockClear();
    await expect(downloading.updater.checkNow()).resolves.toBe('update');
    await expect(downloading.updater.checkNow()).resolves.toBe('update');
    expect(downloading.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    // Reported on every call, repeats included: each one is a request to surface the notice.
    expect(downloading.onCheck.mock.calls).toStrictEqual([['update'], ['update']]);

    const ready = setup();
    ready.updater.start();
    ready.autoUpdater.emit('update-downloaded', {}, 'notes', '0.2.0', new Date(), 'x');
    await expect(ready.updater.checkNow()).resolves.toBe('update');
    expect(ready.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(ready.onCheck.mock.calls).toStrictEqual([['update']]);

    const failed = setup();
    failed.updater.start();
    failed.autoUpdater.emit('error', new Error(SIGNATURE_MISMATCH));
    await expect(failed.updater.checkNow()).resolves.toBe('update');
    expect(failed.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('a second request while one is in flight joins it: one check, one shared outcome', async () => {
    const { autoUpdater, onCheck, updater } = setup();
    updater.start();

    const first = updater.checkNow();
    const second = updater.checkNow();
    expect(second).toBe(first);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(onCheck.mock.calls).toStrictEqual([['checking']]);

    autoUpdater.emit('update-not-available');
    await expect(first).resolves.toBe('up-to-date');
    expect(onCheck.mock.calls).toStrictEqual([['checking'], ['up-to-date']]);
  });

  it('joins an automatic check already in flight instead of starting another', async () => {
    const { autoUpdater, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    const result = updater.checkNow();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    autoUpdater.emit('update-not-available');
    await expect(result).resolves.toBe('up-to-date');
  });

  it('an automatic tick while a manual check is in flight is skipped, and the schedule is unchanged', async () => {
    const { autoUpdater, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    autoUpdater.emit('update-not-available');
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    // A manual check a few seconds before the next tick, still unanswered when it lands.
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS - 5_000);
    const result = updater.checkNow();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5_000);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    autoUpdater.emit('update-not-available');
    await expect(result).resolves.toBe('up-to-date');

    // The following tick still lands one interval after the skipped one.
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS - 1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it('a manual check before the first automatic one leaves that first check on schedule', async () => {
    const { autoUpdater, updater } = setup();
    updater.start();
    vi.advanceTimersByTime(10_000);

    const result = updater.checkNow();
    autoUpdater.emit('update-not-available');
    await expect(result).resolves.toBe('up-to-date');
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS - 10_000 - 1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS);
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it('automatic checks stay silent: their outcomes are never reported as a check', () => {
    const { autoUpdater, onCheck, updater } = setup();
    updater.start();

    vi.advanceTimersByTime(UPDATE_INITIAL_DELAY_MS);
    autoUpdater.emit('update-not-available');
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS);
    autoUpdater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    vi.advanceTimersByTime(UPDATE_INTERVAL_MS);
    autoUpdater.emit('update-available');

    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
    expect(onCheck).not.toHaveBeenCalled();
  });

  it('an unanswered check gives up after the timeout as error, and the next request checks afresh', async () => {
    const { autoUpdater, onCheck, log, updater } = setup();
    updater.start();

    const result = updater.checkNow();
    vi.advanceTimersByTime(UPDATE_CHECK_TIMEOUT_MS - 1);
    await flush();
    expect(onCheck.mock.calls).toStrictEqual([['checking']]);
    vi.advanceTimersByTime(1);

    await expect(result).resolves.toBe('error');
    expect(onCheck).toHaveBeenLastCalledWith('error');
    expect(log).toHaveBeenCalledTimes(1);

    // A late answer to the abandoned check is not reported again.
    autoUpdater.emit('update-not-available');
    expect(onCheck).toHaveBeenCalledTimes(2);

    updater.checkNow();
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('an answer emitted synchronously by checkForUpdates still settles the check', async () => {
    const { autoUpdater, onCheck, updater } = setup();
    autoUpdater.checkForUpdates.mockImplementation(() => {
      autoUpdater.emit('update-not-available');
    });
    updater.start();

    await expect(updater.checkNow()).resolves.toBe('up-to-date');
    expect(onCheck.mock.calls).toStrictEqual([['checking'], ['up-to-date']]);

    // Nothing left armed: the timeout never fires a second report.
    vi.advanceTimersByTime(UPDATE_CHECK_TIMEOUT_MS);
    expect(onCheck).toHaveBeenCalledTimes(2);
  });

  it('before start() it reports error without touching autoUpdater', async () => {
    const { autoUpdater, updater } = setup();
    await expect(updater.checkNow()).resolves.toBe('error');
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });
});

describe('registerUpdaterIpc', () => {
  // Injected `handle` (main.ts passes `ipcMain.handle.bind(ipcMain)`): records each registration
  // so a test can invoke the handler exactly as ipcMain would. No `electron` mock needed.
  function register(updater: Updater | null) {
    const handlers = new Map<string, (...a: any[]) => unknown>();
    const handle = vi.fn((channel: string, fn: (...a: any[]) => unknown) => {
      handlers.set(channel, fn);
    });
    const openExternal = vi.fn(async () => {});
    registerUpdaterIpc({ handle, updater, openExternal, version: '0.3.1' });
    const invoke = (channel: string) => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler for ${channel}`);
      return fn({} /* IpcMainInvokeEvent */);
    };
    return { handle, handlers, openExternal, invoke };
  }

  function fakeUpdater(state: UpdateState): Updater {
    return {
      start: vi.fn(),
      state: vi.fn(() => state),
      install: vi.fn(),
      checkNow: vi.fn(async () => 'up-to-date' as const),
    };
  }

  it('registers exactly the five update channels', () => {
    const { handle, handlers } = register(null);
    expect(handle).toHaveBeenCalledTimes(5);
    expect([...handlers.keys()].sort()).toEqual([
      'ntwine:checkForUpdates',
      'ntwine:getAppVersion',
      'ntwine:getUpdateState',
      'ntwine:installUpdate',
      'ntwine:openReleasesPage',
    ]);
  });

  it('openReleasesPage opens exactly RELEASES_URL', async () => {
    const { openExternal, invoke } = register(null);
    await invoke('ntwine:openReleasesPage');
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith(RELEASES_URL);
  });

  it('getAppVersion resolves the injected version', async () => {
    const { invoke } = register(null);
    expect(await invoke('ntwine:getAppVersion')).toBe('0.3.1');
  });

  it('with no updater, getUpdateState is idle, installUpdate is a no-op, and a check is unsupported', async () => {
    const { invoke } = register(null);
    expect(await invoke('ntwine:getUpdateState')).toEqual({ kind: 'idle' });
    await expect(Promise.resolve(invoke('ntwine:installUpdate'))).resolves.toBeUndefined();
    expect(await invoke('ntwine:checkForUpdates')).toBe('unsupported');
  });

  it('checkForUpdates delegates to the updater and answers its outcome', async () => {
    const updater = fakeUpdater({ kind: 'idle' });
    const { invoke } = register(updater);
    expect(await invoke('ntwine:checkForUpdates')).toBe('up-to-date');
    expect(updater.checkNow).toHaveBeenCalledTimes(1);
  });

  it('checkNowOrUnsupported never checks without an updater', async () => {
    await expect(checkNowOrUnsupported(null)).resolves.toBe('unsupported');
    const updater = fakeUpdater({ kind: 'idle' });
    await expect(checkNowOrUnsupported(updater)).resolves.toBe('up-to-date');
  });

  it("a fixedStateUpdater's check never touches the network: up-to-date when idle, update otherwise", async () => {
    await expect(fixedStateUpdater({ kind: 'idle' }).checkNow()).resolves.toBe('up-to-date');
    await expect(fixedStateUpdater({ kind: 'downloading' }).checkNow()).resolves.toBe('update');
    await expect(
      fixedStateUpdater({ kind: 'ready', version: '0.4.0' }).checkNow(),
    ).resolves.toBe('update');
  });

  it('a fixedStateUpdater answers its pinned state, and start/install do nothing', async () => {
    const pinned: UpdateState[] = [{ kind: 'downloading' }, { kind: 'ready', version: '0.4.0' }];
    for (const state of pinned) {
      const updater = fixedStateUpdater(state);
      updater.start();
      const { invoke } = register(updater);
      expect(await invoke('ntwine:getUpdateState')).toEqual(state);
      await expect(Promise.resolve(invoke('ntwine:installUpdate'))).resolves.toBeUndefined();
      expect(updater.state()).toEqual(state);
    }
  });

  it('with an updater, getUpdateState reads its current state and installUpdate delegates', async () => {
    const ready: UpdateState = { kind: 'ready', version: '0.4.0' };
    const updater = fakeUpdater(ready);
    const { invoke } = register(updater);
    expect(await invoke('ntwine:getUpdateState')).toEqual(ready);
    await invoke('ntwine:installUpdate');
    expect(updater.install).toHaveBeenCalledTimes(1);
    expect(updater.start).not.toHaveBeenCalled();
  });
});
