import { describe, expect, it, vi } from 'vitest';
import type { UpdateCheck, UpdateState } from '../../shared/ipcTypes';
import { UpdateStore } from './UpdateStore';

// Full `NtwineApi`-shaped fake, same rationale as ImportStore.test.ts's — the seven self-update
// methods are overridable per test (UpdateStore only ever calls these), the rest are inert
// defaults it never touches. Kept untyped-as-`NtwineApi` so the overridden fields keep their
// `Mock<...>` shape for direct assertions.
function makeFakeApi(
  over: Partial<{
    getUpdateState: () => Promise<UpdateState>;
    onUpdateState: (cb: (s: UpdateState) => void) => () => void;
    installUpdate: () => Promise<void>;
    openReleasesPage: () => Promise<void>;
    getAppVersion: () => Promise<string>;
    checkForUpdates: () => Promise<UpdateCheck>;
    onUpdateCheck: (cb: (c: UpdateCheck) => void) => () => void;
  }> = {},
) {
  return {
    getState: vi.fn(async () => ({ imported: false, libraryRoot: '/lib', spliceDbFound: false })),
    runImport: vi.fn(async () => {}),
    onImportProgress: vi.fn(() => () => {}),
    pickLibraryRoot: vi.fn(async () => null as string | null),
    pickSpliceDb: vi.fn(async () => null as string | null),
    listPacks: vi.fn(async () => []),
    listTags: vi.fn(async () => []),
    querySamples: vi.fn(async () => []),
    getPeaks: vi.fn(async () => ({})),
    decodePreviewPcm: vi.fn(
      async () => null as { sampleRate: number; channels: Float32Array[] } | null,
    ),
    startDrag: vi.fn(async () => {}),
    sampleUrl: vi.fn((id: number) => `sample://s/${id}`),
    coverUrl: vi.fn((id: number) => `cover://p/${id}`),
    platform: 'darwin',
    revealSample: vi.fn(async () => {}),
    copySamplePath: vi.fn(async () => {}),
    setFavorite: vi.fn(async () => {}),
    setNickname: vi.fn(async () => {}),
    listUserTags: vi.fn(async () => [] as string[]),
    addUserTag: vi.fn(async () => {}),
    removeUserTag: vi.fn(async () => {}),
    listLibraryRail: vi.fn(async () => ({ favorites: 0, collections: [] as { id: string; name: string; count: number }[] })),
    createCollection: vi.fn(async () => ({ id: 'c1' })),
    renameCollection: vi.fn(async () => {}),
    deleteCollection: vi.fn(async () => {}),
    addToCollection: vi.fn(async () => {}),
    removeFromCollection: vi.fn(async () => {}),
    getUpdateState: vi.fn(over.getUpdateState ?? (async (): Promise<UpdateState> => ({ kind: 'idle' }))),
    onUpdateState: vi.fn(over.onUpdateState ?? (() => () => {})),
    installUpdate: vi.fn(over.installUpdate ?? (async () => {})),
    openReleasesPage: vi.fn(over.openReleasesPage ?? (async () => {})),
    getAppVersion: vi.fn(over.getAppVersion ?? (async () => '1.2.3')),
    checkForUpdates: vi.fn(over.checkForUpdates ?? (async (): Promise<UpdateCheck> => 'up-to-date')),
    onUpdateCheck: vi.fn(over.onUpdateCheck ?? (() => () => {})),
  };
}

// The 'ntwine:update-check' broadcast, same shape as makeUpdateChannel below.
function makeCheckChannel() {
  let cb: ((c: UpdateCheck) => void) | null = null;
  const onUpdateCheck = vi.fn((handler: (c: UpdateCheck) => void) => {
    cb = handler;
    return () => {};
  });
  const emit = (c: UpdateCheck) => cb?.(c);
  return { onUpdateCheck, emit };
}

// A `checkForUpdates` whose answer the test releases by hand.
function deferredCheck() {
  let answer: (c: UpdateCheck) => void = () => {};
  const checkForUpdates = () =>
    new Promise<UpdateCheck>((r) => {
      answer = r;
    });
  return { checkForUpdates, answer: (c: UpdateCheck) => answer(c) };
}

// A controllable 'ntwine:update-state' broadcast channel: `onUpdateState` captures whichever
// callback UpdateStore registers, `emit` fires it directly.
function makeUpdateChannel() {
  let cb: ((s: UpdateState) => void) | null = null;
  const onUpdateState = vi.fn((handler: (s: UpdateState) => void) => {
    cb = handler;
    return () => {};
  });
  const emit = (s: UpdateState) => cb?.(s);
  return { onUpdateState, emit };
}

const READY_1: UpdateState = { kind: 'ready', version: '1.3.0' };
const READY_2: UpdateState = { kind: 'ready', version: '1.4.0' };
const DOWNLOADING: UpdateState = { kind: 'downloading' };
const FAILED: UpdateState = {
  kind: 'failed',
  reason: 'signature',
  downloadUrl: 'https://github.com/aliasness-studio/Ntwine/releases/latest',
};

describe('UpdateStore', () => {
  it('starts idle, undismissed, with no version, and shows nothing', () => {
    const store = new UpdateStore(makeFakeApi());
    expect(store.state).toEqual({ kind: 'idle' });
    expect(store.dismissed).toBe(false);
    expect(store.version).toBeNull();
    expect(store.banner).toBeNull();
    expect(store.reminder).toBeNull();
  });

  it('init() loads the app version and the current update state', async () => {
    const api = makeFakeApi({ getUpdateState: async () => READY_1 });
    const store = new UpdateStore(api);

    await store.init();

    expect(api.getAppVersion).toHaveBeenCalledTimes(1);
    expect(api.getUpdateState).toHaveBeenCalledTimes(1);
    expect(store.version).toBe('1.2.3');
    expect(store.state).toEqual(READY_1);
    expect(store.banner).toEqual(READY_1);
  });

  it('init() subscribes BEFORE fetching — a broadcast landing while getUpdateState is in flight wins over the stale fetched value', async () => {
    const channel = makeUpdateChannel();
    let resolveFetch: (s: UpdateState) => void = () => {};
    const api = makeFakeApi({
      onUpdateState: channel.onUpdateState,
      getUpdateState: () =>
        new Promise<UpdateState>((r) => {
          resolveFetch = r;
        }),
    });
    const store = new UpdateStore(api);

    const initDone = store.init();
    expect(channel.onUpdateState).toHaveBeenCalledTimes(1);
    expect(channel.onUpdateState.mock.invocationCallOrder[0]).toBeLessThan(
      api.getUpdateState.mock.invocationCallOrder[0],
    );
    channel.emit(READY_1); // the newer truth, broadcast mid-fetch
    resolveFetch({ kind: 'idle' }); // the stale snapshot taken before the transition
    await initDone;

    expect(store.state).toEqual(READY_1);
  });

  it('a broadcast after init() updates state', async () => {
    const channel = makeUpdateChannel();
    const store = new UpdateStore(makeFakeApi({ onUpdateState: channel.onUpdateState }));
    await store.init();
    expect(store.banner).toBeNull();

    channel.emit(FAILED);

    expect(store.state).toEqual(FAILED);
    expect(store.banner).toEqual(FAILED);
  });

  it('the banner carries every non-idle state, and idle shows nothing', async () => {
    const channel = makeUpdateChannel();
    const store = new UpdateStore(makeFakeApi({ onUpdateState: channel.onUpdateState }));
    await store.init();

    for (const s of [DOWNLOADING, READY_1, FAILED]) {
      channel.emit(s);
      expect(store.banner).toEqual(s);
      expect(store.reminder).toBeNull();
    }

    channel.emit({ kind: 'idle' });
    expect(store.banner).toBeNull();
    expect(store.reminder).toBeNull();
  });

  it('dismiss() moves each non-idle state from the banner to the reminder without changing state', async () => {
    for (const s of [DOWNLOADING, READY_1, FAILED]) {
      const store = new UpdateStore(makeFakeApi({ getUpdateState: async () => s }));
      await store.init();

      store.dismiss();

      expect(store.dismissed).toBe(true);
      expect(store.banner).toBeNull();
      expect(store.reminder).toEqual(s);
      expect(store.state).toEqual(s);
    }
  });

  it('reopen() brings a dismissed banner back and hides the reminder', async () => {
    const store = new UpdateStore(makeFakeApi({ getUpdateState: async () => DOWNLOADING }));
    await store.init();
    store.dismiss();

    store.reopen();

    expect(store.dismissed).toBe(false);
    expect(store.banner).toEqual(DOWNLOADING);
    expect(store.reminder).toBeNull();
  });

  it('a dismissal while idle shows no reminder', () => {
    const store = new UpdateStore(makeFakeApi());

    store.dismiss();

    expect(store.banner).toBeNull();
    expect(store.reminder).toBeNull();
  });

  it('a later, different non-idle state un-dismisses (download finished, new ready version, or failed)', async () => {
    const channel = makeUpdateChannel();
    const store = new UpdateStore(
      makeFakeApi({ onUpdateState: channel.onUpdateState, getUpdateState: async () => DOWNLOADING }),
    );
    await store.init();

    store.dismiss();
    channel.emit(READY_1);
    expect(store.dismissed).toBe(false);
    expect(store.banner).toEqual(READY_1);
    expect(store.reminder).toBeNull();

    store.dismiss();
    channel.emit(READY_2);
    expect(store.dismissed).toBe(false);
    expect(store.banner).toEqual(READY_2);

    store.dismiss();
    channel.emit(FAILED);
    expect(store.dismissed).toBe(false);
    expect(store.banner).toEqual(FAILED);
  });

  it('the same state re-sent does NOT un-dismiss', async () => {
    const channel = makeUpdateChannel();
    const store = new UpdateStore(
      makeFakeApi({ onUpdateState: channel.onUpdateState, getUpdateState: async () => READY_1 }),
    );
    await store.init();

    store.dismiss();
    channel.emit({ kind: 'ready', version: '1.3.0' }); // equal by value, fresh object

    expect(store.dismissed).toBe(true);
    expect(store.banner).toBeNull();
    expect(store.reminder).toEqual(READY_1);
  });

  it('an idle broadcast does not un-dismiss (nothing to show), and a later non-idle one does', async () => {
    const channel = makeUpdateChannel();
    const store = new UpdateStore(
      makeFakeApi({ onUpdateState: channel.onUpdateState, getUpdateState: async () => READY_1 }),
    );
    await store.init();

    store.dismiss();
    channel.emit({ kind: 'idle' });
    expect(store.dismissed).toBe(true);
    expect(store.banner).toBeNull();
    expect(store.reminder).toBeNull();

    channel.emit(READY_1);
    expect(store.dismissed).toBe(false);
    expect(store.banner).toEqual(READY_1);
  });

  it('install() calls api.installUpdate only when ready', async () => {
    const channel = makeUpdateChannel();
    const api = makeFakeApi({ onUpdateState: channel.onUpdateState });
    const store = new UpdateStore(api);
    await store.init();

    await store.install(); // idle
    channel.emit(FAILED);
    await store.install(); // failed
    expect(api.installUpdate).not.toHaveBeenCalled();

    channel.emit(READY_1);
    await store.install();
    expect(api.installUpdate).toHaveBeenCalledTimes(1);
  });

  it('openReleases() calls api.openReleasesPage only when failed', async () => {
    const channel = makeUpdateChannel();
    const api = makeFakeApi({ onUpdateState: channel.onUpdateState });
    const store = new UpdateStore(api);
    await store.init();

    await store.openReleases(); // idle
    channel.emit(READY_1);
    await store.openReleases(); // ready
    expect(api.openReleasesPage).not.toHaveBeenCalled();

    channel.emit(FAILED);
    await store.openReleases();
    expect(api.openReleasesPage).toHaveBeenCalledTimes(1);
  });

  it('api errors reject through install()/openReleases() rather than being swallowed', async () => {
    const channel = makeUpdateChannel();
    const store = new UpdateStore(
      makeFakeApi({
        onUpdateState: channel.onUpdateState,
        installUpdate: async () => {
          throw new Error('install boom');
        },
        openReleasesPage: async () => {
          throw new Error('open boom');
        },
      }),
    );
    await store.init();

    channel.emit(READY_1);
    await expect(store.install()).rejects.toThrow('install boom');
    channel.emit(FAILED);
    await expect(store.openReleases()).rejects.toThrow('open boom');
  });
});

describe('UpdateStore: manual check', () => {
  it('starts with no check and nothing in flight', () => {
    const store = new UpdateStore(makeFakeApi());
    expect(store.check).toBe('none');
    expect(store.checking).toBe(false);
  });

  it('checkForUpdates() asks main once and shows its answer', async () => {
    const api = makeFakeApi({ checkForUpdates: async () => 'up-to-date' });
    const store = new UpdateStore(api);
    await store.init();

    await store.checkForUpdates();

    expect(api.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(store.check).toBe('up-to-date');
    expect(store.checking).toBe(false);
  });

  it('a second click while the first is unanswered does nothing (double-click guard)', async () => {
    const deferred = deferredCheck();
    const api = makeFakeApi({ checkForUpdates: deferred.checkForUpdates });
    const store = new UpdateStore(api);
    await store.init();

    const first = store.checkForUpdates();
    expect(store.checking).toBe(true);
    await store.checkForUpdates();
    expect(api.checkForUpdates).toHaveBeenCalledTimes(1);

    deferred.answer('error');
    await first;
    expect(store.check).toBe('error');
    expect(store.checking).toBe(false);
  });

  it('never claims to be checking on its own: the text comes only from main', async () => {
    const deferred = deferredCheck();
    const store = new UpdateStore(makeFakeApi({ checkForUpdates: deferred.checkForUpdates }));
    await store.init();

    const pending = store.checkForUpdates();
    // The button is disabled, but `check` is still main's last word: no "Checking…" for a build
    // that answers `unsupported`.
    expect(store.checking).toBe(true);
    expect(store.check).toBe('none');

    deferred.answer('unsupported');
    await pending;
    expect(store.check).toBe('unsupported');
  });

  it('a check started from the menu shows through the broadcast and blocks the button meanwhile', async () => {
    const checks = makeCheckChannel();
    const api = makeFakeApi({ onUpdateCheck: checks.onUpdateCheck });
    const store = new UpdateStore(api);
    await store.init();
    expect(checks.onUpdateCheck).toHaveBeenCalledTimes(1);

    checks.emit('checking');
    expect(store.check).toBe('checking');
    expect(store.checking).toBe(true);
    await store.checkForUpdates();
    expect(api.checkForUpdates).not.toHaveBeenCalled();

    checks.emit('up-to-date');
    expect(store.check).toBe('up-to-date');
    expect(store.checking).toBe(false);
  });

  it('an update answer brings a dismissed banner back', async () => {
    const store = new UpdateStore(
      makeFakeApi({
        getUpdateState: async () => DOWNLOADING,
        checkForUpdates: async () => 'update',
      }),
    );
    await store.init();
    store.dismiss();
    expect(store.banner).toBeNull();

    await store.checkForUpdates();

    expect(store.dismissed).toBe(false);
    expect(store.banner).toEqual(DOWNLOADING);
    expect(store.reminder).toBeNull();
  });

  it('an update broadcast (a menu check) brings a dismissed banner back too, even a repeat', async () => {
    const checks = makeCheckChannel();
    const store = new UpdateStore(
      makeFakeApi({ getUpdateState: async () => READY_1, onUpdateCheck: checks.onUpdateCheck }),
    );
    await store.init();

    store.dismiss();
    checks.emit('update');
    expect(store.banner).toEqual(READY_1);

    store.dismiss();
    checks.emit('update');
    expect(store.banner).toEqual(READY_1);
  });

  it('other answers leave a dismissed banner dismissed', async () => {
    const checks = makeCheckChannel();
    const store = new UpdateStore(
      makeFakeApi({ getUpdateState: async () => READY_1, onUpdateCheck: checks.onUpdateCheck }),
    );
    await store.init();
    store.dismiss();

    for (const c of ['checking', 'up-to-date', 'error', 'unsupported'] as const) {
      checks.emit(c);
      expect(store.dismissed).toBe(true);
    }
  });

  it('an api error rejects through checkForUpdates() and frees the button', async () => {
    const store = new UpdateStore(
      makeFakeApi({
        checkForUpdates: async () => {
          throw new Error('check boom');
        },
      }),
    );
    await store.init();

    await expect(store.checkForUpdates()).rejects.toThrow('check boom');
    expect(store.checking).toBe(false);
    expect(store.check).toBe('none');
  });
});
