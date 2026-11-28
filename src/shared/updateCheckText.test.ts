// Pure-function tests for updateCheckText.ts: the one wording for a manual update check, used by
// both the menu's message box (main) and the Settings sheet (renderer).
import { describe, expect, it } from 'vitest';
import { updateCheckText } from './updateCheckText';

describe('updateCheckText', () => {
  it('says what a check in flight is doing', () => {
    expect(updateCheckText('checking', '0.1.3')).toStrictEqual({
      message: 'Checking for updates…',
      detail: null,
    });
  });

  it('up to date names the running version', () => {
    expect(updateCheckText('up-to-date', '0.1.3')).toStrictEqual({
      message: 'Ntwine is up to date.',
      detail: 'You have the latest version, 0.1.3.',
    });
    // The renderer may not have the version yet; the message stands on its own.
    expect(updateCheckText('up-to-date', null)).toStrictEqual({
      message: 'Ntwine is up to date.',
      detail: null,
    });
  });

  it('a failed check says so plainly, with no error detail', () => {
    expect(updateCheckText('error', '0.1.3')).toStrictEqual({
      message: "Couldn't check for updates.",
      detail: 'Ntwine will keep checking in the background.',
    });
  });

  it('a build with no updater says updates come with the installed app', () => {
    expect(updateCheckText('unsupported', '0.1.3')).toStrictEqual({
      message: 'Updates are only available in the installed app.',
      detail: null,
    });
  });

  it('has nothing to say before any check, or once an update notice has taken over', () => {
    expect(updateCheckText('none', '0.1.3')).toBeNull();
    expect(updateCheckText('update', '0.1.3')).toBeNull();
  });

  it('uses a real ellipsis character', () => {
    expect(updateCheckText('checking', null)?.message).toContain('…');
    expect(updateCheckText('checking', null)?.message).not.toContain('...');
  });
});
