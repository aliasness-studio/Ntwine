import { describe, expect, it } from 'vitest';
import type { UpdateCheck, UpdateState } from '../shared/ipcTypes';
import { settingsUpdateStatus } from './settingsUpdateStatus';

const IDLE: UpdateState = { kind: 'idle' };
const DOWNLOADING: UpdateState = { kind: 'downloading' };
const READY: UpdateState = { kind: 'ready', version: 'Ntwine v0.2.0' };
const FAILED: UpdateState = {
  kind: 'failed',
  reason: 'signature',
  downloadUrl: 'https://github.com/aliasness-studio/Ntwine/releases/latest',
};

describe('settingsUpdateStatus', () => {
  it('idle and never checked: nothing', () => {
    expect(settingsUpdateStatus(IDLE, 'none', '0.1.3')).toBe('');
  });

  it('idle: the manual check speaks, message and detail as one line', () => {
    expect(settingsUpdateStatus(IDLE, 'checking', '0.1.3')).toBe('Checking for updates…');
    expect(settingsUpdateStatus(IDLE, 'up-to-date', '0.1.3')).toBe(
      'Ntwine is up to date. You have the latest version, 0.1.3.',
    );
    expect(settingsUpdateStatus(IDLE, 'error', '0.1.3')).toBe(
      "Couldn't check for updates. Ntwine will keep checking in the background.",
    );
    expect(settingsUpdateStatus(IDLE, 'unsupported', '0.1.3')).toBe(
      'Updates are only available in the installed app.',
    );
  });

  it('an update in hand outranks any check answer', () => {
    const checks: UpdateCheck[] = ['none', 'checking', 'up-to-date', 'update', 'error'];
    for (const check of checks) {
      expect(settingsUpdateStatus(DOWNLOADING, check, '0.1.3')).toBe('Downloading update…');
      expect(settingsUpdateStatus(READY, check, '0.1.3')).toBe(
        'Update downloaded — restart to install.',
      );
      expect(settingsUpdateStatus(FAILED, check, '0.1.3')).toBe(
        'This update must be installed by hand.',
      );
    }
  });

  it('a found update whose download then failed back to idle says nothing stale', () => {
    expect(settingsUpdateStatus(IDLE, 'update', '0.1.3')).toBe('');
  });
});
