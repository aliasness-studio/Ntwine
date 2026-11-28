import type { UpdateCheck, UpdateState } from '../shared/ipcTypes';
import { updateCheckText } from '../shared/updateCheckText';

/** The line under the Settings sheet's version. An update in hand (downloading, ready, failed) is
 * the most useful thing to say and outranks the last manual check; otherwise it is that check's
 * answer (updateCheckText.ts), message and detail run together. Empty when there is nothing to
 * say, so the live region it fills can stay mounted. */
export function settingsUpdateStatus(
  state: UpdateState,
  check: UpdateCheck,
  version: string | null,
): string {
  switch (state.kind) {
    case 'downloading':
      return 'Downloading update…';
    case 'ready':
      return 'Update downloaded — restart to install.';
    case 'failed':
      return 'This update must be installed by hand.';
    case 'idle': {
      const text = updateCheckText(check, version);
      if (text === null) return '';
      return text.detail === null ? text.message : `${text.message} ${text.detail}`;
    }
  }
}
